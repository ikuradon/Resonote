import type {
  NegentropyEventRef,
  NegentropyTransportResult,
  OrderedEventCursor,
  StoredEvent
} from '@auftakt/core';
import { filterNegentropyEventRefs, finalizeEvent } from '@auftakt/core';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { NegentropyReconciler } from './negentropy-reconciler.js';
import { repairEventsFromRelay } from './relay-repair.js';

const RELAY_URL = 'wss://relay.repair.test';
const secret = (() => {
  const bytes = new Uint8Array(32);
  bytes[31] = 7;
  return bytes;
})();

function signedEvent(index: number): StoredEvent {
  return finalizeEvent(
    { kind: 1, tags: [], content: `missing:${index}`, created_at: 1_700_100_000 + index },
    secret
  ) as StoredEvent;
}

const MISSING_EVENTS = Array.from({ length: 60 }, (_, index) => signedEvent(index));
const PUBKEY = MISSING_EVENTS[0]?.pubkey ?? '';

function syntheticRefs(count: number): NegentropyEventRef[] {
  return Array.from({ length: count }, (_, index) => ({
    id: createHash('sha256').update(`ref-${index}`).digest('hex'),
    pubkey: PUBKEY,
    created_at: 1_700_000_000 + Math.floor(index / 2),
    kind: 1,
    tags: []
  }));
}

interface SyncRequest {
  relayUrl: string;
  filter: Record<string, unknown>;
  initialMessageHex: string;
  timeoutMs?: number;
  onMessage?: (messageHex: string) => string | null;
  maxRounds?: number;
}

function createFixture(options: {
  localRefs: NegentropyEventRef[];
  relayRefs: NegentropyEventRef[];
  relayEvents: StoredEvent[];
  /** Return a transport result to short-circuit a session (e.g. NEG-ERR). */
  intercept?: (request: SyncRequest) => NegentropyTransportResult | null;
  fetchNeverCompletes?: boolean;
  fallbackEvents?: StoredEvent[];
  /** Relay limits per REQ: violating requests are rejected (CLOSED). */
  maxFiltersPerReq?: number;
  maxReqBytes?: number;
  /** Reject the id-fetch REQs whose index (0-based) is listed. */
  rejectIdFetchIndexes?: readonly number[];
  /** Events the relay pushes on every id fetch although nobody asked for them. */
  unaskedEvents?: StoredEvent[];
}) {
  const reqFrames: Array<Array<Record<string, unknown>>> = [];
  let idFetchIndex = 0;
  const syncRequests: SyncRequest[] = [];
  const fetchedFilters: Array<Record<string, unknown>> = [];
  const stored = new Map<string, StoredEvent>();
  const cursors = new Map<string, OrderedEventCursor>();
  // Looked up on every fetch so tests can add events between repairs.
  const findRelayEvent = (id: string) => options.relayEvents.find((event) => event.id === id);

  const session = {
    async requestNegentropySync(request: SyncRequest): Promise<NegentropyTransportResult> {
      syncRequests.push(request);
      const intercepted = options.intercept?.(request);
      if (intercepted) return intercepted;

      const relay = new NegentropyReconciler(
        filterNegentropyEventRefs(options.relayRefs, [request.filter])
      );
      let message: string | null = request.initialMessageHex;
      let rounds = 0;
      while (message !== null) {
        const reply = relay.reconcile(message).output ?? '';
        rounds += 1;
        if (rounds > (request.maxRounds ?? 32)) {
          return { capability: 'failed', reason: 'round-limit', rounds };
        }
        message = request.onMessage ? request.onMessage(reply) : null;
      }
      return { capability: 'supported', rounds };
    },
    use(req: { filters: Array<Record<string, unknown>> }) {
      return {
        subscribe(observer: {
          next?: (packet: { event: unknown }) => void;
          complete?: () => void;
          error?: (error: unknown) => void;
        }) {
          queueMicrotask(() => {
            if (options.fetchNeverCompletes) return;
            // Each use() is one REQ frame on the wire.
            reqFrames.push(req.filters);
            const isIdFetch = req.filters.some((filter) => Array.isArray(filter.ids));
            const index = isIdFetch ? idFetchIndex++ : -1;
            const frameBytes = JSON.stringify(['REQ', 'sub', ...req.filters]).length;
            if (
              (options.maxFiltersPerReq !== undefined &&
                req.filters.length > options.maxFiltersPerReq) ||
              (options.maxReqBytes !== undefined && frameBytes > options.maxReqBytes) ||
              options.rejectIdFetchIndexes?.includes(index)
            ) {
              // Like the real relay session: CLOSED (and its own EOSE timeout)
              // surface as a normal completion with no events, not an error.
              observer.complete?.();
              return;
            }
            for (const filter of req.filters) {
              const ids = Array.isArray(filter.ids) ? (filter.ids as string[]) : null;
              const events = ids
                ? ids.flatMap((id) => {
                    const event = findRelayEvent(id);
                    return event ? [event] : [];
                  })
                : (options.fallbackEvents ?? []);
              for (const event of events) observer.next?.({ event });
              if (ids) {
                for (const event of options.unaskedEvents ?? []) observer.next?.({ event });
              }
            }
            observer.complete?.();
          });
          return { unsubscribe() {} };
        }
      };
    }
  };

  const db = {
    async listNegentropyEventRefs() {
      return [...options.localRefs, ...stored.values()];
    },
    async getSyncCursor(key: string) {
      return cursors.get(key) ?? null;
    },
    async putSyncCursor(record: { key: string; cursor: OrderedEventCursor }) {
      cursors.set(record.key, record.cursor);
    },
    async putWithReconcile(event: StoredEvent) {
      if (stored.has(event.id)) return { stored: false, emissions: [] };
      stored.set(event.id, event);
      return { stored: true, emissions: [] };
    }
  };

  const runtime = {
    async getEventsDB() {
      return db;
    },
    async getRelaySession() {
      return session;
    },
    createBackwardReq() {
      const filters: Array<Record<string, unknown>> = [];
      return {
        filters,
        emit(input: unknown) {
          filters.push(input as Record<string, unknown>);
          fetchedFilters.push(input as Record<string, unknown>);
        },
        over() {}
      };
    }
  };

  return { runtime, syncRequests, fetchedFilters, stored, cursors, reqFrames };
}

