import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createRelaySession } from './index.js';
import { type NegentropyItem, NegentropyReconciler } from './negentropy-reconciler.js';

type Listener = (event?: unknown) => void;

class FakeWebSocket {
  static readonly OPEN = 1;
  static instances: FakeWebSocket[] = [];

  readonly sent: unknown[] = [];
  readonly listeners: Record<string, Listener[]> = { open: [], message: [], error: [], close: [] };
  readyState = 0;
  static onSent: ((socket: FakeWebSocket, packet: unknown[]) => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: Listener): void {
    this.listeners[type].push(listener);
  }

  send(payload: string): void {
    const packet = JSON.parse(payload) as unknown[];
    this.sent.push(packet);
    const onSent = FakeWebSocket.onSent;
    if (onSent) queueMicrotask(() => onSent(this, packet));
  }

  close(): void {
    this.emit('close');
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.emit('open');
  }

  message(packet: unknown): void {
    this.emit('message', { data: JSON.stringify(packet) });
  }

  private emit(type: 'open' | 'message' | 'error' | 'close', event?: unknown): void {
    for (const listener of this.listeners[type]) listener(event);
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitUntil timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('@auftakt/runtime negentropy transport contract', () => {
  const originalWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    FakeWebSocket.instances = [];
    FakeWebSocket.onSent = null;
    Object.defineProperty(globalThis, 'WebSocket', {
      configurable: true,
      writable: true,
      value: FakeWebSocket
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'WebSocket', {
      configurable: true,
      writable: true,
      value: originalWebSocket
    });
  });

  it('uses a dedicated negentropy subscription namespace and reports unsupported relays', async () => {
    const session = createRelaySession({
      defaultRelays: ['wss://relay.contract.test'],
      eoseTimeout: 100
    });

    const resultPromise = session.requestNegentropySync({
      relayUrl: 'wss://relay.contract.test',
      filter: { kinds: [1] },
      initialMessageHex: '00',
      timeoutMs: 100
    });

    await waitUntil(() => FakeWebSocket.instances.length > 0);
    const socket = FakeWebSocket.instances[0];
    socket.open();
    await waitUntil(() => socket.sent.length > 0);

    const [openType, subId] = socket.sent[0] as [string, string, Record<string, unknown>, string];
    expect(openType).toBe('NEG-OPEN');
    expect(subId).toMatch(/^neg-/);

    socket.message(['NEG-ERR', subId, 'unsupported: negentropy disabled']);

    await expect(resultPromise).resolves.toMatchObject({
      capability: 'unsupported'
    });

    session.dispose();
  });

  async function openSession(
    request: Partial<Parameters<ReturnType<typeof createRelaySession>['requestNegentropySync']>[0]>
  ) {
    const session = createRelaySession({
      defaultRelays: ['wss://relay.contract.test'],
      eoseTimeout: 100
    });
    const resultPromise = session.requestNegentropySync({
      relayUrl: 'wss://relay.contract.test',
      filter: { kinds: [1] },
      initialMessageHex: '6100000200',
      timeoutMs: 200,
      ...request
    });
    await waitUntil(() => FakeWebSocket.instances.length > 0);
    const socket = FakeWebSocket.instances[0];
    socket.open();
    await waitUntil(() => socket.sent.length > 0);
    const subId = (socket.sent[0] as [string, string])[1];
    return { session, socket, subId, resultPromise };
  }

  function makeItems(count: number, offset = 0): NegentropyItem[] {
    return Array.from({ length: count }, (_, index) => ({
      id: (index + offset).toString(16).padStart(64, '0'),
      created_at: 1_700_000_000 + index + offset
    }));
  }

  it('drives multi-round reconciliation until the client has nothing left to ask', async () => {
    const shared = makeItems(3_000);
    const relayOnly = makeItems(400, 100_000);
    const relay = new NegentropyReconciler([...shared, ...relayOnly], { frameSizeLimit: 4_096 });
    const client = new NegentropyReconciler(shared, { frameSizeLimit: 4_096 });
    const needIds = new Set<string>();
    FakeWebSocket.onSent = (socket, packet) => {
      if (packet[0] === 'NEG-OPEN') {
        socket.message(['NEG-MSG', packet[1], relay.reconcile(packet[3] as string).output]);
      } else if (packet[0] === 'NEG-MSG') {
        socket.message(['NEG-MSG', packet[1], relay.reconcile(packet[2] as string).output]);
      }
    };

    const { session, socket, resultPromise } = await openSession({
      initialMessageHex: client.initiate(),
      onMessage: (messageHex) => {
        const step = client.reconcile(messageHex);
        for (const id of step.needIds) needIds.add(id);
        return step.output;
      }
    });

    const result = await resultPromise;
    expect(result.capability).toBe('supported');
    expect(result.rounds).toBeGreaterThan(1);
    expect(needIds).toEqual(new Set(relayOnly.map((item) => item.id)));
    const types = socket.sent.map((packet) => (packet as unknown[])[0]);
    expect(types[0]).toBe('NEG-OPEN');
    expect(types.at(-1)).toBe('NEG-CLOSE');
    expect(types.filter((type) => type === 'NEG-MSG').length).toBe((result.rounds ?? 0) - 1);
    for (const packet of socket.sent) {
      const hex =
        (packet as unknown[])[0] === 'NEG-OPEN'
          ? (packet as unknown[])[3]
          : (packet as unknown[])[2];
      if (typeof hex === 'string') expect(hex.length / 2).toBeLessThanOrEqual(4_096);
    }
    session.dispose();
  });

  function sentTypes(socket: FakeWebSocket): unknown[] {
    return socket.sent.map((packet) => (packet as unknown[])[0]);
  }

  it('fails a session immediately on a NOTICE about negentropy and closes it', async () => {
    const { session, socket, resultPromise } = await openSession({
      timeoutMs: 60_000,
      onMessage: () => null
    });
    const started = Date.now();
    socket.message(['NOTICE', 'negentropy: rate limited, slow down']);

    await expect(resultPromise).resolves.toMatchObject({
      capability: 'failed',
      reason: 'notice: negentropy: rate limited, slow down'
    });
    expect(Date.now() - started).toBeLessThan(1_000);
    await waitUntil(() => sentTypes(socket).includes('NEG-CLOSE'));
    session.dispose();
  });

  it.each([
    'rate limited: slow down',
    'ERROR: unknown message type COUNT',
    'could not parse command: REQ',
    'bad msg: message too large',
    'welcome to the relay'
  ])('ignores the unrelated NOTICE "%s" and keeps the session alive', async (notice) => {
    FakeWebSocket.onSent = (socket, packet) => {
      if (packet[0] !== 'NEG-OPEN') return;
      socket.message(['NOTICE', notice]);
      setTimeout(() => socket.message(['NEG-MSG', packet[1], '6100000200']), 20);
    };
    const { session, resultPromise } = await openSession({ onMessage: () => null });

    await expect(resultPromise).resolves.toMatchObject({ capability: 'supported', rounds: 1 });
    session.dispose();
  });

  it('ignores a generic unknown-command NOTICE once the relay already answered', async () => {
    let round = 0;
    FakeWebSocket.onSent = (socket, packet) => {
      if (packet[0] !== 'NEG-OPEN' && packet[0] !== 'NEG-MSG') return;
      round += 1;
      if (round === 2) socket.message(['NOTICE', 'ERROR: bad msg: unknown cmd']);
      setTimeout(() => socket.message(['NEG-MSG', packet[1], '6100000200']), 10);
    };
    const { session, resultPromise } = await openSession({
      onMessage: () => (round < 2 ? 'next' : null)
    });

    await expect(resultPromise).resolves.toMatchObject({ capability: 'supported', rounds: 2 });
    session.dispose();
  });

  it('classifies huge hostile NOTICE text in bounded time', async () => {
    const { session, socket, resultPromise } = await openSession({ onMessage: () => null });
    const hostile = `${'negentropy '.repeat(100_000)}unknown`;
    const started = performance.now();
    socket.message(['NOTICE', hostile]);
    const result = await resultPromise;

    expect(performance.now() - started).toBeLessThan(200);
    expect(result.capability).toBe('failed');
    expect(result.reason?.length).toBeLessThanOrEqual('notice: '.length + 256);
    session.dispose();
  });

  it.each([
    'ERROR: bad msg: unknown cmd',
    'could not parse command',
    'negentropy disabled',
    'Unknown message type: NEG-OPEN'
  ])('classifies NOTICE "%s" before any reply as unsupported', async (notice) => {
    const { session, socket, resultPromise } = await openSession({ onMessage: () => null });
    socket.message(['NOTICE', notice]);
    await expect(resultPromise).resolves.toMatchObject({ capability: 'unsupported' });
    session.dispose();
  });

  it.each([
    ['blocked: too many records', 'failed'],
    ['closed: you took too long', 'failed'],
    ['rate-limited: slow down', 'failed'],
    ['error: internal', 'failed'],
    ['auth-required: please authenticate', 'failed'],
    ['restricted: members only', 'failed'],
    ['unsupported: negentropy disabled', 'unsupported'],
    ['invalid: bad filter', 'unsupported']
  ])('classifies NEG-ERR "%s" as %s and still sends NEG-CLOSE', async (reason, capability) => {
    const { session, socket, subId, resultPromise } = await openSession({
      onMessage: () => null
    });
    socket.message(['NEG-ERR', subId, reason]);
    await expect(resultPromise).resolves.toMatchObject({ capability, reason });
    await waitUntil(() => sentTypes(socket).includes('NEG-CLOSE'));
    session.dispose();
  });

  it('classifies CLOSED for the negentropy subscription like NEG-ERR', async () => {
    const { session, socket, subId, resultPromise } = await openSession({
      onMessage: () => null
    });
    socket.message(['CLOSED', subId, 'unknown subscription type']);
    await expect(resultPromise).resolves.toMatchObject({ capability: 'unsupported' });
    session.dispose();
  });

  it('enforces an overall deadline independent of the per-round timeout', async () => {
    FakeWebSocket.onSent = (socket, packet) => {
      if (packet[0] !== 'NEG-OPEN' && packet[0] !== 'NEG-MSG') return;
      setTimeout(() => socket.message(['NEG-MSG', packet[1], 'reply']), 30);
    };
    const { session, socket, resultPromise } = await openSession({
      timeoutMs: 100,
      deadlineMs: 120,
      onMessage: () => 'next'
    });

    const result = await resultPromise;
    expect(result).toMatchObject({ capability: 'failed', reason: 'deadline' });
    expect(result.rounds).toBeLessThan(6);
    await waitUntil(() => sentTypes(socket).includes('NEG-CLOSE'));
    session.dispose();
  });

  it('counts connecting against the deadline and never opens late', async () => {
    const session = createRelaySession({
      defaultRelays: ['wss://relay.contract.test'],
      eoseTimeout: 100
    });
    const resultPromise = session.requestNegentropySync({
      relayUrl: 'wss://relay.contract.test',
      filter: { kinds: [1] },
      initialMessageHex: '6100000200',
      deadlineMs: 50,
      onMessage: () => null
    });
    await waitUntil(() => FakeWebSocket.instances.length > 0);

    // The socket never opens within the budget.
    await expect(resultPromise).resolves.toMatchObject({
      capability: 'failed',
      reason: 'deadline'
    });
    const socket = FakeWebSocket.instances[0];
    socket.open();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(sentTypes(socket)).not.toContain('NEG-OPEN');
    session.dispose();
  });

  it('applies default round and incoming size caps', async () => {
    FakeWebSocket.onSent = (socket, packet) => {
      if (packet[0] === 'NEG-OPEN' || packet[0] === 'NEG-MSG') {
        socket.message(['NEG-MSG', packet[1], '6100000200']);
      }
    };
    const endless = await openSession({ onMessage: () => '6100000200' });
    await expect(endless.resultPromise).resolves.toMatchObject({
      capability: 'failed',
      reason: 'round-limit',
      rounds: 32
    });
    endless.session.dispose();
    FakeWebSocket.instances = [];
    FakeWebSocket.onSent = null;

    const huge = await openSession({ onMessage: () => null });
    huge.socket.message(['NEG-MSG', huge.subId, '00'.repeat(1_048_577)]);
    await expect(huge.resultPromise).resolves.toMatchObject({
      capability: 'failed',
      reason: 'message-too-large'
    });
    huge.session.dispose();
  });

  it('rejects relay messages larger than the incoming size cap', async () => {
    let called = false;
    const { session, socket, subId, resultPromise } = await openSession({
      maxIncomingMessageBytes: 8,
      onMessage: () => {
        called = true;
        return null;
      }
    });
    socket.message(['NEG-MSG', subId, '61'.repeat(9)]);

    await expect(resultPromise).resolves.toMatchObject({
      capability: 'failed',
      reason: 'message-too-large'
    });
    expect(called).toBe(false);
    session.dispose();
  });

  it('enforces the round cap', async () => {
    FakeWebSocket.onSent = (socket, packet) => {
      if (packet[0] === 'NEG-OPEN' || packet[0] === 'NEG-MSG') {
        socket.message(['NEG-MSG', packet[1], '6100000200']);
      }
    };
    const { session, resultPromise } = await openSession({
      maxRounds: 3,
      onMessage: () => '6100000200'
    });
    await expect(resultPromise).resolves.toMatchObject({
      capability: 'failed',
      reason: 'round-limit',
      rounds: 3
    });
    session.dispose();
  });

  it('applies the timeout per round and reports reconcile errors', async () => {
    let replies = 0;
    FakeWebSocket.onSent = (socket, packet) => {
      if (packet[0] !== 'NEG-OPEN' && packet[0] !== 'NEG-MSG') return;
      replies += 1;
      // Each reply arrives after 60% of the per-round timeout.
      setTimeout(() => socket.message(['NEG-MSG', packet[1], 'reply']), 60);
    };
    const { session, resultPromise } = await openSession({
      timeoutMs: 100,
      onMessage: () => (replies < 4 ? 'next' : null)
    });
    await expect(resultPromise).resolves.toMatchObject({ capability: 'supported', rounds: 4 });
    session.dispose();
    FakeWebSocket.instances = [];
    FakeWebSocket.onSent = null;

    const broken = await openSession({
      onMessage: () => {
        throw new Error('bad frame');
      }
    });
    broken.socket.message(['NEG-MSG', broken.subId, 'zz']);
    await expect(broken.resultPromise).resolves.toMatchObject({
      capability: 'failed',
      reason: 'reconcile-error: bad frame'
    });
    broken.session.dispose();
  });
});
