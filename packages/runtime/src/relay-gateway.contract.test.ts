import { describe, expect, it, vi } from 'vitest';

import { NegentropyReconciler } from './negentropy-reconciler.js';
import { createRelayGateway } from './relay-gateway.js';

describe('RelayGateway verification planner', () => {
  it('wraps ordinary REQ fallback results as internal relay candidates', async () => {
    const reqFetch = vi.fn(async () => [
      { id: 'remote', pubkey: 'p1', created_at: 1, kind: 1, tags: [], content: '', sig: 'sig' }
    ]);
    const gateway = createRelayGateway({
      requestNegentropySync: vi.fn(async () => ({
        capability: 'unsupported',
        reason: 'relay-error'
      })),
      fetchByReq: reqFetch,
      listLocalRefs: vi.fn(async () => [])
    });

    const result = await gateway.verify([{ kinds: [1] }], { relayUrl: 'wss://relay.example' });

    expect(reqFetch).toHaveBeenCalledWith([{ kinds: [1] }], { relayUrl: 'wss://relay.example' });
    expect(result.strategy).toBe('fallback-req');
    expect(result).not.toHaveProperty('events');
    expect(result.candidates).toEqual([
      {
        relayUrl: 'wss://relay.example',
        event: {
          id: 'remote',
          pubkey: 'p1',
          created_at: 1,
          kind: 1,
          tags: [],
          content: '',
          sig: 'sig'
        }
      }
    ]);
  });

  it('wraps missing ids found by negentropy as internal relay candidates', async () => {
    const missingId = 'a'.repeat(64);
    const fetchByReq = vi.fn(async () => [
      { id: missingId, pubkey: 'p1', created_at: 1, kind: 1, tags: [], content: '', sig: 'sig' }
    ]);
    const gateway = createRelayGateway({
      requestNegentropySync: vi.fn(async () => ({
        capability: 'supported',
        messageHex: `6100000201${missingId}`
      })),
      fetchByReq,
      listLocalRefs: vi.fn(async () => [])
    });

    const result = await gateway.verify([{ kinds: [1] }], { relayUrl: 'wss://relay.example' });

    expect(fetchByReq).toHaveBeenCalledWith([{ ids: [missingId] }], {
      relayUrl: 'wss://relay.example'
    });
    expect(result).not.toHaveProperty('events');
    expect(result.candidates).toEqual([
      {
        relayUrl: 'wss://relay.example',
        event: {
          id: missingId,
          pubkey: 'p1',
          created_at: 1,
          kind: 1,
          tags: [],
          content: '',
          sig: 'sig'
        }
      }
    ]);
  });

  it('falls back to REQ when a supported negentropy response cannot be decoded', async () => {
    const event = { id: 'event-from-fallback', created_at: 123 };
    const fetchByReq = vi.fn(async () => [event]);
    const gateway = createRelayGateway({
      requestNegentropySync: vi.fn(async () => ({
        capability: 'supported',
        messageHex: '6100000201'
      })),
      fetchByReq,
      listLocalRefs: vi.fn(async () => [])
    });

    const filters = [{ kinds: [1] }];
    const result = await gateway.verify(filters, { relayUrl: 'wss://relay.example' });

    expect(fetchByReq).toHaveBeenCalledWith(filters, { relayUrl: 'wss://relay.example' });
    expect(result).toEqual({
      strategy: 'fallback-req',
      candidates: [{ event, relayUrl: 'wss://relay.example' }]
    });
  });

  it('opens ordinary negentropy verification with a hex initial message', async () => {
    const requestNegentropySync = vi.fn(async () => ({
      capability: 'supported' as const,
      messageHex: '6100000200'
    }));
    const gateway = createRelayGateway({
      requestNegentropySync,
      fetchByReq: vi.fn(async () => []),
      listLocalRefs: vi.fn(async () => [])
    });

    await gateway.verify([{ kinds: [1] }], { relayUrl: 'wss://relay.example' });

    expect(requestNegentropySync).toHaveBeenCalledWith({
      relayUrl: 'wss://relay.example',
      filter: { kinds: [1] },
      initialMessageHex: '6100000200',
      onMessage: expect.any(Function)
    });
  });

  it('falls back to REQ for multiple filters so later filters are not skipped', async () => {
    const secondFilterEvent = {
      id: 'second-filter-event',
      pubkey: 'p1',
      created_at: 2,
      kind: 1,
      tags: [['d', 'second']],
      content: '',
      sig: 'sig'
    };
    const requestNegentropySync = vi.fn(async () => ({
      capability: 'supported' as const,
      messageHex: '6100000200'
    }));
    const fetchByReq = vi.fn(async () => [secondFilterEvent]);
    const gateway = createRelayGateway({
      requestNegentropySync,
      fetchByReq,
      listLocalRefs: vi.fn(async () => [])
    });
    const filters = [
      { kinds: [1], '#d': ['first'] },
      { kinds: [1], '#d': ['second'] }
    ];

    const result = await gateway.verify(filters, { relayUrl: 'wss://relay.example' });

    expect(requestNegentropySync).not.toHaveBeenCalled();
    expect(fetchByReq).toHaveBeenCalledWith(filters, { relayUrl: 'wss://relay.example' });
    expect(result).toEqual({
      strategy: 'fallback-req',
      candidates: [{ event: secondFilterEvent, relayUrl: 'wss://relay.example' }]
    });
  });

  it('falls back to REQ when local negentropy refs cannot be listed', async () => {
    const event = { id: 'event-from-req', created_at: 123 };
    const requestNegentropySync = vi.fn(async () => ({
      capability: 'supported' as const,
      messageHex: '6100000200'
    }));
    const fetchByReq = vi.fn(async () => [event]);

    const gateway = createRelayGateway({
      requestNegentropySync,
      fetchByReq,
      listLocalRefs: async () => {
        throw new Error('refs unavailable');
      }
    });

    const result = await gateway.verify([{ kinds: [1] }], { relayUrl: 'wss://relay.example/' });

    expect(result).toEqual({
      strategy: 'fallback-req',
      candidates: [{ event, relayUrl: 'wss://relay.example/' }]
    });
    expect(requestNegentropySync).not.toHaveBeenCalled();
    expect(fetchByReq).toHaveBeenCalledWith([{ kinds: [1] }], {
      relayUrl: 'wss://relay.example/'
    });
  });

  function refsFor(count: number, offset = 0) {
    return Array.from({ length: count }, (_, index) => ({
      id: (index + offset).toString(16).padStart(64, '0'),
      created_at: 1_000 + index + offset
    }));
  }

  /** Simulated relay: drives every round through the reference responder. */
  function loopingSync(relayRefs: ReturnType<typeof refsFor>) {
    const relay = new NegentropyReconciler(relayRefs);
    return async (input: {
      initialMessageHex: string;
      onMessage?: (messageHex: string) => string | null;
    }) => {
      let message: string | null = input.initialMessageHex;
      let rounds = 0;
      try {
        while (message !== null) {
          const reply = relay.reconcile(message).output ?? '';
          rounds += 1;
          message = input.onMessage ? input.onMessage(reply) : null;
        }
      } catch (error) {
        return {
          capability: 'failed' as const,
          reason: `reconcile-error: ${(error as Error).message}`,
          rounds
        };
      }
      return { capability: 'supported' as const, rounds };
    };
  }

  /** fetchByReq that serves the requested ids, recording each REQ's filters. */
  function servingFetch(
    options: { rejectCall?: number; withhold?: string; unasked?: string } = {}
  ) {
    let call = 0;
    return vi.fn(async (filters: readonly Record<string, unknown>[]) => {
      const index = call++;
      if (index === options.rejectCall) throw new Error('CLOSED: rejected');
      return filters.flatMap((filter) =>
        Array.isArray(filter.ids)
          ? [
              ...(filter.ids as string[])
                .filter((id) => id !== options.withhold)
                .map((id) => ({ id })),
              ...(options.unasked ? [{ id: options.unasked }] : [])
            ]
          : [{ id: 'fallback-event' }]
      );
    });
  }

  it('drives fingerprint-mode replies through multiple rounds and fetches in bounded chunks', async () => {
    const refs = refsFor(500);
    const missing = refs.slice(380).map((ref) => ref.id);
    const fetchByReq = servingFetch();
    const gateway = createRelayGateway({
      requestNegentropySync: loopingSync(refs),
      fetchByReq,
      listLocalRefs: vi.fn(async () => refs.slice(0, 380))
    });

    const result = await gateway.verify([{ kinds: [1] }], { relayUrl: 'wss://relay.example' });

    expect(result.strategy).toBe('negentropy');
    // 120 ids => three independent REQs of one filter each: 50, 50, 20.
    const calls = fetchByReq.mock.calls.map(([filters]) => filters);
    expect(calls.map((filters) => filters.length)).toEqual([1, 1, 1]);
    expect(calls.map((filters) => (filters[0]?.ids as string[]).length).sort()).toEqual([
      20, 50, 50
    ]);
    expect(
      new Set(result.candidates.map((candidate) => (candidate.event as { id: string }).id))
    ).toEqual(new Set(missing));
  });

  it('drops events for ids it did not ask for', async () => {
    const refs = refsFor(10);
    const gateway = createRelayGateway({
      requestNegentropySync: loopingSync(refs),
      fetchByReq: servingFetch({ unasked: 'f'.repeat(64) }),
      listLocalRefs: vi.fn(async () => [])
    });

    const result = await gateway.verify([{ kinds: [1] }], { relayUrl: 'wss://relay.example' });

    expect(result.strategy).toBe('negentropy');
    const ids = result.candidates.map((candidate) => (candidate.event as { id: string }).id);
    expect(ids).toHaveLength(10);
    expect(ids).not.toContain('f'.repeat(64));
  });

  it('falls back to the original filter when an id chunk is rejected', async () => {
    const refs = refsFor(200);
    const fetchByReq = servingFetch({ rejectCall: 1 });
    const gateway = createRelayGateway({
      requestNegentropySync: loopingSync(refs),
      fetchByReq,
      listLocalRefs: vi.fn(async () => [])
    });

    const result = await gateway.verify([{ kinds: [1] }], { relayUrl: 'wss://relay.example' });

    expect(result.strategy).toBe('fallback-req');
    expect(fetchByReq).toHaveBeenLastCalledWith([{ kinds: [1] }], {
      relayUrl: 'wss://relay.example'
    });
  });

  it('falls back to the original filter when the relay withholds an advertised id', async () => {
    const refs = refsFor(10);
    const fetchByReq = servingFetch({ withhold: refs[3]?.id });
    const gateway = createRelayGateway({
      requestNegentropySync: loopingSync(refs),
      fetchByReq,
      listLocalRefs: vi.fn(async () => [])
    });

    const result = await gateway.verify([{ kinds: [1] }], { relayUrl: 'wss://relay.example' });

    expect(result.strategy).toBe('fallback-req');
    expect(result.candidates.map((candidate) => (candidate.event as { id: string }).id)).toContain(
      'fallback-event'
    );
  });

  it('falls back when need ids exceed the cap', async () => {
    const refs = refsFor(1_050);
    const fetchByReq = servingFetch();
    const gateway = createRelayGateway({
      requestNegentropySync: loopingSync(refs),
      fetchByReq,
      listLocalRefs: vi.fn(async () => [])
    });

    const result = await gateway.verify([{ kinds: [1] }], { relayUrl: 'wss://relay.example' });

    expect(result.strategy).toBe('fallback-req');
    expect(fetchByReq).toHaveBeenCalledTimes(1);
    expect(fetchByReq).toHaveBeenCalledWith([{ kinds: [1] }], { relayUrl: 'wss://relay.example' });
  });

  it('stops sending id-fetch waves after the first incomplete one', async () => {
    const refs = refsFor(900);
    // The relay stalls: every chunk "times out" with no events.
    const fetchByReq = vi.fn(async (filters: readonly Record<string, unknown>[]) =>
      filters.some((filter) => Array.isArray(filter.ids)) ? [] : [{ id: 'fallback-event' }]
    );
    const gateway = createRelayGateway({
      requestNegentropySync: loopingSync(refs),
      fetchByReq,
      listLocalRefs: vi.fn(async () => [])
    });

    const result = await gateway.verify([{ kinds: [1] }], { relayUrl: 'wss://relay.example' });

    expect(result.strategy).toBe('fallback-req');
    // 18 chunks would be 5 waves; only the first wave of 4 plus one fallback REQ go out.
    expect(fetchByReq).toHaveBeenCalledTimes(5);
    expect(fetchByReq).toHaveBeenLastCalledWith([{ kinds: [1] }], {
      relayUrl: 'wss://relay.example'
    });
  });

  it('does not accept partial ids from a session that failed after some rounds', async () => {
    const refs = refsFor(300);
    const relay = new NegentropyReconciler(refs);
    const fetchByReq = servingFetch();
    const gateway = createRelayGateway({
      requestNegentropySync: async (input) => {
        // One round processed, then the relay times out: the real session's shape.
        input.onMessage?.(relay.reconcile(input.initialMessageHex).output ?? '');
        return { capability: 'failed' as const, reason: 'timeout', rounds: 1 };
      },
      fetchByReq,
      listLocalRefs: vi.fn(async () => refs.slice(0, 100))
    });

    const result = await gateway.verify([{ kinds: [1] }], { relayUrl: 'wss://relay.example' });

    expect(result.strategy).toBe('fallback-req');
    expect(fetchByReq).toHaveBeenCalledTimes(1);
    expect(fetchByReq).toHaveBeenCalledWith([{ kinds: [1] }], { relayUrl: 'wss://relay.example' });
  });

  it('falls back to REQ when a single-message transport leaves reconciliation incomplete', async () => {
    const relayRefs = Array.from({ length: 200 }, (_, index) => ({
      id: index.toString(16).padStart(64, '0'),
      created_at: 1_000 + index
    }));
    const localRefs = relayRefs.slice(0, 100);
    const client = new NegentropyReconciler(localRefs);
    const relay = new NegentropyReconciler(relayRefs);
    // A fingerprint-mode reply that needs another round.
    const reply = relay.reconcile(client.initiate()).output ?? '';
    const fetchByReq = vi.fn(async () => []);
    const gateway = createRelayGateway({
      requestNegentropySync: vi.fn(async () => ({
        capability: 'supported' as const,
        messageHex: reply
      })),
      fetchByReq,
      listLocalRefs: vi.fn(async () => localRefs)
    });

    const result = await gateway.verify([{ kinds: [1] }], { relayUrl: 'wss://relay.example' });

    expect(result.strategy).toBe('fallback-req');
    expect(fetchByReq).toHaveBeenCalledWith([{ kinds: [1] }], { relayUrl: 'wss://relay.example' });
  });
});
