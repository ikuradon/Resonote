import type {
  NegentropyEventRef,
  NegentropyTransportResult,
  OrderedEventCursor,
  ReconcileEmission,
  RelayEventValidationFailureReason,
  RequestKey,
  StoredEvent
} from '@auftakt/core';
import {
  createNegentropyRepairRequestKey,
  filterNegentropyEventRefs,
  reconcileNegentropyRepairSubjects,
  reconcileReplayRepairSubjects,
  toOrderedEventCursor,
  validateRelayEvent
} from '@auftakt/core';

import { NegentropyReconciler } from './negentropy-reconciler.js';
import { REPAIR_REQUEST_COALESCING_SCOPE } from './request-planning.js';

type RuntimeFilter = Record<string, unknown>;

export interface RelayRepairOptions {
  readonly relayUrl: string;
  readonly filters: readonly RuntimeFilter[];
  /** Timeout for REQ fetches and for each negentropy round. */
  readonly timeoutMs?: number;
  /** Byte cap for every negentropy message this client sends. */
  readonly frameSizeLimit?: number;
  /** Cap on relay messages per negentropy session. */
  readonly maxRounds?: number;
  /** How many times a `blocked:` window may be halved before falling back to REQ. */
  readonly maxBlockedSplitDepth?: number;
  /** Total extra sessions narrowed retries may open in one repair. */
  readonly maxBlockedRetrySessions?: number;
  /** Cap on distinct need ids per repair; beyond it REQ replay is cheaper and bounded. */
  readonly maxNeedIds?: number;
}

export interface NegentropyRepairStats {
  /** Negentropy sessions opened, including narrowed retries. */
  readonly sessions: number;
  /** Relay messages processed across all sessions. */
  readonly rounds: number;
  /** Local ids the relay does not have. Repair is download-only, so they are only counted. */
  readonly haveCount: number;
  /** Distinct relay ids missing locally, fetched by id. */
  readonly needCount: number;
}

export interface RelayRepairResult {
  readonly strategy: 'negentropy' | 'fallback';
  readonly capability: NegentropyTransportResult['capability'];
  /** Why negentropy was not used, when it failed or was unsupported. */
  readonly reason?: string;
  readonly negentropy?: NegentropyRepairStats;
  readonly repairedIds: readonly string[];
  readonly repairEmissions: readonly ReconcileEmission[];
  readonly materializationEmissions: readonly ReconcileEmission[];
}

export interface QuarantineRecord {
  readonly relayUrl: string;
  readonly eventId: string | null;
  readonly reason: RelayEventValidationFailureReason;
  readonly rawEvent: unknown;
}

export interface RelayRepairStore {
  listNegentropyEventRefs(): Promise<NegentropyEventRef[]>;
  getSyncCursor?(key: string): Promise<OrderedEventCursor | null>;
  putSyncCursor?(record: {
    readonly key: string;
    readonly relay: string;
    readonly requestKey: RequestKey;
    readonly cursor: OrderedEventCursor;
    readonly updatedAt: number;
  }): Promise<void>;
  putWithReconcile(event: StoredEvent): Promise<{
    stored: boolean;
    emissions: ReconcileEmission[];
  }>;
  putQuarantine?(record: QuarantineRecord): Promise<void>;
}

export interface RelayRepairRuntime {
  getEventsDB(): Promise<RelayRepairStore>;
  getRelaySession(): Promise<unknown>;
  createBackwardReq(options?: { requestKey?: RequestKey; coalescingScope?: string }): unknown;
}

interface NegentropySessionRuntime {
  requestNegentropySync?(options: {
    relayUrl: string;
    filter: Record<string, unknown>;
    initialMessageHex: string;
    timeoutMs?: number;
    onMessage?: (messageHex: string) => string | null;
    maxRounds?: number;
  }): Promise<NegentropyTransportResult>;
  use(
    req: { emit(input: unknown): void; over(): void },
    options: { on: { relays: readonly string[]; defaultReadRelays: boolean } }
  ): {
    subscribe(observer: {
      next?: (packet: { event: unknown }) => void;
      complete?: () => void;
      error?: (error: unknown) => void;
    }): { unsubscribe(): void };
  };
}

interface RepairSyncCursorState {
  readonly key: string;
  readonly relay: string;
  readonly requestKey: RequestKey;
}

const unsupportedNegentropyRelaysByRuntime = new WeakMap<object, Set<string>>();

