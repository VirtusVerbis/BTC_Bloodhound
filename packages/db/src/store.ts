import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, ne, notInArray, or, sql } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { SQLiteAsyncDialect } from "drizzle-orm/sqlite-core";
import type { D1Binding } from "./d1.js";
import type { D1QuotaKind } from "./d1Quota.js";
import type { D1RowMeter } from "./d1RowMeter.js";
import { todayUtcDate } from "./d1RowMeter.js";
import * as schema from "./schema.js";
import {
  addresses,
  edges,
  hackStats,
  hackerVictimPeaks,
  jobs,
  rateLimits,
  schedulerState,
  sourceSyncState,
  syncState,
  transactions,
  type Address,
  type Edge,
  type Job,
  type Transaction,
} from "./schema.js";
import {
  mergeRecentHackerActivity,
  parseRecentHackersJson,
  recentHackersEqual,
  serializeRecentHackers,
  type RecentHackerActivityDelta,
  type RecentHackerEntry,
} from "./recentHackers.js";
import {
  FLAGGED_HACKERS_CACHE_DEFAULT_TTL_SEC,
  resolveSyncSnapshotMaxAgeSec,
  filterFlaggedHackersCache,
  isCacheFresh,
  pollDueCacheTtlSec,
  parseFlaggedHackersCache,
  parseHackStatsJson,
  parsePartialHackStatsJson,
  parseSyncSnapshot,
  serializeFlaggedHackersCache,
  serializeHackStatsRows,
  serializeSyncSnapshot,
  labeledHackStats,
  syncSnapshotParamsMatch,
  HACK_STAT_IDS,
  type FlaggedHackerCacheEntry,
  type HackStatsRow,
  type SyncSnapshotLastCompletedJob,
  type SyncSnapshotParams,
  type SyncSnapshotStats,
  type SyncSnapshotV1,
} from "./readCache.js";
import {
  clampPollDueCount,
  isDownstreamPollEligibleAddress,
  listDownstreamNeverPolledSql,
  listDownstreamStalePolledSql,
  listDownstreamStaleInboundPageSql,
  mergeDownstreamPollCandidates,
  pickHighestInbound,
  pollDueCountPrefixSql,
  sqlStringLiteral,
} from "./pollDueQuery.js";

const ACTIVE_JOB_STATUSES = ["pending", "running"] as const;

const INGEST_JOB_TYPES = [
  "backfill_hacker_address",
  "audit_hacker_backfill",
  "expand_downstream",
] as const;

function jobTypeInSql(types: readonly string[]) {
  const list = types.map((t) => `'${t.replace(/'/g, "''")}'`).join(", ");
  return sql`${jobs.type} IN (${sql.raw(list)})`;
}

/** Literal predicates so SQLite can use partial indexes (bound `status = ?` cannot). */
const JOB_STATUS_PENDING_SQL = sql`${jobs.status} = 'pending'`;
const JOB_STATUS_ACTIVE_SQL = sql`${jobs.status} IN ('pending', 'running')`;
const INGEST_JOB_TYPE_SQL = jobTypeInSql(INGEST_JOB_TYPES);
const EDGE_DIRECTION_OUT_SQL = sql`${edges.direction} = 'out_from_hacker'`;
const EDGE_DIRECTION_IN_SQL = sql`${edges.direction} = 'in_to_hacker'`;

type CachedActiveJobCountField =
  | "activeExpandCount"
  | "activeBackfillCount"
  | "activeAuditCount"
  | "activeProcessTxCount";

function cachedActiveJobCountField(type: string): CachedActiveJobCountField | null {
  switch (type) {
    case "expand_downstream":
      return "activeExpandCount";
    case "backfill_hacker_address":
      return "activeBackfillCount";
    case "audit_hacker_backfill":
      return "activeAuditCount";
    case "process_tx":
      return "activeProcessTxCount";
    default:
      return null;
  }
}

const MAINT_COSMETIC_JOB_TYPES = [
  "poll_hacker_address",
  "poll_downstream_address",
  "sync_coldcardwatch",
  "sync_vercel_trackers",
  "sync_bitquery_coldcard",
  "process_tx",
  "refresh_live_balance",
  "refresh_btc_usd_price",
  "backfill_op_return",
] as const;

export interface ClaimAgeBoost {
  enabled: boolean;
  intervalSec: number;
  maxBoost: number;
  eligibleTypes: readonly string[];
}

function jobRunnableAtExpr() {
  return sql`CASE WHEN ${jobs.runAfter} > ${jobs.createdAt} THEN ${jobs.runAfter} ELSE ${jobs.createdAt} END`;
}

function jobWaitSecExpr(ts: string) {
  return sql`(strftime('%s', ${ts}) - strftime('%s', ${jobRunnableAtExpr()}))`;
}

function jobAgeBoostExpr(ageBoost: ClaimAgeBoost, ts: string) {
  if (!ageBoost.enabled || ageBoost.intervalSec <= 0 || ageBoost.eligibleTypes.length === 0) {
    return sql`0`;
  }
  const eligible = sql.join(ageBoost.eligibleTypes.map((t) => sql`${t}`), sql`, `);
  return sql`CASE WHEN ${jobs.type} IN (${eligible}) THEN
    MIN(${ageBoost.maxBoost}, CAST(${jobWaitSecExpr(ts)} / ${ageBoost.intervalSec} AS INTEGER))
    ELSE 0 END`;
}

function effectivePriorityExpr(ageBoost?: ClaimAgeBoost, ts?: string) {
  if (ageBoost?.enabled && ageBoost.intervalSec > 0) {
    return sql`${jobs.priority} + ${jobAgeBoostExpr(ageBoost, ts!)}`;
  }
  return sql`${jobs.priority}`;
}

type SchedulerStateRow = typeof schedulerState.$inferSelect;

export function isCrawlPendingEligible(role: string, expandStatus: string): boolean {
  return expandStatus === "pending" && (role === "downstream" || role === "hacker");
}

function isExpandedStatus(expandStatus: string): boolean {
  return expandStatus === "expanded";
}

function isHackerActive(isFlaggedHacker: boolean, totalReceivedSats: number): boolean {
  return isFlaggedHacker && totalReceivedSats > 0;
}

function isDownstreamTreeNode(role: string, hop: number | null | undefined, maxDepth: number): boolean {
  return role === "downstream" && hop != null && hop < maxDepth;
}

function crossedMinExpandThreshold(before: number, after: number, floor: number): boolean {
  if (floor <= 0) return false;
  return (before >= floor) !== (after >= floor);
}

function isD1QuotaBlockedFromState(
  state: SchedulerStateRow | null | undefined,
  kind?: D1QuotaKind,
  nowMs = Date.now(),
): boolean {
  const readBlocked =
    state?.d1ReadRetryAfterAt != null && new Date(state.d1ReadRetryAfterAt).getTime() > nowMs;
  const writeBlocked =
    state?.d1WriteRetryAfterAt != null && new Date(state.d1WriteRetryAfterAt).getTime() > nowMs;
  if (kind === "read") return readBlocked;
  if (kind === "write") return writeBlocked;
  return readBlocked || writeBlocked;
}

function jobClaimOrderBy(ageBoost?: ClaimAgeBoost, ts?: string) {
  return [desc(effectivePriorityExpr(ageBoost, ts)), asc(jobs.runAfter), asc(jobs.createdAt)];
}

function targetAgeBoost(
  type: string,
  runAfter: string,
  createdAt: string,
  ageBoost: ClaimAgeBoost,
  ts: string,
): number {
  if (!ageBoost.enabled || ageBoost.intervalSec <= 0 || !ageBoost.eligibleTypes.includes(type)) {
    return 0;
  }
  const tsMs = new Date(ts).getTime();
  const runnableMs = Math.max(new Date(createdAt).getTime(), new Date(runAfter).getTime());
  const waitSec = Math.max(0, Math.floor((tsMs - runnableMs) / 1000));
  return Math.min(ageBoost.maxBoost, Math.floor(waitSec / ageBoost.intervalSec));
}

/** Cloudflare D1 allows max 100 bound params per query; reserve room for other binds. */
const D1_IN_CLAUSE_CHUNK_SIZE = 80;
/** Max refund edges returned per hacker graph page (D1-capped). */
export const VICTIM_REFUND_GRAPH_LIMIT = 32;
/** Probe at most this many victim destinations (callers should pass amount-ordered addresses). */
export const VICTIM_REFUND_PROBE_LIMIT = VICTIM_REFUND_GRAPH_LIMIT;
const VICTIM_SCAN_FETCH_INITIAL_MULTIPLIER = 4;
const VICTIM_SCAN_FETCH_MAX_MULTIPLIER = 128;

const ADDRESS_DETAIL_TX_LIMIT = 50;
const OP_RETURN_SPEND_TX_LIMIT = 200;
const OP_RETURN_GRAPH_LABEL_MAX_CHARS = 48;
const OP_RETURN_DISPLAY_DELIMITER = " · ";

function opReturnTruncatedFlag(text: string): boolean {
  return text.length > OP_RETURN_GRAPH_LABEL_MAX_CHARS;
}

type OpReturnSegment = { text: string; txid: string; kind: "own" | "incoming" };

function combineOpReturnSegments(segments: OpReturnSegment[]): {
  opReturn: string;
  opReturnTruncated: boolean;
  opReturnTxid: string | null;
} {
  const opReturn = segments.map((s) => s.text).join(OP_RETURN_DISPLAY_DELIMITER);
  const ownSegment = segments.find((s) => s.kind === "own");
  const opReturnTxid = ownSegment?.txid ?? segments[0]?.txid ?? null;
  return {
    opReturn,
    opReturnTruncated: opReturnTruncatedFlag(opReturn),
    opReturnTxid,
  };
}

function dedupeOpReturnSegments(segments: OpReturnSegment[]): OpReturnSegment[] {
  const seen = new Set<string>();
  const out: OpReturnSegment[] = [];
  for (const segment of segments) {
    if (seen.has(segment.text)) continue;
    seen.add(segment.text);
    out.push(segment);
  }
  return out;
}

export interface OutEdgeKeysetCursor {
  amountSats: number;
  toAddress: string;
}

function outEdgeKeysetAfter(cursor: OutEdgeKeysetCursor) {
  const clause = or(
    lt(edges.amountSats, cursor.amountSats),
    and(eq(edges.amountSats, cursor.amountSats), gt(edges.toAddress, cursor.toAddress)),
  );
  if (!clause) throw new Error("invalid keyset cursor");
  return clause;
}

type HackTimingCandidate = {
  txid: string;
  edgeBlockTime: string | null;
  txBlockTime: string | null;
  txBlockHeight: number | null;
};

function earlierHackTiming(
  left: HackTimingCandidate | undefined,
  right: HackTimingCandidate | undefined,
): HackTimingCandidate | undefined {
  if (!left) return right;
  if (!right) return left;
  const leftHeight = left.txBlockHeight ?? 2147483647;
  const rightHeight = right.txBlockHeight ?? 2147483647;
  if (leftHeight !== rightHeight) return leftHeight < rightHeight ? left : right;
  const leftTime = left.txBlockTime ?? left.edgeBlockTime ?? "9999";
  const rightTime = right.txBlockTime ?? right.edgeBlockTime ?? "9999";
  return leftTime <= rightTime ? left : right;
}

function chunkArray<T>(items: T[], size: number): T[][] {
  if (size <= 0) return items.length > 0 ? [items] : [];
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function jobPayloadAddressEq(address: string) {
  return sql`json_extract(${jobs.payloadJson}, '$.address') = ${address}`;
}

function extractIngestProgressSnapshot(payloadJson: string): {
  processedIndex: number;
  headTxid: string | null;
  chainCursor: string | null;
} {
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(payloadJson) as Record<string, unknown>;
  } catch {
    return { processedIndex: 0, headTxid: null, chainCursor: null };
  }

  const processedIndex = typeof payload.processedIndex === "number" ? payload.processedIndex : 0;
  let headTxid: string | null = null;
  const pendingTxs = payload.pendingTxs;
  if (Array.isArray(pendingTxs) && pendingTxs.length > processedIndex) {
    const entry = pendingTxs[processedIndex] as { txid?: string };
    headTxid = entry?.txid ?? null;
  } else {
    const pendingTxids = payload.pendingTxids;
    if (Array.isArray(pendingTxids) && pendingTxids.length > processedIndex) {
      headTxid = String(pendingTxids[processedIndex]);
    }
  }
  const chainCursor =
    payload.chainCursor != null && payload.chainCursor !== "" ? String(payload.chainCursor) : null;
  return { processedIndex, headTxid, chainCursor };
}

function isIngestContinuation(payloadJson: string): boolean {
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(payloadJson) as Record<string, unknown>;
  } catch {
    return false;
  }

  if (payload.chainCursor != null && payload.chainCursor !== "") return true;

  const pending = payload.pendingTxids;
  if (Array.isArray(pending) && pending.length > 0) return true;

  const pendingTxs = payload.pendingTxs;
  if (Array.isArray(pendingTxs) && pendingTxs.length > 0) return true;

  const processedIndex = payload.processedIndex;
  if (typeof processedIndex === "number" && processedIndex > 0) return true;

  if (payload.pagesExhausted === false) {
    const pagesFetched = payload.pagesFetched;
    if (typeof pagesFetched === "number" && pagesFetched > 0) return true;
    if (payload.chainCursor != null) return true;
  }

  if (payload.traceEdgesPending === true) return true;
  const traceEdgeIndex = payload.traceEdgeIndex;
  if (typeof traceEdgeIndex === "number" && traceEdgeIndex > 0) return true;

  return false;
}

/** Typed as better-sqlite3; D1 store casts at runtime (all terminators are awaited). */
export type Db = BetterSQLite3Database<typeof schema>;

const now = () => new Date().toISOString();

function escapeLikePattern(raw: string): string {
  return raw.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

function lastInsertId(result: { lastInsertRowid?: number | bigint; meta?: { last_row_id?: number } }): number {
  if (result.lastInsertRowid != null) return Number(result.lastInsertRowid);
  if (result.meta?.last_row_id != null) return Number(result.meta.last_row_id);
  return 0;
}

function changesCount(result: { changes?: number; meta?: { changes?: number } }): number {
  if (result.changes != null) return result.changes;
  if (result.meta?.changes != null) return result.meta.changes;
  return 0;
}

export type AddressUpsertData = {
  address: string;
  role?: string;
  label?: string | null;
  source?: string;
  hackId?: string;
  isFlaggedHacker?: boolean;
  hopFromHacker?: number | null;
  expandStatus?: string;
  expandProfile?: string | null;
  relayMetaJson?: string | null;
  fanoutMetaJson?: string | null;
  totalReceivedSats?: number;
  liveBalanceSats?: number | null;
  liveBalanceAt?: string | null;
  /** Bypass hacker/downstream protection against victim clobber (ops repair only). */
  forceRole?: boolean;
};

export type EdgeUpsertData = {
  fromAddress: string;
  toAddress: string;
  txid: string;
  amountSats: number;
  blockTime?: string | null;
  hopFromHacker?: number | null;
  direction: string;
  edgeKind?: string | null;
  fanoutMetaJson?: string | null;
};

export type ChainApiProviderId = "esplora" | "mempool";

export interface ChainApiStatus {
  id: ChainApiProviderId;
  label: string;
  thresholdExceeded: boolean;
  thresholdSecondsLeft: number;
  lastThresholdAt: string | null;
  thresholdCount: number;
  strikeCount: number;
}

export interface StoreOptions {
  maxQueueDepth?: number;
  queueSchedulingResumeDepth?: number;
  maxPendingExpandPerAddress?: number;
  maxPendingExpandGlobal?: number;
  maxPendingBackfillGlobal?: number;
  maxPendingAuditGlobal?: number;
  d1BatchSize?: number;
  d1?: D1Binding;
  d1RowMeter?: D1RowMeter;
  subrequestBudget?: { canConsume(n: number): boolean; consume(n: number): void };
}

export type EnqueueJobOptions = {
  bypassQueueCap?: boolean;
};

export type MaintenancePhase =
  | "backfill_completed_at"
  | "prune_done_jobs"
  | "rate_limits"
  | "sync_state_orphans";

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** True when prune has never run, or last run is at least `intervalDays` ago. */
export function isPruneDue(
  lastPrunedAt: string | null | undefined,
  intervalDays: number,
  nowMs = Date.now(),
): boolean {
  if (intervalDays <= 0) return false;
  if (!lastPrunedAt) return true;
  const lastMs = new Date(lastPrunedAt).getTime();
  if (!Number.isFinite(lastMs)) return true;
  return nowMs - lastMs >= intervalDays * MS_PER_DAY;
}

/** Next prune instant: last run + interval, or now if never-run / overdue. */
export function nextPruneAtIso(
  lastPrunedAt: string | null | undefined,
  intervalDays: number,
  nowMs = Date.now(),
): string {
  if (!lastPrunedAt) return new Date(nowMs).toISOString();
  const lastMs = new Date(lastPrunedAt).getTime();
  if (!Number.isFinite(lastMs)) return new Date(nowMs).toISOString();
  const nextMs = lastMs + Math.max(1, intervalDays) * MS_PER_DAY;
  return new Date(Math.max(nextMs, nowMs)).toISOString();
}

export interface MaintenanceRunProgress {
  phase?: MaintenancePhase;
  jobsDeleted?: number;
  rateLimitsDeleted?: number;
  syncStateOrphansDeleted?: number;
  completedAtBackfillUpdated?: number;
  startedAt?: string;
}

export interface MaintenanceBatchOpts {
  batchSize?: number;
  maxBatchesPerRun?: number;
  maxPerRun?: number;
  deadlineMs?: number;
  remainingBatches?: number;
  remainingWrites?: number;
  retentionDays?: number;
  inactiveSec?: number;
}

export interface MaintenanceBatchRunResult {
  affected: number;
  batches: number;
  complete: boolean;
}

export interface MaintenanceWorkEstimate {
  backfill: number;
  pruneJobs: number;
  rateLimits: number;
  syncOrphans: number;
  total: number;
}

export type MaintenanceStatusValue = "idle" | "running" | "scheduled" | "disabled";

export interface MaintenanceStatus {
  enabled: boolean;
  status: MaintenanceStatusValue;
  phase?: MaintenancePhase;
  pending: boolean;
  progress?: {
    jobsDeleted?: number;
    rateLimitsDeleted?: number;
    syncStateOrphansDeleted?: number;
    completedAtBackfillUpdated?: number;
  };
  lastPrunedAt: string | null;
  lastHousekeepingAt: string | null;
  retentionDays: number;
  intervalDays: number;
  ticksUntilPrune: number | null;
  nextPruneAt: string | null;
  remaining?: MaintenanceWorkEstimate;
}

function maintenanceShouldStop(opts: MaintenanceBatchOpts): boolean {
  if (opts.deadlineMs != null && Date.now() >= opts.deadlineMs) return true;
  if (opts.remainingBatches != null && opts.remainingBatches <= 0) return true;
  if (opts.remainingWrites != null && opts.remainingWrites <= 0) return true;
  return false;
}

function parseMaintenanceRunJson(raw: string | null | undefined): MaintenanceRunProgress | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as MaintenanceRunProgress;
  } catch {
    return null;
  }
}

function retentionCutoffIso(retentionDays: number): string {
  const ms = Math.max(1, retentionDays) * MS_PER_DAY;
  return new Date(Date.now() - ms).toISOString();
}

function retryAfterSecondsLeft(retryAfterAt: string | null | undefined): number {
  if (!retryAfterAt) return 0;
  const remaining = (new Date(retryAfterAt).getTime() - Date.now()) / 1000;
  return Math.max(0, Math.ceil(remaining));
}

function providerRetryAfterAt(
  state: { esploraRetryAfterAt?: string | null; mempoolRetryAfterAt?: string | null } | undefined,
  provider: ChainApiProviderId,
): string | null {
  if (!state) return null;
  return provider === "esplora" ? (state.esploraRetryAfterAt ?? null) : (state.mempoolRetryAfterAt ?? null);
}

function providerStrikeCount(
  state:
    | {
        esploraStrikeCount?: number | null;
        mempoolStrikeCount?: number | null;
      }
    | undefined,
  provider: ChainApiProviderId,
): number {
  if (!state) return 0;
  return provider === "esplora" ? (state.esploraStrikeCount ?? 0) : (state.mempoolStrikeCount ?? 0);
}

function expandPayloadAddress(payload: Record<string, unknown>): string | undefined {
  return typeof payload.address === "string" ? payload.address : undefined;
}

export class Store {
  private maxQueueDepth: number;
  private queueSchedulingResumeDepth: number;
  private maxPendingExpandPerAddress: number;
  private maxPendingExpandGlobal: number;
  private maxPendingBackfillGlobal: number;
  private maxPendingAuditGlobal: number;
  private d1BatchSize: number;
  private d1?: D1Binding;
  private d1RowMeter?: D1RowMeter;
  private subrequestBudget?: StoreOptions["subrequestBudget"];
  private recentHackerActivityBuffer?: Map<string, RecentHackerActivityDelta>;
  /** `undefined` = not loaded. `null` = loaded and the row is missing. */
  private schedulerStateCache: SchedulerStateRow | null | undefined;

  constructor(
    public db: Db,
    options?: StoreOptions,
  ) {
    this.maxQueueDepth = options?.maxQueueDepth ?? 360;
    this.queueSchedulingResumeDepth =
      options?.queueSchedulingResumeDepth ?? Math.floor(this.maxQueueDepth / 2);
    this.maxPendingExpandPerAddress = options?.maxPendingExpandPerAddress ?? 2;
    this.maxPendingExpandGlobal = options?.maxPendingExpandGlobal ?? 40;
    this.maxPendingBackfillGlobal = options?.maxPendingBackfillGlobal ?? 3;
    this.maxPendingAuditGlobal = options?.maxPendingAuditGlobal ?? 1;
    this.d1BatchSize = options?.d1BatchSize ?? 8;
    this.d1 = options?.d1;
    this.d1RowMeter = options?.d1RowMeter;
    this.subrequestBudget = options?.subrequestBudget;
  }

  consumeSubrequests(count = 1): void {
    this.trackSubrequest(count);
  }

  private trackSubrequest(count = 1): void {
    this.subrequestBudget?.consume(count);
  }

  canUseSubrequests(count = 1): boolean {
    if (!this.subrequestBudget) return true;
    return this.subrequestBudget.canConsume(count);
  }

  setSubrequestBudget(budget?: StoreOptions["subrequestBudget"]): void {
    this.subrequestBudget = budget;
  }

  private async shouldAllowEnqueue(
    type: string,
    payload: Record<string, unknown>,
    opts?: EnqueueJobOptions,
  ): Promise<boolean> {
    if (opts?.bypassQueueCap) return true;
    const payloadJson = JSON.stringify(payload);
    const continuation = isIngestContinuation(payloadJson);

    const state = await this.getSchedulerState();
    const schedulingPaused = (state?.queueSchedulingPaused ?? 0) !== 0;
    if (schedulingPaused) {
      if (type === "expand_downstream") return false;
      if (type === "backfill_hacker_address" && continuation) return true;
      return false;
    }

    if (type === "expand_downstream") {
      if ((state?.activeExpandCount ?? 0) >= this.maxPendingExpandGlobal) return false;
      const address = expandPayloadAddress(payload);
      if (address) {
        const perAddr = await this.countActiveJobsForAddress("expand_downstream", address);
        if (perAddr >= this.maxPendingExpandPerAddress) return false;
      }
    }

    if (type === "backfill_hacker_address" && !continuation) {
      if ((state?.activeBackfillCount ?? 0) >= this.maxPendingBackfillGlobal) return false;
    }

    if (type === "audit_hacker_backfill") {
      if ((state?.activeAuditCount ?? 0) >= this.maxPendingAuditGlobal) return false;
    }

    const depth = state?.pendingJobCount ?? 0;
    if (depth >= this.maxQueueDepth) {
      await this.setQueueSchedulingPaused(true);
      if (!continuation) return false;
      return true;
    }
    return true;
  }

  async setCronIndexerPaused(paused: boolean): Promise<void> {
    await this.updateSchedulerState({ cronIndexerPaused: paused ? 1 : 0 });
  }

  async isCronIndexerPaused(): Promise<boolean> {
    const state = await this.getSchedulerState();
    return (state?.cronIndexerPaused ?? 0) !== 0;
  }

  async setQueueSchedulingPaused(paused: boolean): Promise<void> {
    await this.updateSchedulerState({ queueSchedulingPaused: paused ? 1 : 0 });
  }

  async isQueueSchedulingPaused(): Promise<boolean> {
    const state = await this.getSchedulerState();
    return (state?.queueSchedulingPaused ?? 0) !== 0;
  }

  async maybeClearQueueSchedulingPause(): Promise<void> {
    const state = await this.getSchedulerState();
    const depth = state?.pendingJobCount ?? 0;
    if (depth <= this.queueSchedulingResumeDepth) {
      await this.setQueueSchedulingPaused(false);
    }
  }

  getMaxQueueDepth(): number {
    return this.maxQueueDepth;
  }

