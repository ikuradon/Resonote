import { createHash } from 'node:crypto';
import { nip77 } from 'nostr-tools';
import { describe, expect, it } from 'vitest';

import {
  computeNegentropyFingerprint,
  DEFAULT_NEGENTROPY_FRAME_SIZE_LIMIT,
  encodeNegentropyVarint,
  type NegentropyItem,
  NegentropyReconciler
} from './negentropy-reconciler.js';

function idFromSeed(seed: number): string {
  return createHash('sha256').update(`negentropy-item-${seed}`).digest('hex');
}

function makeItems(count: number, offset = 0): NegentropyItem[] {
  return Array.from({ length: count }, (_, index) => ({
    id: idFromSeed(index + offset),
    // Many items share a timestamp so id-prefix bounds are exercised too.
    created_at: 1_700_000_000 + Math.floor((index + offset) / 3)
  }));
}

/** Independent spec implementation using BigInt arithmetic. */
function specFingerprint(ids: readonly string[]): string {
  let sum = 0n;
  for (const id of ids) {
    const littleEndian = (id.match(/../g) ?? []).reverse().join('');
    sum = (sum + BigInt(`0x${littleEndian}`)) % (1n << 256n);
  }
  const sumLittleEndian = (sum.toString(16).padStart(64, '0').match(/../g) ?? [])
    .reverse()
    .join('');
  const count = Buffer.from(encodeNegentropyVarint(ids.length)).toString('hex');
  return createHash('sha256')
    .update(Buffer.from(sumLittleEndian + count, 'hex'))
    .digest('hex')
    .slice(0, 32);
}

interface SyncOutcome {
  readonly haveIds: string[];
  readonly needIds: string[];
  readonly rounds: number;
  readonly maxMessageBytes: number;
}

function runSync(
  client: readonly NegentropyItem[],
  relay: readonly NegentropyItem[],
  frameSizeLimit = DEFAULT_NEGENTROPY_FRAME_SIZE_LIMIT
): SyncOutcome {
  const initiator = new NegentropyReconciler(client, { frameSizeLimit });
  const responder = new NegentropyReconciler(relay, { frameSizeLimit });
  const haveIds: string[] = [];
  const needIds: string[] = [];
  let message: string | null = initiator.initiate();
  let rounds = 0;
  let maxMessageBytes = message.length / 2;

  while (message !== null) {
    const reply = responder.reconcile(message).output;
    if (reply === null) throw new Error('responder must always reply');
    maxMessageBytes = Math.max(maxMessageBytes, reply.length / 2);
    rounds += 1;
    if (rounds > 100) throw new Error('sync did not converge');
    const step = initiator.reconcile(reply);
    haveIds.push(...step.haveIds);
    needIds.push(...step.needIds);
    message = step.output;
    if (message) maxMessageBytes = Math.max(maxMessageBytes, message.length / 2);
  }

  return { haveIds, needIds, rounds, maxMessageBytes };
}