function getUnsupportedNegentropyRelayCache(runtime: object): Set<string> {
  const existing = unsupportedNegentropyRelaysByRuntime.get(runtime);
  if (existing) return existing;

  const relays = new Set<string>();
  unsupportedNegentropyRelaysByRuntime.set(runtime, relays);
  return relays;
}

function cacheUnsupportedNegentropyRelay(runtime: object, relayUrl: string): void {
  getUnsupportedNegentropyRelayCache(runtime).add(relayUrl);
}

function isNegentropyRelayUnsupported(runtime: object, relayUrl: string): boolean {
  return getUnsupportedNegentropyRelayCache(runtime).has(relayUrl);
}

/**
 * Ids per REQ filter when fetching negentropy `need` ids: ~3.3 KB of JSON per
 * filter, well below relay frame caps and per-filter id limits.
 */
const NEGENTROPY_FETCH_CHUNK_SIZE = 50;
/**
 * Halving from the Nostr epoch reaches ~month-sized windows at depth 6; the
 * session budget below keeps dense windows from fanning out to 2^depth.
 */
const DEFAULT_MAX_BLOCKED_SPLIT_DEPTH = 6;
const DEFAULT_MAX_BLOCKED_RETRY_SESSIONS = 12;
const DEFAULT_MAX_NEED_IDS = 10_000;

function chunkIds(ids: readonly string[], size = NEGENTROPY_FETCH_CHUNK_SIZE): RuntimeFilter[] {
  const chunks: RuntimeFilter[] = [];
  for (let index = 0; index < ids.length; index += size) {
    chunks.push({ ids: ids.slice(index, index + size) });
  }
  return chunks;
}

function createRepairSyncCursorState(input: {
  readonly relayUrl: string;
  readonly filters: readonly RuntimeFilter[];
  readonly scope: string;
}): RepairSyncCursorState {
  const requestKey = createNegentropyRepairRequestKey({
    filters: input.filters,
    relayUrl: input.relayUrl,
    scope: input.scope
  });

  return {
    key: `relay:${input.relayUrl}\nrequest:${requestKey}`,
    relay: input.relayUrl,
    requestKey
  };
}

async function loadRepairSyncCursor(
  eventsDB: RelayRepairStore,
  state: RepairSyncCursorState
): Promise<OrderedEventCursor | null> {
  if (typeof eventsDB.getSyncCursor !== 'function') return null;
  try {
    return await eventsDB.getSyncCursor(state.key);
  } catch {
    return null;
  }
}

function withRepairSyncCursorFilters(
  filters: readonly RuntimeFilter[],
  cursor: OrderedEventCursor | null
): RuntimeFilter[] {
  if (!cursor) return [...filters];

  return filters.map((filter) => {
    const since =
      typeof filter.since === 'number'
        ? Math.max(filter.since, cursor.created_at)
        : cursor.created_at;
    return { ...filter, since };
  });
}

function compareOrderedEventToCursor(
  event: Pick<StoredEvent, 'created_at' | 'id'>,
  cursor: OrderedEventCursor
): number {
  if (event.created_at !== cursor.created_at) return event.created_at - cursor.created_at;
  return event.id.localeCompare(cursor.id);
}

function isAfterRepairSyncCursor(
  event: Pick<StoredEvent, 'created_at' | 'id'>,
  cursor: OrderedEventCursor | null
): boolean {
  return !cursor || compareOrderedEventToCursor(event, cursor) > 0;
}

function newestRepairSyncCursor(
  events: readonly Pick<StoredEvent, 'created_at' | 'id'>[]
): OrderedEventCursor | null {
  const newest = [...events].sort((left, right) => {
    if (right.created_at !== left.created_at) return right.created_at - left.created_at;
    return right.id.localeCompare(left.id);
  })[0];
  return newest ? toOrderedEventCursor(newest) : null;
}

async function advanceRepairSyncCursor(
  eventsDB: RelayRepairStore,
  state: RepairSyncCursorState,
  events: readonly Pick<StoredEvent, 'created_at' | 'id'>[]
): Promise<void> {
  if (typeof eventsDB.putSyncCursor !== 'function') return;
  const cursor = newestRepairSyncCursor(events);
  if (!cursor) return;

  try {
    await eventsDB.putSyncCursor({
      key: state.key,
      relay: state.relay,
      requestKey: state.requestKey,
      cursor,
      updatedAt: Math.floor(Date.now() / 1000)
    });
  } catch {
    return;
  }
}