  async upsertAddress(data: AddressUpsertData): Promise<{
    previousLiveBalanceSats: number | null;
    isFlaggedHacker: boolean;
  }> {
    const existing = await this.getAddress(data.address);
    const ts = now();
    const role = data.role ?? "unknown";
    const label = data.label !== undefined ? data.label : null;
    const source = data.source ?? "derived";
    const hackId = data.hackId ?? "coldcard";
    const isFlaggedHacker = data.isFlaggedHacker ?? false;
    const hopFromHacker = data.hopFromHacker !== undefined ? data.hopFromHacker : null;
    const expandStatus = data.expandStatus ?? "pending";
    const totalReceivedSats = data.totalReceivedSats ?? 0;
    const liveBalanceSats = data.liveBalanceSats !== undefined ? data.liveBalanceSats : null;
    const liveBalanceAt = data.liveBalanceAt !== undefined ? data.liveBalanceAt : null;

    const roleProvided = data.role !== undefined ? 1 : 0;
    const labelProvided = data.label !== undefined ? 1 : 0;
    const sourceProvided = data.source !== undefined ? 1 : 0;
    const hackIdProvided = data.hackId !== undefined ? 1 : 0;
    const isFlaggedHackerProvided = data.isFlaggedHacker !== undefined ? 1 : 0;
    const hopProvided = data.hopFromHacker !== undefined ? 1 : 0;
    const expandStatusProvided = data.expandStatus !== undefined ? 1 : 0;
    const totalReceivedProvided = data.totalReceivedSats !== undefined ? 1 : 0;
    const liveBalanceSatsProvided = data.liveBalanceSats !== undefined ? 1 : 0;
    const liveBalanceAtProvided = data.liveBalanceAt !== undefined ? 1 : 0;
    const forceRole = data.forceRole === true ? 1 : 0;

    await this.db.run(sql`
      INSERT INTO addresses (
        address, role, label, source, hack_id, is_flagged_hacker, created_at, first_seen_at, last_seen_at,
        hop_from_hacker, expand_status, total_received_sats, live_balance_sats, live_balance_at
      ) VALUES (
        ${data.address}, ${role}, ${label}, ${source}, ${hackId}, ${isFlaggedHacker ? 1 : 0},
        ${ts}, ${ts}, ${ts}, ${hopFromHacker}, ${expandStatus}, ${totalReceivedSats},
        ${liveBalanceSats}, ${liveBalanceAt}
      )
      ON CONFLICT(address) DO UPDATE SET
        role = CASE
          WHEN ${forceRole} = 0 AND addresses.role IN ('hacker', 'downstream') AND excluded.role = 'victim' THEN addresses.role
          WHEN ${roleProvided} = 1 THEN excluded.role
          ELSE addresses.role END,
        label = CASE WHEN ${labelProvided} = 1 THEN excluded.label ELSE addresses.label END,
        source = CASE WHEN ${sourceProvided} = 1 THEN excluded.source ELSE addresses.source END,
        hack_id = CASE WHEN ${hackIdProvided} = 1 THEN excluded.hack_id ELSE addresses.hack_id END,
        is_flagged_hacker = CASE
          WHEN ${isFlaggedHackerProvided} = 1 THEN excluded.is_flagged_hacker
          ELSE addresses.is_flagged_hacker END,
        hop_from_hacker = CASE
          WHEN ${forceRole} = 0 AND addresses.role IN ('hacker', 'downstream') AND excluded.role = 'victim' THEN addresses.hop_from_hacker
          WHEN ${hopProvided} = 1 THEN excluded.hop_from_hacker
          ELSE addresses.hop_from_hacker END,
        expand_status = CASE
          WHEN ${expandStatusProvided} = 1 THEN excluded.expand_status
          ELSE addresses.expand_status END,
        total_received_sats = CASE
          WHEN ${totalReceivedProvided} = 1 THEN excluded.total_received_sats
          ELSE addresses.total_received_sats END,
        live_balance_sats = CASE
          WHEN ${liveBalanceSatsProvided} = 1 THEN excluded.live_balance_sats
          ELSE addresses.live_balance_sats END,
        live_balance_at = CASE
          WHEN ${liveBalanceAtProvided} = 1 THEN excluded.live_balance_at
          ELSE addresses.live_balance_at END,
        last_seen_at = ${ts}
    `);
    if (isFlaggedHackerProvided === 1) {
      const nextFlagged = isFlaggedHacker;
      if ((existing?.isFlaggedHacker ?? false) !== nextFlagged) {
        await this.invalidateFlaggedHackersCache();
      }
    }
    const updated = await this.getAddress(data.address);
    if (updated) {
      const before = existing ? isCrawlPendingEligible(existing.role, existing.expandStatus) : false;
      const after = isCrawlPendingEligible(updated.role, updated.expandStatus);
      await this.adjustCrawlPendingCount((after ? 1 : 0) - (before ? 1 : 0));
      await this.applyAddressStatsDelta(existing, updated);
      await this.maybeMarkMonitorSnapshotDirty(existing, updated);
    }
    return {
      previousLiveBalanceSats: existing?.liveBalanceSats ?? null,
      isFlaggedHacker: updated?.isFlaggedHacker ?? existing?.isFlaggedHacker ?? false,
    };
  }

  /** Insert address row only when absent; returns true when a new row was created. */
  async insertAddressIfMissing(data: AddressUpsertData): Promise<boolean> {
    const ts = now();
    const result = await this.db.run(sql`
      INSERT INTO addresses (
        address, role, label, source, hack_id, is_flagged_hacker, created_at, first_seen_at, last_seen_at,
        hop_from_hacker, expand_status, total_received_sats, live_balance_sats, live_balance_at
      ) VALUES (
        ${data.address},
        ${data.role ?? "unknown"},
        ${data.label !== undefined ? data.label : null},
        ${data.source ?? "derived"},
        ${data.hackId ?? "coldcard"},
        ${data.isFlaggedHacker ?? false ? 1 : 0},
        ${ts}, ${ts}, ${ts},
        ${data.hopFromHacker !== undefined ? data.hopFromHacker : null},
        ${data.expandStatus ?? "pending"},
        ${data.totalReceivedSats ?? 0},
        ${data.liveBalanceSats !== undefined ? data.liveBalanceSats : null},
        ${data.liveBalanceAt !== undefined ? data.liveBalanceAt : null}
      )
      ON CONFLICT(address) DO NOTHING
    `);
    const inserted = changesCount(result as { changes?: number; meta?: { changes?: number } }) > 0;
    if (inserted && isCrawlPendingEligible(data.role ?? "unknown", data.expandStatus ?? "pending")) {
      await this.adjustCrawlPendingCount(1);
    }
    if (inserted) {
      const row = await this.getAddress(data.address);
      if (row) {
        await this.applyAddressStatsDelta(undefined, row);
        await this.maybeMarkMonitorSnapshotDirty(undefined, row);
      }
    }
    return inserted;
  }

  async getAddress(address: string) {
    return await this.db.select().from(addresses).where(eq(addresses.address, address)).get();
  }

  async listAllAddresses() {
    return await this.db
      .select({
        address: addresses.address,
        role: addresses.role,
        isFlaggedHacker: addresses.isFlaggedHacker,
      })
      .from(addresses)
      .all();
  }

  private hackerListSelect() {
    return {
      address: addresses.address,
      role: addresses.role,
      label: addresses.label,
      source: addresses.source,
      hackId: addresses.hackId,
      isFlaggedHacker: addresses.isFlaggedHacker,
      totalReceivedSats: addresses.totalReceivedSats,
      liveBalanceSats: addresses.liveBalanceSats,
      liveBalanceAt: addresses.liveBalanceAt,
      lastGraphActivityAt: addresses.lastGraphActivityAt,
    };
  }

  async listHackers(q?: string, activeOnly?: boolean) {
    const conditions = [eq(addresses.isFlaggedHacker, true)];
    if (activeOnly) conditions.push(gt(addresses.totalReceivedSats, 0));
    const base = and(...conditions);
    const select = this.hackerListSelect();
    if (q?.trim()) {
      const pattern = `%${escapeLikePattern(q.trim())}%`;
      return await this.db
        .select(select)
        .from(addresses)
        .where(
          and(
            base,
            or(
              sql`${addresses.address} LIKE ${pattern} ESCAPE '\\'`,
              sql`${addresses.label} LIKE ${pattern} ESCAPE '\\'`,
            ),
          ),
        )
        .orderBy(desc(addresses.totalReceivedSats))
        .all();
    }
    return await this.db.select(select).from(addresses).where(base).orderBy(desc(addresses.totalReceivedSats)).all();
  }

  async invalidateFlaggedHackersCache(): Promise<void> {
    await this.updateSchedulerState({
      flaggedHackersCacheJson: null,
      flaggedHackersCacheAt: null,
    });
  }

  async refreshFlaggedHackersCache(): Promise<FlaggedHackerCacheEntry[]> {
    const rows = await this.listHackers();
    const at = now();
    await this.updateSchedulerState({
      flaggedHackersCacheJson: serializeFlaggedHackersCache(rows),
      flaggedHackersCacheAt: at,
    });
    return rows;
  }

  async listHackersCached(opts?: {
    maxAgeSec?: number;
    activeOnly?: boolean;
    q?: string;
  }): Promise<FlaggedHackerCacheEntry[]> {
    const maxAgeSec = opts?.maxAgeSec ?? FLAGGED_HACKERS_CACHE_DEFAULT_TTL_SEC;
    const filterOpts = { activeOnly: opts?.activeOnly, q: opts?.q };
    const state = await this.getSchedulerState();
    if (isCacheFresh(state?.flaggedHackersCacheAt, maxAgeSec)) {
      return filterFlaggedHackersCache(parseFlaggedHackersCache(state?.flaggedHackersCacheJson), filterOpts);
    }
    const rows = await this.refreshFlaggedHackersCache();
    return filterFlaggedHackersCache(rows, filterOpts);
  }

  private async executeSqlBatch(statements: ReturnType<typeof sql>[]): Promise<void> {
    if (statements.length === 0) return;
    const d1 = this.d1;
    const d1Batch = d1?.batch;
    if (d1 && d1Batch) {
      const dialect = new SQLiteAsyncDialect();
      const prepared = statements.map((statement) => {
        const query = dialect.sqlToQuery(statement);
        const stmt = d1.prepare(query.sql) as {
          bind(...values: unknown[]): { run(): Promise<unknown> };
        };
        return stmt.bind(...query.params);
      });
      await d1Batch.call(d1, prepared);
      return;
    }
    for (const statement of statements) {
      await this.db.run(statement);
    }
  }

  private async loadAddressesByList(addressList: string[]): Promise<Map<string, Address>> {
    const unique = [...new Set(addressList)].filter(Boolean);
    const out = new Map<string, Address>();
    if (unique.length === 0) return out;
    for (const chunk of chunkArray(unique, D1_IN_CLAUSE_CHUNK_SIZE)) {
      const rows = await this.db.select().from(addresses).where(inArray(addresses.address, chunk)).all();
      for (const row of rows) out.set(row.address, row);
    }
    return out;
  }

  async upsertAddressesBatch(rows: AddressUpsertData[]): Promise<void> {
    if (rows.length === 0) return;
    const ts = now();
    const beforeByAddress = await this.loadAddressesByList(rows.map((r) => r.address));
    let flaggedCacheDirty = false;
    for (let i = 0; i < rows.length; i += this.d1BatchSize) {
      const chunk = rows.slice(i, i + this.d1BatchSize);
      const statements = chunk.map((data) => {
        const role = data.role ?? "unknown";
        const label = data.label !== undefined ? data.label : null;
        const source = data.source ?? "derived";
        const hackId = data.hackId ?? "coldcard";
        const isFlaggedHacker = data.isFlaggedHacker ?? false;
        const hopFromHacker = data.hopFromHacker !== undefined ? data.hopFromHacker : null;
        const expandStatus = data.expandStatus ?? "pending";
        const totalReceivedSats = data.totalReceivedSats ?? 0;
        const liveBalanceSats = data.liveBalanceSats !== undefined ? data.liveBalanceSats : null;
        const liveBalanceAt = data.liveBalanceAt !== undefined ? data.liveBalanceAt : null;
        const roleProvided = data.role !== undefined ? 1 : 0;
        const labelProvided = data.label !== undefined ? 1 : 0;
        const sourceProvided = data.source !== undefined ? 1 : 0;
        const hackIdProvided = data.hackId !== undefined ? 1 : 0;
        const isFlaggedHackerProvided = data.isFlaggedHacker !== undefined ? 1 : 0;
        if (isFlaggedHackerProvided === 1) {
          const before = beforeByAddress.get(data.address);
          if ((before?.isFlaggedHacker ?? false) !== isFlaggedHacker) flaggedCacheDirty = true;
        }
        const hopProvided = data.hopFromHacker !== undefined ? 1 : 0;
        const expandStatusProvided = data.expandStatus !== undefined ? 1 : 0;
        const totalReceivedProvided = data.totalReceivedSats !== undefined ? 1 : 0;
        const liveBalanceSatsProvided = data.liveBalanceSats !== undefined ? 1 : 0;
        const liveBalanceAtProvided = data.liveBalanceAt !== undefined ? 1 : 0;
        const forceRole = data.forceRole === true ? 1 : 0;
        return sql`
          INSERT INTO addresses (
            address, role, label, source, hack_id, is_flagged_hacker, created_at, first_seen_at, last_seen_at,
            hop_from_hacker, expand_status, total_received_sats, live_balance_sats, live_balance_at
          ) VALUES (
            ${data.address}, ${role}, ${label}, ${source}, ${hackId}, ${isFlaggedHacker ? 1 : 0},
            ${ts}, ${ts}, ${ts}, ${hopFromHacker}, ${expandStatus}, ${totalReceivedSats},
            ${liveBalanceSats}, ${liveBalanceAt}
          )
          ON CONFLICT(address) DO UPDATE SET
            role = CASE
              WHEN ${forceRole} = 0 AND addresses.role IN ('hacker', 'downstream') AND excluded.role = 'victim' THEN addresses.role
              WHEN ${roleProvided} = 1 THEN excluded.role
              ELSE addresses.role END,
            label = CASE WHEN ${labelProvided} = 1 THEN excluded.label ELSE addresses.label END,
            source = CASE WHEN ${sourceProvided} = 1 THEN excluded.source ELSE addresses.source END,
            hack_id = CASE WHEN ${hackIdProvided} = 1 THEN excluded.hack_id ELSE addresses.hack_id END,
            is_flagged_hacker = CASE
              WHEN ${isFlaggedHackerProvided} = 1 THEN excluded.is_flagged_hacker
              ELSE addresses.is_flagged_hacker END,
            hop_from_hacker = CASE
              WHEN ${forceRole} = 0 AND addresses.role IN ('hacker', 'downstream') AND excluded.role = 'victim' THEN addresses.hop_from_hacker
              WHEN ${hopProvided} = 1 THEN excluded.hop_from_hacker
              ELSE addresses.hop_from_hacker END,
            expand_status = CASE
              WHEN ${expandStatusProvided} = 1 THEN excluded.expand_status
              ELSE addresses.expand_status END,
            total_received_sats = CASE
              WHEN ${totalReceivedProvided} = 1 THEN excluded.total_received_sats
              ELSE addresses.total_received_sats END,
            live_balance_sats = CASE
              WHEN ${liveBalanceSatsProvided} = 1 THEN excluded.live_balance_sats
              ELSE addresses.live_balance_sats END,
            live_balance_at = CASE
              WHEN ${liveBalanceAtProvided} = 1 THEN excluded.live_balance_at
              ELSE addresses.live_balance_at END,
            last_seen_at = ${ts}
        `;
      });
      await this.executeSqlBatch(statements);
    }
    if (flaggedCacheDirty) {
      await this.invalidateFlaggedHackersCache();
    }
    const afterByAddress = await this.loadAddressesByList(rows.map((r) => r.address));
    let crawlPendingDelta = 0;
    const seen = new Set<string>();
    for (let i = rows.length - 1; i >= 0; i--) {
      const address = rows[i]!.address;
      if (seen.has(address)) continue;
      seen.add(address);
      const before = beforeByAddress.get(address);
      const after = afterByAddress.get(address);
      const wasPending = before ? isCrawlPendingEligible(before.role, before.expandStatus) : false;
      const isPending = after ? isCrawlPendingEligible(after.role, after.expandStatus) : false;
      crawlPendingDelta += (isPending ? 1 : 0) - (wasPending ? 1 : 0);
      await this.applyAddressStatsDelta(before, after);
      await this.maybeMarkMonitorSnapshotDirty(before, after);
    }
    await this.adjustCrawlPendingCount(crawlPendingDelta);
  }

  async upsertEdgesBatch(rows: EdgeUpsertData[]): Promise<Set<string>> {
    const existingKeys = new Set<string>();
    if (rows.length === 0) return existingKeys;
    let totalInDelta = 0;
    let totalOutDelta = 0;
    for (let i = 0; i < rows.length; i += this.d1BatchSize) {
      const chunk = rows.slice(i, i + this.d1BatchSize);
      const trackedRows = chunk.filter(
        (row) => row.direction === "in_to_hacker" || row.direction === "out_from_hacker",
      );
      const oldEdgeByKey = new Map<string, { amountSats: number; direction: string }>();
      if (trackedRows.length > 0) {
        const txids = [...new Set(trackedRows.map((row) => row.txid))];
        const directions = [...new Set(trackedRows.map((row) => row.direction))];
        for (const txidChunk of chunkArray(txids, D1_IN_CLAUSE_CHUNK_SIZE)) {
          const existing = await this.db
            .select({
              fromAddress: edges.fromAddress,
              toAddress: edges.toAddress,
              txid: edges.txid,
              amountSats: edges.amountSats,
              direction: edges.direction,
            })
            .from(edges)
            .where(and(inArray(edges.txid, txidChunk), inArray(edges.direction, directions)))
            .all();
          for (const row of existing) {
            const key = `${row.fromAddress}|${row.toAddress}|${row.txid}`;
            existingKeys.add(key);
            oldEdgeByKey.set(key, {
              amountSats: row.amountSats,
              direction: row.direction,
            });
          }
        }
      }

      const statements = chunk.map((data) =>
        sql`
          INSERT INTO edges (
            from_address, to_address, txid, amount_sats, block_time, hop_from_hacker, direction,
            edge_kind, fanout_meta_json
          ) VALUES (
            ${data.fromAddress}, ${data.toAddress}, ${data.txid}, ${data.amountSats},
            ${data.blockTime ?? null}, ${data.hopFromHacker ?? null}, ${data.direction},
            ${data.edgeKind ?? null}, ${data.fanoutMetaJson ?? null}
          )
          ON CONFLICT(from_address, to_address, txid) DO UPDATE SET
            amount_sats = excluded.amount_sats,
            block_time = COALESCE(excluded.block_time, edges.block_time),
            hop_from_hacker = COALESCE(excluded.hop_from_hacker, edges.hop_from_hacker),
            direction = excluded.direction,
            edge_kind = COALESCE(excluded.edge_kind, edges.edge_kind),
            fanout_meta_json = COALESCE(excluded.fanout_meta_json, edges.fanout_meta_json)
        `,
      );
      await this.executeSqlBatch(statements);

      const deltaByHacker = new Map<string, number>();
      const deltaByInbound = new Map<string, number>();
      for (const row of chunk) {
        const key = `${row.fromAddress}|${row.toAddress}|${row.txid}`;
        const old = oldEdgeByKey.get(key);
        const oldAmount = old?.amountSats ?? 0;
        if (row.direction === "in_to_hacker") {
          totalInDelta += row.amountSats - oldAmount;
          const delta = row.amountSats - oldAmount;
          if (delta !== 0) {
            deltaByHacker.set(row.toAddress, (deltaByHacker.get(row.toAddress) ?? 0) + delta);
          }
        } else if (row.direction === "out_from_hacker") {
          totalOutDelta += row.amountSats;
          const delta = row.amountSats - oldAmount;
          if (delta !== 0) {
            deltaByInbound.set(row.toAddress, (deltaByInbound.get(row.toAddress) ?? 0) + delta);
          }
        }
      }
      for (const [hackerAddress, delta] of deltaByHacker) {
        await this.applyTotalReceivedDelta(hackerAddress, delta);
      }
      for (const [toAddress, delta] of deltaByInbound) {
        await this.applyInboundSatsDelta(toAddress, delta);
      }

      const newInToHacker = chunk.filter((row) => {
        if (row.direction !== "in_to_hacker") return false;
        const key = `${row.fromAddress}|${row.toAddress}|${row.txid}`;
        return !oldEdgeByKey.has(key);
      });
      if (newInToHacker.length > 0) {
        const hackerAddresses = [...new Set(newInToHacker.map((row) => row.toAddress))];
        const hackers = await this.db
          .select({
            address: addresses.address,
            hackId: addresses.hackId,
            isFlaggedHacker: addresses.isFlaggedHacker,
          })
          .from(addresses)
          .where(inArray(addresses.address, hackerAddresses))
          .all();
        const hackerByAddress = new Map(hackers.map((row) => [row.address, row]));
        for (const row of newInToHacker) {
          const hacker = hackerByAddress.get(row.toAddress);
          if (!hacker?.isFlaggedHacker) continue;
          const hackId = hacker.hackId ?? "coldcard";
          if (await this.tryInsertHackVictim(hackId, row.fromAddress)) {
            await this.adjustHackStatsCounter(hackId, "victimCount", 1);
          }
        }
      }

      for (const row of chunk) {
        if (row.direction !== "in_to_hacker") continue;
        const key = `${row.fromAddress}|${row.toAddress}|${row.txid}`;
        const oldAmount = oldEdgeByKey.get(key)?.amountSats ?? 0;
        try {
          await this.applyHackerVictimPeakDelta(
            row.toAddress,
            row.fromAddress,
            row.amountSats,
            oldAmount,
          );
        } catch {
          // peaks table not migrated yet
        }
      }
    }
    await this.adjustEdgeTotalsCounters(totalInDelta, totalOutDelta);
    return existingKeys;
  }

  private async applyHackerVictimPeakDelta(
    hackerAddress: string,
    fromAddress: string,
    newAmount: number,
    oldAmount: number,
  ): Promise<void> {
    if (newAmount <= 0 && oldAmount <= 0) return;

    if (newAmount >= oldAmount) {
      await this.db.run(sql`
        INSERT INTO hacker_victim_peaks (hacker_address, from_address, max_amount_sats)
        VALUES (${hackerAddress}, ${fromAddress}, ${newAmount})
        ON CONFLICT(hacker_address, from_address) DO UPDATE SET
          max_amount_sats = MAX(hacker_victim_peaks.max_amount_sats, excluded.max_amount_sats)
      `);
      return;
    }

    const peak = await this.db
      .select({ maxAmountSats: hackerVictimPeaks.maxAmountSats })
      .from(hackerVictimPeaks)
      .where(
        and(
          eq(hackerVictimPeaks.hackerAddress, hackerAddress),
          eq(hackerVictimPeaks.fromAddress, fromAddress),
        ),
      )
      .get();
    if (!peak || oldAmount < peak.maxAmountSats) return;

    const row = await this.db
      .select({ maxAmount: sql<number>`MAX(${edges.amountSats})` })
      .from(edges)
      .where(
        and(
          eq(edges.toAddress, hackerAddress),
          eq(edges.fromAddress, fromAddress),
          eq(edges.direction, "in_to_hacker"),
        ),
      )
      .get();
    const recomputed = row?.maxAmount ?? 0;
    if (recomputed <= 0) {
      await this.db.run(sql`
        DELETE FROM hacker_victim_peaks
        WHERE hacker_address = ${hackerAddress} AND from_address = ${fromAddress}
      `);
      return;
    }
    await this.db.run(sql`
      UPDATE hacker_victim_peaks
      SET max_amount_sats = ${recomputed}
      WHERE hacker_address = ${hackerAddress} AND from_address = ${fromAddress}
    `);
  }

  private async applyInboundSatsDelta(toAddress: string, deltaSats: number): Promise<void> {
    if (deltaSats === 0) return;
    const existing = await this.getAddress(toAddress);
    const state = await this.getSchedulerState();
    const maxDepth = state?.downstreamTreeMaxDepth ?? 0;
    const floor = state?.downstreamPollMinExpandSats ?? 0;
    const beforeInbound = existing?.inboundSats ?? 0;
    const afterInbound = beforeInbound + deltaSats;

    await this.db
      .update(addresses)
      .set({
        inboundSats: sql`${addresses.inboundSats} + ${deltaSats}`,
      })
      .where(eq(addresses.address, toAddress))
      .run();

    const minIntervalSec = state?.downstreamPollIntervalSec ?? 0;
    if (!existing || maxDepth <= 0 || minIntervalSec <= 0) return;
    if (!crossedMinExpandThreshold(beforeInbound, afterInbound, floor)) return;
    if (
      !isDownstreamPollEligibleAddress(
        existing.role,
        existing.expandStatus,
        existing.hopFromHacker,
        maxDepth,
        beforeInbound,
        0,
      )
    ) {
      return;
    }

    const sync = await this.getSyncState(toAddress);
    const cutoff = new Date(Date.now() - minIntervalSec * 1000).toISOString();
    const countsAsDue = !sync?.lastPolledAt || sync.lastPolledAt <= cutoff;
    if (!countsAsDue) return;

    const delta = afterInbound >= floor ? 1 : -1;
    const adjusted = await this.adjustPollDueCountDelta(delta, {
      maxDepth,
      minIntervalSec,
      minExpandSats: floor,
    });
    if (!adjusted) await this.markMonitorSnapshotDirty();
  }

  async addInboundSats(toAddress: string, deltaSats: number): Promise<void> {
    await this.applyInboundSatsDelta(toAddress, deltaSats);
  }

  async sumOutFromHacker(address: string): Promise<number> {
    const row = await this.db
      .select({ total: sql<number>`coalesce(sum(${edges.amountSats}), 0)` })
      .from(edges)
      .where(and(eq(edges.fromAddress, address), eq(edges.direction, "out_from_hacker")))
      .get();
    return Number(row?.total ?? 0);
  }

  private async applyTotalReceivedDelta(hackerAddress: string, deltaSats: number): Promise<void> {
    if (deltaSats === 0) return;
    const before = await this.db
      .select({
        hackId: addresses.hackId,
        isFlaggedHacker: addresses.isFlaggedHacker,
        totalReceivedSats: addresses.totalReceivedSats,
      })
      .from(addresses)
      .where(eq(addresses.address, hackerAddress))
      .get();
    const wasActive = before ? isHackerActive(before.isFlaggedHacker, before.totalReceivedSats) : false;
    await this.db
      .update(addresses)
      .set({
        totalReceivedSats: sql`${addresses.totalReceivedSats} + ${deltaSats}`,
      })
      .where(eq(addresses.address, hackerAddress))
      .run();
    const afterTotal = (before?.totalReceivedSats ?? 0) + deltaSats;
    const isActive = before ? isHackerActive(before.isFlaggedHacker, afterTotal) : false;
    if (wasActive !== isActive) {
      await this.adjustSchedulerCounter("hackerActiveCount", isActive ? 1 : -1);
      if (before?.isFlaggedHacker) {
        await this.adjustHackStatsCounter(before.hackId ?? "coldcard", "hackerCount", isActive ? 1 : -1);
      }
    }
    if (before?.isFlaggedHacker) {
      await this.adjustHackStatsCounter(before.hackId ?? "coldcard", "totalInSats", deltaSats);
    }
  }

  async recalcTotalReceivedFor(hackerAddresses: string[]): Promise<void> {
    const unique = [...new Set(hackerAddresses)];
    if (unique.length === 0) return;
    for (const hackerAddress of unique) {
      await this.recalcTotalReceived(hackerAddress);
    }
  }

  async upsertEdge(data: EdgeUpsertData) {
    await this.upsertEdgesBatch([data]);
  }

  async recalcTotalReceived(hackerAddress: string) {
    const before = await this.db
      .select({
        hackId: addresses.hackId,
        isFlaggedHacker: addresses.isFlaggedHacker,
        totalReceivedSats: addresses.totalReceivedSats,
      })
      .from(addresses)
      .where(eq(addresses.address, hackerAddress))
      .get();
    const row = await this.db
      .select({ total: sql<number>`coalesce(sum(${edges.amountSats}), 0)` })
      .from(edges)
      .where(and(eq(edges.toAddress, hackerAddress), eq(edges.direction, "in_to_hacker")))
      .get();
    const nextTotal = row?.total ?? 0;
    await this.db
      .update(addresses)
      .set({ totalReceivedSats: nextTotal })
      .where(eq(addresses.address, hackerAddress))
      .run();
    if (before?.isFlaggedHacker) {
      const delta = nextTotal - (before.totalReceivedSats ?? 0);
      if (delta !== 0) {
        await this.adjustHackStatsCounter(before.hackId ?? "coldcard", "totalInSats", delta);
      }
      const wasActive = isHackerActive(before.isFlaggedHacker, before.totalReceivedSats);
      const isActive = isHackerActive(before.isFlaggedHacker, nextTotal);
      if (wasActive !== isActive) {
        await this.adjustHackStatsCounter(before.hackId ?? "coldcard", "hackerCount", isActive ? 1 : -1);
      }
    }
  }

