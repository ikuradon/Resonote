import { NegentropyReconciler } from './negentropy-reconciler.js';

export type RelayGatewayStrategy = 'negentropy' | 'fallback-req';

export interface RelayGatewayNegentropyResult {
  readonly capability: 'supported' | 'unsupported' | 'failed';
  readonly messageHex?: string;
  readonly reason?: string;
  /** Present when the transport drove every round through `onMessage`. */
  readonly rounds?: number;
}

/** Ids per REQ filter when fetching ids discovered by negentropy. */
const GATEWAY_FETCH_CHUNK_SIZE = 50;
/** Concurrent id-fetch REQs per relay. */
const GATEWAY_FETCH_CONCURRENCY = 4;
/**
 * Cap on distinct need ids for an ordinary read (20 chunks). Beyond it a
 * single REQ for the original filter is cheaper than many id fetches.
 */
const GATEWAY_MAX_NEED_IDS = 1_000;

export interface RelayGatewayCandidate {
  readonly event: unknown;
  readonly relayUrl: string;
}

export interface RelayGatewayResult {
  readonly strategy: RelayGatewayStrategy;
  readonly candidates: readonly RelayGatewayCandidate[];
}

export function createRelayGateway(deps: {
  requestNegentropySync(input: {
    readonly relayUrl: string;
    readonly filter: Record<string, unknown>;
    readonly initialMessageHex: string;
    readonly onMessage?: (messageHex: string) => string | null;
  }): Promise<RelayGatewayNegentropyResult>;
  fetchByReq(
    filters: readonly Record<string, unknown>[],
    options: { readonly relayUrl: string }
  ): Promise<readonly unknown[]>;
  listLocalRefs(
    filters: readonly Record<string, unknown>[]
  ): Promise<readonly { readonly id: string; readonly created_at: number }[]>;
}) {
  return {
    async verify(
      filters: readonly Record<string, unknown>[],
      options: { readonly relayUrl: string }
    ): Promise<RelayGatewayResult> {
      if (filters.length > 1) {
        const events = await deps.fetchByReq(filters, options);
        return { strategy: 'fallback-req', candidates: toCandidates(events, options.relayUrl) };
      }

      let localRefs: readonly { readonly id: string; readonly created_at: number }[];
      try {
        localRefs = await deps.listLocalRefs(filters);
      } catch {
        const events = await deps.fetchByReq(filters, options);
        return { strategy: 'fallback-req', candidates: toCandidates(events, options.relayUrl) };
      }
      let reconciler: NegentropyReconciler;
      let initialMessageHex: string;
      try {
        reconciler = new NegentropyReconciler(localRefs);
        initialMessageHex = reconciler.initiate();
      } catch {
        const events = await deps.fetchByReq(filters, options);
        return { strategy: 'fallback-req', candidates: toCandidates(events, options.relayUrl) };
      }
      const needIds = new Set<string>();
      const applyMessage = (messageHex: string): string | null => {
        const step = reconciler.reconcile(messageHex);
        for (const id of step.needIds) needIds.add(id);
        if (needIds.size > GATEWAY_MAX_NEED_IDS) {
          throw new Error('negentropy need id limit exceeded');
        }
        return step.output;
      };

      const negentropy = await deps.requestNegentropySync({
        relayUrl: options.relayUrl,
        filter: filters[0] ?? {},
        initialMessageHex,
        onMessage: applyMessage
      });

      if (
        negentropy.capability !== 'supported' ||
        !completeSingleRoundResult(negentropy, applyMessage)
      ) {
        const events = await deps.fetchByReq(filters, options);
        return { strategy: 'fallback-req', candidates: toCandidates(events, options.relayUrl) };
      }

      if (needIds.size > 0) {
        const fetched = await fetchNeedIds(deps, [...needIds], options);
        if (!fetched.complete) {
          // A chunk was rejected or the relay withheld ids it advertised: the
          // read must not silently lose events, so replay the original filter.
          const events = await deps.fetchByReq(filters, options);
          return {
            strategy: 'fallback-req',
            candidates: toCandidates([...fetched.events, ...events], options.relayUrl)
          };
        }
        return {
          strategy: 'negentropy',
          candidates: toCandidates(fetched.events, options.relayUrl)
        };
      }

      return { strategy: 'negentropy', candidates: [] };
    }
  };
}

function toCandidates(
  events: readonly unknown[],
  relayUrl: string
): readonly RelayGatewayCandidate[] {
  return events.map((event) => ({ event, relayUrl }));
}

/**
 * A transport without a multi-round driver hands back only the first relay
 * message; accept it when that message alone completes reconciliation.
 */
function completeSingleRoundResult(
  result: RelayGatewayNegentropyResult,
  applyMessage: (messageHex: string) => string | null
): boolean {
  if (result.rounds !== undefined) return true;
  if (!result.messageHex) return false;
  try {
    return applyMessage(result.messageHex) === null;
  } catch {
    return false;
  }
}

type GatewayDeps = Parameters<typeof createRelayGateway>[0];

function eventId(event: unknown): string | null {
  if (typeof event !== 'object' || event === null) return null;
  const id = (event as { id?: unknown }).id;
  return typeof id === 'string' ? id : null;
}

/**
 * Fetch need ids as independent bounded REQs (one filter of at most 50 ids
 * each), keep only events that were asked for, and report whether every id
 * arrived. A rejected chunk (fetchByReq throws) counts as incomplete.
 */
async function fetchNeedIds(
  deps: GatewayDeps,
  ids: readonly string[],
  options: { readonly relayUrl: string }
): Promise<{ events: unknown[]; complete: boolean }> {
  const wanted = new Set(ids);
  const received = new Set<string>();
  const events: unknown[] = [];
  let complete = true;
  const chunks = chunkIds(ids);

  for (let index = 0; index < chunks.length; index += GATEWAY_FETCH_CONCURRENCY) {
    const batch = chunks.slice(index, index + GATEWAY_FETCH_CONCURRENCY);
    const results = await Promise.all(
      batch.map((chunk) =>
        deps.fetchByReq([chunk], options).then(
          (chunkEvents) => chunkEvents,
          () => null
        )
      )
    );
    let waveComplete = true;
    for (const [offset, chunkEvents] of results.entries()) {
      if (chunkEvents === null) {
        waveComplete = false;
        continue;
      }
      for (const event of chunkEvents) {
        const id = eventId(event);
        if (id === null || !wanted.has(id) || received.has(id)) continue;
        received.add(id);
        events.push(event);
      }
      const chunkIdsRequested = (batch[offset]?.ids as string[] | undefined) ?? [];
      if (chunkIdsRequested.some((id) => !received.has(id))) waveComplete = false;
    }
    if (!waveComplete) {
      // A relay that rejects, stalls or withholds ids gets no further waves:
      // the caller falls back to one REQ, so a slow relay costs one timeout.
      complete = false;
      break;
    }
  }

  return { events, complete: complete && received.size === wanted.size };
}

function chunkIds(ids: readonly string[]): Record<string, unknown>[] {
  const chunks: Record<string, unknown>[] = [];
  for (let index = 0; index < ids.length; index += GATEWAY_FETCH_CHUNK_SIZE) {
    chunks.push({ ids: ids.slice(index, index + GATEWAY_FETCH_CHUNK_SIZE) });
  }
  return chunks;
}
