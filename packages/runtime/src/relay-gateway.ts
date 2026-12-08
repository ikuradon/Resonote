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
/** Cap on distinct need ids; beyond it the bounded REQ fallback is used instead. */
const GATEWAY_MAX_NEED_IDS = 10_000;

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
        const events = await deps.fetchByReq(chunkIds([...needIds]), options);
        return { strategy: 'negentropy', candidates: toCandidates(events, options.relayUrl) };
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

function chunkIds(ids: readonly string[]): Record<string, unknown>[] {
  const chunks: Record<string, unknown>[] = [];
  for (let index = 0; index < ids.length; index += GATEWAY_FETCH_CHUNK_SIZE) {
    chunks.push({ ids: ids.slice(index, index + GATEWAY_FETCH_CHUNK_SIZE) });
  }
  return chunks;
}