  async recalcInboundSatsFor(toAddresses: string[]): Promise<void> {
    const unique = [...new Set(toAddresses)].filter(Boolean);
    for (const toAddress of unique) {
      await this.recalcInboundSats(toAddress);
    }
  }

  async recalcInboundSats(toAddress: string): Promise<void> {
    const row = await this.db
      .select({ total: sql<number>`coalesce(sum(${edges.amountSats}), 0)` })
      .from(edges)
      .where(and(eq(edges.toAddress, toAddress), eq(edges.direction, "out_from_hacker")))
      .get();
    await this.db
      .update(addresses)
      .set({ inboundSats: row?.total ?? 0 })
      .where(eq(addresses.address, toAddress))
      .run();
  }

  async recalcAllTotalReceived() {
    for (const hacker of await this.listHackersCached()) {
      await this.recalcTotalReceived(hacker.address);
    }
  }

  async deleteHackTraceEdges() {
    await this.db
      .delete(edges)
      .where(or(eq(edges.direction, "in_to_hacker"), eq(edges.direction, "out_from_hacker")))
      .run();
    await this.db.run(sql`UPDATE addresses SET inbound_sats = 0`);
  }

  async listIndexedTxids() {
    return (await this.db.select({ txid: transactions.txid }).from(transactions).all()).map((r) => r.txid);
  }

  async resetHackerTotalReceived() {
    await this.db.update(addresses).set({ totalReceivedSats: 0 }).where(eq(addresses.isFlaggedHacker, true)).run();
  }

  async upsertTransaction(data: {
    txid: string;
    blockHeight?: number | null;
    blockTime?: string | null;
    feeSats?: number | null;
    opReturnDisplay?: string | null;
  }) {
    const opReturnProvided = data.opReturnDisplay !== undefined ? 1 : 0;
    await this.db.run(sql`
      INSERT INTO transactions (txid, block_height, block_time, fee_sats, op_return_display)
      VALUES (
        ${data.txid},
        ${data.blockHeight ?? null},
        ${data.blockTime ?? null},
        ${data.feeSats ?? null},
        ${data.opReturnDisplay ?? null}
      )
      ON CONFLICT(txid) DO UPDATE SET
        block_height = COALESCE(excluded.block_height, transactions.block_height),
        block_time = COALESCE(excluded.block_time, transactions.block_time),
        fee_sats = COALESCE(excluded.fee_sats, transactions.fee_sats),
        op_return_display = CASE
          WHEN transactions.op_return_display IS NOT NULL AND transactions.op_return_display != ''
            THEN transactions.op_return_display
          WHEN ${opReturnProvided} = 1 THEN excluded.op_return_display
          ELSE transactions.op_return_display
        END
    `);
  }

  async listTxidsMissingOpReturn(limit: number): Promise<string[]> {
    const rows = await this.db
      .select({ txid: transactions.txid })
      .from(transactions)
      .where(isNull(transactions.opReturnDisplay))
      .orderBy(asc(transactions.blockHeight), asc(transactions.txid))
      .limit(limit)
      .all();
    return rows.map((r) => r.txid);
  }

  async countTransactionsMissingOpReturn(): Promise<number> {
    const row = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(transactions)
      .where(isNull(transactions.opReturnDisplay))
      .get();
    return Number(row?.count ?? 0);
  }

  async hasTransactionsMissingOpReturn(): Promise<boolean> {
    const row = await this.db
      .select({ txid: transactions.txid })
      .from(transactions)
      .where(isNull(transactions.opReturnDisplay))
      .limit(1)
      .get();
    return row != null;
  }

  async getOpReturnDisplayByTxids(txids: string[]): Promise<Map<string, string>> {
    const unique = [...new Set(txids)];
    const out = new Map<string, string>();
    if (unique.length === 0) return out;

    for (const chunk of chunkArray(unique, D1_IN_CLAUSE_CHUNK_SIZE)) {
      const rows = await this.db
        .select({
          txid: transactions.txid,
          opReturnDisplay: transactions.opReturnDisplay,
        })
        .from(transactions)
        .where(inArray(transactions.txid, chunk))
        .all();
      for (const row of rows) {
        if (row.opReturnDisplay && row.opReturnDisplay !== "") {
          out.set(row.txid, row.opReturnDisplay);
        }
      }
    }
    return out;
  }

  async getEdgesForHacker(hacker: string) {
    return await this.db
      .select()
      .from(edges)
      .where(or(eq(edges.fromAddress, hacker), eq(edges.toAddress, hacker)))
      .all();
  }

  async getEdgesToAddress(address: string) {
    return await this.db.select().from(edges).where(eq(edges.toAddress, address)).all();
  }

  async getEdgesFromAddress(address: string) {
    return await this.db.select().from(edges).where(eq(edges.fromAddress, address)).all();
  }

  async countOutEdgesFromAddress(
    address: string,
    opts: { minEdgeSats?: number } = {},
  ): Promise<number> {
    const conditions = [eq(edges.fromAddress, address), eq(edges.direction, "out_from_hacker")];
    const minEdgeSats = opts.minEdgeSats ?? 0;
    if (minEdgeSats > 0) conditions.push(gte(edges.amountSats, minEdgeSats));
    const row = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(edges)
      .where(and(...conditions))
      .get();
    return Number(row?.count ?? 0);
  }

  async getOutEdgesFromAddress(
    address: string,
    opts: { minEdgeSats?: number; limit: number; after?: OutEdgeKeysetCursor },
  ): Promise<Edge[]> {
    const conditions = [eq(edges.fromAddress, address), eq(edges.direction, "out_from_hacker")];
    const minEdgeSats = opts.minEdgeSats ?? 0;
    if (minEdgeSats > 0) conditions.push(gte(edges.amountSats, minEdgeSats));
    if (opts.after) conditions.push(outEdgeKeysetAfter(opts.after));
    return await this.db
      .select()
      .from(edges)
      .where(and(...conditions))
      .orderBy(desc(edges.amountSats), asc(edges.toAddress))
      .limit(opts.limit)
      .all();
  }

  async getOutEdgesFromParents(
    parents: string[],
    opts: {
      minEdgeSats?: number;
      limit: number;
      after?: { parentIndex: number; amountSats: number; toAddress: string };
    },
  ): Promise<{ edges: Edge[]; nextAfter: { parentIndex: number; amountSats: number; toAddress: string } | null }> {
    const unique = [...new Set(parents)].filter(Boolean);
    const result: Edge[] = [];
    let parentIndex = opts.after?.parentIndex ?? 0;
    let edgeAfter: OutEdgeKeysetCursor | undefined =
      opts.after != null
        ? { amountSats: opts.after.amountSats, toAddress: opts.after.toAddress }
        : undefined;

    while (parentIndex < unique.length && result.length < opts.limit) {
      const parent = unique[parentIndex]!;
      const remaining = opts.limit - result.length;
      const rows = await this.getOutEdgesFromAddress(parent, {
        minEdgeSats: opts.minEdgeSats,
        limit: remaining,
        after: edgeAfter,
      });
      result.push(...rows);
      if (rows.length < remaining) {
        parentIndex++;
        edgeAfter = undefined;
      } else {
        const last = rows[rows.length - 1]!;
        return {
          edges: result,
          nextAfter: {
            parentIndex,
            amountSats: last.amountSats,
            toAddress: last.toAddress,
          },
        };
      }
    }

    return { edges: result, nextAfter: null };
  }

  async getAddressesMap(addressList: string[]): Promise<Map<string, Address>> {
    const unique = [...new Set(addressList)].filter(Boolean);
    const result = new Map<string, Address>();
    if (unique.length === 0) return result;
    for (const chunk of chunkArray(unique, D1_IN_CLAUSE_CHUNK_SIZE)) {
      const rows = await this.db.select().from(addresses).where(inArray(addresses.address, chunk)).all();
      for (const row of rows) result.set(row.address, row);
    }
    return result;
  }

  async getEdgesFromAddressesMap(fromAddresses: string[]): Promise<Map<string, Edge[]>> {
    const unique = [...new Set(fromAddresses)].filter(Boolean);
    const result = new Map<string, Edge[]>();
    if (unique.length === 0) return result;
    for (const addr of unique) result.set(addr, []);
    for (const chunk of chunkArray(unique, D1_IN_CLAUSE_CHUNK_SIZE)) {
      const rows = await this.db.select().from(edges).where(inArray(edges.fromAddress, chunk)).all();
      for (const row of rows) {
        const bucket = result.get(row.fromAddress);
        if (bucket) bucket.push(row);
      }
    }
    return result;
  }

  async getTransaction(txid: string) {
    return await this.db.select().from(transactions).where(eq(transactions.txid, txid)).get();
  }

  async getTransactionsByTxids(txids: string[]): Promise<Map<string, Transaction>> {
    const unique = [...new Set(txids)];
    const txById = new Map<string, Transaction>();
    if (unique.length === 0) return txById;

    for (const chunk of chunkArray(unique, D1_IN_CLAUSE_CHUNK_SIZE)) {
      const chunkRows = chunk;
      const rows = await this.db
        .select()
        .from(transactions)
        .where(inArray(transactions.txid, chunkRows))
        .all();
      for (const row of rows) {
        txById.set(row.txid, row);
      }
    }
    return txById;
  }

  async getVictimStats(hacker: string, minEdgeSats?: number) {
    const conditions = [eq(edges.toAddress, hacker), eq(edges.direction, "in_to_hacker")];
    if (minEdgeSats != null) {
      conditions.push(gte(edges.amountSats, minEdgeSats));
    }
    const row = await this.db
      .select({
        count: sql<number>`count(distinct ${edges.fromAddress})`,
        total: sql<number>`coalesce(sum(${edges.amountSats}), 0)`,
      })
      .from(edges)
      .where(and(...conditions))
      .get();
    return { childCount: row?.count ?? 0, totalSats: row?.total ?? 0 };
  }

  async listVictimsForHacker(hacker: string, limit = 100, minEdgeSats?: number) {
    const conditions = [eq(edges.toAddress, hacker), eq(edges.direction, "in_to_hacker")];
    if (minEdgeSats != null) {
      conditions.push(gte(edges.amountSats, minEdgeSats));
    }
    return await this.db
      .select({
        address: edges.fromAddress,
        amountSats: edges.amountSats,
        txid: edges.txid,
        blockTime: edges.blockTime,
      })
      .from(edges)
      .where(and(...conditions))
      .orderBy(desc(edges.amountSats))
      .limit(limit)
      .all();
  }

  /**
   * Distinct victim addresses with in_to_hacker edges into this hacker (for graph filtering).
   * Ordered by largest inbound amount so LIMIT keeps the most significant victims.
   */
  async getVictimAddressSetForHacker(
    hacker: string,
    limit = 1000,
    minEdgeSats?: number,
  ): Promise<Set<string>> {
    const cap = Math.max(0, Math.floor(limit));
    if (cap === 0) return new Set();

    const fromPeaks = await this.collectTopVictimAddressesFromPeaks(hacker, cap, minEdgeSats);
    if (fromPeaks != null) return fromPeaks;

    const scanned = await this.collectTopVictimAddressesByScan(hacker, cap, minEdgeSats);
    if (scanned != null) return scanned;

    return await this.collectTopVictimAddressesByGroupBy(hacker, cap, minEdgeSats);
  }

  private async collectTopVictimAddressesFromPeaks(
    hacker: string,
    limit: number,
    minEdgeSats?: number,
  ): Promise<Set<string> | null> {
    try {
      const conditions = [eq(hackerVictimPeaks.hackerAddress, hacker)];
      if (minEdgeSats != null) {
        conditions.push(gte(hackerVictimPeaks.maxAmountSats, minEdgeSats));
      }
      const rows = await this.db
        .select({ address: hackerVictimPeaks.fromAddress })
        .from(hackerVictimPeaks)
        .where(and(...conditions))
        .orderBy(desc(hackerVictimPeaks.maxAmountSats))
        .limit(limit)
        .all();
      if (rows.length > 0) return new Set(rows.map((row) => row.address));

      const edgeConditions = [eq(edges.toAddress, hacker), eq(edges.direction, "in_to_hacker")];
      if (minEdgeSats != null) edgeConditions.push(gte(edges.amountSats, minEdgeSats));
      const hasEdges = await this.db
        .select({ fromAddress: edges.fromAddress })
        .from(edges)
        .where(and(...edgeConditions))
        .limit(1)
        .get();
      return hasEdges == null ? new Set() : null;
    } catch {
      return null;
    }
  }

  /** Descending edge scan; returns null when a pathological fan-in needs GROUP BY fallback. */
  private async collectTopVictimAddressesByScan(
    hacker: string,
    limit: number,
    minEdgeSats?: number,
  ): Promise<Set<string> | null> {
    const conditions = [eq(edges.toAddress, hacker), eq(edges.direction, "in_to_hacker")];
    if (minEdgeSats != null) {
      conditions.push(gte(edges.amountSats, minEdgeSats));
    }

    let fetchLimit = limit * VICTIM_SCAN_FETCH_INITIAL_MULTIPLIER;
    const maxFetch = limit * VICTIM_SCAN_FETCH_MAX_MULTIPLIER;

    while (fetchLimit <= maxFetch) {
      const out = new Set<string>();
      const rows = await this.db
        .select({ address: edges.fromAddress })
        .from(edges)
        .where(and(...conditions))
        .orderBy(desc(edges.amountSats))
        .limit(fetchLimit)
        .all();

      for (const row of rows) {
        out.add(row.address);
        if (out.size >= limit) return out;
      }

      if (rows.length < fetchLimit) return out;

      fetchLimit *= 2;
    }

    return null;
  }

  private async collectTopVictimAddressesByGroupBy(
    hacker: string,
    limit: number,
    minEdgeSats?: number,
  ): Promise<Set<string>> {
    const conditions = [eq(edges.toAddress, hacker), eq(edges.direction, "in_to_hacker")];
    if (minEdgeSats != null) {
      conditions.push(gte(edges.amountSats, minEdgeSats));
    }
    const rows = await this.db
      .select({ address: edges.fromAddress })
      .from(edges)
      .where(and(...conditions))
      .groupBy(edges.fromAddress)
      .orderBy(desc(sql`max(${edges.amountSats})`))
      .limit(limit)
      .all();
    return new Set(rows.map((row) => row.address));
  }

  /** Addresses in the list that have any in_to_hacker edge (known victims). */
  async filterKnownVictimAddresses(addresses: string[]): Promise<Set<string>> {
    const unique = [...new Set(addresses)].filter(Boolean);
    const out = new Set<string>();
    if (unique.length === 0) return out;
    for (const chunk of chunkArray(unique, D1_IN_CLAUSE_CHUNK_SIZE)) {
      const rows = await this.db
        .selectDistinct({ fromAddress: edges.fromAddress })
        .from(edges)
        .where(and(inArray(edges.fromAddress, chunk), eq(edges.direction, "in_to_hacker")))
        .all();
      for (const row of rows) out.add(row.fromAddress);
    }
    return out;
  }

  /**
   * Subset of addresses that sent in_to_hacker into this hacker (optional amount floor).
   * Point-lookup by from_address IN (...); does not scan the hacker's full inbound set.
   */
  async filterVictimTargetsOfHacker(
    addresses: string[],
    hacker: string,
    minEdgeSats?: number,
  ): Promise<Set<string>> {
    const unique = [...new Set(addresses)].filter(Boolean);
    const out = new Set<string>();
    if (unique.length === 0) return out;
    for (const chunk of chunkArray(unique, D1_IN_CLAUSE_CHUNK_SIZE)) {
      const conditions = [
        inArray(edges.fromAddress, chunk),
        eq(edges.toAddress, hacker),
        eq(edges.direction, "in_to_hacker"),
      ];
      if (minEdgeSats != null) conditions.push(gte(edges.amountSats, minEdgeSats));
      const rows = await this.db
        .selectDistinct({ fromAddress: edges.fromAddress })
        .from(edges)
        .where(and(...conditions))
        .all();
      for (const row of rows) out.add(row.fromAddress);
    }
    return out;
  }

  /**
   * Payments back to this hacker's known victims at or above minEdgeSats.
   * One indexed read per destination (idx_edges_to_out_amount), not edge_kind,
   * so historical victim_dust refunds are included. Hard-capped for D1.
   * `victimAddresses` should be amount-ordered; only the first VICTIM_REFUND_PROBE_LIMIT are probed.
   */
  async listVictimRefundsForHacker(
    hacker: string,
    opts: { minEdgeSats?: number; limit?: number; victimAddresses?: readonly string[] } = {},
  ): Promise<Edge[]> {
    const floor = Math.max(0, Math.floor(opts.minEdgeSats ?? 0));
    const cap = Math.min(
      VICTIM_REFUND_GRAPH_LIMIT,
      Math.max(0, Math.floor(opts.limit ?? VICTIM_REFUND_GRAPH_LIMIT)),
    );
    if (cap === 0) return [];

    let unique: string[];
    if (opts.victimAddresses) {
      unique = [...new Set(opts.victimAddresses)].filter(Boolean).slice(0, VICTIM_REFUND_PROBE_LIMIT);
    } else {
      unique = [
        ...await this.getVictimAddressSetForHacker(hacker, VICTIM_REFUND_PROBE_LIMIT, floor),
      ];
    }
    if (unique.length === 0) return [];

    const collected: Edge[] = [];
    for (const toAddress of unique) {
      const conditions = [eq(edges.toAddress, toAddress), EDGE_DIRECTION_OUT_SQL];
      if (floor > 0) conditions.push(gte(edges.amountSats, floor));
      const rows = await this.db
        .select({
          id: edges.id,
          fromAddress: edges.fromAddress,
          toAddress: edges.toAddress,
          txid: edges.txid,
          amountSats: edges.amountSats,
          blockTime: edges.blockTime,
          hopFromHacker: edges.hopFromHacker,
          direction: edges.direction,
          edgeKind: edges.edgeKind,
          fanoutMetaJson: sql<string | null>`NULL`,
        })
        .from(edges)
        .where(and(...conditions))
        .orderBy(desc(edges.amountSats), asc(edges.fromAddress))
        .limit(cap)
        .all();
      collected.push(...rows);
    }

    collected.sort(
      (a, b) =>
        b.amountSats - a.amountSats ||
        a.toAddress.localeCompare(b.toAddress) ||
        a.fromAddress.localeCompare(b.fromAddress),
    );
    const seen = new Set<string>();
    const out: Edge[] = [];
    for (const row of collected) {
      const key = `${row.fromAddress}|${row.toAddress}|${row.txid}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(row);
      if (out.length >= cap) break;
    }
    return out;
  }

  /** True when address has any in_to_hacker edge (sent funds into a hacker). */
  async isKnownVictimAddress(address: string): Promise<boolean> {
    const row = await this.db
      .select({ fromAddress: edges.fromAddress })
      .from(edges)
      .where(and(eq(edges.fromAddress, address), eq(edges.direction, "in_to_hacker")))
      .limit(1)
      .get();
    return row != null;
  }

  /** True when address has in_to_hacker into any of the given flagged hackers. */
  async isVictimOfHackers(victimAddress: string, hackers: Set<string>): Promise<boolean> {
    if (hackers.size === 0) return false;
    const hackerList = [...hackers];
    for (const chunk of chunkArray(hackerList, D1_IN_CLAUSE_CHUNK_SIZE)) {
      const row = await this.db
        .select({ fromAddress: edges.fromAddress })
        .from(edges)
        .where(
          and(
            eq(edges.fromAddress, victimAddress),
            eq(edges.direction, "in_to_hacker"),
            inArray(edges.toAddress, chunk),
          ),
        )
        .limit(1)
        .get();
      if (row) return true;
    }
    return false;
  }

  /** Subset of addresses that are victims of any flagged hacker in the set. */
  async filterVictimsAmong(addresses: string[], hackers: Set<string>): Promise<Set<string>> {
    const unique = [...new Set(addresses)];
    if (unique.length === 0 || hackers.size === 0) return new Set();
    const hackerList = [...hackers];
    const victims = new Set<string>();
    for (const addrChunk of chunkArray(unique, D1_IN_CLAUSE_CHUNK_SIZE)) {
      for (const hackerChunk of chunkArray(hackerList, D1_IN_CLAUSE_CHUNK_SIZE)) {
        const rows = await this.db
          .selectDistinct({ fromAddress: edges.fromAddress })
          .from(edges)
          .where(
            and(
              inArray(edges.fromAddress, addrChunk),
              eq(edges.direction, "in_to_hacker"),
              inArray(edges.toAddress, hackerChunk),
            ),
          )
          .all();
        for (const row of rows) victims.add(row.fromAddress);
      }
    }
    return victims;
  }

  /** All inbound edges from a specific victim to a hacker (no amount floor or limit). */
  async listEdgesFromVictimToHacker(victim: string, hacker: string) {
    return await this.db
      .select({
        address: edges.fromAddress,
        amountSats: edges.amountSats,
        txid: edges.txid,
        blockTime: edges.blockTime,
      })
      .from(edges)
      .where(
        and(
          eq(edges.fromAddress, victim),
          eq(edges.toAddress, hacker),
          eq(edges.direction, "in_to_hacker"),
        ),
      )
      .orderBy(desc(edges.amountSats))
      .all();
  }

  async getBlockTimeByHeight(blockHeight: number) {
    const row = await this.db
      .select({ blockTime: transactions.blockTime })
      .from(transactions)
      .where(and(eq(transactions.blockHeight, blockHeight), isNotNull(transactions.blockTime)))
      .limit(1)
      .get();
    return row?.blockTime ?? null;
  }

  async getAddressDetailAggregates(address: string) {
    const outgoing = await this.db
      .select({
        count: sql<number>`count(*)`,
        total: sql<number>`coalesce(sum(${edges.amountSats}), 0)`,
      })
      .from(edges)
      .where(eq(edges.fromAddress, address))
      .get();
    const incoming = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(edges)
      .where(eq(edges.toAddress, address))
      .get();
    const self = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(edges)
      .where(and(eq(edges.fromAddress, address), eq(edges.toAddress, address)))
      .get();
    const fromCount = Number(outgoing?.count ?? 0);
    const toCount = Number(incoming?.count ?? 0);
    const selfCount = Number(self?.count ?? 0);
    return {
      outgoingEdgeCount: fromCount,
      totalSent: outgoing?.total ?? 0,
      relatedTxsTotal: fromCount + toCount - selfCount,
    };
  }

  private recentEdgeSelect() {
    return {
      fromAddress: edges.fromAddress,
      toAddress: edges.toAddress,
      txid: edges.txid,
      amountSats: edges.amountSats,
      blockTime: edges.blockTime,
      txBlockTime: transactions.blockTime,
      txBlockHeight: transactions.blockHeight,
    };
  }

  private async listRecentEdgesOnSide(address: string, side: "from" | "to", limit: number) {
    const where = side === "from" ? eq(edges.fromAddress, address) : eq(edges.toAddress, address);
    return await this.db
      .select(this.recentEdgeSelect())
      .from(edges)
      .leftJoin(transactions, eq(edges.txid, transactions.txid))
      .where(where)
      .orderBy(sql`coalesce(${transactions.blockTime}, ${edges.blockTime}) desc`)
      .limit(limit)
      .all();
  }

  async getRecentEdgesForAddress(address: string, limit = ADDRESS_DETAIL_TX_LIMIT) {
    const cap = Math.max(0, Math.floor(limit));
    if (cap === 0) return [];
    const [fromRows, toRows] = await Promise.all([
      this.listRecentEdgesOnSide(address, "from", cap),
      this.listRecentEdgesOnSide(address, "to", cap),
    ]);
    const seen = new Set<string>();
    const merged = [];
    for (const row of [...fromRows, ...toRows]) {
      const key = `${row.fromAddress}|${row.toAddress}|${row.txid}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(row);
    }
    merged.sort((a, b) => {
      const aKey = a.txBlockTime ?? a.blockTime ?? "";
      const bKey = b.txBlockTime ?? b.blockTime ?? "";
      return bKey.localeCompare(aKey);
    });
    return merged.slice(0, cap);
  }

  private async earliestTimedEdgeOnSide(address: string, side: "from" | "to") {
    const where = side === "from" ? eq(edges.fromAddress, address) : eq(edges.toAddress, address);
    return await this.db
      .select({
        txid: edges.txid,
        edgeBlockTime: edges.blockTime,
        txBlockTime: transactions.blockTime,
        txBlockHeight: transactions.blockHeight,
      })
      .from(edges)
      .leftJoin(transactions, eq(edges.txid, transactions.txid))
      .where(
        and(
          where,
          or(
            isNotNull(transactions.blockHeight),
            isNotNull(transactions.blockTime),
            isNotNull(edges.blockTime),
          ),
        ),
      )
      .orderBy(
        sql`coalesce(${transactions.blockHeight}, 2147483647) asc`,
        sql`coalesce(${transactions.blockTime}, ${edges.blockTime}, '9999') asc`,
      )
      .limit(1)
      .get();
  }

  async resolveHackTimingForAddress(address: string) {
    const [fromRow, toRow] = await Promise.all([
      this.earliestTimedEdgeOnSide(address, "from"),
      this.earliestTimedEdgeOnSide(address, "to"),
    ]);
    const row = earlierHackTiming(fromRow, toRow);

    if (!row) {
      return {
        hackOccurredAt: null as string | null,
        hackBlockHeight: null as number | null,
        hackTxid: null as string | null,
      };
    }

    const hackBlockHeight = row.txBlockHeight ?? null;
    let hackOccurredAt = row.txBlockTime ?? row.edgeBlockTime ?? null;
    if (!hackOccurredAt && hackBlockHeight != null) {
      hackOccurredAt = await this.getBlockTimeByHeight(hackBlockHeight);
    }

    return { hackOccurredAt, hackBlockHeight, hackTxid: row.txid };
  }