function getRawRelayEventId(event: unknown): string | null {
  if (typeof event !== 'object' || event === null) return null;
  const id = (event as { id?: unknown }).id;
  return typeof id === 'string' ? id : null;
}

async function quarantineRelayEvent(
  runtime: RelayRepairRuntime,
  record: QuarantineRecord
): Promise<void> {
  try {
    const db = await runtime.getEventsDB();
    await db.putQuarantine?.(record);
  } catch {
    // Invalid relay input remains blocked even if diagnostics cannot be persisted.
  }
}

async function fetchRelayCandidateEventsFromRelay(
  runtime: RelayRepairRuntime,
  filters: readonly RuntimeFilter[],
  relayUrl: string,
  timeoutMs: number | undefined,
  scope: string
): Promise<unknown[]> {
  return (await fetchRelayCandidatesWithCompletion(runtime, filters, relayUrl, timeoutMs, scope))
    .candidates;
}

async function fetchRelayCandidatesWithCompletion(
  runtime: RelayRepairRuntime,
  filters: readonly RuntimeFilter[],
  relayUrl: string,
  timeoutMs: number | undefined,
  scope: string
): Promise<{ candidates: unknown[]; completed: boolean }> {
  if (filters.length === 0) return { candidates: [], completed: true };

  const relaySession = (await runtime.getRelaySession()) as NegentropySessionRuntime;
  const req = runtime.createBackwardReq({
    requestKey: createNegentropyRepairRequestKey({ filters, relayUrl, scope }),
    coalescingScope: REPAIR_REQUEST_COALESCING_SCOPE
  }) as {
    emit(input: unknown): void;
    over(): void;
  };

  const candidates: unknown[] = [];

  return new Promise<{ candidates: unknown[]; completed: boolean }>((resolve) => {
    let settled = false;
    const timeout = setTimeout(() => finish(false), timeoutMs ?? 10_000);

    const sub = relaySession
      .use(req, {
        on: {
          relays: [relayUrl],
          defaultReadRelays: false
        }
      })
      .subscribe({
        next: (packet) => {
          candidates.push(packet.event);
        },
        complete: () => finish(true),
        error: () => finish(false)
      });

    for (const filter of filters) req.emit(filter);
    req.over();

    function finish(completed: boolean) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      sub.unsubscribe();
      resolve({ candidates, completed });
    }
  });
}

/** Concurrent id-fetch REQs per relay; well below common max_subscriptions limits. */
const NEED_ID_FETCH_CONCURRENCY = 4;

/**
 * Fetch need ids as independent REQs of one bounded filter each, so no single
 * frame exceeds relay message-size or filter-count limits. Only events whose
 * id was asked for are kept, so a relay cannot inject unrelated events.
 */
async function fetchNeedIdsFromRelay(
  runtime: RelayRepairRuntime,
  ids: readonly string[],
  relayUrl: string,
  timeoutMs: number | undefined
): Promise<{ candidates: unknown[]; completed: boolean }> {
  const wanted = new Set(ids);
  const chunks = chunkIds(ids);
  const candidates: unknown[] = [];
  let completed = true;

  for (let index = 0; index < chunks.length; index += NEED_ID_FETCH_CONCURRENCY) {
    const batch = chunks.slice(index, index + NEED_ID_FETCH_CONCURRENCY);
    const results = await Promise.all(
      batch.map((chunk) =>
        fetchRelayCandidatesWithCompletion(
          runtime,
          [chunk],
          relayUrl,
          timeoutMs,
          'timeline:repair:negentropy:fetch'
        )
      )
    );
    const received = new Set<string>();
    for (const result of results) {
      if (!result.completed) completed = false;
      for (const candidate of result.candidates) {
        const id = getRawRelayEventId(candidate);
        if (id === null || !wanted.has(id)) continue;
        received.add(id);
        candidates.push(candidate);
      }
    }
    // The relay session reports CLOSED and its own EOSE timeout as a normal
    // completion, so completion alone cannot detect a rejected or stalled
    // REQ: judge each wave by whether every requested id actually arrived.
    const waveIds = batch.flatMap((chunk) => (chunk.ids as string[] | undefined) ?? []);
    if (waveIds.some((id) => !received.has(id))) completed = false;
    // Stop after the first incomplete wave: the caller falls back to REQ, so a
    // relay that rejects, stalls or withholds ids costs one wave, not one per wave.
    if (!completed) break;
  }

  return { candidates, completed };
}