describe('@auftakt/runtime negentropy reconciler', () => {
  it('encodes varints as big-endian base-128 without 32-bit overflow', () => {
    expect([...encodeNegentropyVarint(0)]).toEqual([0]);
    expect([...encodeNegentropyVarint(127)]).toEqual([0x7f]);
    expect([...encodeNegentropyVarint(128)]).toEqual([0x81, 0x00]);
    expect([...encodeNegentropyVarint(2 ** 32)]).toEqual([0x90, 0x80, 0x80, 0x80, 0x00]);
    expect(() => encodeNegentropyVarint(-1)).toThrow(/non-negative/);
  });

  it('matches the spec fingerprint (sum mod 2^256 || varint(count), sha256[0..16])', () => {
    expect(computeNegentropyFingerprint([])).toBe(specFingerprint([]));
    const maxId = 'f'.repeat(64);
    // Carries wrap modulo 2^256.
    expect(computeNegentropyFingerprint([maxId, maxId, idFromSeed(1)])).toBe(
      specFingerprint([maxId, maxId, idFromSeed(1)])
    );
    const ids = makeItems(300).map((item) => item.id);
    expect(computeNegentropyFingerprint(ids)).toBe(specFingerprint(ids));
  });

  it('starts with the canonical empty id-list frame for an empty set', () => {
    expect(new NegentropyReconciler([]).initiate()).toBe('6100000200');
  });

  it.each([0, 5, 31, 32, 1_000])(
    'produces the same initial message as the nostr-tools port for %i items',
    (count) => {
      const items = makeItems(count);
      const storage = new nip77.NegentropyStorageVector();
      for (const item of items) storage.insert(item.created_at, item.id);
      storage.seal();
      expect(new NegentropyReconciler(items).initiate()).toBe(
        new nip77.Negentropy(storage).initiate()
      );
    }
  );

  it('reconciles thousands of items over multiple rounds', () => {
    const shared = makeItems(4_000);
    const clientOnly = makeItems(150, 10_000);
    const relayOnly = makeItems(700, 20_000);
    const outcome = runSync([...shared, ...clientOnly], [...shared, ...relayOnly]);

    expect(outcome.rounds).toBeGreaterThan(1);
    expect(new Set(outcome.needIds)).toEqual(new Set(relayOnly.map((item) => item.id)));
    expect(new Set(outcome.haveIds)).toEqual(new Set(clientOnly.map((item) => item.id)));
    expect(outcome.needIds).toHaveLength(relayOnly.length);
  });

  it('keeps every produced frame within the frame size limit', () => {
    const relayOnly = makeItems(3_000);
    const outcome = runSync([], relayOnly, 4_096);

    expect(outcome.maxMessageBytes).toBeLessThanOrEqual(4_096);
    expect(outcome.rounds).toBeGreaterThan(1);
    expect(new Set(outcome.needIds)).toEqual(new Set(relayOnly.map((item) => item.id)));
  });

  it('keeps initiator frames within the limit when both sides differ everywhere', () => {
    const all = makeItems(6_000);
    // Scattered differences on both sides make every range mismatch, so the
    // initiator's own split output would exceed the frame without the limit.
    const client = all.filter((_, index) => index % 7 !== 0);
    const relay = all.filter((_, index) => index % 11 !== 0);
    const outcome = runSync(client, relay, 4_096);

    expect(outcome.maxMessageBytes).toBeLessThanOrEqual(4_096);
    expect(new Set(outcome.needIds)).toEqual(
      new Set(all.filter((_, index) => index % 7 === 0 && index % 11 !== 0).map((item) => item.id))
    );
    expect(new Set(outcome.haveIds)).toEqual(
      new Set(all.filter((_, index) => index % 11 === 0 && index % 7 !== 0).map((item) => item.id))
    );
  });

  it('fingerprints the remainder from the last emitted bound when a frame overflows', () => {
    // Reference fix (hoytech/negentropy): after an overflow the trailing
    // fingerprint must cover everything after the last bound written. A peer
    // holding the responder's exact set then sees a match and stops.
    const relayItems = makeItems(4_000);
    const client = relayItems.filter((_, index) => index % 250 !== 7);
    const initiator = new NegentropyReconciler(client, { frameSizeLimit: 4_096 });
    const responder = new NegentropyReconciler(relayItems, { frameSizeLimit: 4_096 });
    const reply = responder.reconcile(initiator.initiate()).output ?? '';
    // The reply overflowed: it ends with an infinity bound + fingerprint range.
    expect(reply.slice(-36, -32)).toBe('0001');

    const mirror = new NegentropyReconciler(relayItems, { frameSizeLimit: 4_096 });
    mirror.initiate();
    expect(mirror.reconcile(reply)).toEqual({ output: null, haveIds: [], needIds: [] });
  });

  it('finishes in one round when both sides already match', () => {
    const items = makeItems(2_000);
    const outcome = runSync(items, items);

    expect(outcome).toMatchObject({ haveIds: [], needIds: [], rounds: 1 });
  });

  it('interoperates with the nostr-tools initiator as a reference client', () => {
    const shared = makeItems(1_500);
    const relayOnly = makeItems(200, 50_000);
    const storage = new nip77.NegentropyStorageVector();
    for (const item of shared) storage.insert(item.created_at, item.id);
    storage.seal();
    const client = new nip77.Negentropy(storage);
    const responder = new NegentropyReconciler([...shared, ...relayOnly]);
    const needIds: string[] = [];

    let message: string | null = client.initiate();
    let rounds = 0;
    while (message !== null && rounds < 50) {
      const reply = responder.reconcile(message).output ?? '';
      message = client.reconcile(reply, undefined, (id) => needIds.push(id));
      rounds += 1;
    }

    expect(message).toBeNull();
    expect(new Set(needIds)).toEqual(new Set(relayOnly.map((item) => item.id)));
  });

  it('ignores duplicate local items instead of failing', () => {
    const items = makeItems(40);
    const reconciler = new NegentropyReconciler([...items, ...items]);
    expect(reconciler.size).toBe(40);
  });

  it('rejects malformed peer messages', () => {
    const initiator = new NegentropyReconciler(makeItems(3));
    initiator.initiate();

    expect(() => initiator.reconcile('62')).toThrow(/unsupported negentropy protocol version/);
    expect(() => initiator.reconcile('61000002')).toThrow(/prematurely/);
    expect(() => initiator.reconcile('6100000205')).toThrow(/prematurely/);
    expect(() => initiator.reconcile('61000007')).toThrow(/unexpected negentropy mode/);
    expect(() => initiator.reconcile('610021')).toThrow(/bound key too long/);
    expect(() => initiator.reconcile('zz')).toThrow(/invalid byte/);
  });

  it('rejects invalid local items and frame limits', () => {
    expect(() => new NegentropyReconciler([{ id: 'abc', created_at: 1 }])).toThrow(/32-byte/);
    expect(() => new NegentropyReconciler([{ id: idFromSeed(1), created_at: -1 }])).toThrow(
      /timestamps/
    );
    expect(() => new NegentropyReconciler([], { frameSizeLimit: 1_000 })).toThrow(/frameSizeLimit/);
  });
});
