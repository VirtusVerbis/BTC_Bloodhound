import type { Store } from "@cointrace/db";
import type { ChainAddressStats } from "../chain/types.js";
import type { ChainRouter } from "../chain/router.js";

export function liveBalanceSatsFromStats(stats: ChainAddressStats): number {
  const funded = (stats.chain_stats.funded_txo_sum ?? 0) + (stats.mempool_stats?.funded_txo_sum ?? 0);
  const spent = (stats.chain_stats.spent_txo_sum ?? 0) + (stats.mempool_stats?.spent_txo_sum ?? 0);
  return funded - spent;
}

export function observedTxCountFromStats(stats: ChainAddressStats): number {
  return (stats.chain_stats.tx_count ?? 0) + (stats.mempool_stats?.tx_count ?? 0);
}

export async function recordAddressMovement(
  store: Store,
  address: string,
  opts: {
    previousLiveBalanceSats: number | null;
    liveBalanceSats: number;
    previousObservedTxCount: number | null;
    observedTxCount: number;
    minExpandSats: number;
    at: string;
    isFlaggedHacker: boolean;
  },
): Promise<void> {
  const floor = Math.max(0, Math.floor(opts.minExpandSats));
  const balanceDelta =
    opts.previousLiveBalanceSats == null
      ? 0
      : Math.abs(opts.liveBalanceSats - opts.previousLiveBalanceSats);
  const balanceMoved = opts.previousLiveBalanceSats != null && balanceDelta > 0 && balanceDelta >= floor;
  const txMoved =
    opts.previousObservedTxCount != null && opts.observedTxCount > opts.previousObservedTxCount;

  const roots = opts.isFlaggedHacker
    ? [address]
    : ((await store.findRootHackersForSpenders([address])).get(address) ?? []);
  if (roots.length === 0) return;

  await store.bumpHackerGraphActivity(roots, opts.at);
  if (!balanceMoved && !txMoved) return;
  for (const root of roots) {
    store.recordRecentHackerActivity(root, { moved: 1, at: opts.at });
  }
}

export async function applyAddressStats(
  store: Store,
  address: string,
  stats: ChainAddressStats,
  opts?: { minExpandSats?: number; previousObservedTxCount?: number | null },
): Promise<{ liveBalanceSats: number; observedTxCount: number }> {
  const liveBalanceSats = liveBalanceSatsFromStats(stats);
  const observedTxCount = observedTxCountFromStats(stats);
  const at = new Date().toISOString();
  const written = await store.upsertAddress({
    address,
    liveBalanceSats,
    liveBalanceAt: at,
  });
  if (opts?.minExpandSats != null) {
    await recordAddressMovement(store, address, {
      previousLiveBalanceSats: written?.previousLiveBalanceSats ?? null,
      liveBalanceSats,
      previousObservedTxCount: opts.previousObservedTxCount ?? null,
      observedTxCount,
      minExpandSats: opts.minExpandSats,
      at,
      isFlaggedHacker: written?.isFlaggedHacker ?? false,
    });
  }
  return { liveBalanceSats, observedTxCount };
}

export function canSkipAddressTxsPoll(opts: {
  lastSeenTxid?: string | null;
  lastObservedTxCount?: number | null;
  observedTxCount: number;
}): boolean {
  if (!opts.lastSeenTxid) return false;
  if (opts.lastObservedTxCount == null) return false;
  return opts.lastObservedTxCount === opts.observedTxCount;
}

export async function probePollAddressStats(
  store: Store,
  router: ChainRouter,
  address: string,
  opts?: { minExpandSats?: number },
): Promise<{ observedTxCount: number; skipTxs: boolean; lastSeenTxid: string | null }> {
  const stats = await router.withProvider((p) => p.getAddressStats(address));
  const sync = await store.getSyncState(address);
  const { observedTxCount } = await applyAddressStats(store, address, stats, {
    minExpandSats: opts?.minExpandSats,
    previousObservedTxCount: sync?.lastObservedTxCount ?? null,
  });
  return {
    observedTxCount,
    lastSeenTxid: sync?.lastSeenTxid ?? null,
    skipTxs: canSkipAddressTxsPoll({
      lastSeenTxid: sync?.lastSeenTxid,
      lastObservedTxCount: sync?.lastObservedTxCount,
      observedTxCount,
    }),
  };
}

export function lastObservedTxCountPatch(
  count?: number,
): { lastObservedTxCount: number } | Record<string, never> {
  return count != null ? { lastObservedTxCount: count } : {};
}

/** Skip a dedicated balance job when poll or audit will already fetch address stats. */
export function shouldEnqueueRefreshLiveBalance(opts: {
  balanceStale: boolean;
  pollDue: boolean;
  auditDue: boolean;
}): boolean {
  return opts.balanceStale && !opts.pollDue && !opts.auditDue;
}