function fetchedIds(filters: ReadonlyArray<Record<string, unknown>>): string[] {
  return filters.flatMap((filter) => (Array.isArray(filter.ids) ? (filter.ids as string[]) : []));
}

describe('@auftakt/runtime negentropy repair against a simulated relay', () => {
  it('reconciles thousands of refs over multiple rounds and fetches only missing ids', async () => {
    const shared = syntheticRefs(4_000);
    const fixture = createFixture({
      localRefs: shared,
      relayRefs: [...shared, ...MISSING_EVENTS],
      relayEvents: MISSING_EVENTS
    });

    const result = await repairEventsFromRelay(fixture.runtime, {
      relayUrl: RELAY_URL,
      filters: [{ kinds: [1] }],
      frameSizeLimit: 4_096
    });

    expect(result.strategy).toBe('negentropy');
    expect(result.capability).toBe('supported');
    expect(result.negentropy?.rounds).toBeGreaterThan(1);
    expect(result.negentropy).toMatchObject({ sessions: 1, haveCount: 0, needCount: 60 });
    expect(new Set(result.repairedIds)).toEqual(new Set(MISSING_EVENTS.map((event) => event.id)));
    // 60 ids => two REQ frames: one full chunk of 50 and a remainder of 10.
    expect(
      fixture.reqFrames.map((frame) => frame.map((filter) => (filter.ids as string[]).length))
    ).toEqual([[50], [10]]);
    // Every message the client produced honours the configured frame size.
    expect(fixture.syncRequests[0]?.initialMessageHex.length).toBeLessThanOrEqual(4_096 * 2);
    expect(fixture.cursors.size).toBe(1);
  });

  it('deduplicates need ids reported by several sessions before fetching', async () => {
    const fixture = createFixture({
      localRefs: syntheticRefs(500),
      relayRefs: [...syntheticRefs(500), ...MISSING_EVENTS],
      relayEvents: MISSING_EVENTS
    });

    const result = await repairEventsFromRelay(fixture.runtime, {
      relayUrl: RELAY_URL,
      // Overlapping filters: every missing id is reported twice.
      filters: [{ kinds: [1] }, { kinds: [1], authors: [PUBKEY] }]
    });

    expect(result.negentropy).toMatchObject({ sessions: 2, needCount: 60 });
    const ids = fetchedIds(fixture.fetchedFilters);
    expect(ids).toHaveLength(60);
    expect(new Set(ids).size).toBe(60);
    expect(result.repairedIds).toHaveLength(60);
  });

  /** Refs spread one per day over the last `days` days, newest first. */
  function recentRefs(days: number): NegentropyEventRef[] {
    const now = Math.floor(Date.now() / 1000);
    return Array.from({ length: days }, (_, index) => ({
      id: createHash('sha256').update(`recent-${index}`).digest('hex'),
      pubkey: PUBKEY,
      created_at: now - index * 86_400 - 60,
      kind: 1,
      tags: []
    }));
  }

  /** Unsigned stand-ins that answer id fetches for synthetic refs (quarantined, not stored). */
  function stubsFor(refs: readonly NegentropyEventRef[]): StoredEvent[] {
    return refs.map((ref) => ({ id: ref.id }) as unknown as StoredEvent);
  }

  /** A relay that blocks any window matching more than `max` of its records. */
  function blockOverCount(relayRefs: NegentropyEventRef[], max: number) {
    return (request: SyncRequest): NegentropyTransportResult | null =>
      filterNegentropyEventRefs(relayRefs, [request.filter]).length > max
        ? { capability: 'failed', reason: 'blocked: too many records' }
        : null;
  }

  it('narrows a blocked first sync without since until every window fits', async () => {
    const relayRefs = recentRefs(400);
    const fixture = createFixture({
      localRefs: [],
      relayRefs,
      relayEvents: stubsFor(relayRefs),
      intercept: blockOverCount(relayRefs, 200)
    });

    const result = await repairEventsFromRelay(fixture.runtime, {
      relayUrl: RELAY_URL,
      filters: [{ kinds: [1] }]
    });

    expect(result.strategy).toBe('negentropy');
    expect(result.negentropy?.needCount).toBe(400);
    expect(result.negentropy?.sessions).toBeLessThanOrEqual(13);
    // The first narrowed window keeps the open lower bound: nothing is lost.
    const [, lower, upper] = fixture.syncRequests.map((request) => request.filter);
    expect(lower?.since).toBeUndefined();
    expect(typeof lower?.until).toBe('number');
    expect(upper).toMatchObject({ since: (lower?.until as number) + 1 });
    expect(upper?.until).toBeUndefined();
  });

  it('splits at the median of local items when there are enough of them', async () => {
    const relayRefs = recentRefs(400);
    const fixture = createFixture({
      localRefs: relayRefs.slice(0, 300),
      relayRefs,
      relayEvents: stubsFor(relayRefs),
      intercept: blockOverCount(relayRefs, 260)
    });

    const result = await repairEventsFromRelay(fixture.runtime, {
      relayUrl: RELAY_URL,
      filters: [{ kinds: [1] }]
    });

    expect(result.strategy).toBe('negentropy');
    expect(result.negentropy).toMatchObject({ sessions: 3, needCount: 100 });
    const sorted = relayRefs
      .slice(0, 300)
      .map((ref) => ref.created_at)
      .sort((left, right) => left - right);
    expect(fixture.syncRequests[1]?.filter.until).toBe(sorted[150]);
  });

  it('does not split windows of filters with a limit', async () => {
    const fixture = createFixture({
      localRefs: [],
      relayRefs: MISSING_EVENTS,
      relayEvents: MISSING_EVENTS,
      fallbackEvents: [],
      intercept: () => ({ capability: 'failed', reason: 'blocked: too many records' })
    });

    const result = await repairEventsFromRelay(fixture.runtime, {
      relayUrl: RELAY_URL,
      filters: [{ kinds: [1], limit: 10 }]
    });

    expect(result).toMatchObject({ strategy: 'fallback', reason: 'blocked: too many records' });
    expect(fixture.syncRequests).toHaveLength(1);
  });

  it('applies the default retry session budget', async () => {
    // Spread evenly since 2021 with a cap of 7: only depth-6 windows (~6 refs)
    // fit, so without a budget repair would open a full tree of 127 sessions.
    const start = 1_609_459_200;
    const step = Math.floor((Math.floor(Date.now() / 1000) - start) / 400);
    const relayRefs = recentRefs(400).map((ref, index) => ({
      ...ref,
      created_at: start + index * step
    }));
    const fixture = createFixture({
      localRefs: [],
      relayRefs,
      relayEvents: [],
      fallbackEvents: [],
      intercept: blockOverCount(relayRefs, 7)
    });

    const result = await repairEventsFromRelay(fixture.runtime, {
      relayUrl: RELAY_URL,
      filters: [{ kinds: [1] }]
    });

    expect(result).toMatchObject({ strategy: 'fallback', capability: 'failed' });
    // One initial session plus at most 12 narrowed retries.
    expect(fixture.syncRequests.length).toBeLessThanOrEqual(13);
  });

  it('stops narrowing at the retry session budget', async () => {
    const relayRefs = recentRefs(400);
    const fixture = createFixture({
      localRefs: [],
      relayRefs,
      relayEvents: [],
      fallbackEvents: [],
      intercept: blockOverCount(relayRefs, 1)
    });

    const result = await repairEventsFromRelay(fixture.runtime, {
      relayUrl: RELAY_URL,
      filters: [{ kinds: [1] }],
      maxBlockedRetrySessions: 4
    });

    expect(result).toMatchObject({ strategy: 'fallback', capability: 'failed' });
    expect(fixture.syncRequests.length).toBeLessThanOrEqual(5);
  });

  it('falls back to REQ after the narrowing bound without caching the relay as unsupported', async () => {
    const fixture = createFixture({
      localRefs: [],
      relayRefs: MISSING_EVENTS,
      relayEvents: MISSING_EVENTS,
      fallbackEvents: MISSING_EVENTS.slice(0, 3),
      intercept: () => ({ capability: 'failed', reason: 'blocked: too many records' })
    });

    const first = await repairEventsFromRelay(fixture.runtime, {
      relayUrl: RELAY_URL,
      filters: [{ kinds: [1] }],
      maxBlockedSplitDepth: 1
    });

    expect(first).toMatchObject({
      strategy: 'fallback',
      capability: 'failed',
      reason: 'blocked: too many records'
    });
    // Initial window, then the first narrowed half fails and stops the retry.
    expect(fixture.syncRequests).toHaveLength(2);
    expect(first.repairedIds).toHaveLength(3);

    await repairEventsFromRelay(fixture.runtime, {
      relayUrl: RELAY_URL,
      filters: [{ kinds: [1] }],
      maxBlockedSplitDepth: 0
    });
    expect(fixture.syncRequests).toHaveLength(3);
  });

  it('caches unsupported only for notices that reject negentropy', async () => {
    let notice = 'notice: rate limited';
    let capability: NegentropyTransportResult['capability'] = 'failed';
    const fixture = createFixture({
      localRefs: [],
      relayRefs: [],
      relayEvents: [],
      intercept: () => ({ capability, reason: notice })
    });

    const transient = await repairEventsFromRelay(fixture.runtime, {
      relayUrl: RELAY_URL,
      filters: [{ kinds: [1] }]
    });
    expect(transient).toMatchObject({ strategy: 'fallback', capability: 'failed' });

    notice = 'notice: ERROR: bad msg: unknown cmd';
    capability = 'unsupported';
    await repairEventsFromRelay(fixture.runtime, {
      relayUrl: RELAY_URL,
      filters: [{ kinds: [1] }]
    });
    const cached = await repairEventsFromRelay(fixture.runtime, {
      relayUrl: RELAY_URL,
      filters: [{ kinds: [1] }]
    });

    expect(fixture.syncRequests).toHaveLength(2);
    expect(cached).toMatchObject({
      strategy: 'fallback',
      capability: 'unsupported',
      reason: 'cached-unsupported'
    });
  });

  it('falls back when the round cap is hit', async () => {
    const fixture = createFixture({
      localRefs: [],
      relayRefs: syntheticRefs(3_000),
      relayEvents: []
    });

    const result = await repairEventsFromRelay(fixture.runtime, {
      relayUrl: RELAY_URL,
      filters: [{ kinds: [1] }],
      frameSizeLimit: 4_096,
      maxRounds: 1
    });

    expect(result).toMatchObject({
      strategy: 'fallback',
      capability: 'failed',
      reason: 'round-limit'
    });
  });

  it('falls back to REQ when the id fetch does not complete', async () => {
    const fixture = createFixture({
      localRefs: [],
      relayRefs: MISSING_EVENTS,
      relayEvents: MISSING_EVENTS,
      fetchNeverCompletes: true
    });

    const result = await repairEventsFromRelay(fixture.runtime, {
      relayUrl: RELAY_URL,
      filters: [{ kinds: [1] }],
      timeoutMs: 20
    });

    expect(result).toMatchObject({
      strategy: 'fallback',
      capability: 'failed',
      reason: 'need-fetch-incomplete'
    });
    expect(fixture.cursors.size).toBe(0);
  });

  it('surfaces a rejected id-fetch REQ as failure and replays with REQ', async () => {
    const fixture = createFixture({
      localRefs: [],
      relayRefs: MISSING_EVENTS,
      relayEvents: MISSING_EVENTS,
      fallbackEvents: MISSING_EVENTS,
      rejectIdFetchIndexes: [1]
    });

    const result = await repairEventsFromRelay(fixture.runtime, {
      relayUrl: RELAY_URL,
      filters: [{ kinds: [1] }]
    });

    expect(result).toMatchObject({
      strategy: 'fallback',
      capability: 'failed',
      reason: 'need-fetch-incomplete'
    });
    // The first chunk's events are kept and the fallback fills the rest.
    expect(new Set(result.repairedIds)).toEqual(new Set(MISSING_EVENTS.map((event) => event.id)));
  });

  it('stops id-fetch waves after the first rejected wave', async () => {
    const many = Array.from({ length: 500 }, (_, index) => ({
      ...syntheticRefs(1)[0],
      id: createHash('sha256').update(`wave-${index}`).digest('hex')
    })) as NegentropyEventRef[];
    const fixture = createFixture({
      localRefs: [],
      relayRefs: many,
      relayEvents: [],
      fallbackEvents: [],
      rejectIdFetchIndexes: [0]
    });

    const result = await repairEventsFromRelay(fixture.runtime, {
      relayUrl: RELAY_URL,
      filters: [{ kinds: [1] }]
    });

    expect(result).toMatchObject({ strategy: 'fallback', reason: 'need-fetch-incomplete' });
    // 10 chunks would be 3 waves; only the first wave of 4 is sent.
    const idFrames = fixture.reqFrames.filter((frame) =>
      frame.some((filter) => Array.isArray(filter.ids))
    );
    expect(idFrames).toHaveLength(4);
  });

  it('sends need ids as bounded REQ frames a strict relay accepts', async () => {
    const many = Array.from({ length: 1_000 }, (_, index) => ({
      ...syntheticRefs(1)[0],
      id: createHash('sha256').update(`many-${index}`).digest('hex')
    })) as NegentropyEventRef[];
    const fixture = createFixture({
      localRefs: [],
      relayRefs: [...many, ...MISSING_EVENTS],
      // Unsigned stubs answer the synthetic ids (they are quarantined, not stored).
      relayEvents: [
        ...MISSING_EVENTS,
        ...many.map((ref) => ({ id: ref.id }) as unknown as StoredEvent)
      ],
      maxFiltersPerReq: 1,
      maxReqBytes: 4_000
    });

    const result = await repairEventsFromRelay(fixture.runtime, {
      relayUrl: RELAY_URL,
      filters: [{ kinds: [1] }]
    });

    expect(result.strategy).toBe('negentropy');
    expect(result.negentropy?.needCount).toBe(1_060);
    const idFrames = fixture.reqFrames.filter((frame) =>
      frame.some((filter) => Array.isArray(filter.ids))
    );
    expect(idFrames).toHaveLength(22);
    for (const frame of idFrames) {
      expect(frame).toHaveLength(1);
      expect(JSON.stringify(['REQ', 'sub', ...frame]).length).toBeLessThanOrEqual(4_000);
    }
    expect(new Set(result.repairedIds)).toEqual(new Set(MISSING_EVENTS.map((event) => event.id)));
  });

  it('falls back without advancing the cursor when a needed id never arrives', async () => {
    const fixture = createFixture({
      localRefs: [],
      relayRefs: MISSING_EVENTS,
      // The relay advertises all ids but serves one fewer event.
      relayEvents: MISSING_EVENTS.slice(1),
      fallbackEvents: []
    });

    const result = await repairEventsFromRelay(fixture.runtime, {
      relayUrl: RELAY_URL,
      filters: [{ kinds: [1] }]
    });

    expect(result).toMatchObject({ strategy: 'fallback', reason: 'need-fetch-incomplete' });
    expect(result.repairedIds).toHaveLength(59);
    expect(fixture.cursors.size).toBe(0);
  });

  it('ignores events the relay pushes for ids nobody asked for', async () => {
    const unasked = signedEvent(9_999);
    const fixture = createFixture({
      localRefs: [],
      relayRefs: MISSING_EVENTS,
      relayEvents: MISSING_EVENTS,
      unaskedEvents: [unasked]
    });

    const result = await repairEventsFromRelay(fixture.runtime, {
      relayUrl: RELAY_URL,
      filters: [{ kinds: [1] }]
    });

    expect(result.strategy).toBe('negentropy');
    expect(result.repairedIds).toHaveLength(60);
    expect(fixture.stored.has(unasked.id)).toBe(false);
  });

  it('stores a same-second event below the cursor id that negentropy proved missing', async () => {
    const newest = MISSING_EVENTS[MISSING_EVENTS.length - 1] as StoredEvent;
    // A later-arriving event in the cursor's second whose id sorts before the cursor id.
    let sameSecond: StoredEvent | null = null;
    for (let attempt = 0; sameSecond === null; attempt += 1) {
      const candidate = finalizeEvent(
        { kind: 1, tags: [], content: `late:${attempt}`, created_at: newest.created_at },
        secret
      ) as StoredEvent;
      if (candidate.id < newest.id) sameSecond = candidate;
    }
    const relayEvents = [...MISSING_EVENTS];
    const fixture = createFixture({ localRefs: [], relayRefs: relayEvents, relayEvents });

    await repairEventsFromRelay(fixture.runtime, {
      relayUrl: RELAY_URL,
      filters: [{ kinds: [1] }]
    });
    expect(fixture.cursors.size).toBe(1);

    relayEvents.push(sameSecond);
    const second = await repairEventsFromRelay(fixture.runtime, {
      relayUrl: RELAY_URL,
      filters: [{ kinds: [1] }]
    });

    expect(second.strategy).toBe('negentropy');
    expect(second.repairedIds).toEqual([sameSecond.id]);
  });

  it('falls back to REQ when the relay reports more need ids than the cap', async () => {
    const fixture = createFixture({
      localRefs: [],
      relayRefs: MISSING_EVENTS,
      relayEvents: MISSING_EVENTS,
      fallbackEvents: []
    });

    const result = await repairEventsFromRelay(fixture.runtime, {
      relayUrl: RELAY_URL,
      filters: [{ kinds: [1] }],
      maxNeedIds: 10
    });

    expect(result).toMatchObject({
      strategy: 'fallback',
      capability: 'failed',
      reason: 'negentropy need id limit exceeded'
    });
    expect(fetchedIds(fixture.fetchedFilters)).toEqual([]);
  });
});