async function materializeRepairCandidates(
  runtime: RelayRepairRuntime,
  relayUrl: string,
  candidates: readonly unknown[],
  cursor: OrderedEventCursor | null
): Promise<{
  repairedIds: string[];
  repairedEvents: StoredEvent[];
  materializationEmissions: ReconcileEmission[];
  /** Ids of every candidate that passed validation, stored or not. */
  validIds: Set<string>;
}> {
  const validIds = new Set<string>();
  const repairedIds: string[] = [];
  const repairedEvents: StoredEvent[] = [];
  const materializationEmissions: ReconcileEmission[] = [];

  for (const candidate of candidates) {
    const validation = await validateRelayEvent(candidate);
    if (!validation.ok) {
      await quarantineRelayEvent(runtime, {
        relayUrl,
        eventId: getRawRelayEventId(candidate),
        reason: validation.reason,
        rawEvent: candidate
      });
      continue;
    }

    validIds.add(validation.event.id);
    if (!isAfterRepairSyncCursor(validation.event, cursor)) continue;
    const eventsDB = await runtime.getEventsDB();
    const materialized = await eventsDB.putWithReconcile(validation.event);
    materializationEmissions.push(...materialized.emissions);
    if (!materialized.stored) continue;

    repairedIds.push(validation.event.id);
    repairedEvents.push(validation.event);
  }

  return {
    repairedIds,
    repairedEvents,
    materializationEmissions,
    validIds
  };
}

async function fallbackRepairEventsFromRelay(
  runtime: RelayRepairRuntime,
  options: RelayRepairOptions,
  capability: NegentropyTransportResult['capability'],
  reason?: string
): Promise<RelayRepairResult> {
  const eventsDB = await runtime.getEventsDB();
  const cursorState = createRepairSyncCursorState({
    relayUrl: options.relayUrl,
    filters: options.filters,
    scope: 'timeline:repair:fallback'
  });
  const cursor = await loadRepairSyncCursor(eventsDB, cursorState);
  const filters = withRepairSyncCursorFilters(options.filters, cursor);
  const fallbackCandidates = await fetchRelayCandidateEventsFromRelay(
    runtime,
    filters,
    options.relayUrl,
    options.timeoutMs,
    'timeline:repair:fallback'
  );
  const materialized = await materializeRepairCandidates(
    runtime,
    options.relayUrl,
    fallbackCandidates,
    cursor
  );
  await advanceRepairSyncCursor(eventsDB, cursorState, materialized.repairedEvents);

  return {
    strategy: 'fallback',
    capability,
    ...(reason ? { reason } : {}),
    repairedIds: materialized.repairedIds,
    materializationEmissions: materialized.materializationEmissions,
    repairEmissions: reconcileReplayRepairSubjects(materialized.repairedIds, 'repaired-replay')
  };
}

interface NegentropyWindowFailure {
  readonly ok: false;
  readonly capability: NegentropyTransportResult['capability'];
  readonly reason: string;
}

interface NegentropyWindowSuccess {
  readonly ok: true;
}

interface NegentropyRepairAccumulator {
  readonly needIds: Set<string>;
  sessions: number;
  blockedRetrySessions: number;
  rounds: number;
  haveCount: number;
}

function isBlockedNegentropyReason(reason: string | undefined): boolean {
  return typeof reason === 'string' && reason.trim().toLowerCase().startsWith('blocked:');
}

/** No Nostr event predates the protocol (Nov 2020); use it as the effective floor. */
const NOSTR_EPOCH_SECONDS = 1_604_188_800;
/** Local items needed before their median is trusted as a split point. */
const MIN_LOCAL_ITEMS_FOR_MEDIAN_SPLIT = 16;

/**
 * Split a blocked filter's time window in two for a narrowed retry.
 * The split point is the median created_at of local items in the window when
 * there are enough of them (the relay's distribution is usually similar),
 * otherwise the midpoint of [max(since, Nostr epoch), until ?? now]. The lower
 * half keeps the original `since` (possibly absent) and the upper half keeps
 * the original `until` (possibly open), so no event falls outside both.
 */