  /** Spend-side txids for one or more addresses, latest first, deduped, capped. */
  async listSpendTxidsOrderedForAddresses(
    spenderAddresses: string[],
    limit = OP_RETURN_SPEND_TX_LIMIT,
  ): Promise<string[]> {
    const unique = [...new Set(spenderAddresses)];
    if (unique.length === 0) return [];

    const sqlLimit = Math.max(limit * 3, limit);
    const rows: Array<{
      txid: string;
      txBlockHeight: number | null;
      txBlockTime: string | null;
      edgeBlockTime: string | null;
    }> = [];

    for (const chunk of chunkArray(unique, D1_IN_CLAUSE_CHUNK_SIZE)) {
      const part = await this.db
        .select({
          txid: edges.txid,
          txBlockHeight: transactions.blockHeight,
          txBlockTime: transactions.blockTime,
          edgeBlockTime: edges.blockTime,
        })
        .from(edges)
        .leftJoin(transactions, eq(edges.txid, transactions.txid))
        .where(inArray(edges.fromAddress, chunk))
        .orderBy(
          desc(sql`coalesce(${transactions.blockHeight}, 0)`),
          desc(sql`coalesce(${transactions.blockTime}, ${edges.blockTime}, '')`),
        )
        .limit(sqlLimit)
        .all();
      rows.push(...part);
    }

    rows.sort((a, b) => {
      const heightA = a.txBlockHeight ?? 0;
      const heightB = b.txBlockHeight ?? 0;
      if (heightB !== heightA) return heightB - heightA;
      const timeA = a.txBlockTime ?? a.edgeBlockTime ?? "";
      const timeB = b.txBlockTime ?? b.edgeBlockTime ?? "";
      return timeB.localeCompare(timeA);
    });

    const seen = new Set<string>();
    const txids: string[] = [];
    for (const row of rows) {
      if (seen.has(row.txid)) continue;
      seen.add(row.txid);
      txids.push(row.txid);
      if (txids.length >= limit) break;
    }
    return txids;
  }

  /** Incoming funding txids (out_from_hacker edges to this address), latest first, deduped. */
  async listIncomingOutFromHackerTxids(
    address: string,
    limit = OP_RETURN_SPEND_TX_LIMIT,
  ): Promise<string[]> {
    const sqlLimit = Math.max(limit * 3, limit);
    const rows = await this.db
      .select({
        txid: edges.txid,
        txBlockHeight: transactions.blockHeight,
        txBlockTime: transactions.blockTime,
        edgeBlockTime: edges.blockTime,
      })
      .from(edges)
      .leftJoin(transactions, eq(edges.txid, transactions.txid))
      .where(
        and(
          eq(edges.toAddress, address),
          eq(edges.direction, "out_from_hacker"),
          or(
            isNull(edges.edgeKind),
            and(ne(edges.edgeKind, "victim_dust"), ne(edges.edgeKind, "victim_refund")),
          ),
        ),
      )
      .orderBy(
        desc(sql`coalesce(${transactions.blockHeight}, 0)`),
        desc(sql`coalesce(${transactions.blockTime}, ${edges.blockTime}, '')`),
      )
      .limit(sqlLimit)
      .all();

    const seen = new Set<string>();
    const txids: string[] = [];
    for (const row of rows) {
      if (seen.has(row.txid)) continue;
      seen.add(row.txid);
      txids.push(row.txid);
      if (txids.length >= limit) break;
    }
    return txids;
  }

  /** Spend-side txids keyed by from_address, latest first, deduped, capped per address. */
  async listSpendTxidsByAddress(
    spenderAddresses: string[],
    limitPer = OP_RETURN_SPEND_TX_LIMIT,
  ): Promise<Map<string, string[]>> {
    const unique = [...new Set(spenderAddresses)].filter(Boolean);
    const byAddr = new Map<string, string[]>();
    if (unique.length === 0) return byAddr;

    const sqlLimit = Math.max(limitPer * 3, limitPer);
    type SpendRow = {
      fromAddress: string;
      txid: string;
      txBlockHeight: number | null;
      txBlockTime: string | null;
      edgeBlockTime: string | null;
    };
    const rows: SpendRow[] = [];
    for (const chunk of chunkArray(unique, D1_IN_CLAUSE_CHUNK_SIZE)) {
      const part = await this.db
        .select({
          fromAddress: edges.fromAddress,
          txid: edges.txid,
          txBlockHeight: transactions.blockHeight,
          txBlockTime: transactions.blockTime,
          edgeBlockTime: edges.blockTime,
        })
        .from(edges)
        .leftJoin(transactions, eq(edges.txid, transactions.txid))
        .where(inArray(edges.fromAddress, chunk))
        .orderBy(
          desc(sql`coalesce(${transactions.blockHeight}, 0)`),
          desc(sql`coalesce(${transactions.blockTime}, ${edges.blockTime}, '')`),
        )
        .limit(sqlLimit * chunk.length)
        .all();
      rows.push(...part);
    }

    rows.sort((a, b) => {
      const heightA = a.txBlockHeight ?? 0;
      const heightB = b.txBlockHeight ?? 0;
      if (heightB !== heightA) return heightB - heightA;
      const timeA = a.txBlockTime ?? a.edgeBlockTime ?? "";
      const timeB = b.txBlockTime ?? b.edgeBlockTime ?? "";
      return timeB.localeCompare(timeA);
    });

    const seen = new Map<string, Set<string>>();
    for (const row of rows) {
      const list = byAddr.get(row.fromAddress) ?? [];
      if (list.length >= limitPer) continue;
      const used = seen.get(row.fromAddress) ?? new Set<string>();
      if (used.has(row.txid)) continue;
      used.add(row.txid);
      seen.set(row.fromAddress, used);
      list.push(row.txid);
      byAddr.set(row.fromAddress, list);
    }
    return byAddr;
  }

  /** Incoming funding txids keyed by to_address, latest first, deduped, capped per address. */
  async listIncomingOutFromHackerTxidsByAddress(
    addresses: string[],
    limitPer = OP_RETURN_SPEND_TX_LIMIT,
  ): Promise<Map<string, string[]>> {
    const unique = [...new Set(addresses)].filter(Boolean);
    const byAddr = new Map<string, string[]>();
    if (unique.length === 0) return byAddr;

    const sqlLimit = Math.max(limitPer * 3, limitPer);
    type InRow = {
      toAddress: string;
      txid: string;
      txBlockHeight: number | null;
      txBlockTime: string | null;
      edgeBlockTime: string | null;
    };
    const rows: InRow[] = [];
    for (const chunk of chunkArray(unique, D1_IN_CLAUSE_CHUNK_SIZE)) {
      const part = await this.db
        .select({
          toAddress: edges.toAddress,
          txid: edges.txid,
          txBlockHeight: transactions.blockHeight,
          txBlockTime: transactions.blockTime,
          edgeBlockTime: edges.blockTime,
        })
        .from(edges)
        .leftJoin(transactions, eq(edges.txid, transactions.txid))
        .where(
          and(
            inArray(edges.toAddress, chunk),
            eq(edges.direction, "out_from_hacker"),
            or(
              isNull(edges.edgeKind),
              and(ne(edges.edgeKind, "victim_dust"), ne(edges.edgeKind, "victim_refund")),
            ),
          ),
        )
        .orderBy(
          desc(sql`coalesce(${transactions.blockHeight}, 0)`),
          desc(sql`coalesce(${transactions.blockTime}, ${edges.blockTime}, '')`),
        )
        .limit(sqlLimit * chunk.length)
        .all();
      rows.push(...part);
    }

    rows.sort((a, b) => {
      const heightA = a.txBlockHeight ?? 0;
      const heightB = b.txBlockHeight ?? 0;
      if (heightB !== heightA) return heightB - heightA;
      const timeA = a.txBlockTime ?? a.edgeBlockTime ?? "";
      const timeB = b.txBlockTime ?? b.edgeBlockTime ?? "";
      return timeB.localeCompare(timeA);
    });

    const seen = new Map<string, Set<string>>();
    for (const row of rows) {
      const list = byAddr.get(row.toAddress) ?? [];
      if (list.length >= limitPer) continue;
      const used = seen.get(row.toAddress) ?? new Set<string>();
      if (used.has(row.txid)) continue;
      used.add(row.txid);
      seen.set(row.toAddress, used);
      list.push(row.txid);
      byAddr.set(row.toAddress, list);
    }
    return byAddr;
  }

  async resolveOpReturnFromSpenders(
    spenderAddresses: string[],
  ): Promise<{ opReturn: string | null; opReturnTxid: string | null }> {
    const txids = await this.listSpendTxidsOrderedForAddresses(spenderAddresses);
    if (txids.length === 0) {
      return { opReturn: null, opReturnTxid: null };
    }
    const displays = await this.getOpReturnDisplayByTxids(txids);
    for (const txid of txids) {
      const text = displays.get(txid);
      if (text) {
        return { opReturn: text, opReturnTxid: txid };
      }
    }
    return { opReturn: null, opReturnTxid: null };
  }

  async resolveOpReturnSegments(address: string): Promise<OpReturnSegment[]> {
    const segments: OpReturnSegment[] = [];

    const own = await this.resolveOpReturnFromSpenders([address]);
    if (own.opReturn && own.opReturnTxid) {
      segments.push({ text: own.opReturn, txid: own.opReturnTxid, kind: "own" });
    }

    const addr = await this.getAddress(address);
    if (addr?.role === "downstream" && !(await this.isKnownVictimAddress(address))) {
      const incomingTxids = await this.listIncomingOutFromHackerTxids(address);
      if (incomingTxids.length > 0) {
        const displays = await this.getOpReturnDisplayByTxids(incomingTxids);
        for (const txid of incomingTxids) {
          const text = displays.get(txid);
          if (text) {
            segments.push({ text, txid, kind: "incoming" });
            break;
          }
        }
      }
    }

    return dedupeOpReturnSegments(segments);
  }

  async resolveOpReturnForAddress(address: string): Promise<{
    opReturn: string | null;
    opReturnTruncated: boolean;
    opReturnTxid: string | null;
  }> {
    const segments = await this.resolveOpReturnSegments(address);
    if (segments.length > 0) {
      const combined = combineOpReturnSegments(segments);
      return {
        opReturn: combined.opReturn,
        opReturnTruncated: combined.opReturnTruncated,
        opReturnTxid: combined.opReturnTxid,
      };
    }

    const addr = await this.getAddress(address);
    if (!addr?.isFlaggedHacker) {
      return { opReturn: null, opReturnTruncated: false, opReturnTxid: null };
    }

    const downstreamRows = await this.db
      .selectDistinct({ toAddress: edges.toAddress })
      .from(edges)
      .where(and(eq(edges.fromAddress, address), eq(edges.direction, "out_from_hacker")))
      .all();

    for (const row of downstreamRows) {
      const downstreamSegments = await this.resolveOpReturnSegments(row.toAddress);
      if (downstreamSegments.length > 0) {
        const combined = combineOpReturnSegments(downstreamSegments);
        return {
          opReturn: combined.opReturn,
          opReturnTruncated: combined.opReturnTruncated,
          opReturnTxid: combined.opReturnTxid,
        };
      }
    }

    return { opReturn: null, opReturnTruncated: false, opReturnTxid: null };
  }

  async resolveOpReturnForAddresses(addresses: string[]): Promise<
    Map<string, { opReturn: string | null; opReturnTruncated: boolean; opReturnTxid: string | null }>
  > {
    const unique = [...new Set(addresses)].filter(Boolean);
    const result = new Map<
      string,
      { opReturn: string | null; opReturnTruncated: boolean; opReturnTxid: string | null }
    >();
    const empty = { opReturn: null, opReturnTruncated: false, opReturnTxid: null };
    for (const addr of unique) result.set(addr, empty);
    if (unique.length === 0) return result;

    const addrMap = await this.getAddressesMap(unique);
    const spendByAddr = await this.listSpendTxidsByAddress(unique);
    const spendDisplays = await this.getOpReturnDisplayByTxids([...spendByAddr.values()].flat());

    const segmentsByAddr = new Map<string, OpReturnSegment[]>();
    for (const addr of unique) {
      const segs: OpReturnSegment[] = [];
      for (const txid of spendByAddr.get(addr) ?? []) {
        const text = spendDisplays.get(txid);
        if (text) {
          segs.push({ text, txid, kind: "own" });
          break;
        }
      }
      segmentsByAddr.set(addr, segs);
    }

    const downstreamAddrs = unique.filter((addr) => addrMap.get(addr)?.role === "downstream");
    const victims = await this.filterKnownVictimAddresses(downstreamAddrs);
    const incomingCandidates = downstreamAddrs.filter((addr) => !victims.has(addr));
    const incomingByAddr = await this.listIncomingOutFromHackerTxidsByAddress(incomingCandidates);
    const inDisplays = await this.getOpReturnDisplayByTxids([...incomingByAddr.values()].flat());
    for (const addr of incomingCandidates) {
      const segs = segmentsByAddr.get(addr) ?? [];
      for (const txid of incomingByAddr.get(addr) ?? []) {
        const text = inDisplays.get(txid);
        if (text) {
          segs.push({ text, txid, kind: "incoming" });
          break;
        }
      }
      segmentsByAddr.set(addr, segs);
    }

    for (const addr of unique) {
      const segs = dedupeOpReturnSegments(segmentsByAddr.get(addr) ?? []);
      if (segs.length === 0) continue;
      const combined = combineOpReturnSegments(segs);
      result.set(addr, {
        opReturn: combined.opReturn,
        opReturnTruncated: combined.opReturnTruncated,
        opReturnTxid: combined.opReturnTxid,
      });
    }
    return result;
  }

  async getAddressDetail(address: string) {
    const addr = await this.getAddress(address);
    if (!addr) return null;

    const { outgoingEdgeCount, totalSent, relatedTxsTotal } =
      await this.getAddressDetailAggregates(address);
    const recentEdges = await this.getRecentEdgesForAddress(address, ADDRESS_DETAIL_TX_LIMIT);

    const missingTxids = recentEdges
      .filter((e) => e.txBlockTime == null && e.blockTime == null)
      .map((e) => e.txid);
    const txById = await this.getTransactionsByTxids(missingTxids);

    const relatedTxs = recentEdges.map((e) => {
      const tx = txById.get(e.txid);
      return {
        txid: e.txid,
        blockTime: e.txBlockTime ?? e.blockTime ?? tx?.blockTime ?? null,
        amountSats: e.amountSats,
        direction: e.fromAddress === address ? "out" : "in",
        counterparty: e.fromAddress === address ? e.toAddress : e.fromAddress,
      };
    });

    const { hackOccurredAt, hackBlockHeight, hackTxid } = await this.resolveHackTimingForAddress(address);
    const { opReturn, opReturnTruncated, opReturnTxid } = await this.resolveOpReturnForAddress(address);
    return {
      address: addr,
      totalSent,
      relatedTxs,
      outgoingEdgeCount,
      relatedTxsTotal,
      hackOccurredAt,
      hackBlockHeight,
      hackTxid,
      opReturn,
      opReturnTruncated,
      opReturnTxid,
    };
  }

  async listHackersForVictim(victim: string, minEdgeSats?: number) {
    const conditions = [
      eq(edges.fromAddress, victim),
      eq(edges.direction, "in_to_hacker"),
    ];
    if (minEdgeSats != null) {
      conditions.push(gte(edges.amountSats, minEdgeSats));
    }
    const rows = await this.db
      .select({
        hackerAddress: edges.toAddress,
        amountSats: edges.amountSats,
        txid: edges.txid,
        blockTime: edges.blockTime,
      })
      .from(edges)
      .innerJoin(addresses, eq(edges.toAddress, addresses.address))
      .where(and(...conditions, eq(addresses.isFlaggedHacker, true)))
      .orderBy(desc(edges.amountSats))
      .all();

    const byHacker = new Map<
      string,
      {
        address: string;
        label: string | null;
        totalSats: number;
        edges: Array<{ txid: string; amountSats: number; blockTime: string | null }>;
      }
    >();

    for (const row of rows) {
      let entry = byHacker.get(row.hackerAddress);
      if (!entry) {
        entry = {
          address: row.hackerAddress,
          label: null,
          totalSats: 0,
          edges: [],
        };
        byHacker.set(row.hackerAddress, entry);
      }
      entry.totalSats += row.amountSats;
      entry.edges.push({
        txid: row.txid,
        amountSats: row.amountSats,
        blockTime: row.blockTime,
      });
    }

    const hackerAddrMap = await this.getAddressesMap([...byHacker.keys()]);
    for (const entry of byHacker.values()) {
      entry.label = hackerAddrMap.get(entry.address)?.label ?? null;
    }

    return [...byHacker.values()].sort((a, b) => b.totalSats - a.totalSats);
  }

  async enqueueJob(
    type: string,
    payload: Record<string, unknown>,
    priority: number,
    runAfter?: string,
    opts?: EnqueueJobOptions,
  ): Promise<number | null> {
    if (!(await this.shouldAllowEnqueue(type, payload, opts))) return null;
    const result = await this.db
      .insert(jobs)
      .values({
        type,
        payloadJson: JSON.stringify(payload),
        status: "pending",
        priority,
        runAfter: runAfter ?? now(),
        createdAt: now(),
      })
      .run();
    await this.afterJobInserted(type);
    return lastInsertId(result as { lastInsertRowid?: number | bigint; meta?: { last_row_id?: number } });
  }

  /**
   * Enqueue only when no matching active job exists (atomic INSERT ... WHERE NOT EXISTS).
   * Returns job id when inserted, null when skipped.
   */
  async enqueueJobIfAbsent(
    type: string,
    payload: Record<string, unknown>,
    priority: number,
    runAfter?: string,
    opts?: { dedupeTypes?: string[]; address?: string; bypassQueueCap?: boolean },
  ): Promise<number | null> {
    if (!(await this.shouldAllowEnqueue(type, payload, opts))) return null;
    const dedupeTypes = opts?.dedupeTypes ?? [type];
    const address =
      opts?.address ?? (typeof payload.address === "string" ? payload.address : undefined);
    const payloadJson = JSON.stringify(payload);
    const runAt = runAfter ?? now();
    const createdAt = now();
    const typeList = sql.join(dedupeTypes.map((t) => sql`${t}`), sql`, `);
    const existsPred = address
      ? sql`type IN (${typeList})
          AND status IN ('pending', 'running')
          AND json_extract(payload_json, '$.address') = ${address}`
      : sql`type IN (${typeList})
          AND status IN ('pending', 'running')`;

    const result = await this.db.run(sql`
      INSERT INTO jobs (type, payload_json, status, priority, run_after, created_at)
      SELECT ${type}, ${payloadJson}, 'pending', ${priority}, ${runAt}, ${createdAt}
      WHERE NOT EXISTS (
        SELECT 1 FROM jobs
        WHERE ${existsPred}
      )
    `);

    if (changesCount(result as { changes?: number; meta?: { changes?: number } }) === 0) {
      return null;
    }
    await this.afterJobInserted(type);
    return lastInsertId(result as { lastInsertRowid?: number | bigint; meta?: { last_row_id?: number } });
  }

  async countActiveJobs(type: string) {
    const field = cachedActiveJobCountField(type);
    if (field) {
      const state = await this.getSchedulerState();
      return Number(state?.[field] ?? 0);
    }
    const row = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(jobs)
      .where(and(eq(jobs.type, type), JOB_STATUS_ACTIVE_SQL))
      .get();
    return row?.count ?? 0;
  }

  async hasActiveJob(type: string): Promise<boolean> {
    const row = await this.db
      .select({ ok: sql`1` })
      .from(jobs)
      .where(and(eq(jobs.type, type), JOB_STATUS_ACTIVE_SQL))
      .limit(1)
      .get();
    return row != null;
  }

  async countActiveJobsForAddress(type: string, address: string): Promise<number> {
    const cap =
      type === "expand_downstream" ? this.maxPendingExpandPerAddress + 1 : Number.MAX_SAFE_INTEGER;
    const rows = await this.db
      .select({ ok: sql`1` })
      .from(jobs)
      .where(and(eq(jobs.type, type), JOB_STATUS_ACTIVE_SQL, jobPayloadAddressEq(address)))
      .limit(cap)
      .all();
    return rows.length;
  }

  async hasPendingJob(type: string, address?: string) {
    const conditions = [eq(jobs.type, type), JOB_STATUS_ACTIVE_SQL];
    if (address) {
      // Address must be pre-validated by API; bind as parameter (no raw SQL concat of user input).
      conditions.push(jobPayloadAddressEq(address));
    }
    const row = await this.db
      .select({ ok: sql`1` })
      .from(jobs)
      .where(and(...conditions))
      .limit(1)
      .get();
    return row != null;
  }

  /** Raise priority (and optionally stamp ops opsPriority) on pending expand_downstream for one address. */
  async bumpPendingExpandDownstream(
    address: string,
    priority: number,
    opts?: { stampOps?: boolean },
  ): Promise<{ updated: number; jobIds: number[] }> {
    const stampOps = opts?.stampOps !== false;
    const rows = await this.db
      .select({ id: jobs.id, payloadJson: jobs.payloadJson })
      .from(jobs)
      .where(
        and(
          eq(jobs.type, "expand_downstream"),
          JOB_STATUS_PENDING_SQL,
          jobPayloadAddressEq(address),
        ),
      )
      .all();

    const jobIds: number[] = [];
    for (const row of rows) {
      let payloadJson = row.payloadJson;
      if (stampOps) {
        const payload = JSON.parse(row.payloadJson) as Record<string, unknown>;
        payload.ops = true;
        payload.opsPriority = priority;
        payloadJson = JSON.stringify(payload);
      }
      const result = await this.db
        .update(jobs)
        .set({ priority, payloadJson })
        .where(and(eq(jobs.id, row.id), JOB_STATUS_PENDING_SQL))
        .run();
      if (changesCount(result as { changes?: number; meta?: { changes?: number } }) > 0) {
        jobIds.push(row.id);
      }
    }
    return { updated: jobIds.length, jobIds };
  }

  /**
   * Sliding fixed window counter. Returns whether the request is allowed under `limit`
   * within `windowSec`, and seconds until the window resets when denied.
   */
  async consumeRateLimit(
    key: string,
    limit: number,
    windowSec: number,
  ): Promise<{ allowed: boolean; retryAfterSec: number }> {
    const ts = Date.now();
    const windowMs = Math.max(1, windowSec) * 1000;
    const windowStart = new Date(ts).toISOString();

    const reset = await this.db.run(sql`
      UPDATE rate_limits
      SET window_start = ${windowStart}, count = 1
      WHERE key = ${key}
        AND (unixepoch(${windowStart}) - unixepoch(window_start)) * 1000 >= ${windowMs}
    `);
    if (changesCount(reset as { changes?: number; meta?: { changes?: number } }) > 0) {
      return { allowed: true, retryAfterSec: 0 };
    }

    const inserted = await this.db.run(sql`
      INSERT OR IGNORE INTO rate_limits (key, window_start, count)
      VALUES (${key}, ${windowStart}, 1)
    `);
    if (changesCount(inserted as { changes?: number; meta?: { changes?: number } }) > 0) {
      return { allowed: true, retryAfterSec: 0 };
    }

    const incremented = await this.db.run(sql`
      UPDATE rate_limits
      SET count = count + 1
      WHERE key = ${key}
        AND count < ${limit}
        AND (unixepoch(${windowStart}) - unixepoch(window_start)) * 1000 < ${windowMs}
    `);
    if (changesCount(incremented as { changes?: number; meta?: { changes?: number } }) > 0) {
      return { allowed: true, retryAfterSec: 0 };
    }

    const row = await this.db.select().from(rateLimits).where(eq(rateLimits.key, key)).get();
    const windowStartMs = row ? new Date(row.windowStart).getTime() : ts;
    const retryAfterSec = Math.max(1, Math.ceil((windowStartMs + windowMs - ts) / 1000));
    return { allowed: false, retryAfterSec };
  }

  private async markJobRunning(id: number, ts: string): Promise<Job | null> {
    const claimed = await this.db
      .update(jobs)
      .set({ status: "running", startedAt: ts, completedAt: null })
      .where(and(eq(jobs.id, id), JOB_STATUS_PENDING_SQL))
      .run();
    if (changesCount(claimed as { changes?: number; meta?: { changes?: number } }) === 0) {
      return null;
    }
    await this.adjustPendingJobCount(-1);
    const job = await this.getJob(id);
    if (!job) return null;
    return { ...job, status: "running" as const, startedAt: ts, completedAt: null };
  }

  async claimNextJob(ageBoost?: ClaimAgeBoost) {
    const ts = now();
    const head = await this.db
      .select({
        id: jobs.id,
        type: jobs.type,
        priority: jobs.priority,
        runAfter: jobs.runAfter,
        createdAt: jobs.createdAt,
      })
      .from(jobs)
      .where(and(JOB_STATUS_PENDING_SQL, lte(jobs.runAfter, ts)))
      .orderBy(...jobClaimOrderBy(ageBoost, ts))
      .limit(1)
      .get();
    if (!head) return null;
    return await this.markJobRunning(head.id, ts);
  }

