/** Escape a string for SQLite single-quoted literals. */
export function sqlStringLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** TypeScript eligibility check mirroring downstreamPollEligibleWhereSql. */
export function isDownstreamPollEligibleAddress(
  role: string,
  expandStatus: string,
  hopFromHacker: number | null | undefined,
  maxDepth: number,
  inboundSats = 0,
  minExpandSats = 0,
): boolean {
  const depth = Math.floor(maxDepth);
  const floor = Math.max(0, Math.floor(minExpandSats));
  return (
    role === "downstream" &&
    (expandStatus === "expanded" || expandStatus === "pending") &&
    hopFromHacker != null &&
    hopFromHacker < depth &&
    (floor <= 0 || Math.max(0, Math.floor(inboundSats)) >= floor)
  );
}

/** WHERE clause for poll-eligible downstream addresses (pending/expanded under max depth). */
export function downstreamPollEligibleWhereSql(
  tableAlias: string,
  maxDepth: number,
  minExpandSats = 0,
): string {
  const depth = Math.floor(maxDepth);
  const floor = Math.max(0, Math.floor(minExpandSats));
  const amountClause =
    floor <= 0
      ? ""
      : `
    AND ${tableAlias}.inbound_sats >= ${floor}`;
  return `${tableAlias}.role = 'downstream'
    AND ${tableAlias}.expand_status IN ('pending', 'expanded')
    AND ${tableAlias}.hop_from_hacker < ${depth}${amountClause}`;
}

/** FROM/JOIN/WHERE for never-polled eligible addresses (no row or last_polled_at IS NULL). */
export function downstreamNeverPolledFromSql(
  maxDepth: number,
  minExpandSats = 0,
  indexedByPollDue = false,
): string {
  const depth = Math.floor(maxDepth);
  const from = indexedByPollDue
    ? "FROM addresses a INDEXED BY idx_addresses_poll_due"
    : "FROM addresses a";
  return `${from}
LEFT JOIN sync_state s ON s.address = a.address AND s.last_polled_at IS NOT NULL
WHERE ${downstreamPollEligibleWhereSql("a", depth, minExpandSats)}
  AND s.address IS NULL`;
}

/** Never-polled eligible downstream addresses (no sync_state row or last_polled_at IS NULL). */
export function pollDueNeverCountSql(maxDepth: number, minExpandSats = 0): string {
  return `SELECT COUNT(*) AS count
${downstreamNeverPolledFromSql(maxDepth, minExpandSats)}`;
}

/** Stale-polled eligible downstream addresses (last_polled_at <= cutoff). */
export function pollDueStaleCountSql(
  maxDepth: number,
  cutoffIso: string,
  minExpandSats = 0,
): string {
  const depth = Math.floor(maxDepth);
  const cutoff = sqlStringLiteral(cutoffIso);
  return `SELECT COUNT(*) AS count
FROM sync_state s
INNER JOIN addresses a ON a.address = s.address
WHERE s.last_polled_at <= ${cutoff}
  AND ${downstreamPollEligibleWhereSql("a", depth, minExpandSats)}`;
}

/**
 * One-pass poll-due count through `<=`, so the Worker can bind the cutoff
 * and the indexer can append an escaped literal.
 */
export function pollDueCountPrefixSql(maxDepth: number, minExpandSats = 0): string {
  const depth = Math.floor(maxDepth);
  return `SELECT COUNT(*) AS count
FROM addresses a INDEXED BY idx_addresses_poll_due
LEFT JOIN sync_state s ON s.address = a.address
WHERE ${downstreamPollEligibleWhereSql("a", depth, minExpandSats)}
  AND (s.last_polled_at IS NULL OR s.last_polled_at <=`;
}

/** Eligible downstream addresses that have not been polled after cutoff. */
export function pollDueCountSql(maxDepth: number, cutoffIso: string, minExpandSats = 0): string {
  return `${pollDueCountPrefixSql(maxDepth, minExpandSats)} ${sqlStringLiteral(cutoffIso)})`;
}

/** Never-polled downstream addresses (no sync_state row or last_polled_at IS NULL). */
export function listDownstreamNeverPolledSql(
  maxDepth: number,
  limit: number,
  minExpandSats = 0,
): string {
  const depth = Math.floor(maxDepth);
  const cap = Math.max(0, Math.floor(limit));
  return `SELECT a.address
${downstreamNeverPolledFromSql(depth, minExpandSats, true)}
ORDER BY a.inbound_sats DESC, a.hop_from_hacker DESC
LIMIT ${cap}`;
}

/**
 * Highest-inbound stale-due downstream address.
 * Walks idx_addresses_poll_due (inbound descending) and stops at the first
 * sync_state row that is due. Callers must reject this SQL if EXPLAIN adds a
 * TEMP B-TREE or scans addresses.
 */
export function listDownstreamStaleInboundPageSql(
  maxDepth: number,
  cutoffIso: string,
  minExpandSats = 0,
): string {
  const depth = Math.floor(maxDepth);
  const cutoff = sqlStringLiteral(cutoffIso);
  const floor = Math.max(0, Math.floor(minExpandSats));
  return `SELECT a.address, a.inbound_sats
FROM addresses a INDEXED BY idx_addresses_poll_due
INNER JOIN sync_state s ON s.address = a.address
WHERE ${downstreamPollEligibleWhereSql("a", depth, floor)}
  AND s.last_polled_at <= ${cutoff}
ORDER BY a.inbound_sats DESC, a.hop_from_hacker DESC
LIMIT 1`;
}

/** Highest inbound address from an index-ordered stale page. */
export function pickHighestInbound<T extends { address: string; inbound_sats?: number | null }>(
  rows: T[],
): T | null {
  let best: T | null = null;
  let bestInbound = -1;
  for (const row of rows) {
    const inbound = Math.max(0, Math.floor(Number(row.inbound_sats ?? 0)));
    if (best == null || inbound > bestInbound) {
      best = row;
      bestInbound = inbound;
    }
  }
  return best;
}

/** Stale-polled downstream addresses (last_polled_at <= cutoff). */
export function listDownstreamStalePolledSql(
  maxDepth: number,
  cutoffIso: string,
  limit: number,
  minExpandSats = 0,
): string {
  const depth = Math.floor(maxDepth);
  const cutoff = sqlStringLiteral(cutoffIso);
  const cap = Math.max(0, Math.floor(limit));
  return `SELECT a.address
FROM sync_state s INDEXED BY idx_sync_state_polled
CROSS JOIN addresses a ON a.address = s.address
WHERE s.last_polled_at <= ${cutoff}
  AND ${downstreamPollEligibleWhereSql("a", depth, minExpandSats)}
ORDER BY s.last_polled_at ASC
LIMIT ${cap}`;
}

/** Combine never-polled and stale poll candidates, reserving one high-inbound stale slot. */
export function mergeDownstreamPollCandidates(
  staleTop: Array<{ address: string }>,
  neverPolled: Array<{ address: string }>,
  staleByAge: Array<{ address: string }>,
  cap: number,
): Array<{ address: string }> {
  const limit = Math.max(0, Math.floor(cap));
  if (limit === 0) return [];
  if (neverPolled.length === 0) return staleByAge.slice(0, limit);
  const top = staleTop[0];
  if (!top) return neverPolled.slice(0, limit);
  return [top, ...neverPolled.slice(0, Math.max(0, limit - 1))];
}

export function clampPollDueCount(value: number): number {
  const n = Number(value);
  return Math.max(0, Number.isFinite(n) ? Math.floor(n) : 0);
}