function splitFilterWindow(
  filter: RuntimeFilter,
  localRefs: readonly NegentropyEventRef[]
): [RuntimeFilter, RuntimeFilter] | null {
  if (typeof filter.limit === 'number') return null;
  const lower = Math.max(
    typeof filter.since === 'number' ? filter.since : NOSTR_EPOCH_SECONDS,
    NOSTR_EPOCH_SECONDS
  );
  const upper = typeof filter.until === 'number' ? filter.until : Math.floor(Date.now() / 1000);
  if (upper <= lower) return null;

  let middle = Math.floor((lower + upper) / 2);
  const localTimes = filterNegentropyEventRefs(localRefs, [filter]).map((ref) => ref.created_at);
  if (localTimes.length >= MIN_LOCAL_ITEMS_FOR_MEDIAN_SPLIT) {
    const median = localTimes[Math.floor(localTimes.length / 2)] ?? middle;
    if (median > lower && median < upper) middle = median;
  }

  return [
    { ...filter, until: middle },
    { ...filter, since: middle + 1 }
  ];
}

async function reconcileNegentropyWindow(
  session: Required<Pick<NegentropySessionRuntime, 'requestNegentropySync'>>,
  options: RelayRepairOptions,
  localRefs: readonly NegentropyEventRef[],
  filter: RuntimeFilter,
  depth: number,
  accumulator: NegentropyRepairAccumulator
): Promise<NegentropyWindowSuccess | NegentropyWindowFailure> {
  const selectedLocal = filterNegentropyEventRefs(localRefs, [filter]);
  const sessionNeedIds = new Set<string>();
  let sessionHaveCount = 0;
  let initialMessageHex: string;
  let reconciler: NegentropyReconciler;
  try {
    reconciler = new NegentropyReconciler(selectedLocal, {
      frameSizeLimit: options.frameSizeLimit
    });
    initialMessageHex = reconciler.initiate();
  } catch (error) {
    return {
      ok: false,
      capability: 'failed',
      reason: `reconcile-error: ${error instanceof Error ? error.message : String(error)}`
    };
  }

  const maxNeedIds = options.maxNeedIds ?? DEFAULT_MAX_NEED_IDS;
  const applyMessage = (messageHex: string): string | null => {
    const step = reconciler.reconcile(messageHex);
    sessionHaveCount += step.haveIds.length;
    for (const id of step.needIds) {
      if (accumulator.needIds.has(id)) continue;
      sessionNeedIds.add(id);
    }
    if (accumulator.needIds.size + sessionNeedIds.size > maxNeedIds) {
      throw new Error('negentropy need id limit exceeded');
    }
    return step.output;
  };

  accumulator.sessions += 1;
  let transportResult: NegentropyTransportResult;
  try {
    transportResult = await session.requestNegentropySync({
      relayUrl: options.relayUrl,
      filter,
      initialMessageHex,
      timeoutMs: options.timeoutMs,
      maxRounds: options.maxRounds,
      onMessage: applyMessage
    });
  } catch (error) {
    return {
      ok: false,
      capability: 'failed',
      reason: error instanceof Error ? error.message : 'negentropy-error'
    };
  }

  if (transportResult.capability !== 'supported') {
    const reason = transportResult.reason ?? transportResult.capability;
    const narrowed = isBlockedNegentropyReason(reason)
      ? splitFilterWindow(filter, localRefs)
      : null;
    const maxDepth = options.maxBlockedSplitDepth ?? DEFAULT_MAX_BLOCKED_SPLIT_DEPTH;
    const maxRetrySessions = options.maxBlockedRetrySessions ?? DEFAULT_MAX_BLOCKED_RETRY_SESSIONS;
    if (
      narrowed &&
      depth < maxDepth &&
      accumulator.blockedRetrySessions + narrowed.length <= maxRetrySessions
    ) {
      accumulator.blockedRetrySessions += narrowed.length;
      for (const half of narrowed) {
        const outcome = await reconcileNegentropyWindow(
          session,
          options,
          localRefs,
          half,
          depth + 1,
          accumulator
        );
        if (!outcome.ok) return outcome;
      }
      return { ok: true };
    }
    return { ok: false, capability: transportResult.capability, reason };
  }

  if (transportResult.rounds === undefined) {
    // Transport without a multi-round driver: it handed back the first relay
    // message only. Accept it when that message completes reconciliation.
    if (!transportResult.messageHex) {
      return { ok: false, capability: 'failed', reason: 'missing-negentropy-message' };
    }
    try {
      if (applyMessage(transportResult.messageHex) !== null) {
        return { ok: false, capability: 'failed', reason: 'negentropy-incomplete' };
      }
    } catch (error) {
      return {
        ok: false,
        capability: 'failed',
        reason: `reconcile-error: ${error instanceof Error ? error.message : String(error)}`
      };
    }
    accumulator.rounds += 1;
  } else {
    accumulator.rounds += transportResult.rounds;
  }

  accumulator.haveCount += sessionHaveCount;
  for (const id of sessionNeedIds) accumulator.needIds.add(id);
  return { ok: true };
}