  /** Force-claim oldest maint/cosmetic job that has waited at least minWaitSec. */
  async claimOldestMaintCosmeticJob(
    minWaitSec: number,
    opts?: { excludeIds?: number[]; eligibleTypes?: readonly string[] },
  ): Promise<Job | null> {
    if (minWaitSec <= 0) return null;
    const ts = now();
    const types = opts?.eligibleTypes ?? MAINT_COSMETIC_JOB_TYPES;
    const conditions = [
      JOB_STATUS_PENDING_SQL,
      lte(jobs.runAfter, ts),
      jobTypeInSql(types),
      gte(jobWaitSecExpr(ts), minWaitSec),
    ];
    const excludeIds = opts?.excludeIds ?? [];
    if (excludeIds.length > 0) {
      conditions.push(notInArray(jobs.id, excludeIds));
    }
    const head = await this.db
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(...conditions))
      .orderBy(asc(jobs.createdAt))
      .limit(1)
      .get();
    if (!head) return null;
    return await this.markJobRunning(head.id, ts);
  }

  /** Runnable pending ingest jobs in priority order (read-only peek for tick planning). */
  async listPendingIngestCandidates(limit = 32): Promise<Job[]> {
    const ts = now();
    const rows = await this.db
      .select({
        id: jobs.id,
        type: jobs.type,
        payloadJson: jobs.payloadJson,
        status: jobs.status,
        priority: jobs.priority,
        runAfter: jobs.runAfter,
        createdAt: jobs.createdAt,
        reclaimCount: jobs.reclaimCount,
      })
      .from(jobs)
      .where(and(JOB_STATUS_PENDING_SQL, lte(jobs.runAfter, ts), INGEST_JOB_TYPE_SQL))
      .orderBy(desc(jobs.priority), asc(jobs.runAfter), asc(jobs.createdAt))
      .limit(limit)
      .all();
    return rows.map((row) => ({
      ...row,
      attempts: 0,
      lastError: null,
      startedAt: null,
      completedAt: null,
      reclaimProgressJson: null,
    }));
  }

  /** Claim a specific ingest job by id (atomic pending → running). */
  async claimIngestJobById(id: number): Promise<Job | null> {
    const ts = now();
    const head = await this.db
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          eq(jobs.id, id),
          JOB_STATUS_PENDING_SQL,
          lte(jobs.runAfter, ts),
          INGEST_JOB_TYPE_SQL,
        ),
      )
      .get();
    if (!head) return null;
    return await this.markJobRunning(head.id, ts);
  }

  async claimNextIngestJob(opts?: { preferContinuation?: boolean }): Promise<Job | null> {
    const candidates = await this.listPendingIngestCandidates(32);
    if (candidates.length === 0) return null;

    const ts = now();
    let pick = candidates[0]!;
    if (opts?.preferContinuation) {
      const cont = candidates.find(
        (j) => isIngestContinuation(j.payloadJson) && (j.reclaimCount ?? 0) === 0,
      );
      if (cont) pick = cont;
    }

    if (
      (pick.reclaimCount ?? 0) > 0 &&
      isIngestContinuation(pick.payloadJson)
    ) {
      const alt = candidates.find((j) => (j.reclaimCount ?? 0) === 0);
      if (alt) pick = alt;
    }

    return await this.markJobRunning(pick.id, ts);
  }

  /** True when a runnable pending ingest job has saved continuation state. */
  async hasPendingIngestContinuation(): Promise<boolean> {
    const rows = await this.listPendingIngestCandidates(32);
    return rows.some((row) => isIngestContinuation(row.payloadJson));
  }

  async completeJob(id: number) {
    const job = await this.db
      .select({
        type: jobs.type,
        startedAt: jobs.startedAt,
        createdAt: jobs.createdAt,
        status: jobs.status,
      })
      .from(jobs)
      .where(eq(jobs.id, id))
      .get();
    const completedAt = now();
    await this.db
      .update(jobs)
      .set({
        status: "done",
        lastError: null,
        completedAt,
        reclaimCount: 0,
        reclaimProgressJson: null,
      })
      .where(eq(jobs.id, id))
      .run();
    if (job?.status === "pending") {
      await this.adjustPendingJobCount(-1);
    }
    if (job?.status === "pending" || job?.status === "running") {
      await this.adjustActiveJobCount(job.type, -1);
    }
    if (job) {
      await this.maybeUpdateLastCompletedJobCache({
        type: job.type,
        at: completedAt,
        startedAt: job.startedAt,
      });
    }
    await this.markJobSnapshotDirty();
  }

  async failJob(id: number, error: string, runAfter?: string) {
    const job = await this.db.select().from(jobs).where(eq(jobs.id, id)).get();
    await this.db
      .update(jobs)
      .set({
        status: "pending",
        attempts: (job?.attempts ?? 0) + 1,
        lastError: error,
        runAfter: runAfter ?? now(),
        startedAt: null,
      })
      .where(eq(jobs.id, id))
      .run();
    if (job?.status === "running") {
      await this.adjustPendingJobCount(1);
    }
  }

  /** Push a stuck job to the back of the queue without incrementing attempts. */
  async deferJob(id: number, error: string, runAfter: string) {
    const job = await this.db.select({ status: jobs.status }).from(jobs).where(eq(jobs.id, id)).get();
    await this.db
      .update(jobs)
      .set({
        status: "pending",
        attempts: 0,
        lastError: error,
        runAfter,
        startedAt: null,
      })
      .where(eq(jobs.id, id))
      .run();
    if (job?.status === "running") {
      await this.adjustPendingJobCount(1);
    }
  }

  async clearJobReclaimState(id: number) {
    await this.db
      .update(jobs)
      .set({ reclaimCount: 0, reclaimProgressJson: null })
      .where(eq(jobs.id, id))
      .run();
  }

  /**
   * Reclaim running jobs to pending. When staleMs > 0, only jobs with null started_at
   * or started_at older than staleMs are reset (avoids interrupting an in-flight tick).
   * When staleMs is 0/omitted, all running jobs are reclaimed.
   */
  async resetRunningJobs(
    staleMs = 0,
    opts?: { jobReclaimDeferAfter?: number; jobReclaimDeferSec?: number },
  ): Promise<{ reclaimed: number; deferred: number }> {
    const cutoff = new Date(Date.now() - Math.max(0, staleMs)).toISOString();
    const staleCondition =
      staleMs <= 0
        ? eq(jobs.status, "running")
        : and(eq(jobs.status, "running"), or(isNull(jobs.startedAt), lte(jobs.startedAt, cutoff)));

    const staleJobs = await this.db.select().from(jobs).where(staleCondition).all();
    if (staleJobs.length === 0) return { reclaimed: 0, deferred: 0 };

    const deferAfter = opts?.jobReclaimDeferAfter ?? 0;
    const deferSec = opts?.jobReclaimDeferSec ?? 86400;
    let reclaimed = 0;
    let deferred = 0;

    for (const job of staleJobs) {
      const progress = extractIngestProgressSnapshot(job.payloadJson);
      const progressJson = JSON.stringify(progress);
      const nextReclaimCount = (job.reclaimCount ?? 0) + 1;
      const unchanged = job.reclaimProgressJson === progressJson;

      if (deferAfter > 0 && nextReclaimCount >= deferAfter && unchanged) {
        const runAfter = new Date(Date.now() + deferSec * 1000).toISOString();
        await this.deferJob(job.id, "deferred: reclaimed without progress", runAfter);
        await this.db
          .update(jobs)
          .set({
            reclaimCount: 0,
            reclaimProgressJson: null,
          })
          .where(eq(jobs.id, job.id))
          .run();
        deferred++;
        continue;
      }

      await this.db
        .update(jobs)
        .set({
          status: "pending",
          startedAt: null,
          reclaimCount: nextReclaimCount,
          reclaimProgressJson: progressJson,
          lastError: "reclaimed: stale running",
        })
        .where(eq(jobs.id, job.id))
        .run();
      await this.adjustPendingJobCount(1);
      reclaimed++;
    }

    return { reclaimed, deferred };
  }

  /** Acquire exclusive tick lease if none held or lease expired. */
  async tryAcquireTickLease(leaseMs: number): Promise<boolean> {
    const nowIso = new Date().toISOString();
    const untilIso = new Date(Date.now() + Math.max(1, leaseMs)).toISOString();
    const result = await this.db.run(sql`
      UPDATE scheduler_state
      SET tick_lease_until = ${untilIso}
      WHERE id = 1
        AND (tick_lease_until IS NULL OR tick_lease_until < ${nowIso})
    `);
    const acquired = changesCount(result as { changes?: number; meta?: { changes?: number } }) > 0;
    if (acquired) this.patchSchedulerCache({ tickLeaseUntil: untilIso });
    return acquired;
  }

  async clearTickLease(): Promise<void> {
    await this.db.run(sql`
      UPDATE scheduler_state
      SET tick_lease_until = NULL
      WHERE id = 1
    `);
    this.patchSchedulerCache({ tickLeaseUntil: null });
  }

  async getJob(id: number) {
    return await this.db.select().from(jobs).where(eq(jobs.id, id)).get();
  }

  async countPendingJobsBefore(priority: number, runAfter: string, createdAt?: string) {
    const ahead =
      createdAt != null
        ? or(
            gt(jobs.priority, priority),
            and(eq(jobs.priority, priority), lt(jobs.runAfter, runAfter)),
            and(eq(jobs.priority, priority), eq(jobs.runAfter, runAfter), lt(jobs.createdAt, createdAt)),
          )
        : or(gt(jobs.priority, priority), and(eq(jobs.priority, priority), lte(jobs.runAfter, runAfter)));
    const row = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(jobs)
      .where(and(eq(jobs.status, "pending"), ahead))
      .get();
    return row?.count ?? 0;
  }

  async countPendingJobsBeforeEffective(
    priority: number,
    runAfter: string,
    createdAt: string,
    type: string,
    ageBoost?: ClaimAgeBoost,
  ) {
    const ts = now();
    const eff = effectivePriorityExpr(ageBoost, ts);
    const boost =
      ageBoost ??
      ({ enabled: false, intervalSec: 1, maxBoost: 0, eligibleTypes: [] } satisfies ClaimAgeBoost);
    const targetEff = priority + targetAgeBoost(type, runAfter, createdAt, boost, ts);
    const row = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(jobs)
      .where(
        and(
          JOB_STATUS_PENDING_SQL,
          lte(jobs.runAfter, ts),
          or(
            sql`${eff} > ${targetEff}`,
            and(sql`${eff} = ${targetEff}`, lt(jobs.runAfter, runAfter)),
            and(sql`${eff} = ${targetEff}`, eq(jobs.runAfter, runAfter), lt(jobs.createdAt, createdAt)),
          ),
        ),
      )
      .get();
    return row?.count ?? 0;
  }

  async getQueueDepth() {
    const ts = now();
    const row = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(jobs)
      .where(and(JOB_STATUS_PENDING_SQL, lte(jobs.runAfter, ts)))
      .get();
    return row?.count ?? 0;
  }

  /** All pending jobs including future run_after (ops/debug). */
  async getPendingQueueDepthAll() {
    const state = await this.getSchedulerState();
    return state?.pendingJobCount ?? 0;
  }

  async getActiveJobSummary(filters?: { statuses?: string[]; type?: string }) {
    const statuses = filters?.statuses ?? [...ACTIVE_JOB_STATUSES];
    const conditions = [inArray(jobs.status, statuses)];
    if (filters?.type) conditions.push(eq(jobs.type, filters.type));
    return await this.db
      .select({
        status: jobs.status,
        type: jobs.type,
        count: sql<number>`count(*)`,
      })
      .from(jobs)
      .where(and(...conditions))
      .groupBy(jobs.status, jobs.type)
      .all();
  }

  async countActiveJobsMatching(filters?: { statuses?: string[]; type?: string }) {
    const statuses = filters?.statuses ?? ["pending", "running"];
    const conditions = [inArray(jobs.status, statuses)];
    if (filters?.type) conditions.push(eq(jobs.type, filters.type));
    const row = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(jobs)
      .where(and(...conditions))
      .get();
    return row?.count ?? 0;
  }

  async listActiveJobs(opts?: { statuses?: string[]; type?: string; limit?: number; offset?: number }) {
    const statuses = opts?.statuses ?? ["pending", "running"];
    const conditions = [inArray(jobs.status, statuses)];
    if (opts?.type) conditions.push(eq(jobs.type, opts.type));
    const base = this.db
      .select()
      .from(jobs)
      .where(and(...conditions))
      .orderBy(desc(jobs.priority), asc(jobs.runAfter), asc(jobs.createdAt));
    if (opts?.limit != null && opts?.offset != null) {
      return await base.limit(opts.limit).offset(opts.offset).all();
    }
    if (opts?.limit != null) {
      return await base.limit(opts.limit).all();
    }
    if (opts?.offset != null) {
      return await base.offset(opts.offset).all();
    }
    return await base.all();
  }

  clearSchedulerStateCache(): void {
    this.schedulerStateCache = undefined;
  }

  async getSchedulerState() {
    if (this.schedulerStateCache !== undefined) {
      return this.schedulerStateCache ? { ...this.schedulerStateCache } : undefined;
    }
    const row = await this.db.select().from(schedulerState).where(eq(schedulerState.id, 1)).get();
    this.schedulerStateCache = row ?? null;
    return row ? { ...row } : undefined;
  }

  private patchSchedulerCache(data: Partial<SchedulerStateRow>): void {
    if (this.schedulerStateCache == null) return;
    const next = { ...this.schedulerStateCache };
    for (const [key, value] of Object.entries(data)) {
      if (value !== undefined) {
        (next as Record<string, unknown>)[key] = value;
      }
    }
    this.schedulerStateCache = next;
  }

  private bumpSchedulerCache(
    field:
      | "crawlPendingCount"
      | "pendingJobCount"
      | "activeExpandCount"
      | "activeBackfillCount"
      | "activeAuditCount"
      | "activeProcessTxCount"
      | "victimCount"
      | "hackerActiveCount"
      | "crawlExpandedCount"
      | "downstreamTreeCount"
      | "downstreamPollDueCount"
      | "totalInSats"
      | "totalOutSats",
    delta: number,
  ): void {
    if (this.schedulerStateCache == null || delta === 0) return;
    const current = this.schedulerStateCache[field] ?? 0;
    this.schedulerStateCache = {
      ...this.schedulerStateCache,
      [field]: Math.max(0, current + delta),
    };
  }

  private addSchedulerQuotaCache(amounts: {
    d1RowsReadTotal?: number;
    d1RowsWrittenTotal?: number;
    workersRequestsTotal?: number;
    d1RowsReadCron?: number;
    d1RowsWrittenCron?: number;
    workersRequestsCron?: number;
    d1RowsReadOverhead?: number;
    d1RowsWrittenOverhead?: number;
  }): void {
    const row = this.schedulerStateCache;
    if (row == null) return;
    this.schedulerStateCache = {
      ...row,
      d1RowsReadTotal: row.d1RowsReadTotal + (amounts.d1RowsReadTotal ?? 0),
      d1RowsWrittenTotal: row.d1RowsWrittenTotal + (amounts.d1RowsWrittenTotal ?? 0),
      workersRequestsTotal: row.workersRequestsTotal + (amounts.workersRequestsTotal ?? 0),
      d1RowsReadCron: row.d1RowsReadCron + (amounts.d1RowsReadCron ?? 0),
      d1RowsWrittenCron: row.d1RowsWrittenCron + (amounts.d1RowsWrittenCron ?? 0),
      workersRequestsCron: row.workersRequestsCron + (amounts.workersRequestsCron ?? 0),
      d1RowsReadOverhead: row.d1RowsReadOverhead + (amounts.d1RowsReadOverhead ?? 0),
      d1RowsWrittenOverhead: row.d1RowsWrittenOverhead + (amounts.d1RowsWrittenOverhead ?? 0),
    };
  }

  private async adjustCrawlPendingCount(delta: number): Promise<void> {
    if (delta === 0) return;
    await this.db.run(sql`
      UPDATE scheduler_state
      SET crawl_pending_count = MAX(0, crawl_pending_count + ${delta})
      WHERE id = 1
    `);
    this.bumpSchedulerCache("crawlPendingCount", delta);
  }

  private async adjustPendingJobCount(delta: number): Promise<void> {
    if (delta === 0) return;
    await this.db.run(sql`
      UPDATE scheduler_state
      SET pending_job_count = MAX(0, pending_job_count + ${delta})
      WHERE id = 1
    `);
    this.bumpSchedulerCache("pendingJobCount", delta);
  }

  private async afterJobInserted(type: string): Promise<void> {
    await this.adjustPendingJobCount(1);
    await this.adjustActiveJobCount(type, 1);
  }

  private async adjustActiveJobCount(type: string, delta: number): Promise<void> {
    if (delta === 0) return;
    const field = cachedActiveJobCountField(type);
    if (!field) return;
    switch (type) {
      case "expand_downstream":
        await this.db.run(sql`
          UPDATE scheduler_state
          SET active_expand_count = MAX(0, active_expand_count + ${delta})
          WHERE id = 1
        `);
        break;
      case "backfill_hacker_address":
        await this.db.run(sql`
          UPDATE scheduler_state
          SET active_backfill_count = MAX(0, active_backfill_count + ${delta})
          WHERE id = 1
        `);
        break;
      case "audit_hacker_backfill":
        await this.db.run(sql`
          UPDATE scheduler_state
          SET active_audit_count = MAX(0, active_audit_count + ${delta})
          WHERE id = 1
        `);
        break;
      case "process_tx":
        await this.db.run(sql`
          UPDATE scheduler_state
          SET active_process_tx_count = MAX(0, active_process_tx_count + ${delta})
          WHERE id = 1
        `);
        break;
      default:
        return;
    }
    this.bumpSchedulerCache(field, delta);
  }

  async markJobSnapshotDirty(): Promise<void> {
    await this.db.run(sql`
      UPDATE scheduler_state SET sync_snapshot_dirty = 1 WHERE id = 1
    `);
    this.patchSchedulerCache({ syncSnapshotDirty: 1 });
  }

  async markMonitorSnapshotDirty(): Promise<void> {
    await this.db.run(sql`
      UPDATE scheduler_state SET monitor_snapshot_dirty = 1 WHERE id = 1
    `);
    this.patchSchedulerCache({ monitorSnapshotDirty: 1 });
  }

  /** @deprecated Use markJobSnapshotDirty or markMonitorSnapshotDirty */
  async markSyncSnapshotDirty(): Promise<void> {
    await this.markJobSnapshotDirty();
    await this.markMonitorSnapshotDirty();
  }

  private async maybeMarkMonitorSnapshotDirty(
    before: Address | undefined,
    after: Address | undefined,
  ): Promise<void> {
    const state = await this.getSchedulerState();
    const maxDepth = state?.downstreamTreeMaxDepth ?? 0;
    if (maxDepth <= 0) return;

    const minIntervalSec = state?.downstreamPollIntervalSec ?? 0;
    const minExpandSats = state?.downstreamPollMinExpandSats ?? 0;
    const wasPoll = before
      ? isDownstreamPollEligibleAddress(
          before.role,
          before.expandStatus,
          before.hopFromHacker,
          maxDepth,
          before.inboundSats ?? 0,
          minExpandSats,
        )
      : false;
    const isPoll = after
      ? isDownstreamPollEligibleAddress(
          after.role,
          after.expandStatus,
          after.hopFromHacker,
          maxDepth,
          after.inboundSats ?? 0,
          minExpandSats,
        )
      : false;

    if (wasPoll === isPoll || minIntervalSec <= 0) return;

    const pollAdjusted = await this.adjustPollDueCountDelta(isPoll ? 1 : -1, {
      maxDepth,
      minIntervalSec,
      minExpandSats,
    });
    if (!pollAdjusted) {
      await this.markMonitorSnapshotDirty();
    }
  }

  private async adjustPollDueCountDelta(
    delta: number,
    params: { maxDepth: number; minIntervalSec: number; minExpandSats: number },
  ): Promise<boolean> {
    if (delta === 0) return true;
    const state = await this.getSchedulerState();
    const ttlSec = pollDueCacheTtlSec(params.minIntervalSec);
    const cacheFresh =
      state?.downstreamPollMaxDepth === params.maxDepth &&
      state?.downstreamPollIntervalSec === params.minIntervalSec &&
      state?.downstreamPollMinExpandSats === params.minExpandSats &&
      isCacheFresh(state?.downstreamPollDueAt, ttlSec) &&
      (state?.monitorSnapshotDirty ?? 0) === 0;
    if (!cacheFresh) return false;

    const polledAt = now();
    await this.db.run(sql`
      UPDATE scheduler_state
      SET
        downstream_poll_due_count = MAX(0, downstream_poll_due_count + ${delta}),
        downstream_poll_due_at = ${polledAt}
      WHERE id = 1
    `);
    this.bumpSchedulerCache("downstreamPollDueCount", delta);
    this.patchSchedulerCache({ downstreamPollDueAt: polledAt });
    return true;
  }

  private async adjustSchedulerCounter(
    field:
      | "victimCount"
      | "hackerActiveCount"
      | "crawlExpandedCount"
      | "downstreamTreeCount",
    delta: number,
  ): Promise<void> {
    if (delta === 0) return;
    switch (field) {
      case "victimCount":
        await this.db.run(sql`
          UPDATE scheduler_state SET victim_count = MAX(0, victim_count + ${delta}) WHERE id = 1
        `);
        break;
      case "hackerActiveCount":
        await this.db.run(sql`
          UPDATE scheduler_state SET hacker_active_count = MAX(0, hacker_active_count + ${delta}) WHERE id = 1
        `);
        break;
      case "crawlExpandedCount":
        await this.db.run(sql`
          UPDATE scheduler_state SET crawl_expanded_count = MAX(0, crawl_expanded_count + ${delta}) WHERE id = 1
        `);
        break;
      case "downstreamTreeCount":
        await this.db.run(sql`
          UPDATE scheduler_state SET downstream_tree_count = MAX(0, downstream_tree_count + ${delta}) WHERE id = 1
        `);
        break;
    }
    this.bumpSchedulerCache(field, delta);
  }

  private async adjustEdgeTotalsCounters(totalInDelta: number, totalOutDelta: number): Promise<void> {
    if (totalInDelta === 0 && totalOutDelta === 0) return;
    await this.db.run(sql`
      UPDATE scheduler_state
      SET
        total_in_sats = MAX(0, total_in_sats + ${totalInDelta}),
        total_out_sats = MAX(0, total_out_sats + ${totalOutDelta})
      WHERE id = 1
    `);
    this.bumpSchedulerCache("totalInSats", totalInDelta);
    this.bumpSchedulerCache("totalOutSats", totalOutDelta);
  }

  private async applyAddressStatsDelta(
    before: Address | undefined,
    after: Address | undefined,
  ): Promise<void> {
    if (!after) return;
    const state = await this.getSchedulerState();
    const maxDepth = state?.downstreamTreeMaxDepth ?? 0;

    const wasVictim = before?.role === "victim";
    const isVictim = after.role === "victim";
    if (wasVictim !== isVictim) {
      await this.adjustSchedulerCounter("victimCount", isVictim ? 1 : -1);
    }

    const wasExpanded = before ? isExpandedStatus(before.expandStatus) : false;
    const isExpanded = isExpandedStatus(after.expandStatus);
    if (wasExpanded !== isExpanded) {
      await this.adjustSchedulerCounter("crawlExpandedCount", isExpanded ? 1 : -1);
    }

    if (maxDepth > 0) {
      const wasTree = before ? isDownstreamTreeNode(before.role, before.hopFromHacker, maxDepth) : false;
      const isTree = isDownstreamTreeNode(after.role, after.hopFromHacker, maxDepth);
      if (wasTree !== isTree) {
        await this.adjustSchedulerCounter("downstreamTreeCount", isTree ? 1 : -1);
      }
    }

    const wasHackerActive = before
      ? isHackerActive(before.isFlaggedHacker, before.totalReceivedSats)
      : false;
    const isHackerActiveNow = isHackerActive(after.isFlaggedHacker, after.totalReceivedSats);
    if (wasHackerActive !== isHackerActiveNow) {
      await this.adjustSchedulerCounter("hackerActiveCount", isHackerActiveNow ? 1 : -1);
      const hackId = isHackerActiveNow ? after.hackId : before?.hackId ?? "coldcard";
      if (isHackerActiveNow ? after.isFlaggedHacker : before?.isFlaggedHacker) {
        await this.adjustHackStatsCounter(hackId ?? "coldcard", "hackerCount", isHackerActiveNow ? 1 : -1);
      }
    }

    await this.reconcileHackStatsForAddress(before, after);

    if (after.role === "downstream" && after.hopFromHacker != null) {
      const currentMax = state?.crawlMaxHopReached ?? 0;
      if (after.hopFromHacker > currentMax) {
        await this.updateSchedulerState({ crawlMaxHopReached: after.hopFromHacker });
      }
    }
  }

  async maybeRefreshSyncSnapshot(
    params: SyncSnapshotParams,
    opts?: { maxAgeSec?: number },
  ): Promise<SyncSnapshotV1 | null> {
    const maxAgeSec =
      opts?.maxAgeSec ?? resolveSyncSnapshotMaxAgeSec(params, null);
    const state = await this.getSchedulerState();
    const parsed = parseSyncSnapshot(state?.syncSnapshotJson);
    if (
      parsed &&
      isCacheFresh(state?.syncSnapshotAt ?? parsed.at, maxAgeSec) &&
      syncSnapshotParamsMatch(parsed, params) &&
      (state?.syncSnapshotDirty ?? 0) === 0 &&
      (state?.monitorSnapshotDirty ?? 0) === 0
    ) {
      return parsed;
    }
    return await this.refreshSyncSnapshot(params);
  }

  async ensureDownstreamTreeDepth(maxDepth: number): Promise<void> {
    const state = await this.getSchedulerState();
    if (state?.downstreamTreeMaxDepth !== maxDepth) {
      await this.reconcileDownstreamTreeCount(maxDepth);
    }
  }

  async ensurePollDueCacheParams(
    maxDepth: number,
    minIntervalSec: number,
    minExpandSats: number,
  ): Promise<void> {
    const state = await this.getSchedulerState();
    const depth = Math.floor(maxDepth);
    const intervalSec = Math.floor(minIntervalSec);
    const floor = Math.max(0, Math.floor(minExpandSats));
    if (
      (state?.downstreamPollMaxDepth ?? 0) === depth &&
      (state?.downstreamPollIntervalSec ?? 0) === intervalSec &&
      (state?.downstreamPollMinExpandSats ?? 0) === floor
    ) {
      return;
    }

    await this.updateSchedulerState({
      downstreamPollMaxDepth: depth,
      downstreamPollIntervalSec: intervalSec,
      downstreamPollMinExpandSats: floor,
    });
    await this.markMonitorSnapshotDirty();
  }

  async reconcileDownstreamTreeCount(maxDepth: number): Promise<number> {
    const row = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(addresses)
      .where(
        and(eq(addresses.role, "downstream"), sql`${addresses.hopFromHacker} < ${maxDepth}`),
      )
      .get();
    const count = row?.count ?? 0;
    await this.updateSchedulerState({
      downstreamTreeCount: count,
      downstreamTreeMaxDepth: maxDepth,
    });
    return count;
  }

  async reconcilePendingJobCount(): Promise<number> {
    const row = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(jobs)
      .where(JOB_STATUS_PENDING_SQL)
      .get();
    const count = row?.count ?? 0;
    await this.updateSchedulerState({ pendingJobCount: count });
    return count;
  }

  async reconcileActiveJobCounts(): Promise<void> {
    await this.db.run(sql`
      UPDATE scheduler_state SET
        active_expand_count = (
          SELECT COUNT(*) FROM jobs
          WHERE type = 'expand_downstream' AND status IN ('pending', 'running')
        ),
        active_backfill_count = (
          SELECT COUNT(*) FROM jobs
          WHERE type = 'backfill_hacker_address' AND status IN ('pending', 'running')
        ),
        active_audit_count = (
          SELECT COUNT(*) FROM jobs
          WHERE type = 'audit_hacker_backfill' AND status IN ('pending', 'running')
        ),
        active_process_tx_count = (
          SELECT COUNT(*) FROM jobs
          WHERE type = 'process_tx' AND status IN ('pending', 'running')
        )
      WHERE id = 1
    `);
    this.clearSchedulerStateCache();
  }

  async reconcileCheapCounters(): Promise<void> {
    await this.reconcileCrawlPendingCount();
    await this.reconcilePendingJobCount();
    await this.reconcileActiveJobCounts();
  }

  async reconcileStatsCounters(): Promise<void> {
    await this.reconcileCheapCounters();
    await this.reconcileHackStats();
    const victims = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(addresses)
      .where(eq(addresses.role, "victim"))
      .get();
    const hackers = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(addresses)
      .where(and(eq(addresses.isFlaggedHacker, true), gt(addresses.totalReceivedSats, 0)))
      .get();
    const expanded = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(addresses)
      .where(eq(addresses.expandStatus, "expanded"))
      .get();
    const maxHop = await this.db
      .select({ max: sql<number>`max(${addresses.hopFromHacker})` })
      .from(addresses)
      .where(eq(addresses.role, "downstream"))
      .get();
    const state = await this.getSchedulerState();
    const maxDepth = state?.downstreamTreeMaxDepth ?? 10;
    const tree = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(addresses)
      .where(
        and(eq(addresses.role, "downstream"), sql`${addresses.hopFromHacker} < ${maxDepth}`),
      )
      .get();
    await this.updateSchedulerState({
      victimCount: victims?.count ?? 0,
      hackerActiveCount: hackers?.count ?? 0,
      crawlExpandedCount: expanded?.count ?? 0,
      crawlMaxHopReached: maxHop?.max ?? 0,
      downstreamTreeCount: tree?.count ?? 0,
      downstreamTreeMaxDepth: maxDepth,
    });
  }

  async updateSchedulerState(data: {
    nextProviderCallAt?: string;
    lastProviderUsed?: string;
    lastProviderSuccessAt?: string;
    lastApiThresholdAt?: string;
    apiThresholdCount?: number;
    apiThresholdDayUtc?: string | null;
    lastEsploraThresholdAt?: string;
    lastMempoolThresholdAt?: string;
    esploraThresholdCount?: number;
    mempoolThresholdCount?: number;
    esploraStrikeCount?: number;
    mempoolStrikeCount?: number;
    esploraRetryAfterAt?: string | null;
    mempoolRetryAfterAt?: string | null;
    d1ReadRetryAfterAt?: string | null;
    d1WriteRetryAfterAt?: string | null;
    queueSchedulingPaused?: number;
    cronIndexerPaused?: number;
    backfillHealAuditIndex?: number;
    hackerPollIndex?: number;
    maintenanceCronCounter?: number;
    rateLimitMs?: number;
    btcUsdPrice?: number;
    btcUsdPriceAt?: string;
    btcUsdRefreshAttemptAt?: string;
    quotaDayUtc?: string | null;
    d1RowsReadTotal?: number;
    d1RowsWrittenTotal?: number;
    workersRequestsTotal?: number;
    d1RowsReadCron?: number;
    d1RowsWrittenCron?: number;
    workersRequestsCron?: number;
    d1RowsReadOverhead?: number;
    d1RowsWrittenOverhead?: number;
    flaggedHackersCacheJson?: string | null;
    flaggedHackersCacheAt?: string | null;
    syncSnapshotJson?: string | null;
    syncSnapshotAt?: string | null;
    lastCompletedJobAt?: string | null;
    lastCompletedJobType?: string | null;
    lastCompletedJobDurationMs?: number | null;
    lastDoneJobsPrunedAt?: string | null;
    lastHousekeepingAt?: string | null;
    maintenancePrunePending?: number;
    maintenanceRunJson?: string | null;
    crawlPendingCount?: number;
    pendingJobCount?: number;
    activeExpandCount?: number;
    activeBackfillCount?: number;
    activeAuditCount?: number;
    activeProcessTxCount?: number;
    syncSnapshotDirty?: number;
    monitorSnapshotDirty?: number;
    downstreamPollDueCount?: number;
    downstreamPollDueAt?: string | null;
    downstreamPollMaxDepth?: number;
    downstreamPollIntervalSec?: number;
    downstreamPollMinExpandSats?: number;
    totalInSats?: number;
    totalOutSats?: number;
    victimCount?: number;
    hackerActiveCount?: number;
    crawlExpandedCount?: number;
    crawlMaxHopReached?: number;
    downstreamTreeCount?: number;
    downstreamTreeMaxDepth?: number;
    hackStatsJson?: string | null;
    hackStatsDayUtc?: string | null;
  }) {
    await this.db
      .update(schedulerState)
      .set(data)
      .where(eq(schedulerState.id, 1))
      .run();
    this.patchSchedulerCache(data);
  }

  async setBtcUsdPrice(usd: number, at: string) {
    await this.updateSchedulerState({ btcUsdPrice: usd, btcUsdPriceAt: at });
  }

  async setBtcUsdRefreshAttemptAt(at: string) {
    await this.updateSchedulerState({ btcUsdRefreshAttemptAt: at });
  }

  async setD1QuotaPaused(kind: D1QuotaKind, retryAt: string): Promise<void> {
    if (kind === "read") {
      await this.updateSchedulerState({ d1ReadRetryAfterAt: retryAt });
    } else {
      await this.updateSchedulerState({ d1WriteRetryAfterAt: retryAt });
    }
  }

  async clearExpiredD1QuotaPause(): Promise<void> {
    const state = await this.getSchedulerState();
    if (!state) return;
    const ts = Date.now();
    const updates: Parameters<Store["updateSchedulerState"]>[0] = {};
    if (state.d1ReadRetryAfterAt && new Date(state.d1ReadRetryAfterAt).getTime() <= ts) {
      updates.d1ReadRetryAfterAt = null;
    }
    if (state.d1WriteRetryAfterAt && new Date(state.d1WriteRetryAfterAt).getTime() <= ts) {
      updates.d1WriteRetryAfterAt = null;
    }
    if (Object.keys(updates).length > 0) {
      await this.updateSchedulerState(updates);
    }
  }

  async isD1QuotaBlocked(kind?: D1QuotaKind): Promise<boolean> {
    const state = await this.getSchedulerState();
    return isD1QuotaBlockedFromState(state, kind);
  }

  getD1QuotaStatusFromState(
    state: SchedulerStateRow | null | undefined,
    snapshot: {
      rowsReadTotal: number;
      rowsWrittenTotal: number;
      workersRequestsTotal: number;
    },
    limits?: {
      rowsReadLimit: number;
      rowsWrittenLimit: number;
      workersRequestsLimit: number;
    },
  ) {
    return {
      readRetryAfterAt: state?.d1ReadRetryAfterAt ?? null,
      writeRetryAfterAt: state?.d1WriteRetryAfterAt ?? null,
      blocked: isD1QuotaBlockedFromState(state),
      rowsRead: snapshot.rowsReadTotal,
      rowsWritten: snapshot.rowsWrittenTotal,
      workersRequests: snapshot.workersRequestsTotal,
      rowsReadLimit: limits?.rowsReadLimit ?? 5_000_000,
      rowsWrittenLimit: limits?.rowsWrittenLimit ?? 100_000,
      workersRequestsLimit: limits?.workersRequestsLimit ?? 100_000,
    };
  }

  async getD1QuotaStatus(
    limits?: {
      rowsReadLimit: number;
      rowsWrittenLimit: number;
      workersRequestsLimit: number;
    },
    preloaded?: {
      state?: SchedulerStateRow | null;
      snapshot?: Awaited<ReturnType<Store["getQuotaSnapshot"]>>;
    },
  ): Promise<{
    readRetryAfterAt: string | null;
    writeRetryAfterAt: string | null;
    blocked: boolean;
    rowsRead: number;
    rowsWritten: number;
    workersRequests: number;
    rowsReadLimit: number;
    rowsWrittenLimit: number;
    workersRequestsLimit: number;
  }> {
    const snapshot = preloaded?.snapshot ?? await this.getQuotaSnapshot(preloaded?.state);
    const state = preloaded?.state ?? await this.getSchedulerState();
    return this.getD1QuotaStatusFromState(state, snapshot, limits);
  }

  async getQuotaSnapshot(preloadedState?: SchedulerStateRow | null): Promise<{
    quotaDayUtc: string;
    rowsReadTotal: number;
    rowsWrittenTotal: number;
    workersRequestsTotal: number;
    rowsReadCron: number;
    rowsWrittenCron: number;
    workersRequestsCron: number;
  }> {
    const today = todayUtcDate();
    const state = preloadedState ?? await this.getSchedulerState();
    if (!state) {
      return {
        quotaDayUtc: today,
        rowsReadTotal: 0,
        rowsWrittenTotal: 0,
        workersRequestsTotal: 0,
        rowsReadCron: 0,
        rowsWrittenCron: 0,
        workersRequestsCron: 0,
      };
    }
    if (state.quotaDayUtc !== today) {
      await this.updateSchedulerState({
        quotaDayUtc: today,
        d1RowsReadTotal: 0,
        d1RowsWrittenTotal: 0,
        workersRequestsTotal: 0,
        d1RowsReadCron: 0,
        d1RowsWrittenCron: 0,
        workersRequestsCron: 0,
        d1RowsReadOverhead: 0,
        d1RowsWrittenOverhead: 0,
      });
      return {
        quotaDayUtc: today,
        rowsReadTotal: 0,
        rowsWrittenTotal: 0,
        workersRequestsTotal: 0,
        rowsReadCron: 0,
        rowsWrittenCron: 0,
        workersRequestsCron: 0,
      };
    }
    return {
      quotaDayUtc: state.quotaDayUtc ?? today,
      rowsReadTotal: state.d1RowsReadTotal ?? 0,
      rowsWrittenTotal: state.d1RowsWrittenTotal ?? 0,
      workersRequestsTotal: state.workersRequestsTotal ?? 0,
      rowsReadCron: state.d1RowsReadCron ?? 0,
      rowsWrittenCron: state.d1RowsWrittenCron ?? 0,
      workersRequestsCron: state.workersRequestsCron ?? 0,
    };
  }

  private async applyOverheadToSchedulerState(reads: number, writes: number): Promise<void> {
    const overheadReads = Math.max(0, Math.floor(reads));
    const overheadWrites = Math.max(0, Math.floor(writes));
    if (overheadReads === 0 && overheadWrites === 0) return;
    await this.db.run(sql`
      UPDATE scheduler_state
      SET
        d1_rows_read_total = d1_rows_read_total + ${overheadReads},
        d1_rows_written_total = d1_rows_written_total + ${overheadWrites},
        d1_rows_read_overhead = d1_rows_read_overhead + ${overheadReads},
        d1_rows_written_overhead = d1_rows_written_overhead + ${overheadWrites}
      WHERE id = 1
    `);
    this.addSchedulerQuotaCache({
      d1RowsReadTotal: overheadReads,
      d1RowsWrittenTotal: overheadWrites,
      d1RowsReadOverhead: overheadReads,
      d1RowsWrittenOverhead: overheadWrites,
    });
  }

  async flushQuotaUsage(
    source: "cron" | "api",
    delta: { reads: number; writes: number; requests: number },
  ): Promise<void> {
    const reads = Math.max(0, Math.floor(delta.reads));
    const writes = Math.max(0, Math.floor(delta.writes));
    const requests = Math.max(0, Math.floor(delta.requests));
    if (reads === 0 && writes === 0 && requests === 0) return;

    const meter = this.d1RowMeter;
    let tailOverhead = { reads: 0, writes: 0 };
    meter?.suppress();
    try {
      await this.getQuotaSnapshot();
      const oh1 = meter?.drainOverhead() ?? { reads: 0, writes: 0 };
      const totalReads = reads + oh1.reads;
      const totalWrites = writes + oh1.writes;

      if (source === "cron") {
        await this.db.run(sql`
          UPDATE scheduler_state
          SET
            d1_rows_read_total = d1_rows_read_total + ${totalReads},
            d1_rows_written_total = d1_rows_written_total + ${totalWrites},
            workers_requests_total = workers_requests_total + ${requests},
            d1_rows_read_cron = d1_rows_read_cron + ${reads},
            d1_rows_written_cron = d1_rows_written_cron + ${writes},
            workers_requests_cron = workers_requests_cron + ${requests},
            d1_rows_read_overhead = d1_rows_read_overhead + ${oh1.reads},
            d1_rows_written_overhead = d1_rows_written_overhead + ${oh1.writes}
          WHERE id = 1
        `);
        this.addSchedulerQuotaCache({
          d1RowsReadTotal: totalReads,
          d1RowsWrittenTotal: totalWrites,
          workersRequestsTotal: requests,
          d1RowsReadCron: reads,
          d1RowsWrittenCron: writes,
          workersRequestsCron: requests,
          d1RowsReadOverhead: oh1.reads,
          d1RowsWrittenOverhead: oh1.writes,
        });
      } else {
        await this.db.run(sql`
          UPDATE scheduler_state
          SET
            d1_rows_read_total = d1_rows_read_total + ${totalReads},
            d1_rows_written_total = d1_rows_written_total + ${totalWrites},
            workers_requests_total = workers_requests_total + ${requests},
            d1_rows_read_overhead = d1_rows_read_overhead + ${oh1.reads},
            d1_rows_written_overhead = d1_rows_written_overhead + ${oh1.writes}
          WHERE id = 1
        `);
        this.addSchedulerQuotaCache({
          d1RowsReadTotal: totalReads,
          d1RowsWrittenTotal: totalWrites,
          workersRequestsTotal: requests,
          d1RowsReadOverhead: oh1.reads,
          d1RowsWrittenOverhead: oh1.writes,
        });
      }
      tailOverhead = meter?.drainOverhead() ?? { reads: 0, writes: 0 };
    } finally {
      meter?.unsuppress();
    }

    if (tailOverhead.reads > 0 || tailOverhead.writes > 0) {
      meter?.suppress();
      try {
        await this.applyOverheadToSchedulerState(tailOverhead.reads, tailOverhead.writes);
      } finally {
        meter?.unsuppress();
      }
    }
  }

  async getBtcUsdPrice(): Promise<{ usd: number; at: string } | null> {
    const state = await this.getSchedulerState();
    if (state?.btcUsdPrice == null || !state.btcUsdPriceAt) return null;
    return { usd: state.btcUsdPrice, at: state.btcUsdPriceAt };
  }

  /** Zero daily 429 counters on UTC day change. Leaves strikes, retry-after, and last-hit timestamps. */
  async ensureApiThresholdDay(
    preloaded?: SchedulerStateRow | null,
  ): Promise<SchedulerStateRow | undefined> {
    const today = todayUtcDate();
    const state = preloaded !== undefined ? (preloaded ?? undefined) : await this.getSchedulerState();
    if (!state) return undefined;
    if (state.apiThresholdDayUtc === today) return state;
    await this.updateSchedulerState({
      apiThresholdDayUtc: today,
      apiThresholdCount: 0,
      esploraThresholdCount: 0,
      mempoolThresholdCount: 0,
    });
    return {
      ...state,
      apiThresholdDayUtc: today,
      apiThresholdCount: 0,
      esploraThresholdCount: 0,
      mempoolThresholdCount: 0,
    };
  }

  async recordApiThreshold(
    provider: ChainApiProviderId,
    opts: { retryAfterAt: string; strikeCount: number },
  ): Promise<void> {
    const state = await this.ensureApiThresholdDay();
    const ts = now();
    const esploraCount = state?.esploraThresholdCount ?? 0;
    const mempoolCount = state?.mempoolThresholdCount ?? 0;
    const updates: Parameters<Store["updateSchedulerState"]>[0] = {
      lastApiThresholdAt: ts,
      apiThresholdCount: (state?.apiThresholdCount ?? 0) + 1,
    };
    if (provider === "esplora") {
      updates.lastEsploraThresholdAt = ts;
      updates.esploraThresholdCount = esploraCount + 1;
      updates.esploraStrikeCount = opts.strikeCount;
      updates.esploraRetryAfterAt = opts.retryAfterAt;
    } else {
      updates.lastMempoolThresholdAt = ts;
      updates.mempoolThresholdCount = mempoolCount + 1;
      updates.mempoolStrikeCount = opts.strikeCount;
      updates.mempoolRetryAfterAt = opts.retryAfterAt;
    }
    await this.updateSchedulerState(updates);
  }

  async clearProviderStrike(provider: ChainApiProviderId): Promise<void> {
    if (provider === "esplora") {
      await this.updateSchedulerState({
        esploraStrikeCount: 0,
        esploraRetryAfterAt: null,
      });
    } else {
      await this.updateSchedulerState({
        mempoolStrikeCount: 0,
        mempoolRetryAfterAt: null,
      });
    }
  }

  providerRetrySecondsLeft(
    state: Awaited<ReturnType<Store["getSchedulerState"]>>,
    provider: ChainApiProviderId,
  ): number {
    return retryAfterSecondsLeft(providerRetryAfterAt(state, provider));
  }

  isProviderInBackoff(
    state: Awaited<ReturnType<Store["getSchedulerState"]>>,
    provider: ChainApiProviderId,
  ): boolean {
    return this.providerRetrySecondsLeft(state, provider) > 0;
  }

  /** True when at least one of Esplora/Mempool is not in 429 backoff. */
  hasAvailableChainProvider(
    state: Awaited<ReturnType<Store["getSchedulerState"]>>,
  ): boolean {
    return !this.isProviderInBackoff(state, "esplora") || !this.isProviderInBackoff(state, "mempool");
  }

  async earliestProviderRetryAt(): Promise<string | null> {
    const state = await this.getSchedulerState();
    const candidates = [
      providerRetryAfterAt(state, "esplora"),
      providerRetryAfterAt(state, "mempool"),
    ].filter(Boolean) as string[];
    const future = candidates.filter((iso) => new Date(iso).getTime() > Date.now());
    if (future.length === 0) return null;
    return future.reduce((a, b) => (a < b ? a : b));
  }

  getProviderStrikeCount(
    state: Awaited<ReturnType<Store["getSchedulerState"]>>,
    provider: ChainApiProviderId,
  ): number {
    return providerStrikeCount(state, provider);
  }

  async getSyncState(address: string) {
    return await this.db.select().from(syncState).where(eq(syncState.address, address)).get();
  }

  async upsertSyncState(
    address: string,
    data: { lastSeenTxid?: string; lastBlockHeight?: number | null; lastObservedTxCount?: number | null },
  ) {
    await this.recordSyncPoll(address, data);
  }

  async touchSyncPoll(address: string, data?: { lastObservedTxCount?: number | null }) {
    await this.recordSyncPoll(address, data);
  }

  private async recordSyncPoll(
    address: string,
    data?: { lastSeenTxid?: string; lastBlockHeight?: number | null; lastObservedTxCount?: number | null },
  ): Promise<void> {
    const addr = await this.getAddress(address);
    const existing = await this.getSyncState(address);
    const state = await this.getSchedulerState();
    const maxDepth = state?.downstreamTreeMaxDepth ?? 0;
    const minIntervalSec = state?.downstreamPollIntervalSec ?? 0;
    const minExpandSats = state?.downstreamPollMinExpandSats ?? 0;

    let wasDue = false;
    if (addr && maxDepth > 0 && minIntervalSec > 0) {
      const cutoff = new Date(Date.now() - minIntervalSec * 1000).toISOString();
      wasDue =
        isDownstreamPollEligibleAddress(
          addr.role,
          addr.expandStatus,
          addr.hopFromHacker,
          maxDepth,
          addr.inboundSats ?? 0,
          minExpandSats,
        ) &&
        (!existing?.lastPolledAt || existing.lastPolledAt <= cutoff);
    }

    const ts = now();
    if (existing) {
      const patch: {
        lastSeenTxid?: string | null;
        lastBlockHeight?: number | null;
        lastPolledAt: string;
        lastObservedTxCount?: number | null;
      } = data
        ? {
            lastSeenTxid: data.lastSeenTxid ?? existing.lastSeenTxid,
            lastBlockHeight: data.lastBlockHeight ?? existing.lastBlockHeight,
            lastPolledAt: ts,
          }
        : { lastPolledAt: ts };
      if (data && data.lastObservedTxCount !== undefined) {
        patch.lastObservedTxCount = data.lastObservedTxCount;
      }
      await this.db.update(syncState).set(patch).where(eq(syncState.address, address)).run();
    } else {
      await this.db
        .insert(syncState)
        .values({
          address,
          lastSeenTxid: data?.lastSeenTxid ?? null,
          lastBlockHeight: data?.lastBlockHeight ?? null,
          lastPolledAt: ts,
          lastObservedTxCount: data?.lastObservedTxCount ?? null,
        })
        .run();
    }

    if (wasDue) {
      const adjusted = await this.adjustPollDueCountDelta(-1, {
        maxDepth,
        minIntervalSec,
        minExpandSats,
      });
      if (!adjusted) await this.markMonitorSnapshotDirty();
    }
  }

  async countIndexedTxsForHacker(address: string): Promise<number> {
    const rows = (await this.db.all(sql`
      SELECT COUNT(*) AS count FROM (
        SELECT ${edges.txid} AS txid FROM ${edges} WHERE ${edges.fromAddress} = ${address}
        UNION
        SELECT ${edges.txid} AS txid FROM ${edges} WHERE ${edges.toAddress} = ${address}
      )
    `)) as Array<{ count: number }>;
    return Number(rows[0]?.count ?? 0);
  }

  async getBackfillState(address: string) {
    const row = await this.getSyncState(address);
    if (!row) return null;
    let payload: Record<string, unknown> | null = null;
    if (row.backfillStateJson) {
      try {
        payload = JSON.parse(row.backfillStateJson) as Record<string, unknown>;
      } catch {
        payload = null;
      }
    }
    return {
      payload,
      backfillComplete: row.backfillComplete === 1,
      lastBackfillAuditAt: row.lastBackfillAuditAt ?? null,
      chainTxCountAtAudit: row.chainTxCountAtAudit ?? null,
    };
  }

  async upsertBackfillState(
    address: string,
    payload: Record<string, unknown> | null,
    complete?: boolean,
  ) {
    const existing = await this.getSyncState(address);
    const patch: {
      backfillStateJson?: string | null;
      backfillComplete?: number;
    } = {};
    if (complete === true) {
      patch.backfillStateJson = null;
      patch.backfillComplete = 1;
    } else {
      if (payload) patch.backfillStateJson = JSON.stringify(payload);
      if (complete === false) patch.backfillComplete = 0;
    }
    if (existing) {
      await this.db.update(syncState).set(patch).where(eq(syncState.address, address)).run();
    } else {
      await this.db
        .insert(syncState)
        .values({
          address,
          backfillStateJson: patch.backfillStateJson ?? null,
          backfillComplete: patch.backfillComplete ?? 0,
        })
        .run();
    }
  }

  async updateBackfillAudit(address: string, chainTxCount: number) {
    const existing = await this.getSyncState(address);
    const ts = now();
    if (existing) {
      await this.db
        .update(syncState)
        .set({
          lastBackfillAuditAt: ts,
          chainTxCountAtAudit: chainTxCount,
        })
        .where(eq(syncState.address, address))
        .run();
    } else {
      await this.db
        .insert(syncState)
        .values({
          address,
          lastBackfillAuditAt: ts,
          chainTxCountAtAudit: chainTxCount,
          backfillComplete: 0,
        })
        .run();
    }
  }

  async getBackfillHealAuditIndex(): Promise<number> {
    return (await this.getSchedulerState())?.backfillHealAuditIndex ?? 0;
  }

  async setBackfillHealAuditIndex(index: number) {
    await this.updateSchedulerState({ backfillHealAuditIndex: index });
  }

  async getHackerPollIndex(): Promise<number> {
    return (await this.getSchedulerState())?.hackerPollIndex ?? 0;
  }

  async setHackerPollIndex(index: number) {
    await this.updateSchedulerState({ hackerPollIndex: index });
  }

  async incrementMaintenanceCronCounter(): Promise<number> {
    await this.db.run(sql`
      UPDATE scheduler_state
      SET maintenance_cron_counter = maintenance_cron_counter + 1
      WHERE id = 1
    `);
    if (this.schedulerStateCache != null) {
      this.schedulerStateCache = {
        ...this.schedulerStateCache,
        maintenanceCronCounter: this.schedulerStateCache.maintenanceCronCounter + 1,
      };
    }
    return (await this.getSchedulerState())?.maintenanceCronCounter ?? 0;
  }

  /** Atomically advance round-robin hacker poll index; returns index to use this tick. */
  async claimNextHackerPollIndex(hackerCount: number): Promise<number> {
    if (hackerCount <= 0) return 0;
    const rows = await this.db.all<{ idx: number }>(sql`
      UPDATE scheduler_state
      SET hacker_poll_index = (hacker_poll_index + 1) % ${hackerCount}
      WHERE id = 1
      RETURNING ((hacker_poll_index - 1 + ${hackerCount}) % ${hackerCount}) AS idx
    `);
    const idx = rows[0]?.idx;
    if (idx != null) {
      const used = Number(idx);
      this.patchSchedulerCache({ hackerPollIndex: (used + 1) % hackerCount });
      return used;
    }
    this.clearSchedulerStateCache();
    return (await this.getHackerPollIndex()) % hackerCount;
  }

  async getSourceSync(source: string) {
    return await this.db.select().from(sourceSyncState).where(eq(sourceSyncState.source, source)).get();
  }

  async upsertSourceSync(source: string, data: { lastAddressCount?: number; lastContentHash?: string }) {
    const ts = now();
    const lastAddressCount = data.lastAddressCount ?? null;
    const lastContentHash = data.lastContentHash ?? null;
    await this.db.run(sql`
      INSERT INTO source_sync_state (source, last_sync_at, last_address_count, last_content_hash, last_error)
      VALUES (${source}, ${ts}, ${lastAddressCount}, ${lastContentHash}, NULL)
      ON CONFLICT(source) DO UPDATE SET
        last_sync_at = excluded.last_sync_at,
        last_address_count = COALESCE(excluded.last_address_count, source_sync_state.last_address_count),
        last_content_hash = COALESCE(excluded.last_content_hash, source_sync_state.last_content_hash),
        last_error = NULL
    `);
  }

  /** Record a poll failure without moving last_sync_at. Inserts the row when it is missing. */
  async setSourceSyncError(source: string, message: string) {
    const lastError = message.slice(0, 1000);
    await this.db.run(sql`
      INSERT INTO source_sync_state (source, last_sync_at, last_address_count, last_content_hash, last_error)
      VALUES (${source}, NULL, NULL, NULL, ${lastError})
      ON CONFLICT(source) DO UPDATE SET
        last_error = excluded.last_error
    `);
  }

  async getLastCompletedJobSummary(): Promise<SyncSnapshotLastCompletedJob> {
    const state = await this.getSchedulerState();
    if (state?.lastCompletedJobAt) {
      return {
        type: state.lastCompletedJobType ?? null,
        durationMs: state.lastCompletedJobDurationMs ?? null,
        at: state.lastCompletedJobAt,
      };
    }

    const lastDoneJob = await this.db
      .select({
        type: jobs.type,
        startedAt: jobs.startedAt,
        completedAt: jobs.completedAt,
        createdAt: jobs.createdAt,
      })
      .from(jobs)
      .where(and(eq(jobs.status, "done"), isNotNull(jobs.completedAt)))
      .orderBy(desc(jobs.completedAt), desc(jobs.id))
      .limit(1)
      .get();

    const at = lastDoneJob?.completedAt ?? null;
    const type = lastDoneJob?.type ?? null;
    let durationMs: number | null = null;
    if (lastDoneJob?.startedAt && lastDoneJob?.completedAt) {
      const startMs = new Date(lastDoneJob.startedAt).getTime();
      const endMs = new Date(lastDoneJob.completedAt).getTime();
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
        durationMs = endMs - startMs;
      }
    }
    return { type, durationMs, at };
  }

  private jobDurationMs(startedAt: string | null | undefined, completedAt: string): number | null {
    if (!startedAt) return null;
    const startMs = new Date(startedAt).getTime();
    const endMs = new Date(completedAt).getTime();
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return null;
    return endMs - startMs;
  }

  private async maybeUpdateLastCompletedJobCache(job: {
    type: string;
    at: string;
    startedAt: string | null;
  }): Promise<void> {
    const state = await this.getSchedulerState();
    const cachedAt = state?.lastCompletedJobAt;
    if (cachedAt && new Date(cachedAt).getTime() >= new Date(job.at).getTime()) return;
    const durationMs = this.jobDurationMs(job.startedAt, job.at);
    await this.updateSchedulerState({
      lastCompletedJobAt: job.at,
      lastCompletedJobType: job.type,
      lastCompletedJobDurationMs: durationMs,
    });
  }

  async seedLastCompletedJobCache(): Promise<boolean> {
    const state = await this.getSchedulerState();
    if (state?.lastCompletedJobAt) return false;

    const lastDoneJob = await this.db
      .select({
        type: jobs.type,
        startedAt: jobs.startedAt,
        completedAt: jobs.completedAt,
      })
      .from(jobs)
      .where(and(eq(jobs.status, "done"), isNotNull(jobs.completedAt)))
      .orderBy(desc(jobs.completedAt), desc(jobs.id))
      .limit(1)
      .get();
    if (!lastDoneJob?.completedAt) return false;

    const durationMs = this.jobDurationMs(lastDoneJob.startedAt, lastDoneJob.completedAt);
    await this.updateSchedulerState({
      lastCompletedJobAt: lastDoneJob.completedAt,
      lastCompletedJobType: lastDoneJob.type,
      lastCompletedJobDurationMs: durationMs,
    });
    return true;
  }

  async countDoneJobsWithNullCompletedAt(): Promise<number> {
    const row = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(jobs)
      .where(and(eq(jobs.status, "done"), isNull(jobs.completedAt)))
      .get();
    return row?.count ?? 0;
  }

  async countPruneableDoneJobs(retentionDays: number): Promise<number> {
    const cutoff = retentionCutoffIso(retentionDays);
    const row = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(jobs)
      .where(
        and(
          eq(jobs.status, "done"),
          isNotNull(jobs.completedAt),
          lt(jobs.completedAt, cutoff),
        ),
      )
      .get();
    return row?.count ?? 0;
  }

  async countStaleRateLimits(inactiveSec: number): Promise<number> {
    const row = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(rateLimits)
      .where(sql`(unixepoch('now') - unixepoch(${rateLimits.windowStart})) > ${inactiveSec}`)
      .get();
    return row?.count ?? 0;
  }

  async countOrphanSyncStateRows(): Promise<number> {
    const row = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(syncState)
      .leftJoin(addresses, eq(syncState.address, addresses.address))
      .where(isNull(addresses.address))
      .get();
    return row?.count ?? 0;
  }

  async estimateMaintenanceWork(config: {
    jobDoneRetentionDays: number;
    rateLimitPruneInactiveDays: number;
  }): Promise<MaintenanceWorkEstimate> {
    const inactiveSec = config.rateLimitPruneInactiveDays * 24 * 60 * 60;
    const [backfill, pruneJobs, rateLimitsCount, syncOrphans] = await Promise.all([
      this.countDoneJobsWithNullCompletedAt(),
      this.countPruneableDoneJobs(config.jobDoneRetentionDays),
      this.countStaleRateLimits(inactiveSec),
      this.countOrphanSyncStateRows(),
    ]);
    return {
      backfill,
      pruneJobs,
      rateLimits: rateLimitsCount,
      syncOrphans,
      total: backfill + pruneJobs + rateLimitsCount + syncOrphans,
    };
  }

  async backfillDoneJobCompletedAtBatch(batchSize: number): Promise<number> {
    const size = Math.max(1, batchSize);
    const result = await this.db.run(sql`
      UPDATE jobs
      SET completed_at = created_at
      WHERE id IN (
        SELECT id FROM jobs
        WHERE status = 'done' AND completed_at IS NULL
        ORDER BY id ASC
        LIMIT ${size}
      )
    `);
    return changesCount(result as { changes?: number; meta?: { changes?: number } });
  }

  async backfillDoneJobCompletedAt(opts: MaintenanceBatchOpts = {}): Promise<MaintenanceBatchRunResult> {
    const batchSize = opts.batchSize ?? 500;
    const maxBatches = opts.maxBatchesPerRun ?? 5;
    let batches = 0;
    let affected = 0;
    while (batches < maxBatches) {
      if (maintenanceShouldStop({ ...opts, remainingBatches: (opts.remainingBatches ?? maxBatches) - batches })) {
        break;
      }
      const maxWrites = opts.maxPerRun ?? opts.remainingWrites;
      if (maxWrites != null && affected >= maxWrites) break;

      const n = await this.backfillDoneJobCompletedAtBatch(batchSize);
      batches++;
      affected += n;
      if (n === 0) return { affected, batches, complete: true };
    }
    const remaining = await this.countDoneJobsWithNullCompletedAt();
    return { affected, batches, complete: remaining === 0 };
  }

  async pruneDoneJobsBatch(batchSize: number, cutoffIso: string): Promise<number> {
    const size = Math.max(1, batchSize);
    const result = await this.db.run(sql`
      DELETE FROM jobs
      WHERE id IN (
        SELECT id FROM jobs
        WHERE status = 'done'
          AND completed_at IS NOT NULL
          AND completed_at < ${cutoffIso}
        ORDER BY completed_at ASC
        LIMIT ${size}
      )
    `);
    return changesCount(result as { changes?: number; meta?: { changes?: number } });
  }

  async pruneDoneJobs(opts: MaintenanceBatchOpts = {}): Promise<MaintenanceBatchRunResult> {
    const batchSize = opts.batchSize ?? 500;
    const maxBatches = opts.maxBatchesPerRun ?? 20;
    const maxDeletes = opts.maxPerRun ?? 10_000;
    const cutoff = retentionCutoffIso(opts.retentionDays ?? 3);
    let batches = 0;
    let affected = 0;
    while (batches < maxBatches && affected < maxDeletes) {
      if (maintenanceShouldStop({ ...opts, remainingBatches: (opts.remainingBatches ?? maxBatches) - batches })) {
        break;
      }
      const remainingWrites = opts.remainingWrites != null ? opts.remainingWrites - affected : undefined;
      if (remainingWrites != null && remainingWrites <= 0) break;

      const n = await this.pruneDoneJobsBatch(batchSize, cutoff);
      batches++;
      affected += n;
      if (n === 0) return { affected, batches, complete: true };
      if (affected >= maxDeletes) break;
    }
    const tail = await this.pruneDoneJobsBatch(1, cutoff);
    return {
      affected: affected + tail,
      batches: batches + (tail > 0 ? 1 : 0),
      complete: tail === 0,
    };
  }

  async pruneStaleRateLimitsBatch(batchSize: number, inactiveSec: number): Promise<number> {
    const size = Math.max(1, batchSize);
    const result = await this.db.run(sql`
      DELETE FROM rate_limits
      WHERE key IN (
        SELECT key FROM rate_limits
        WHERE (unixepoch('now') - unixepoch(window_start)) > ${inactiveSec}
        ORDER BY window_start ASC
        LIMIT ${size}
      )
    `);
    return changesCount(result as { changes?: number; meta?: { changes?: number } });
  }

  async pruneStaleRateLimits(opts: MaintenanceBatchOpts = {}): Promise<MaintenanceBatchRunResult> {
    const batchSize = opts.batchSize ?? 200;
    const maxBatches = opts.maxBatchesPerRun ?? 10;
    const maxDeletes = opts.maxPerRun ?? 2000;
    const inactiveSec = opts.inactiveSec ?? 7 * 24 * 60 * 60;
    let batches = 0;
    let affected = 0;
    while (batches < maxBatches && affected < maxDeletes) {
      if (maintenanceShouldStop({ ...opts, remainingBatches: (opts.remainingBatches ?? maxBatches) - batches })) {
        break;
      }
      const n = await this.pruneStaleRateLimitsBatch(batchSize, inactiveSec);
      batches++;
      affected += n;
      if (n === 0) return { affected, batches, complete: true };
    }
    const probe = await this.pruneStaleRateLimitsBatch(1, inactiveSec);
    return { affected, batches, complete: probe === 0 };
  }

  async pruneOrphanSyncStateBatch(batchSize: number): Promise<number> {
    const size = Math.max(1, batchSize);
    const result = await this.db.run(sql`
      DELETE FROM sync_state
      WHERE address IN (
        SELECT s.address FROM sync_state s
        LEFT JOIN addresses a ON a.address = s.address
        WHERE a.address IS NULL
        ORDER BY s.address ASC
        LIMIT ${size}
      )
    `);
    return changesCount(result as { changes?: number; meta?: { changes?: number } });
  }

  async pruneOrphanSyncState(opts: MaintenanceBatchOpts = {}): Promise<MaintenanceBatchRunResult> {
    const batchSize = opts.batchSize ?? 500;
    const maxBatches = opts.maxBatchesPerRun ?? 10;
    const maxDeletes = opts.maxPerRun ?? 5000;
    let batches = 0;
    let affected = 0;
    while (batches < maxBatches && affected < maxDeletes) {
      if (maintenanceShouldStop({ ...opts, remainingBatches: (opts.remainingBatches ?? maxBatches) - batches })) {
        break;
      }
      const n = await this.pruneOrphanSyncStateBatch(batchSize);
      batches++;
      affected += n;
      if (n === 0) return { affected, batches, complete: true };
    }
    const probe = await this.pruneOrphanSyncStateBatch(1);
    return { affected, batches, complete: probe === 0 };
  }

  buildMaintenanceStatus(
    scheduler: Awaited<ReturnType<Store["getSchedulerState"]>>,
    config: {
      jobPruneEnabled: boolean;
      jobDoneRetentionDays: number;
      jobPruneIntervalDays: number;
    },
    nowMs = Date.now(),
  ): MaintenanceStatus {
    const enabled = config.jobPruneEnabled;
    const pending = (scheduler?.maintenancePrunePending ?? 0) !== 0;
    const progressRaw = parseMaintenanceRunJson(scheduler?.maintenanceRunJson);
    const nextPruneAt =
      !enabled || pending
        ? null
        : nextPruneAtIso(scheduler?.lastDoneJobsPrunedAt, config.jobPruneIntervalDays, nowMs);
    const ticksUntil =
      nextPruneAt == null
        ? null
        : Math.max(0, Math.ceil((new Date(nextPruneAt).getTime() - nowMs) / 60_000));

    let status: MaintenanceStatusValue = "disabled";
    if (enabled) {
      if (pending) status = "running";
      else if (scheduler?.lastDoneJobsPrunedAt) status = "idle";
      else status = "scheduled";
    }

    return {
      enabled,
      status,
      phase: progressRaw?.phase,
      pending,
      progress: progressRaw
        ? {
            jobsDeleted: progressRaw.jobsDeleted,
            rateLimitsDeleted: progressRaw.rateLimitsDeleted,
            syncStateOrphansDeleted: progressRaw.syncStateOrphansDeleted,
            completedAtBackfillUpdated: progressRaw.completedAtBackfillUpdated,
          }
        : undefined,
      lastPrunedAt: scheduler?.lastDoneJobsPrunedAt ?? null,
      lastHousekeepingAt: scheduler?.lastHousekeepingAt ?? null,
      retentionDays: config.jobDoneRetentionDays,
      intervalDays: config.jobPruneIntervalDays,
      ticksUntilPrune: ticksUntil,
      nextPruneAt,
    };
  }

  async computeStatsCounts(): Promise<SyncSnapshotStats> {
    const state = await this.getSchedulerState();
    return {
      victimCount: state?.victimCount ?? 0,
      hackerCount: state?.hackerActiveCount ?? 0,
      totalInSats: state?.totalInSats ?? 0,
      totalOutSats: state?.totalOutSats ?? 0,
    };
  }

  async computeStatsCountsByHack(): Promise<HackStatsRow[]> {
    const rows = await this.db.select().from(hackStats).all();
    const byHack = new Map<string, HackStatsRow>();
    for (const hackId of HACK_STAT_IDS) {
      byHack.set(hackId, { id: hackId, victimCount: 0, hackerCount: 0, totalInSats: 0 });
    }
    for (const row of rows) {
      const id = row.hackId ?? "coldcard";
      byHack.set(id, {
        id,
        victimCount: row.victimCount ?? 0,
        hackerCount: row.hackerCount ?? 0,
        totalInSats: row.totalInSats ?? 0,
      });
    }
    return HACK_STAT_IDS.map((id) => byHack.get(id)!);
  }

  async reconcileHackStats(): Promise<void> {
    await this.db.run(sql`DELETE FROM hack_victims`);
    await this.db.run(sql`
      INSERT INTO hack_victims (hack_id, from_address)
      SELECT DISTINCT a.hack_id, e.from_address
      FROM edges e
      INNER JOIN addresses a ON e.to_address = a.address
      WHERE e.direction = 'in_to_hacker' AND a.is_flagged_hacker = 1
    `);
    for (const hackId of HACK_STAT_IDS) {
      await this.ensureHackStatsRow(hackId);
    }
    await this.db.run(sql`
      UPDATE hack_stats SET
        victim_count = (
          SELECT COUNT(*) FROM hack_victims hv WHERE hv.hack_id = hack_stats.hack_id
        ),
        hacker_count = (
          SELECT COUNT(*) FROM addresses a
          WHERE a.hack_id = hack_stats.hack_id
            AND a.is_flagged_hacker = 1
            AND a.total_received_sats > 0
        ),
        total_in_sats = (
          SELECT COALESCE(SUM(a.total_received_sats), 0) FROM addresses a
          WHERE a.hack_id = hack_stats.hack_id AND a.is_flagged_hacker = 1
        )
    `);
  }

  private async ensureHackStatsRow(hackId: string): Promise<void> {
    await this.db.run(sql`
      INSERT INTO hack_stats (hack_id) VALUES (${hackId})
      ON CONFLICT(hack_id) DO NOTHING
    `);
  }

  private async adjustHackStatsCounter(
    hackId: string,
    field: "victimCount" | "hackerCount" | "totalInSats",
    delta: number,
  ): Promise<void> {
    if (delta === 0) return;
    await this.ensureHackStatsRow(hackId);
    switch (field) {
      case "victimCount":
        await this.db.run(sql`
          UPDATE hack_stats SET victim_count = MAX(0, victim_count + ${delta}) WHERE hack_id = ${hackId}
        `);
        break;
      case "hackerCount":
        await this.db.run(sql`
          UPDATE hack_stats SET hacker_count = MAX(0, hacker_count + ${delta}) WHERE hack_id = ${hackId}
        `);
        break;
      case "totalInSats":
        await this.db.run(sql`
          UPDATE hack_stats SET total_in_sats = MAX(0, total_in_sats + ${delta}) WHERE hack_id = ${hackId}
        `);
        break;
    }
  }

  private async tryInsertHackVictim(hackId: string, fromAddress: string): Promise<boolean> {
    const result = await this.db.run(sql`
      INSERT INTO hack_victims (hack_id, from_address) VALUES (${hackId}, ${fromAddress})
      ON CONFLICT(hack_id, from_address) DO NOTHING
    `);
    return changesCount(result as { changes?: number; meta?: { changes?: number } }) > 0;
  }

  private async reconcileHackStatsForAddress(
    before: Address | undefined,
    after: Address,
  ): Promise<void> {
    const flagChanged = (before?.isFlaggedHacker ?? false) !== after.isFlaggedHacker;
    const hackIdChanged = (before?.hackId ?? "coldcard") !== after.hackId;
    if (!flagChanged && !hackIdChanged) return;

    if (before?.isFlaggedHacker) {
      const hackId = before.hackId ?? "coldcard";
      await this.adjustHackStatsCounter(hackId, "totalInSats", -(before.totalReceivedSats ?? 0));
      if (isHackerActive(before.isFlaggedHacker, before.totalReceivedSats) && hackIdChanged && !flagChanged) {
        await this.adjustHackStatsCounter(hackId, "hackerCount", -1);
      }
    }

    if (after.isFlaggedHacker) {
      const hackId = after.hackId ?? "coldcard";
      await this.adjustHackStatsCounter(hackId, "totalInSats", after.totalReceivedSats ?? 0);
      if (isHackerActive(after.isFlaggedHacker, after.totalReceivedSats) && hackIdChanged && !flagChanged) {
        await this.adjustHackStatsCounter(hackId, "hackerCount", 1);
      }
    }
  }

  private async tryClaimHackStatsDay(today: string): Promise<boolean> {
    const result = await this.db.run(sql`
      UPDATE scheduler_state
      SET hack_stats_day_utc = ${today}
      WHERE id = 1
        AND (hack_stats_day_utc IS NULL OR hack_stats_day_utc != ${today})
    `);
    const claimed = changesCount(result as { changes?: number; meta?: { changes?: number } }) > 0;
    if (claimed) this.patchSchedulerCache({ hackStatsDayUtc: today });
    return claimed;
  }

  private async rollbackHackStatsDayClaim(previousDay: string | null): Promise<void> {
    await this.updateSchedulerState({ hackStatsDayUtc: previousDay });
  }

  async maybeRefreshHackStatsDaily(now = new Date()): Promise<boolean> {
    try {
      const today = todayUtcDate(now);
      const state = await this.getSchedulerState();
      if (state?.hackStatsDayUtc === today) return false;

      const previousDay = state?.hackStatsDayUtc ?? null;
      const claimed = await this.tryClaimHackStatsDay(today);
      if (!claimed) return false;

      try {
        const hacks = await this.computeStatsCountsByHack();
        await this.updateSchedulerState({
          hackStatsJson: serializeHackStatsRows(hacks),
        });
        return true;
      } catch (err) {
        await this.rollbackHackStatsDayClaim(previousDay);
        throw err;
      }
    } catch (err) {
      console.error("maybeRefreshHackStatsDaily failed", err);
      return false;
    }
  }

  async refreshSyncSnapshot(params: SyncSnapshotParams): Promise<SyncSnapshotV1> {
    const state = await this.getSchedulerState();
    const parsed = parseSyncSnapshot(state?.syncSnapshotJson);
    const jobDirty = (state?.syncSnapshotDirty ?? 0) !== 0;
    const crawl = await this.getCrawlStats();
    const monitor = await this.getDownstreamMonitorStatsCached(
      params.maxCrawlDepth,
      params.downstreamPollIntervalSec,
      {
        forceRefresh: (state?.monitorSnapshotDirty ?? 0) !== 0,
        minExpandSats: params.minExpandSats,
      },
    );
    const lastCompletedJob =
      jobDirty || !parsed
        ? await this.getLastCompletedJobSummary()
        : parsed.lastCompletedJob;
    const stats = await this.computeStatsCounts();
    const snapshot: SyncSnapshotV1 = {
      v: 1,
      at: now(),
      params,
      crawl: {
        crawlPendingCount: crawl.crawlPendingCount,
        crawlExpandedCount: crawl.crawlExpandedCount,
        crawlMaxHopReached: crawl.crawlMaxHopReached,
      },
      monitor: {
        treeNodeCount: monitor.treeNodeCount,
        downstreamPollDueCount: monitor.downstreamPollDueCount,
      },
      lastCompletedJob,
      stats,
    };
    await this.updateSchedulerState({
      syncSnapshotJson: serializeSyncSnapshot(snapshot),
      syncSnapshotAt: snapshot.at,
      syncSnapshotDirty: 0,
      monitorSnapshotDirty: 0,
    });
    return snapshot;
  }

  async getSyncSnapshot(
    params: SyncSnapshotParams,
    opts?: { maxAgeSec?: number },
  ): Promise<SyncSnapshotV1 | null> {
    const maxAgeSec =
      opts?.maxAgeSec ?? resolveSyncSnapshotMaxAgeSec(params, null);
    const state = await this.getSchedulerState();
    const parsed = parseSyncSnapshot(state?.syncSnapshotJson);
    if (
      parsed &&
      isCacheFresh(state?.syncSnapshotAt ?? parsed.at, maxAgeSec) &&
      syncSnapshotParamsMatch(parsed, params)
    ) {
      return parsed;
    }
    return null;
  }

  async getCrawlStats() {
    const state = await this.getSchedulerState();
    return {
      crawlPendingCount: state?.crawlPendingCount ?? 0,
      crawlExpandedCount: state?.crawlExpandedCount ?? 0,
      crawlMaxHopReached: state?.crawlMaxHopReached ?? 0,
    };
  }

  /** Reconcile trigger-maintained crawl pending counter from addresses (maintenance / repair). */
  async reconcileCrawlPendingCount(): Promise<number> {
    const row = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(addresses)
      .where(
        and(
          eq(addresses.expandStatus, "pending"),
          or(eq(addresses.role, "downstream"), eq(addresses.role, "hacker")),
        ),
      )
      .get();
    const count = row?.count ?? 0;
    await this.updateSchedulerState({ crawlPendingCount: count });
    return count;
  }

  async getDownstreamFrontier(limit: number, maxDepth: number, minExpandSats = 0) {
    const floor = Math.max(0, Math.floor(minExpandSats));
    const conditions = [
      or(eq(addresses.role, "downstream"), eq(addresses.role, "hacker")),
      eq(addresses.expandStatus, "pending"),
      sql`${addresses.hopFromHacker} < ${maxDepth}`,
    ];
    if (floor > 0) conditions.push(gte(addresses.inboundSats, floor));
    return await this.db
      .select({ address: addresses.address })
      .from(addresses)
      .where(and(...conditions))
      .orderBy(asc(addresses.hopFromHacker), asc(addresses.lastSeenAt))
      .limit(limit)
      .all();
  }

  /** Pending hop-1 expand candidates for one flagged hacker (hacker history is backfill-only). */
  async getCrawlEnqueueCandidates(
    hacker: string,
    limit: number,
    maxDepth: number,
    minExpandSats = 0,
  ) {
    if (limit <= 0) return [];
    const out: { address: string }[] = [];
    const seen = new Set<string>();

    if (maxDepth > 1) {
      const remaining = limit - out.length;
      const floor = Math.max(0, Math.floor(minExpandSats));
      const depth = Math.floor(maxDepth);
      const hop1 = (await this.db.all(sql.raw(`
SELECT a.address
FROM addresses a
INNER JOIN edges e
  ON e.from_address = ${sqlStringLiteral(hacker)}
 AND e.to_address = a.address
 AND e.direction = 'out_from_hacker'
WHERE a.expand_status = 'pending'
  AND a.hop_from_hacker = 1
  AND a.hop_from_hacker < ${depth}
  AND a.inbound_sats >= ${floor}
GROUP BY a.address
ORDER BY a.inbound_sats DESC
LIMIT ${remaining}
`))) as Array<{ address: string }>;
      for (const row of hop1) {
        if (!seen.has(row.address)) {
          out.push(row);
          seen.add(row.address);
        }
      }
    }

    return out;
  }

  async listDownstreamForPoll(
    limit: number,
    maxDepth: number,
    minIntervalSec: number,
    minExpandSats = 0,
  ) {
    const cutoff = new Date(Date.now() - minIntervalSec * 1000).toISOString();
    const cap = Math.max(0, Math.floor(limit));
    if (cap === 0) return [];
    const floor = Math.max(0, Math.floor(minExpandSats));

    if (cap === 1) {
      const stalePage = (await this.db.all(
        sql.raw(`${listDownstreamStaleInboundPageSql(maxDepth, cutoff, floor)};`),
      )) as Array<{ address: string; inbound_sats: number | null }>;
      const staleTop = pickHighestInbound(stalePage);
      if (staleTop) return [{ address: staleTop.address }];
      return (await this.db.all(
        sql.raw(`${listDownstreamNeverPolledSql(maxDepth, 1, floor)};`),
      )) as Array<{ address: string }>;
    }

    const neverPolled = (await this.db.all(
      sql.raw(`${listDownstreamNeverPolledSql(maxDepth, cap, floor)};`),
    )) as Array<{ address: string }>;

    if (neverPolled.length === 0) {
      return (await this.db.all(
        sql.raw(`${listDownstreamStalePolledSql(maxDepth, cutoff, cap, floor)};`),
      )) as Array<{ address: string }>;
    }

    const stalePage = (await this.db.all(
      sql.raw(`${listDownstreamStaleInboundPageSql(maxDepth, cutoff, floor)};`),
    )) as Array<{ address: string; inbound_sats: number | null }>;
    const staleBest = pickHighestInbound(stalePage);
    const staleTop = staleBest ? [{ address: staleBest.address }] : [];
    if (staleTop.length === 0) {
      if (neverPolled.length >= cap) return neverPolled;
      const stale = (await this.db.all(
        sql.raw(
          `${listDownstreamStalePolledSql(maxDepth, cutoff, cap - neverPolled.length, floor)};`,
        ),
      )) as Array<{ address: string }>;
      return mergeDownstreamPollCandidates([], neverPolled, stale, cap);
    }

    return mergeDownstreamPollCandidates(staleTop, neverPolled, [], cap);
  }

  async countDownstreamTreeNodes(maxDepth: number) {
    const state = await this.getSchedulerState();
    if (state?.downstreamTreeMaxDepth === maxDepth) {
      return state.downstreamTreeCount ?? 0;
    }
    return await this.reconcileDownstreamTreeCount(maxDepth);
  }

  async countDownstreamPollDue(maxDepth: number, minIntervalSec: number, minExpandSats = 0) {
    const depth = Math.floor(maxDepth);
    const cutoff = new Date(Date.now() - minIntervalSec * 1000).toISOString();
    const rows = (await this.db.all(sql`
      ${sql.raw(pollDueCountPrefixSql(depth, minExpandSats))} ${cutoff})
    `)) as Array<{ count: number }>;
    return clampPollDueCount(rows[0]?.count ?? 0);
  }

  async getDownstreamMonitorStatsCached(
    maxDepth: number,
    minIntervalSec: number,
    opts?: { forceRefresh?: boolean; minExpandSats?: number },
  ) {
    const treeNodeCount = await this.countDownstreamTreeNodes(maxDepth);
    const state = await this.getSchedulerState();
    const ttlSec = pollDueCacheTtlSec(minIntervalSec);
    const minExpandSats = Math.max(0, Math.floor(opts?.minExpandSats ?? 0));
    const paramsMatch =
      state?.downstreamPollMaxDepth === maxDepth &&
      state?.downstreamPollIntervalSec === minIntervalSec &&
      state?.downstreamPollMinExpandSats === minExpandSats;
    const cacheFresh =
      paramsMatch &&
      isCacheFresh(state?.downstreamPollDueAt, ttlSec) &&
      !opts?.forceRefresh &&
      (state?.monitorSnapshotDirty ?? 0) === 0;

    if (cacheFresh) {
      return {
        treeNodeCount,
        downstreamPollDueCount: state?.downstreamPollDueCount ?? 0,
      };
    }

    const downstreamPollDueCount = await this.countDownstreamPollDue(
      maxDepth,
      minIntervalSec,
      minExpandSats,
    );
    const at = now();
    await this.updateSchedulerState({
      downstreamPollDueCount,
      downstreamPollDueAt: at,
      downstreamPollMaxDepth: maxDepth,
      downstreamPollIntervalSec: minIntervalSec,
      downstreamPollMinExpandSats: minExpandSats,
      monitorSnapshotDirty: 0,
    });
    return { treeNodeCount, downstreamPollDueCount };
  }

  async getDownstreamMonitorStats(maxDepth: number, minIntervalSec: number, minExpandSats = 0) {
    return await this.getDownstreamMonitorStatsCached(maxDepth, minIntervalSec, {
      minExpandSats,
      forceRefresh: true,
    });
  }

  async setExpandStatus(address: string, status: string) {
    const existing = await this.getAddress(address);
    await this.db
      .update(addresses)
      .set({ expandStatus: status, lastExpandedAt: now() })
      .where(eq(addresses.address, address))
      .run();
    if (existing) {
      const before = isCrawlPendingEligible(existing.role, existing.expandStatus);
      const after = isCrawlPendingEligible(existing.role, status);
      await this.adjustCrawlPendingCount((after ? 1 : 0) - (before ? 1 : 0));
      const wasExpanded = isExpandedStatus(existing.expandStatus);
      const isExpanded = isExpandedStatus(status);
      if (wasExpanded !== isExpanded) {
        await this.adjustSchedulerCounter("crawlExpandedCount", isExpanded ? 1 : -1);
      }
      const updated = await this.getAddress(address);
      if (updated) {
        await this.maybeMarkMonitorSnapshotDirty(existing, updated);
      }
    }
  }

  /** Reset in-flight expand scheduling states so cron can re-enqueue after clear-queue. */
  async resetStuckExpandStatuses(): Promise<number> {
    const stuck = await this.db
      .select({ role: addresses.role })
      .from(addresses)
      .where(or(eq(addresses.expandStatus, "queued"), eq(addresses.expandStatus, "expanding")))
      .all();
    const delta = stuck.filter((row) => isCrawlPendingEligible(row.role, "pending")).length;
    const result = await this.db
      .update(addresses)
      .set({ expandStatus: "pending" })
      .where(or(eq(addresses.expandStatus, "queued"), eq(addresses.expandStatus, "expanding")))
      .run();
    await this.adjustCrawlPendingCount(delta);
    return changesCount(result as { changes?: number; meta?: { changes?: number } });
  }

  async setExpandProfile(
    address: string,
    profile: string,
    meta?: { relayMetaJson?: string | null; fanoutMetaJson?: string | null },
  ) {
    await this.db
      .update(addresses)
      .set({
        expandProfile: profile,
        ...(meta?.relayMetaJson !== undefined ? { relayMetaJson: meta.relayMetaJson } : {}),
        ...(meta?.fanoutMetaJson !== undefined ? { fanoutMetaJson: meta.fanoutMetaJson } : {}),
      })
      .where(eq(addresses.address, address))
      .run();
  }

  async getMonitoringStatus(
    staleSec: number,
    thresholdCooldownSec: number,
    preloaded?: {
      scheduler?: SchedulerStateRow | null;
      lastCompletedJob?: SyncSnapshotLastCompletedJob;
    },
  ) {
    const scheduler = await this.ensureApiThresholdDay(preloaded?.scheduler);
    const lastCompleted =
      preloaded?.lastCompletedJob ?? await this.getLastCompletedJobSummary();
    const lastChainApiAt = scheduler?.lastProviderSuccessAt ?? null;
    const lastApiThresholdAt = scheduler?.lastApiThresholdAt ?? null;
    const apiThresholdCount = scheduler?.apiThresholdCount ?? 0;

    const esploraSecondsLeft = this.providerRetrySecondsLeft(scheduler, "esplora");
    const mempoolSecondsLeft = this.providerRetrySecondsLeft(scheduler, "mempool");
    const apiThresholdSecondsLeft = Math.max(esploraSecondsLeft, mempoolSecondsLeft);

    const chainApis: ChainApiStatus[] = [
      {
        id: "esplora",
        label: "Blockstream Esplora",
        thresholdExceeded: esploraSecondsLeft > 0,
        thresholdSecondsLeft: esploraSecondsLeft,
        lastThresholdAt: scheduler?.lastEsploraThresholdAt ?? null,
        thresholdCount: scheduler?.esploraThresholdCount ?? 0,
        strikeCount: providerStrikeCount(scheduler, "esplora"),
      },
      {
        id: "mempool",
        label: "Mempool Space",
        thresholdExceeded: mempoolSecondsLeft > 0,
        thresholdSecondsLeft: mempoolSecondsLeft,
        lastThresholdAt: scheduler?.lastMempoolThresholdAt ?? null,
        thresholdCount: scheduler?.mempoolThresholdCount ?? 0,
        strikeCount: providerStrikeCount(scheduler, "mempool"),
      },
    ];

    const apiThresholdExceeded = apiThresholdSecondsLeft > 0;

    const sources = await this.db.select().from(sourceSyncState).all();
    const externalSources = sources.map((s) => ({
      source: s.source,
      lastSyncAt: s.lastSyncAt ?? null,
      lastAddressCount: s.lastAddressCount ?? null,
      lastError: s.lastError ?? null,
    }));

    let lastExternalSyncAt: string | null = null;
    for (const s of sources) {
      if (!s.lastSyncAt) continue;
      if (!lastExternalSyncAt || s.lastSyncAt > lastExternalSyncAt) {
        lastExternalSyncAt = s.lastSyncAt;
      }
    }

    const lastDoneJobAt = lastCompleted.at;
    const lastCompletedJobAt = lastCompleted.at;
    const lastCompletedJobType = lastCompleted.type;
    const lastCompletedJobDurationMs = lastCompleted.durationMs;
    const lastJobAt = lastDoneJobAt;

    const candidates = [lastChainApiAt, lastExternalSyncAt, lastJobAt].filter(Boolean) as string[];
    const lastActivityAt =
      candidates.length > 0 ? candidates.reduce((a, b) => (a > b ? a : b)) : null;

    const monitoringActive =
      lastActivityAt != null &&
      Date.now() - new Date(lastActivityAt).getTime() <= staleSec * 1000;

    return {
      lastChainApiAt,
      lastExternalSyncAt,
      lastJobAt,
      lastCompletedJobType,
      lastCompletedJobDurationMs,
      lastCompletedJobAt,
      lastActivityAt,
      monitoringActive,
      apiThresholdExceeded,
      lastApiThresholdAt,
      apiThresholdCount,
      apiThresholdCooldownSec: thresholdCooldownSec,
      apiThresholdSecondsLeft,
      chainApis,
      queueSchedulingPaused: (scheduler?.queueSchedulingPaused ?? 0) !== 0,
      maxQueueDepth: this.maxQueueDepth,
      externalSources,
    };
  }

  async getStats(snapshotParams?: SyncSnapshotParams) {
    const result = {
      victimCount: 0,
      hackerCount: 0,
      totalInSats: 0,
      totalOutSats: 0,
      hacks: [] as Array<HackStatsRow & { label: string }>,
      lastJobAt: null as string | null,
      btcUsdPrice: null as number | null,
      btcUsdPriceAt: null as string | null,
    };

    let usedSnapshotStats = false;
    let snapshotLastJobAt: string | null = null;
    if (snapshotParams) {
      try {
        const snapshot = await this.getSyncSnapshot(snapshotParams);
        if (snapshot) {
          result.victimCount = snapshot.stats.victimCount;
          result.hackerCount = snapshot.stats.hackerCount;
          result.totalInSats = snapshot.stats.totalInSats;
          result.totalOutSats = snapshot.stats.totalOutSats;
          snapshotLastJobAt = snapshot.lastCompletedJob.at;
          usedSnapshotStats = true;
        }
      } catch (err) {
        console.error("getStats sync snapshot failed", err);
      }
    }

    if (!usedSnapshotStats) {
      try {
        const counts = await this.computeStatsCounts();
        result.victimCount = counts.victimCount;
        result.hackerCount = counts.hackerCount;
        result.totalInSats = counts.totalInSats;
        result.totalOutSats = counts.totalOutSats;
      } catch (err) {
        console.error("getStats counts failed", err);
      }
    }

    try {
      if (snapshotLastJobAt) {
        result.lastJobAt = snapshotLastJobAt;
      } else {
        const scheduler = await this.getSchedulerState();
        if (scheduler?.lastCompletedJobAt) {
          result.lastJobAt = scheduler.lastCompletedJobAt;
        } else {
          const lastJob = await this.db
            .select({ createdAt: jobs.createdAt })
            .from(jobs)
            .where(ne(jobs.status, "pending"))
            .orderBy(desc(jobs.id))
            .limit(1)
            .get();
          result.lastJobAt = lastJob?.createdAt ?? null;
        }
      }
    } catch (err) {
      console.error("getStats lastJobAt failed", err);
    }
    let schedulerRow: Awaited<ReturnType<Store["getSchedulerState"]>> | undefined;
    try {
      schedulerRow = await this.getSchedulerState();
      result.btcUsdPrice = schedulerRow?.btcUsdPrice ?? null;
      result.btcUsdPriceAt = schedulerRow?.btcUsdPriceAt ?? null;
    } catch (err) {
      console.error("getStats btcUsdPrice failed", err);
    }
    try {
      const hackStatsJson = schedulerRow?.hackStatsJson;
      result.hacks = labeledHackStats(
        parseHackStatsJson(hackStatsJson) ?? parsePartialHackStatsJson(hackStatsJson),
      );
    } catch (err) {
      console.error("getStats hacks failed", err);
      result.hacks = labeledHackStats(undefined);
    }
    return result;
  }

  /** Distinct victims with in_to_hacker edges into this hacker. */
  async getExistingAddressSet(addressList: string[]): Promise<Set<string>> {
    const unique = [...new Set(addressList)].filter(Boolean);
    if (unique.length === 0) return new Set();
    const existing = new Set<string>();
    for (const chunk of chunkArray(unique, D1_IN_CLAUSE_CHUNK_SIZE)) {
      const rows = await this.db
        .select({ address: addresses.address })
        .from(addresses)
        .where(inArray(addresses.address, chunk))
        .all();
      for (const row of rows) existing.add(row.address);
    }
    return existing;
  }

  async getDownstreamExpandContext(
    addressList: string[],
  ): Promise<Map<string, { expandStatus?: string; inboundSats: number }>> {
    const unique = [...new Set(addressList)].filter(Boolean);
    const result = new Map<string, { expandStatus?: string; inboundSats: number }>();
    if (unique.length === 0) return result;

    for (const chunk of chunkArray(unique, D1_IN_CLAUSE_CHUNK_SIZE)) {
      const addrRows = await this.db
        .select({
          address: addresses.address,
          expandStatus: addresses.expandStatus,
          inboundSats: addresses.inboundSats,
        })
        .from(addresses)
        .where(inArray(addresses.address, chunk))
        .all();
      for (const row of addrRows) {
        result.set(row.address, {
          expandStatus: row.expandStatus,
          inboundSats: Number(row.inboundSats ?? 0),
        });
      }
    }
    return result;
  }

  /** Walk backward along out_from_hacker edges to root flagged hackers. */
  async findRootHackersForSpender(address: string): Promise<string[]> {
    const map = await this.findRootHackersForSpenders([address]);
    return map.get(address) ?? [];
  }

  /** Batch root-hacker lookup with shared D1 read cache across seeds. */
  async findRootHackersForSpenders(addresses: string[]): Promise<Map<string, string[]>> {
    const seeds = [...new Set(addresses.filter(Boolean))];
    const result = new Map<string, string[]>();
    if (seeds.length === 0) return result;

    const addressRowCache = new Map<string, Awaited<ReturnType<Store["getAddress"]>>>();
    const inboundCache = new Map<string, Array<{ from: string }>>();

    const getAddr = async (addr: string) => {
      let row = addressRowCache.get(addr);
      if (row === undefined) {
        row = await this.getAddress(addr);
        addressRowCache.set(addr, row);
      }
      return row;
    };

    const getInbound = async (addr: string) => {
      let rows = inboundCache.get(addr);
      if (rows === undefined) {
        rows = await this.db
          .select({ from: edges.fromAddress })
          .from(edges)
          .where(and(eq(edges.toAddress, addr), eq(edges.direction, "out_from_hacker")))
          .all();
        inboundCache.set(addr, rows);
      }
      return rows;
    };

    for (const seed of seeds) {
      const seen = new Set<string>();
      const queue = [seed];
      const roots = new Set<string>();
      while (queue.length > 0) {
        const cur = queue.shift()!;
        if (seen.has(cur)) continue;
        seen.add(cur);
        const row = await getAddr(cur);
        if (row?.isFlaggedHacker) {
          roots.add(cur);
          continue;
        }
        const ins = await getInbound(cur);
        for (const inbound of ins) {
          if (!seen.has(inbound.from)) queue.push(inbound.from);
        }
      }
      result.set(seed, [...roots]);
    }
    return result;
  }

  recordRecentHackerActivity(address: string, delta: RecentHackerActivityDelta): void {
    if (!address) return;
    if (!this.recentHackerActivityBuffer) {
      this.recentHackerActivityBuffer = new Map();
    }
    const prev = this.recentHackerActivityBuffer.get(address);
    const atCandidates = [prev?.at, delta.at].filter((v): v is string => Boolean(v));
    const at =
      atCandidates.length === 0
        ? undefined
        : atCandidates.reduce((max, cur) => (cur > max ? cur : max));
    this.recentHackerActivityBuffer.set(address, {
      victims: (prev?.victims ?? 0) + (delta.victims ?? 0),
      downstream: (prev?.downstream ?? 0) + (delta.downstream ?? 0),
      moved: (prev?.moved ?? 0) + (delta.moved ?? 0),
      at,
    });
  }

  clearRecentHackerActivityBuffer(): void {
    this.recentHackerActivityBuffer = undefined;
  }

  async getRecentHackersActivity(): Promise<RecentHackerEntry[]> {
    if (this.schedulerStateCache !== undefined) {
      return parseRecentHackersJson(this.schedulerStateCache?.recentHackersJson);
    }
    const row = await this.db
      .select({ json: schedulerState.recentHackersJson })
      .from(schedulerState)
      .where(eq(schedulerState.id, 1))
      .get();
    return parseRecentHackersJson(row?.json);
  }

  async flushRecentHackerActivity(limit: number): Promise<boolean> {
    const buffer = this.recentHackerActivityBuffer;
    if (!buffer || buffer.size === 0) {
      this.clearRecentHackerActivityBuffer();
      return false;
    }

    const existing =
      this.schedulerStateCache !== undefined
        ? parseRecentHackersJson(this.schedulerStateCache?.recentHackersJson)
        : parseRecentHackersJson(
            (
              await this.db
                .select({ json: schedulerState.recentHackersJson })
                .from(schedulerState)
                .where(eq(schedulerState.id, 1))
                .get()
            )?.json,
          );
    const merged = mergeRecentHackerActivity(existing, buffer, limit);
    this.clearRecentHackerActivityBuffer();

    if (recentHackersEqual(existing, merged)) return false;

    const recentHackersJson = serializeRecentHackers(merged);
    await this.db
      .update(schedulerState)
      .set({ recentHackersJson })
      .where(eq(schedulerState.id, 1))
      .run();
    this.patchSchedulerCache({ recentHackersJson });
    return true;
  }

  async bumpHackerGraphActivity(hackerAddresses: string[], at?: string): Promise<void> {
    const ts = at ?? now();
    const unique = [...new Set(hackerAddresses)].filter(Boolean);
    if (unique.length === 0) return;
    for (const hacker of unique) {
      const row = await this.getAddress(hacker);
      if (!row?.isFlaggedHacker) continue;
      const existing = row.lastGraphActivityAt;
      const next = existing != null && existing > ts ? existing : ts;
      if (existing === next) continue;
      await this.db
        .update(addresses)
        .set({ lastGraphActivityAt: next })
        .where(eq(addresses.address, hacker))
        .run();
    }
  }

  /**
   * Recent victim/downstream activity counts per hacker.
   * Internal-only: uses an expensive recursive CTE on D1 — do not call from hot API read paths.
   * Reserved for future cached/offline use; `/api/hackers` uses `lastGraphActivityAt` instead.
   */
  async getHackerActivitySummary(
    hackerAddresses: string[],
    sinceIso: string,
  ): Promise<Map<string, { recentVictimCount: number; recentDownstreamCount: number }>> {
    const result = new Map<string, { recentVictimCount: number; recentDownstreamCount: number }>();
    for (const hacker of hackerAddresses) {
      result.set(hacker, { recentVictimCount: 0, recentDownstreamCount: 0 });
    }
    if (hackerAddresses.length === 0) return result;

    for (const chunk of chunkArray(hackerAddresses, D1_IN_CLAUSE_CHUNK_SIZE)) {
      const victimRows = await this.db
        .select({
          hacker: edges.toAddress,
          count: sql<number>`count(distinct ${edges.fromAddress})`,
        })
        .from(edges)
        .innerJoin(addresses, eq(edges.fromAddress, addresses.address))
        .where(
          and(
            inArray(edges.toAddress, chunk),
            eq(edges.direction, "in_to_hacker"),
            eq(addresses.role, "victim"),
            isNotNull(addresses.firstSeenAt),
            gte(addresses.firstSeenAt, sinceIso),
          ),
        )
        .groupBy(edges.toAddress)
        .all();
      for (const row of victimRows) {
        const entry = result.get(row.hacker);
        if (entry) entry.recentVictimCount = row.count ?? 0;
      }
    }

    for (const chunk of chunkArray(hackerAddresses, D1_IN_CLAUSE_CHUNK_SIZE)) {
      if (chunk.length === 0) continue;
      const inList = sql.join(
        chunk.map((address) => sql`${address}`),
        sql`, `,
      );
      const downstreamRows = (await this.db.all(sql`
        WITH RECURSIVE tree(hacker_root, addr) AS (
          SELECT address, address FROM addresses WHERE address IN (${inList})
          UNION ALL
          SELECT t.hacker_root, e.to_address
          FROM edges e
          INNER JOIN tree t ON e.from_address = t.addr
          WHERE e.direction = 'out_from_hacker'
        )
        SELECT t.hacker_root AS hacker, COUNT(*) AS count
        FROM tree t
        INNER JOIN addresses a ON a.address = t.addr
        WHERE a.role = 'downstream'
          AND a.first_seen_at IS NOT NULL
          AND a.first_seen_at >= ${sinceIso}
          AND t.addr != t.hacker_root
        GROUP BY t.hacker_root
      `)) as Array<{ hacker: string; count: number }>;
      for (const row of downstreamRows) {
        const entry = result.get(row.hacker);
        if (entry) entry.recentDownstreamCount = Number(row.count) ?? 0;
      }
    }

    return result;
  }

  async listVictimAddressesForHacker(hacker: string): Promise<string[]> {
    const rows = await this.db
      .selectDistinct({ address: edges.fromAddress })
      .from(edges)
      .where(and(eq(edges.toAddress, hacker), eq(edges.direction, "in_to_hacker")))
      .all();
    return rows.map((r) => r.address);
  }

  /** Addresses reachable via out_from_hacker BFS starting at hacker (excludes hacker). */
  async collectDownstreamAddresses(hacker: string): Promise<string[]> {
    const seen = new Set<string>([hacker]);
    const queue = [hacker];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const outs = await this.db
        .select({ to: edges.toAddress })
        .from(edges)
        .where(and(eq(edges.fromAddress, cur), eq(edges.direction, "out_from_hacker")))
        .all();
      for (const row of outs) {
        if (!seen.has(row.to)) {
          seen.add(row.to);
          queue.push(row.to);
        }
      }
    }
    seen.delete(hacker);
    return [...seen];
  }

  async deleteEdgesTouchingAddress(address: string): Promise<number> {
    const inboundTargets = await this.db
      .select({ toAddress: edges.toAddress })
      .from(edges)
      .where(
        and(
          eq(edges.direction, "out_from_hacker"),
          or(eq(edges.fromAddress, address), eq(edges.toAddress, address)),
        ),
      )
      .all();
    const result = await this.db
      .delete(edges)
      .where(or(eq(edges.fromAddress, address), eq(edges.toAddress, address)))
      .run();
    await this.recalcInboundSatsFor(inboundTargets.map((row) => row.toAddress));
    return changesCount(result as { changes?: number; meta?: { changes?: number } });
  }

  async countInToHackerEdgesToOtherFlagged(victim: string, excludeHacker: string): Promise<number> {
    const row = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(edges)
      .innerJoin(addresses, eq(edges.toAddress, addresses.address))
      .where(
        and(
          eq(edges.fromAddress, victim),
          eq(edges.direction, "in_to_hacker"),
          eq(addresses.isFlaggedHacker, true),
          ne(edges.toAddress, excludeHacker),
        ),
      )
      .get();
    return row?.count ?? 0;
  }

  async hasEdgeWithOtherFlaggedHacker(address: string, excludeHacker: string): Promise<boolean> {
    const touching = [
      ...(await this.getEdgesFromAddress(address)),
      ...(await this.getEdgesToAddress(address)),
    ];
    for (const e of touching) {
      const other = e.fromAddress === address ? e.toAddress : e.fromAddress;
      if (other === excludeHacker || other === address) continue;
      const row = await this.getAddress(other);
      if (row?.isFlaggedHacker) return true;
    }
    return false;
  }

  async hasOutFromHackerInboundOutside(
    address: string,
    candidateSet: Set<string>,
    excludeHacker: string,
  ): Promise<boolean> {
    const rows = await this.db
      .select({ from: edges.fromAddress })
      .from(edges)
      .where(and(eq(edges.toAddress, address), eq(edges.direction, "out_from_hacker")))
      .all();
    return rows.some((r) => r.from !== excludeHacker && !candidateSet.has(r.from));
  }

  async deleteAddress(address: string): Promise<void> {
    await this.db.delete(syncState).where(eq(syncState.address, address)).run();
    await this.db.delete(addresses).where(eq(addresses.address, address)).run();
  }

  /** Victims with a sweep hop and no in_to_hacker edge (downstream mislabelled as victim). */
  async listMislabelledSweepHops(opts?: { address?: string }): Promise<string[]> {
    const conditions = [eq(addresses.role, "victim"), isNotNull(addresses.hopFromHacker)];
    if (opts?.address) {
      conditions.push(eq(addresses.address, opts.address));
    }
    const victimRows = await this.db
      .select({ address: addresses.address })
      .from(addresses)
      .where(and(...conditions))
      .all();
    if (victimRows.length === 0) return [];

    const candidates = victimRows.map((row) => row.address);
    const hasInToHacker = new Set<string>();
    for (const chunk of chunkArray(candidates, D1_IN_CLAUSE_CHUNK_SIZE)) {
      const rows = await this.db
        .selectDistinct({ fromAddress: edges.fromAddress })
        .from(edges)
        .where(and(inArray(edges.fromAddress, chunk), eq(edges.direction, "in_to_hacker")))
        .all();
      for (const row of rows) hasInToHacker.add(row.fromAddress);
    }
    return candidates.filter((address) => !hasInToHacker.has(address));
  }

  async repairDownstreamRole(opts?: {
    address?: string;
    dryRun?: boolean;
  }): Promise<{ dryRun: boolean; scanned: number; repaired: string[] }> {
    const dryRun = opts?.dryRun === true;
    const mislabelled = await this.listMislabelledSweepHops({ address: opts?.address });
    if (dryRun) {
      return { dryRun: true, scanned: mislabelled.length, repaired: [] };
    }

    const repaired: string[] = [];
    for (const address of mislabelled) {
      await this.upsertAddress({ address, role: "downstream", forceRole: true });
      repaired.push(address);
    }
    return { dryRun: false, scanned: mislabelled.length, repaired };
  }

  /** Downstream-role addresses that also have in_to_hacker edges (victim pollution). */
  async listVictimRolePollution(opts?: { address?: string }): Promise<string[]> {
    const conditions = [eq(addresses.role, "downstream")];
    if (opts?.address) {
      conditions.push(eq(addresses.address, opts.address));
    }
    const downstreamRows = await this.db
      .select({ address: addresses.address })
      .from(addresses)
      .where(and(...conditions))
      .all();
    if (downstreamRows.length === 0) return [];

    const polluted: string[] = [];
    const addrList = downstreamRows.map((row) => row.address);
    for (const chunk of chunkArray(addrList, D1_IN_CLAUSE_CHUNK_SIZE)) {
      const rows = await this.db
        .selectDistinct({ fromAddress: edges.fromAddress })
        .from(edges)
        .where(and(inArray(edges.fromAddress, chunk), eq(edges.direction, "in_to_hacker")))
        .all();
      for (const row of rows) polluted.push(row.fromAddress);
    }
    return polluted;
  }

  async repairVictimRolePollution(opts?: {
    address?: string;
    dryRun?: boolean;
  }): Promise<{ dryRun: boolean; scanned: number; repaired: string[]; jobsCancelled: number }> {
    const dryRun = opts?.dryRun === true;
    const polluted = await this.listVictimRolePollution({ address: opts?.address });
    if (dryRun) {
      return { dryRun: true, scanned: polluted.length, repaired: [], jobsCancelled: 0 };
    }

    const repaired: string[] = [];
    let jobsCancelled = 0;
    for (const address of polluted) {
      await this.upsertAddress({ address, role: "victim", hopFromHacker: null, forceRole: true });
      jobsCancelled += await this.deleteActiveJobsForAddress(address);
      repaired.push(address);
    }
    return { dryRun: false, scanned: polluted.length, repaired, jobsCancelled };
  }

  async deleteActiveJobsForAddress(address: string): Promise<number> {
    const rows = await this.db
      .select({ type: jobs.type, status: jobs.status })
      .from(jobs)
      .where(and(JOB_STATUS_ACTIVE_SQL, jobPayloadAddressEq(address)))
      .all();
    const result = await this.db
      .delete(jobs)
      .where(and(JOB_STATUS_ACTIVE_SQL, jobPayloadAddressEq(address)))
      .run();
    let pendingDelta = 0;
    const activeByType = new Map<string, number>();
    for (const row of rows) {
      if (row.status === "pending") pendingDelta -= 1;
      activeByType.set(row.type, (activeByType.get(row.type) ?? 0) - 1);
    }
    await this.adjustPendingJobCount(pendingDelta);
    for (const [type, delta] of activeByType) {
      await this.adjustActiveJobCount(type, delta);
    }
    return changesCount(result as { changes?: number; meta?: { changes?: number } });
  }

  async deleteActiveJobs(): Promise<{ deleted: number; pending: number; running: number }> {
    const pendingRow = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(jobs)
      .where(JOB_STATUS_PENDING_SQL)
      .get();
    const runningRow = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(jobs)
      .where(eq(jobs.status, "running"))
      .get();
    const pending = pendingRow?.count ?? 0;
    const running = runningRow?.count ?? 0;
    await this.db.delete(jobs).where(JOB_STATUS_ACTIVE_SQL).run();
    await this.updateSchedulerState({
      pendingJobCount: 0,
      activeExpandCount: 0,
      activeBackfillCount: 0,
      activeAuditCount: 0,
      activeProcessTxCount: 0,
    });
    return { deleted: pending + running, pending, running };
  }
}