export async function repairEventsFromRelay(
  runtime: RelayRepairRuntime,
  options: RelayRepairOptions
): Promise<RelayRepairResult> {
  const eventsDB = await runtime.getEventsDB();

  if (isNegentropyRelayUnsupported(runtime, options.relayUrl)) {
    return fallbackRepairEventsFromRelay(runtime, options, 'unsupported', 'cached-unsupported');
  }

  const session = (await runtime.getRelaySession()) as Partial<NegentropySessionRuntime>;
  const requestNegentropySync = session.requestNegentropySync?.bind(session);

  if (typeof requestNegentropySync !== 'function') {
    cacheUnsupportedNegentropyRelay(runtime, options.relayUrl);
    return fallbackRepairEventsFromRelay(runtime, options, 'unsupported', 'missing-negentropy');
  }

  const cursorState = createRepairSyncCursorState({
    relayUrl: options.relayUrl,
    filters: options.filters,
    scope: 'timeline:repair:negentropy'
  });
  const cursor = await loadRepairSyncCursor(eventsDB, cursorState);
  const filters = withRepairSyncCursorFilters(options.filters, cursor);
  const localRefs = await eventsDB.listNegentropyEventRefs();
  const accumulator: NegentropyRepairAccumulator = {
    needIds: new Set<string>(),
    sessions: 0,
    blockedRetrySessions: 0,
    rounds: 0,
    haveCount: 0
  };

  for (const filter of filters) {
    const outcome = await reconcileNegentropyWindow(
      { requestNegentropySync },
      options,
      localRefs,
      filter,
      0,
      accumulator
    );
    if (!outcome.ok) {
      if (outcome.capability === 'unsupported') {
        cacheUnsupportedNegentropyRelay(runtime, options.relayUrl);
      }
      return fallbackRepairEventsFromRelay(runtime, options, outcome.capability, outcome.reason);
    }
  }

  const fetched = await fetchNeedIdsFromRelay(
    runtime,
    [...accumulator.needIds],
    options.relayUrl,
    options.timeoutMs
  );
  // Set difference already proved these ids are missing locally, so the
  // cursor must not filter them out here (same-second events with a lower id).
  const materialized = await materializeRepairCandidates(
    runtime,
    options.relayUrl,
    fetched.candidates,
    null
  );

  if (!fetched.completed) {
    // A chunk was rejected, closed, timed out or came back without every
    // requested id: surface it and replay with REQ.
    const fallback = await fallbackRepairEventsFromRelay(
      runtime,
      options,
      'failed',
      'need-fetch-incomplete'
    );
    const repairedIds = [...materialized.repairedIds, ...fallback.repairedIds];
    return {
      ...fallback,
      repairedIds,
      materializationEmissions: [
        ...materialized.materializationEmissions,
        ...fallback.materializationEmissions
      ],
      repairEmissions: [
        ...reconcileNegentropyRepairSubjects(materialized.repairedIds),
        ...fallback.repairEmissions
      ]
    };
  }

  // Every id arrived; advance only if each one was also a valid event, so an
  // id served with a bad signature keeps the cursor where it is.
  const allNeedIdsReceived = [...accumulator.needIds].every((id) => materialized.validIds.has(id));
  if (allNeedIdsReceived) {
    await advanceRepairSyncCursor(eventsDB, cursorState, materialized.repairedEvents);
  }

  return {
    strategy: 'negentropy',
    capability: 'supported',
    negentropy: {
      sessions: accumulator.sessions,
      rounds: accumulator.rounds,
      haveCount: accumulator.haveCount,
      needCount: accumulator.needIds.size
    },
    repairedIds: materialized.repairedIds,
    materializationEmissions: materialized.materializationEmissions,
    repairEmissions: reconcileNegentropyRepairSubjects(materialized.repairedIds)
  };
}
