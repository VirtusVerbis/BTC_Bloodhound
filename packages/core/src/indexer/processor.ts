import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Job, Store } from "@cointrace/db";
import { D1QuotaExceededError } from "@cointrace/db";
import type { AppConfig } from "../config.js";
import { JOB_PRIORITY } from "../config.js";
import { hackDefaultsToXSource, resolveHackId } from "../hacks.js";
import { ChainRouter, RateLimitNotReadyError } from "../chain/router.js";
import { isRateLimitError, isTransientFetchError } from "../chain/esplora.js";
import { getHackerAddressSet, processTxForHackTrace } from "../graph/builder.js";
import { qualifiesForExpand, SKIPPED_MIN_STATUS } from "../graph/expandSkip.js";
import { applyColdcardWatchSync, applyColdcardWatchSyncBatch, enqueueColdcardWatchBatchJobs, fetchColdcardWatch } from "../sources/coldcardwatch.js";
import {
  partitionSourceHackers,
  partitionSourceMissing,
  sourceDeltaEmpty,
} from "../sources/sourceDelta.js";
import {
  applyColdcardHackTrackerSync,
  applyColdcardHackTrackerSyncBatch,
  enqueueColdcardHackTrackerBatchJobs,
  fetchColdcardHackTracker,
} from "../sources/coldcardHackTracker.js";
import {
  applyColdcardSweepWatchSync,
  applyColdcardSweepWatchSyncBatch,
  enqueueColdcardSweepWatchBatchJobs,
  fetchColdcardSweepWatch,
} from "../sources/coldcardSweepWatch.js";
import {
  applyBitqueryColdcardSyncBatch,
  BITQUERY_COLDCARD_SOURCE,
  enqueueBitqueryColdcardBatchJobs,
  fetchBitqueryColdcard,
} from "../sources/bitqueryColdcard.js";
import { fetchMempoolBtcUsd } from "../price/mempoolPrices.js";
import { expandOpsFields, resolveExpandJobPriority } from "./expandPriority.js";
import { normalizeBitcoinAddress } from "../util/address.js";
import { formatErrorMessage } from "../util/error.js";
import { logJobDefer, logJobDone, logJobFail, logJobStart } from "./jobLog.js";
import type { IndexerLogColorMode } from "./logColor.js";
import {
  BACKFILL_DEDUPE_TYPES,
  isIngestJobType,
  jobNeedsHackersSet,
  MAINT_COSMETIC_JOB_TYPES,
} from "./jobClass.js";
import { toClaimAgeBoost } from "./jobAge.js";
import {
  jobClaimMeta,
  jobNeedsChainCallAtStart,
  parseJobPayload,
  pickIngestCandidate,
} from "./jobWeight.js";
import { processTxPriority } from "./rebuildMode.js";
import { createChainCallBudget } from "./chainCallBudget.js";
import { createCpuGuardFromConfig, type CpuGuard } from "./cpuGuard.js";
import { createJobSubrequestBudget, type JobSubrequestBudget, type SubrequestBudget } from "./subrequestBudget.js";
import type { HackTraceEdgeDraft } from "../graph/builder.js";
import type { JobRunStats, TickStopReason } from "./tickStats.js";
import {
  collectSpendTargetsFromRuntime,
  pendingFromPageTxs,
  readPendingRuntime,
  writePendingPayload,
  type PendingPayloadFields,
} from "./pendingPayload.js";
import { detectSweepRelay } from "./sweepRelay.js";
import { processClassifiedPendingTx, type TraceProcessState } from "./txProcess.js";
import { captureOpReturnForTx } from "./opReturnCapture.js";
import type { PendingTxRuntime } from "./txPage.js";
import {
  pendingGapFillTxs,
  sliceNewerThanLastSeen,
  spendGapExceedsFloor,
} from "./pollGap.js";
import {
  applyAddressStats,
  lastObservedTxCountPatch,
  probePollAddressStats,
} from "./addressStats.js";

/** Thrown when continuation enqueue is blocked by expand caps or queue scheduling latch. */
export class EnqueueBlockedError extends Error {
  readonly reason: "expand_cap" | "queue_paused";

  constructor(reason: "expand_cap" | "queue_paused") {
    super(reason);
    this.name = "EnqueueBlockedError";
    this.reason = reason;
  }
}

async function enqueueExpandContinuation(store: Store, payload: Record<string, unknown>): Promise<void> {
  const id = await store.enqueueJob("expand_downstream", payload, resolveExpandJobPriority(payload));
  if (id == null) {
    const paused = await store.isQueueSchedulingPaused();
    throw new EnqueueBlockedError(paused ? "queue_paused" : "expand_cap");
  }
}

async function withD1QuotaContinuationSave<T>(
  saveContinuation: () => Promise<unknown>,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof D1QuotaExceededError) {
      await saveContinuation();
    }
    throw err;
  }
}

export interface ProcessJobsResult {
  processed: number;
  stopReason: TickStopReason;
}

function jobStatsFromTrace(
  traceResult: {
    traceComplete: boolean;
    nextEdgeIndex: number;
    edgesApplied: number;
    traceEdgeTotal: number;
  },
  continued: boolean,
  cpuGuardTripped?: boolean,
): JobRunStats {
  return {
    continued,
    traceEdgeIndex: traceResult.nextEdgeIndex,
    traceEdgeTotal: traceResult.traceEdgeTotal,
    edgesApplied: traceResult.edgesApplied,
    cpuGuard: cpuGuardTripped === true ? true : undefined,
  };
}

async function readJsonText(filePath: string, inlineJson: string | null | undefined): Promise<string> {
  if (inlineJson?.trim()) return inlineJson;
  return readFile(path.resolve(filePath), "utf8");
}

export interface BackfillPayload extends PendingPayloadFields {
  address: string;
  chainCursor?: string;
  pagesExhausted?: boolean;
  newestTxid?: string;
  newestBlockHeight?: number | null;
  traceTxid?: string;
  traceEdgeIndex?: number;
  traceEdgesPending?: boolean;
  traceEdgeTotal?: number;
  traceEdgesFlat?: HackTraceEdgeDraft[];
}

function clearTraceFields(payload: BackfillPayload): BackfillPayload {
  return {
    ...payload,
    traceTxid: undefined,
    traceEdgeIndex: undefined,
    traceEdgesPending: undefined,
    traceEdgeTotal: undefined,
    traceEdgesFlat: undefined,
  };
}

function traceFieldsFromState(
  state: Pick<
    BackfillPayload,
    "traceTxid" | "traceEdgeIndex" | "traceEdgesPending" | "traceEdgeTotal" | "traceEdgesFlat"
  >,
): Pick<
  BackfillPayload,
  "traceTxid" | "traceEdgeIndex" | "traceEdgesPending" | "traceEdgeTotal" | "traceEdgesFlat"
> {
  return {
    traceTxid: state.traceTxid,
    traceEdgeIndex: state.traceEdgeIndex,
    traceEdgesPending: state.traceEdgesPending,
    traceEdgeTotal: state.traceEdgeTotal,
    traceEdgesFlat: state.traceEdgesFlat,
  };
}

async function processAddressTxs(
  store: Store,
  router: ChainRouter,
  config: AppConfig,
  address: string,
  txs: PendingTxRuntime[],
  hackers: Set<string>,
  hop: number,
  maxCalls?: number,
  tracePayload?: Pick<
    BackfillPayload,
    "traceTxid" | "traceEdgeIndex" | "traceEdgesPending" | "traceEdgeTotal" | "traceEdgesFlat"
  >,
  expandProfile?: string | null,
  cpuGuard?: CpuGuard,
  budget?: ReturnType<typeof createChainCallBudget>,
): Promise<Pick<
  BackfillPayload,
  "traceTxid" | "traceEdgeIndex" | "traceEdgesPending" | "traceEdgeTotal" | "traceEdgesFlat"
> | null> {
  let calls = 0;
  let traceState: TraceProcessState = {
    traceTxid: tracePayload?.traceTxid,
    traceEdgeIndex: tracePayload?.traceEdgeIndex,
    traceEdgesPending: tracePayload?.traceEdgesPending,
    traceEdgeTotal: tracePayload?.traceEdgeTotal,
    traceEdgesFlat: tracePayload?.traceEdgesFlat,
  };
  for (const entry of txs) {
    if (maxCalls != null && calls >= maxCalls) break;
    if (cpuGuard?.exceeded()) break;
    const result = await processClassifiedPendingTx(
      store,
      router,
      config,
      address,
      hop,
      entry,
      hackers,
      traceState,
      {
        expandProfile,
        cpuGuard,
        ...(budget ? captureOpReturnJobOpts(budget, undefined, cpuGuard) : {}),
      },
    );
    calls += result.chainCallsUsed;
    if (result.continued) {
      return traceFieldsFromState(result.traceState);
    }
    traceState = result.traceState;
  }
  return null;
}

export async function runSeedPublicHackers(
  store: Store,
  seedFilePath: string,
  seedDataJson?: string | null,
): Promise<void> {
  const raw = await readJsonText(seedFilePath, seedDataJson);
  const data = JSON.parse(raw) as {
    hackers: Array<{
      address: string;
      label?: string;
      source?: string;
      hack?: string;
      source_url?: string;
    }>;
  };
  let delay = 0;
  for (const h of data.hackers) {
    const address = normalizeBitcoinAddress(h.address);
    if (!address) {
      console.warn(`Skipping invalid seed hacker address: ${h.address}`);
      continue;
    }
    const hackId = resolveHackId(h.hack);
    const source = h.source?.trim() || (hackDefaultsToXSource(hackId) ? "x" : "public_seed");
    await store.upsertAddress({
      address,
      role: "hacker",
      label: h.label ?? null,
      source,
      hackId,
      isFlaggedHacker: true,
      hopFromHacker: 0,
      expandStatus: "pending",
    });
    await store.enqueueJob(
      "backfill_hacker_address",
      { address },
      JOB_PRIORITY.BACKFILL_HACKER,
      new Date(Date.now() + delay * 1000).toISOString(),
    );
    delay += 5;
  }
}

export async function runLoadLocalWatchlist(
  store: Store,
  localPath: string,
  localWatchlistDataJson?: string | null,
): Promise<void> {
  try {
    const raw = await readJsonText(localPath, localWatchlistDataJson);
    const data = JSON.parse(raw) as {
      hackers: Array<{ address: string; label?: string; source?: string; hack?: string }>;
    };
    for (const h of data.hackers) {
      const address = normalizeBitcoinAddress(h.address);
      if (!address) {
        console.warn(`Skipping invalid local watchlist hacker address: ${h.address}`);
        continue;
      }
      const hackId = resolveHackId(h.hack);
      const source = h.source?.trim() || (hackDefaultsToXSource(hackId) ? "x" : "local_config");
      const existing = await store.getAddress(address);
      await store.upsertAddress({
        address,
        role: "hacker",
        label: h.label ?? null,
        source,
        hackId,
        isFlaggedHacker: true,
        hopFromHacker: 0,
      });
      if (!existing) {
        await store.enqueueJob("backfill_hacker_address", { address }, JOB_PRIORITY.BACKFILL_HACKER);
      }
    }
  } catch {
    console.warn("No local watchlist found at", localPath);
  }
}

export async function runReBackfillHackers(
  store: Store,
  opts?: { fresh?: boolean },
): Promise<number> {
  const hackers = await store.listHackersCached();
  let delay = 0;
  let queued = 0;
  for (const h of hackers) {
    const saved = await store.getBackfillState(h.address);

    if (!opts?.fresh && saved?.backfillComplete) continue;

    let payload: Record<string, unknown>;
    if (opts?.fresh) {
      await runReBackfillHacker(store, h.address);
      payload = { address: h.address };
    } else if (hasResumableBackfillState(saved)) {
      payload = await buildBackfillJobPayload(store, h.address);
      await store.setExpandStatus(h.address, "backfilling");
    } else {
      await runReBackfillHacker(store, h.address);
      payload = { address: h.address };
    }

    await store.enqueueJob(
      "backfill_hacker_address",
      payload,
      JOB_PRIORITY.BACKFILL_HACKER,
      new Date(Date.now() + delay * 1000).toISOString(),
    );
    delay += 5;
    queued++;
  }
  return queued;
}

export async function runReBackfillHacker(store: Store, address: string): Promise<string> {
  await store.setExpandStatus(address, "pending");
  await store.upsertBackfillState(address, null, false);
  return address;
}

export async function runRebuildHackEdges(store: Store, config: AppConfig): Promise<number> {
  const txids = await store.listIndexedTxids();
  await store.deleteHackTraceEdges();
  await store.resetHackerTotalReceived();
  const priority = await processTxPriority(store, config);
  let delay = 0;
  for (const txid of txids) {
    await store.enqueueJob(
      "process_tx",
      { txid },
      priority,
      new Date(Date.now() + delay * 1000).toISOString(),
    );
    delay += 3;
  }
  return txids.length;
}

export async function runRebuildHackEdgesWait(
  store: Store,
  router: ChainRouter,
  config: AppConfig,
): Promise<number> {
  const total = await runRebuildHackEdges(store, config);
  console.log(`Processing ${total} transaction(s)...`);
  let processed = 0;
  while ((await store.countActiveJobs("process_tx")) > 0) {
    const { processed: n } = await processJobs(store, router, config);
    processed += n;
    if (processed > 0 && processed % 25 === 0) {
      const remaining = await store.countActiveJobs("process_tx");
      console.log(`Rebuild progress: ${processed} jobs processed, ${remaining} remaining`);
    }
    if (n === 0) await new Promise((r) => setTimeout(r, 500));
  }
  await store.recalcAllTotalReceived();
  console.log(`Rebuild complete: ${processed} jobs processed`);
  return total;
}

function parseBackfillPayload(raw: Record<string, unknown>): BackfillPayload {
  const { pending, processedIndex } = readPendingRuntime(raw);
  return {
    address: raw.address as string,
    chainCursor: raw.chainCursor as string | undefined,
    ...writePendingPayload(pending, processedIndex),
    pagesExhausted: raw.pagesExhausted as boolean | undefined,
    newestTxid: raw.newestTxid as string | undefined,
    newestBlockHeight: raw.newestBlockHeight as number | null | undefined,
    traceTxid: raw.traceTxid as string | undefined,
    traceEdgeIndex: raw.traceEdgeIndex as number | undefined,
    traceEdgesPending: raw.traceEdgesPending as boolean | undefined,
    traceEdgeTotal: raw.traceEdgeTotal as number | undefined,
    traceEdgesFlat: raw.traceEdgesFlat as HackTraceEdgeDraft[] | undefined,
  };
}

export function hasResumableBackfillState(
  saved: { payload: Record<string, unknown> | null; backfillComplete: boolean } | null,
): boolean {
  if (!saved || saved.backfillComplete || !saved.payload) return false;
  const p = saved.payload;
  return (
    p.chainCursor != null ||
    (Array.isArray(p.pendingTxids) && p.pendingTxids.length > 0) ||
    (Array.isArray(p.pendingTxs) && p.pendingTxs.length > 0) ||
    p.pagesExhausted === true ||
    p.newestTxid != null ||
    p.traceEdgesPending === true
  );
}

async function hydrateBackfillPayload(store: Store, rawPayload: Record<string, unknown>): Promise<BackfillPayload> {
  const parsed = parseBackfillPayload(rawPayload);
  const hasContinuation =
    parsed.chainCursor != null ||
    (parsed.pendingTxids != null && parsed.pendingTxids.length > 0) ||
    (parsed.pendingTxs != null && parsed.pendingTxs.length > 0) ||
    parsed.pagesExhausted === true ||
    parsed.newestTxid != null ||
    parsed.traceEdgesPending === true;
  if (hasContinuation) return parsed;

  const saved = await store.getBackfillState(parsed.address);
  if (saved?.payload) {
    return parseBackfillPayload({ address: parsed.address, ...saved.payload });
  }
  return parsed;
}

export async function buildBackfillJobPayload(
  store: Store,
  address: string,
): Promise<Record<string, unknown>> {
  const saved = await store.getBackfillState(address);
  if (saved?.payload) {
    return { address, ...saved.payload };
  }
  return { address };
}

function toPersistedPayload(payload: BackfillPayload): Record<string, unknown> {
  return {
    address: payload.address,
    chainCursor: payload.chainCursor,
    pendingTxs: payload.pendingTxs,
    pendingTxids: payload.pendingTxids,
    processedIndex: payload.processedIndex,
    pagesExhausted: payload.pagesExhausted,
    newestTxid: payload.newestTxid,
    newestBlockHeight: payload.newestBlockHeight,
    traceTxid: payload.traceTxid,
    traceEdgeIndex: payload.traceEdgeIndex,
    traceEdgesPending: payload.traceEdgesPending,
    traceEdgeTotal: payload.traceEdgeTotal,
    traceEdgesFlat: payload.traceEdgesFlat,
  };
}

async function enqueueBackfillContinuation(
  store: Store,
  payload: BackfillPayload,
  enqueueContinuation: boolean,
): Promise<void> {
  await store.upsertBackfillState(payload.address, toPersistedPayload(payload), false);
  if (enqueueContinuation) {
    await store.enqueueJob(
      "backfill_hacker_address",
      toPersistedPayload(payload),
      JOB_PRIORITY.BACKFILL_HACKER,
    );
  }
}

async function backfillHacker(
  store: Store,
  router: ChainRouter,
  config: AppConfig,
  rawPayload: Record<string, unknown>,
  options?: {
    enqueueContinuation?: boolean;
    jobSubreq?: JobSubrequestBudget;
    hackers?: Set<string>;
    cpuGuard?: CpuGuard;
  },
): Promise<JobRunStats | undefined> {
  const enqueueContinuation = options?.enqueueContinuation !== false;
  const jobSubreq = options?.jobSubreq;
  const cpuGuard = options?.cpuGuard;
  const payload = await hydrateBackfillPayload(store, rawPayload);
  const address = payload.address;
  let pending = readPendingRuntime(payload as unknown as Record<string, unknown>).pending;
  let processedIndex = payload.processedIndex ?? 0;
  let chainCursor = payload.chainCursor;
  let pagesExhausted = payload.pagesExhausted ?? false;
  let newestTxid = payload.newestTxid;
  let newestBlockHeight = payload.newestBlockHeight ?? null;

  const hackers = options?.hackers ?? (await getHackerAddressSet(store));
  await store.setExpandStatus(address, "backfilling");
  const pendingFields = (idx: number) => writePendingPayload(pending, idx, config);

  const budget = createChainCallBudget(config.maxChainCallsPerJob);
  const limited = config.maxChainCallsPerJob > 0;
  const needsProcess = processedIndex < pending.length;
  const needsFetch = processedIndex >= pending.length && !pagesExhausted;

  if ((!limited || !needsProcess) && needsFetch && budget.canCall() && (!jobSubreq || jobSubreq.canUse())) {
    const { txs } = await router.fetchAddressTxPage(address, chainCursor);
    budget.consume();
    if (txs.length === 0) {
      pagesExhausted = true;
    } else {
      if (!newestTxid) {
        newestTxid = txs[0]!.txid;
        newestBlockHeight = txs[0]!.status?.block_height ?? null;
      }
      pending = pendingFromPageTxs([...txs].reverse(), address);
      processedIndex = 0;
      chainCursor = txs[txs.length - 1]!.txid;
    }
    if ((limited && budget.exhausted()) || jobSubreq?.exhausted()) {
      const hasPendingAfterFetch = processedIndex < pending.length;
      const needsMoreAfterFetch = hasPendingAfterFetch || !pagesExhausted;
      if (needsMoreAfterFetch) {
        await enqueueBackfillContinuation(
          store,
          {
            address,
            chainCursor,
            ...pendingFields(processedIndex),
            pagesExhausted,
            newestTxid,
            newestBlockHeight,
          },
          enqueueContinuation,
        );
        return { continued: true };
      }
    }
  }

  const processLimit = limited
    ? budget.processBatchLimit(config.backfillTxsPerJob)
    : config.backfillTxsPerJob;
  let processed = 0;
  let traceTxid = payload.traceTxid;
  let traceEdgeIndex = payload.traceEdgeIndex;
  let traceEdgesPending = payload.traceEdgesPending;
  let traceEdgeTotal = payload.traceEdgeTotal;
  let traceEdgesFlat = payload.traceEdgesFlat;
  const addrRow = await store.getAddress(address);
  const expandProfile = addrRow?.expandProfile ?? null;
  let skippedReceives = 0;
  while (
    processedIndex < pending.length &&
    processed < processLimit &&
    budget.canCall() &&
    (!jobSubreq || jobSubreq.canUse()) &&
    !cpuGuard?.exceeded()
  ) {
    const entry = pending[processedIndex]!;
    const traceActiveOnEntry = traceEdgesPending === true && traceTxid === entry.txid;
    if (
      !config.traceFlaggedHackerReceives &&
      !traceActiveOnEntry &&
      entry.isSpend === false &&
      skippedReceives < config.backfillSkipReceivesPerJob
    ) {
      processedIndex++;
      skippedReceives++;
      continue;
    }

    const result = await withD1QuotaContinuationSave(
      () =>
        enqueueBackfillContinuation(
          store,
          clearTraceFields({
            address,
            chainCursor,
            ...pendingFields(processedIndex),
            pagesExhausted,
            newestTxid,
            newestBlockHeight,
            traceTxid,
            traceEdgeIndex,
            traceEdgesPending,
            traceEdgeTotal,
            traceEdgesFlat,
          }),
          enqueueContinuation,
        ),
      () =>
        processClassifiedPendingTx(
          store,
          router,
          config,
          address,
          0,
          entry,
          hackers,
          { traceTxid, traceEdgeIndex, traceEdgesPending, traceEdgeTotal, traceEdgesFlat },
          { expandProfile, cpuGuard, ...captureOpReturnJobOpts(budget, jobSubreq, cpuGuard) },
        ),
    );
    if (result.chainCallsUsed > 0) budget.consume();
    processed++;
    if (result.continued) {
      const pendingPayload: BackfillPayload = {
        address,
        chainCursor,
        ...pendingFields(processedIndex),
        pagesExhausted,
        newestTxid,
        newestBlockHeight,
        ...traceFieldsFromState(result.traceState),
      };
      await enqueueBackfillContinuation(store, pendingPayload, enqueueContinuation);
      return jobStatsFromTrace(
        {
          traceComplete: false,
          nextEdgeIndex: result.traceState.traceEdgeIndex ?? 0,
          edgesApplied: 0,
          traceEdgeTotal: result.traceState.traceEdgeTotal ?? 0,
        },
        true,
        result.cpuGuardTripped,
      );
    }
    processedIndex++;
    traceTxid = result.traceState.traceTxid;
    traceEdgeIndex = result.traceState.traceEdgeIndex;
    traceEdgesPending = result.traceState.traceEdgesPending;
    traceEdgeTotal = result.traceState.traceEdgeTotal;
    traceEdgesFlat = result.traceState.traceEdgesFlat;
    if ((limited && budget.exhausted()) || jobSubreq?.exhausted() || cpuGuard?.exceeded()) break;
  }

  const hasPending = processedIndex < pending.length;
  const needsMore = hasPending || !pagesExhausted || traceEdgesPending === true;

  const currentPayload: BackfillPayload = clearTraceFields({
    address,
    chainCursor,
    ...pendingFields(processedIndex),
    pagesExhausted,
    newestTxid,
    newestBlockHeight,
    traceTxid,
    traceEdgeIndex,
    traceEdgesPending,
    traceEdgeTotal,
    traceEdgesFlat,
  });

  if (needsMore) {
    await enqueueBackfillContinuation(store, currentPayload, enqueueContinuation);
    return { continued: true };
  }

  if (newestTxid) {
    await store.upsertSyncState(address, {
      lastSeenTxid: newestTxid,
      lastBlockHeight: newestBlockHeight,
    });
  }
  await store.upsertBackfillState(address, null, true);
  await store.setExpandStatus(address, "expanded");
  return { continued: false };
}

function rateLimitBackoffMs(err: unknown): number {
  if (!(err instanceof Error)) return 60_000;
  const match = err.message.match(/retry-after[:\s]+(\d+)/i);
  if (match) return Math.max(1000, Number(match[1]) * 1000);
  return 60_000;
}

export async function runReBackfillHackerWait(
  store: Store,
  router: ChainRouter,
  config: AppConfig,
  address: string,
  opts?: { fresh?: boolean },
): Promise<void> {
  const existing = await store.getBackfillState(address);
  const resume = !opts?.fresh && hasResumableBackfillState(existing);
  if (!resume) {
    await runReBackfillHacker(store, address);
  } else {
    console.log(`Resuming incomplete backfill for ${address}...`);
  }
  console.log(`Backfilling ${address}...`);
  let iterations = 0;
  while (true) {
    try {
      await backfillHacker(store, router, config, { address }, { enqueueContinuation: false });
    } catch (err) {
      if (isRateLimitError(err)) {
        const waitMs = rateLimitBackoffMs(err);
        console.warn(
          `Rate limited during backfill, retrying in ${waitMs / 1000}s: ${err instanceof Error ? err.message : err}`,
        );
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      if (!isTransientFetchError(err)) throw err;
      console.warn(`Network error during backfill, retrying in 10s: ${err instanceof Error ? err.message : err}`);
      await new Promise((r) => setTimeout(r, 10_000));
      continue;
    }
    const backfill = await store.getBackfillState(address);
    const addrAfter = await store.getAddress(address);
    if (backfill?.backfillComplete) {
      if (addrAfter?.expandStatus !== "expanded") {
        await store.setExpandStatus(address, "expanded");
      }
      break;
    }
    iterations++;
    if (iterations % 25 === 0) {
      console.log(`Backfill progress: ${iterations} iteration(s)`);
    }
  }
  await store.recalcTotalReceived(address);
  const indexed = await store.countIndexedTxsForHacker(address);
  console.log(`Backfill complete for ${address}: ${indexed} indexed transaction(s)`);
}

export async function runReBackfillHackersWait(
  store: Store,
  router: ChainRouter,
  config: AppConfig,
  opts?: { fresh?: boolean },
): Promise<number> {
  const hackers = await store.listHackersCached();
  let done = 0;
  for (const h of hackers) {
    if (!opts?.fresh) {
      const saved = await store.getBackfillState(h.address);
      if (saved?.backfillComplete) {
        console.log(`Skipping ${h.address} (backfill complete)`);
        continue;
      }
    }
    console.log(`--- Hacker ${done + 1}: ${h.address} ---`);
    await runReBackfillHackerWait(store, router, config, h.address, { fresh: opts?.fresh });
    done++;
  }
  return done;
}

async function auditHackerBackfill(
  store: Store,
  router: ChainRouter,
  config: AppConfig,
  address: string,
): Promise<void> {
  const stats = await router.withProvider((p) => p.getAddressStats(address));
  await applyAddressStats(store, address, stats, { minExpandSats: config.minExpandSats });
  const chainTxCount = stats.chain_stats.tx_count;
  const indexedTxs = await store.countIndexedTxsForHacker(address);
  await store.updateBackfillAudit(address, chainTxCount);

  if (chainTxCount > indexedTxs + config.backfillHealTxSlack) {
    await store.setExpandStatus(address, "backfilling");
    await store.upsertBackfillState(address, null, false);
    await store.enqueueJobIfAbsent(
      "backfill_hacker_address",
      await buildBackfillJobPayload(store, address),
      JOB_PRIORITY.BACKFILL_HACKER,
      undefined,
      { dedupeTypes: [...BACKFILL_DEDUPE_TYPES], address },
    );
  } else {
    await store.upsertBackfillState(address, null, true);
  }
}

interface PollPayload extends PendingPayloadFields {
  address: string;
  pollFetched?: boolean;
  statsFetched?: boolean;
  observedTxCount?: number;
  newestTxid?: string;
  newestBlockHeight?: number | null;
  cursorMiss?: boolean;
  gapChecked?: boolean;
  gapFill?: boolean;
  chainCursor?: string;
  pagesExhausted?: boolean;
  pagesFetched?: number;
  fillUntilTxid?: string;
}

function parsePollPayload(raw: Record<string, unknown>): PollPayload {
  const { pending, processedIndex } = readPendingRuntime(raw);
  return {
    address: raw.address as string,
    ...writePendingPayload(pending, processedIndex),
    pollFetched: raw.pollFetched as boolean | undefined,
    statsFetched: raw.statsFetched === true,
    observedTxCount: typeof raw.observedTxCount === "number" ? raw.observedTxCount : undefined,
    newestTxid: raw.newestTxid as string | undefined,
    newestBlockHeight: raw.newestBlockHeight as number | null | undefined,
    cursorMiss: raw.cursorMiss === true,
    gapChecked: raw.gapChecked === true,
    gapFill: raw.gapFill === true,
    chainCursor: typeof raw.chainCursor === "string" ? raw.chainCursor : undefined,
    pagesExhausted: raw.pagesExhausted === true,
    pagesFetched: typeof raw.pagesFetched === "number" ? raw.pagesFetched : undefined,
    fillUntilTxid: typeof raw.fillUntilTxid === "string" ? raw.fillUntilTxid : undefined,
  };
}

function toPollJobPayload(payload: PollPayload): Record<string, unknown> {
  return {
    address: payload.address,
    pendingTxs: payload.pendingTxs,
    pendingTxids: payload.pendingTxids,
    processedIndex: payload.processedIndex,
    pollFetched: payload.pollFetched,
    ...(payload.statsFetched ? { statsFetched: true } : {}),
    ...(payload.observedTxCount != null ? { observedTxCount: payload.observedTxCount } : {}),
    newestTxid: payload.newestTxid,
    newestBlockHeight: payload.newestBlockHeight,
    ...(payload.cursorMiss ? { cursorMiss: true } : {}),
    ...(payload.gapChecked ? { gapChecked: true } : {}),
    ...(payload.gapFill ? { gapFill: true } : {}),
    ...(payload.chainCursor ? { chainCursor: payload.chainCursor } : {}),
    ...(payload.pagesExhausted ? { pagesExhausted: true } : {}),
    ...(payload.pagesFetched != null ? { pagesFetched: payload.pagesFetched } : {}),
    ...(payload.fillUntilTxid ? { fillUntilTxid: payload.fillUntilTxid } : {}),
  };
}

async function pollHacker(
  store: Store,
  router: ChainRouter,
  config: AppConfig,
  rawPayload: Record<string, unknown>,
  options?: { hackers?: Set<string>; cpuGuard?: CpuGuard; jobSubreq?: JobSubrequestBudget },
): Promise<void> {
  const payload = parsePollPayload(rawPayload);
  const address = payload.address;
  let pending = readPendingRuntime(payload as unknown as Record<string, unknown>).pending;
  let processedIndex = payload.processedIndex ?? 0;
  let pollFetched = payload.pollFetched ?? false;
  let statsFetched = payload.statsFetched === true;
  let observedTxCount = payload.observedTxCount;
  let newestTxid = payload.newestTxid;
  let newestBlockHeight = payload.newestBlockHeight ?? null;
  let cursorMiss = payload.cursorMiss === true;

  const budget = createChainCallBudget(config.maxChainCallsPerJob);
  const limited = config.maxChainCallsPerJob > 0;
  const needsProcess = processedIndex < pending.length;
  const pendingFields = (idx: number) => writePendingPayload(pending, idx, config);

  let probedLastSeenTxid: string | null | undefined;
  if (!pollFetched && !needsProcess && budget.canCall()) {
    if (!statsFetched) {
      const probe = await probePollAddressStats(store, router, address, {
        minExpandSats: config.minExpandSats,
      });
      budget.consume();
      observedTxCount = probe.observedTxCount;
      probedLastSeenTxid = probe.lastSeenTxid;
      statsFetched = true;
      if (probe.skipTxs) {
        await store.touchSyncPoll(address, lastObservedTxCountPatch(observedTxCount));
        return;
      }
      if (limited && budget.exhausted()) {
        await store.enqueueJob(
          "poll_hacker_address",
          toPollJobPayload({
            address,
            statsFetched: true,
            observedTxCount,
            pollFetched: false,
          }),
          JOB_PRIORITY.POLL_HACKER,
        );
        return;
      }
    }

    const sync =
      probedLastSeenTxid !== undefined
        ? { lastSeenTxid: probedLastSeenTxid }
        : await store.getSyncState(address);
    const page = await router.withProvider((p) => p.getAddressTxs(address));
    budget.consume();
    if (page.length === 0) {
      await store.touchSyncPoll(address, lastObservedTxCountPatch(observedTxCount));
      return;
    }
    const { newer, lastSeenFound } = sliceNewerThanLastSeen(page, sync?.lastSeenTxid);
    newestTxid = page[0]!.txid;
    newestBlockHeight = page[0]!.status?.block_height ?? null;
    if (!lastSeenFound) {
      await store.touchSyncPoll(address);
      return;
    }
    pending = pendingFromPageTxs([...newer].reverse(), address);
    processedIndex = 0;
    pollFetched = true;
    cursorMiss = false;
    if (limited && budget.exhausted()) {
      await store.enqueueJob("poll_hacker_address", toPollJobPayload({
        address,
        ...pendingFields(processedIndex),
        pollFetched,
        statsFetched: true,
        observedTxCount,
        newestTxid,
        newestBlockHeight,
      }), JOB_PRIORITY.POLL_HACKER);
      return;
    }
  }

  const hackers = options?.hackers ?? (await getHackerAddressSet(store));
  const cpuGuard = options?.cpuGuard;
  const jobSubreq = options?.jobSubreq;
  const processLimit = limited
    ? budget.processBatchLimit(1)
    : pending.length - processedIndex;
  let processed = 0;
  while (
    processedIndex < pending.length &&
    processed < processLimit &&
    budget.canCall() &&
    !cpuGuard?.exceeded()
  ) {
    const entry = pending[processedIndex]!;
    const result = await withD1QuotaContinuationSave(
      () =>
        store.enqueueJob(
          "poll_hacker_address",
          toPollJobPayload({
            address,
            ...pendingFields(processedIndex),
            pollFetched: true,
            statsFetched: true,
            observedTxCount,
            newestTxid,
            newestBlockHeight,
          }),
          JOB_PRIORITY.POLL_HACKER,
        ),
      () =>
        processClassifiedPendingTx(
          store,
          router,
          config,
          address,
          0,
          entry,
          hackers,
          {},
          { skipIfIndexed: false, cpuGuard, ...captureOpReturnJobOpts(budget, jobSubreq, cpuGuard) },
        ),
    );
    if (result.chainCallsUsed > 0) budget.consume();
    processedIndex++;
    processed++;
    if (limited && budget.exhausted()) break;
  }

  const hasPending = processedIndex < pending.length;
  if (hasPending) {
    await store.enqueueJob(
      "poll_hacker_address",
      toPollJobPayload({
        address,
        ...pendingFields(processedIndex),
        pollFetched: true,
        statsFetched: true,
        observedTxCount,
        newestTxid,
        newestBlockHeight,
      }),
      JOB_PRIORITY.POLL_HACKER,
    );
    return;
  }

  if (pollFetched && newestTxid && !cursorMiss) {
    await store.upsertSyncState(address, {
      lastSeenTxid: newestTxid,
      lastBlockHeight: newestBlockHeight,
      ...lastObservedTxCountPatch(observedTxCount),
    });
  } else if (!pollFetched) {
    await store.touchSyncPoll(address);
  }
}

async function pollDownstream(
  store: Store,
  router: ChainRouter,
  config: AppConfig,
  rawPayload: Record<string, unknown>,
  options?: { hackers?: Set<string>; cpuGuard?: CpuGuard; jobSubreq?: JobSubrequestBudget },
): Promise<void> {
  const payload = parsePollPayload(rawPayload);
  const address = payload.address;
  const addr = await store.getAddress(address);
  if (!qualifiesForExpand(addr?.inboundSats ?? 0, config.minExpandSats)) {
    return;
  }

  let pending = readPendingRuntime(payload as unknown as Record<string, unknown>).pending;
  let processedIndex = payload.processedIndex ?? 0;
  let pollFetched = payload.pollFetched ?? false;
  let statsFetched = payload.statsFetched === true;
  let observedTxCount = payload.observedTxCount;
  let newestTxid = payload.newestTxid;
  let newestBlockHeight = payload.newestBlockHeight ?? null;
  let cursorMiss = payload.cursorMiss === true;
  let gapChecked = payload.gapChecked === true;
  let gapFill = payload.gapFill === true;
  let chainCursor = payload.chainCursor;
  let pagesExhausted = payload.pagesExhausted === true;
  let pagesFetched = payload.pagesFetched ?? 0;
  let fillUntilTxid = payload.fillUntilTxid;
  const hop = addr?.hopFromHacker ?? 0;
  const expandProfile = addr?.expandProfile ?? null;
  const budget = createChainCallBudget(config.maxChainCallsPerJob);
  const limited = config.maxChainCallsPerJob > 0;
  const maxPages = Math.max(1, Math.ceil(config.backfillMaxTxs / 25));
  const needsProcess = processedIndex < pending.length;

  const pollFields = (idx: number): PollPayload => ({
    address,
    ...writePendingPayload(pending, idx, config),
    pollFetched,
    statsFetched,
    observedTxCount,
    newestTxid,
    newestBlockHeight,
    cursorMiss,
    gapChecked,
    gapFill,
    chainCursor,
    pagesExhausted,
    pagesFetched,
    fillUntilTxid,
  });

  let probedLastSeenTxid: string | null | undefined;
  if (!pollFetched && !needsProcess && budget.canCall()) {
    if (!statsFetched) {
      const probe = await probePollAddressStats(store, router, address, {
        minExpandSats: config.minExpandSats,
      });
      budget.consume();
      observedTxCount = probe.observedTxCount;
      probedLastSeenTxid = probe.lastSeenTxid;
      statsFetched = true;
      if (probe.skipTxs) {
        await store.touchSyncPoll(address, lastObservedTxCountPatch(observedTxCount));
        return;
      }
      if (limited && budget.exhausted()) {
        await store.enqueueJob(
          "poll_downstream_address",
          toPollJobPayload(pollFields(processedIndex)),
          JOB_PRIORITY.POLL_DOWNSTREAM,
        );
        return;
      }
    }

    const sync =
      probedLastSeenTxid !== undefined
        ? { lastSeenTxid: probedLastSeenTxid }
        : await store.getSyncState(address);
    const page = await router.withProvider((p) => p.getAddressTxs(address));
    budget.consume();
    if (page.length === 0) {
      await store.touchSyncPoll(address, lastObservedTxCountPatch(observedTxCount));
      return;
    }
    newestTxid = page[0]!.txid;
    newestBlockHeight = page[0]!.status?.block_height ?? null;
    const { newer, lastSeenFound } = sliceNewerThanLastSeen(page, sync?.lastSeenTxid);
    pollFetched = true;
    pagesFetched = 1;
    processedIndex = 0;
    if (lastSeenFound) {
      pending = pendingFromPageTxs(newer, address);
      cursorMiss = false;
    } else {
      cursorMiss = true;
      fillUntilTxid = sync?.lastSeenTxid ?? undefined;
      chainCursor = page[page.length - 1]!.txid;
      pending = pendingGapFillTxs(page, address);
    }
    if (limited && budget.exhausted()) {
      await store.enqueueJob(
        "poll_downstream_address",
        toPollJobPayload(pollFields(processedIndex)),
        JOB_PRIORITY.POLL_DOWNSTREAM,
      );
      return;
    }
  }

  if (
    pollFetched &&
    cursorMiss &&
    !gapChecked &&
    !needsProcess &&
    processedIndex >= pending.length &&
    budget.canCall()
  ) {
    const stats = await router.withProvider((p) => p.getAddressStats(address));
    budget.consume();
    const applied = await applyAddressStats(store, address, stats, {
      minExpandSats: config.minExpandSats,
      previousObservedTxCount: observedTxCount ?? null,
    });
    observedTxCount = applied.observedTxCount;
    gapChecked = true;
    const chainSpent =
      stats.chain_stats.spent_txo_sum + (stats.mempool_stats?.spent_txo_sum ?? 0);
    const indexedOut = await store.sumOutFromHacker(address);
    if (!spendGapExceedsFloor(chainSpent, indexedOut, config.minExpandSats)) {
      if (newestTxid) {
        await store.upsertSyncState(address, {
          lastSeenTxid: newestTxid,
          lastBlockHeight: newestBlockHeight,
          ...lastObservedTxCountPatch(observedTxCount),
        });
      } else {
        await store.touchSyncPoll(address, lastObservedTxCountPatch(observedTxCount));
      }
      return;
    }
    gapFill = true;
    if (limited && budget.exhausted()) {
      await store.enqueueJob(
        "poll_downstream_address",
        toPollJobPayload(pollFields(processedIndex)),
        JOB_PRIORITY.POLL_DOWNSTREAM,
      );
      return;
    }
  }

  if (
    pollFetched &&
    gapFill &&
    !pagesExhausted &&
    processedIndex >= pending.length &&
    pagesFetched < maxPages &&
    budget.canCall() &&
    chainCursor
  ) {
    const { txs } = await router.fetchAddressTxPage(address, chainCursor);
    budget.consume();
    pagesFetched++;
    processedIndex = 0;
    if (txs.length === 0) {
      pagesExhausted = true;
      pending = [];
    } else {
      chainCursor = txs[txs.length - 1]!.txid;
      const { newer, lastSeenFound } = sliceNewerThanLastSeen(txs, fillUntilTxid);
      pending = pendingGapFillTxs(newer, address);
      if (lastSeenFound || pagesFetched >= maxPages) pagesExhausted = true;
    }
    if (limited && budget.exhausted() && (processedIndex < pending.length || !pagesExhausted)) {
      await store.enqueueJob(
        "poll_downstream_address",
        toPollJobPayload(pollFields(processedIndex)),
        JOB_PRIORITY.POLL_DOWNSTREAM,
      );
      return;
    }
  } else if (gapFill && pagesFetched >= maxPages) {
    pagesExhausted = true;
  }

  const hackers = options?.hackers ?? (await getHackerAddressSet(store));
  const cpuGuard = options?.cpuGuard;
  const jobSubreq = options?.jobSubreq;
  const processLimit = limited
    ? budget.processBatchLimit(1)
    : pending.length - processedIndex;
  let processed = 0;
  const batch: PendingTxRuntime[] = [];
  while (
    processedIndex < pending.length &&
    processed < processLimit &&
    budget.canCall() &&
    !cpuGuard?.exceeded()
  ) {
    batch.push(pending[processedIndex]!);
    processedIndex++;
    processed++;
  }
  if (batch.length > 0) {
    const maxCalls = limited ? 1 : undefined;
    await withD1QuotaContinuationSave(
      () =>
        store.enqueueJob(
          "poll_downstream_address",
          toPollJobPayload(pollFields(processedIndex)),
          JOB_PRIORITY.POLL_DOWNSTREAM,
        ),
      () =>
        processAddressTxs(
          store,
          router,
          config,
          address,
          batch,
          hackers,
          hop,
          maxCalls,
          undefined,
          expandProfile,
          cpuGuard,
          budget,
        ),
    );
    if (limited) budget.consume();
  }

  const hasPending = processedIndex < pending.length;
  const needsGapCheck = cursorMiss && !gapChecked && !hasPending;
  const needsGapFill = gapFill && !pagesExhausted && !hasPending;
  if (hasPending || needsGapCheck || needsGapFill) {
    await store.enqueueJob(
      "poll_downstream_address",
      toPollJobPayload(pollFields(processedIndex)),
      JOB_PRIORITY.POLL_DOWNSTREAM,
    );
    return;
  }

  if (pollFetched && newestTxid && (!cursorMiss || gapChecked)) {
    await store.upsertSyncState(address, {
      lastSeenTxid: newestTxid,
      lastBlockHeight: newestBlockHeight,
      ...lastObservedTxCountPatch(observedTxCount),
    });
  } else if (!pollFetched) {
    await store.touchSyncPoll(address);
  }
}

interface ExpandPayload extends PendingPayloadFields {
  address: string;
  ops?: true;
  opsPriority?: number;
  chainCursor?: string;
  pagesExhausted?: boolean;
  newestTxid?: string;
  newestBlockHeight?: number | null;
  pagesFetched?: number;
  traceTxid?: string;
  traceEdgeIndex?: number;
  traceEdgesPending?: boolean;
  traceEdgeTotal?: number;
  traceEdgesFlat?: HackTraceEdgeDraft[];
}

/** Chunked expand: paginate address txs and process up to backfillTxsPerJob per job tick. */
async function expandDownstream(
  store: Store,
  router: ChainRouter,
  config: AppConfig,
  rawPayload: Record<string, unknown>,
  options?: { jobSubreq?: JobSubrequestBudget; hackers?: Set<string>; cpuGuard?: CpuGuard },
): Promise<JobRunStats | undefined> {
  const jobSubreq = options?.jobSubreq;
  const cpuGuard = options?.cpuGuard;
  const address = rawPayload.address as string;
  const addr = await store.getAddress(address);
  if (!qualifiesForExpand(addr?.inboundSats ?? 0, config.minExpandSats)) {
    await store.setExpandStatus(address, SKIPPED_MIN_STATUS);
    return;
  }

  let pending = readPendingRuntime(rawPayload).pending;
  let processedIndex = (rawPayload.processedIndex as number | undefined) ?? 0;
  let chainCursor = rawPayload.chainCursor as string | undefined;
  let pagesExhausted = (rawPayload.pagesExhausted as boolean | undefined) ?? false;
  let newestTxid = rawPayload.newestTxid as string | undefined;
  let newestBlockHeight = (rawPayload.newestBlockHeight as number | null | undefined) ?? null;
  let pagesFetched = (rawPayload.pagesFetched as number | undefined) ?? 0;
  let traceTxid = rawPayload.traceTxid as string | undefined;
  let traceEdgeIndex = rawPayload.traceEdgeIndex as number | undefined;
  let traceEdgesPending = rawPayload.traceEdgesPending as boolean | undefined;
  let traceEdgeTotal = rawPayload.traceEdgeTotal as number | undefined;
  let traceEdgesFlat = rawPayload.traceEdgesFlat as HackTraceEdgeDraft[] | undefined;
  const hop = addr?.hopFromHacker ?? 0;
  const expandProfile = addr?.expandProfile ?? null;
  const opsFields = expandOpsFields(rawPayload);
  const hackers = options?.hackers ?? (await getHackerAddressSet(store));
  await store.setExpandStatus(address, "expanding");

  const budget = createChainCallBudget(config.maxChainCallsPerJob);
  const limited = config.maxChainCallsPerJob > 0;
  const maxPages = Math.max(1, Math.ceil(config.backfillMaxTxs / 25));
  const needsProcess = processedIndex < pending.length;
  const needsFetch =
    processedIndex >= pending.length && !pagesExhausted && pagesFetched < maxPages;
  const pendingFields = (idx: number) => writePendingPayload(pending, idx, config);

  if ((!limited || !needsProcess) && needsFetch && budget.canCall() && (!jobSubreq || jobSubreq.canUse())) {
    const { txs } = await router.fetchAddressTxPage(address, chainCursor);
    budget.consume();
    pagesFetched++;
    if (txs.length === 0) {
      pagesExhausted = true;
    } else {
      if (!newestTxid) {
        newestTxid = txs[0]!.txid;
        newestBlockHeight = txs[0]!.status?.block_height ?? null;
      }
      pending = pendingFromPageTxs(txs, address);
      processedIndex = 0;
      chainCursor = txs[txs.length - 1]!.txid;
      if (pagesFetched * 25 >= config.backfillMaxTxs) pagesExhausted = true;

      if (pagesFetched === 1) {
        const relay = detectSweepRelay(
          { entries: pending, spendTargets: collectSpendTargetsFromRuntime(pending) },
          config,
        );
        if (relay.matched && relay.meta) {
          await store.setExpandProfile(address, "sweep_relay", {
            relayMetaJson: JSON.stringify(relay.meta),
          });
        }
      }
    }
    if ((limited && budget.exhausted()) || jobSubreq?.exhausted()) {
      const hasPendingAfterFetch = processedIndex < pending.length;
      const needsMoreAfterFetch = hasPendingAfterFetch || !pagesExhausted;
      if (needsMoreAfterFetch) {
        const nextPayload: ExpandPayload = {
          address,
          ...opsFields,
          chainCursor,
          ...writePendingPayload(pending, processedIndex),
          pagesExhausted,
          newestTxid,
          newestBlockHeight,
          pagesFetched,
        };
        await enqueueExpandContinuation(
          store,
          nextPayload as unknown as Record<string, unknown>,
        );
        return { continued: true };
      }
    }
  } else if (pagesFetched >= maxPages) {
    pagesExhausted = true;
  }

  const processLimit = limited
    ? budget.processBatchLimit(config.backfillTxsPerJob)
    : config.backfillTxsPerJob;
  let processed = 0;
  while (
    processedIndex < pending.length &&
    processed < processLimit &&
    budget.canCall() &&
    (!jobSubreq || jobSubreq.canUse()) &&
    !cpuGuard?.exceeded()
  ) {
    const entry = pending[processedIndex]!;
    const result = await withD1QuotaContinuationSave(
      () =>
        enqueueExpandContinuation(store, {
          address,
          ...opsFields,
          chainCursor,
          ...writePendingPayload(pending, processedIndex),
          pagesExhausted,
          newestTxid,
          newestBlockHeight,
          pagesFetched,
          traceTxid,
          traceEdgeIndex,
          traceEdgesPending,
          traceEdgeTotal,
          traceEdgesFlat,
        } as unknown as Record<string, unknown>),
      () =>
        processClassifiedPendingTx(
          store,
          router,
          config,
          address,
          hop,
          entry,
          hackers,
          { traceTxid, traceEdgeIndex, traceEdgesPending, traceEdgeTotal, traceEdgesFlat },
          { expandProfile, cpuGuard, ...captureOpReturnJobOpts(budget, jobSubreq, cpuGuard) },
        ),
    );
    if (result.chainCallsUsed > 0) budget.consume();
    processed++;
    if (result.continued) {
      await enqueueExpandContinuation(store, {
        address,
        ...opsFields,
        chainCursor,
        ...writePendingPayload(pending, processedIndex),
        pagesExhausted,
        newestTxid,
        newestBlockHeight,
        pagesFetched,
        ...traceFieldsFromState(result.traceState),
      } as unknown as Record<string, unknown>);
      return jobStatsFromTrace(
        {
          traceComplete: false,
          nextEdgeIndex: result.traceState.traceEdgeIndex ?? 0,
          edgesApplied: 0,
          traceEdgeTotal: result.traceState.traceEdgeTotal ?? 0,
        },
        true,
        result.cpuGuardTripped,
      );
    }
    processedIndex++;
    traceTxid = result.traceState.traceTxid;
    traceEdgeIndex = result.traceState.traceEdgeIndex;
    traceEdgesPending = result.traceState.traceEdgesPending;
    traceEdgeTotal = result.traceState.traceEdgeTotal;
    traceEdgesFlat = result.traceState.traceEdgesFlat;
    if ((limited && budget.exhausted()) || jobSubreq?.exhausted() || cpuGuard?.exceeded()) break;
  }

  const hasPending = processedIndex < pending.length;
  const needsMore = hasPending || !pagesExhausted || traceEdgesPending === true;

  const nextPayload: ExpandPayload = {
    address,
    ...opsFields,
    chainCursor,
    ...pendingFields(processedIndex),
    pagesExhausted,
    newestTxid,
    newestBlockHeight,
    pagesFetched,
    traceTxid,
    traceEdgeIndex,
    traceEdgesPending,
    traceEdgeTotal,
    traceEdgesFlat,
  };

  if (needsMore) {
    await enqueueExpandContinuation(store, nextPayload as unknown as Record<string, unknown>);
    return { continued: true };
  }

  await store.setExpandStatus(address, "expanded");
  if (newestTxid) {
    await store.upsertSyncState(address, {
      lastSeenTxid: newestTxid,
      lastBlockHeight: newestBlockHeight,
    });
  }

  if ((hop ?? 0) + 1 >= config.maxCrawlDepth) {
    const children = await store.getOutEdgesFromAddress(address, {
      minEdgeSats: config.minExpandSats,
      limit: 10_000,
    });
    for (const e of children) {
      await store.upsertAddress({
        address: e.toAddress,
        expandStatus: "max_depth",
      });
    }
  }
  return { continued: false };
}

async function refreshBalance(
  store: Store,
  router: ChainRouter,
  address: string,
  minExpandSats: number,
): Promise<void> {
  const stats = await router.withProvider((p) => p.getAddressStats(address));
  await applyAddressStats(store, address, stats, { minExpandSats });
}

async function syncColdcardwatch(
  store: Store,
  config: AppConfig,
  payload: Record<string, unknown>,
  opts?: { jobSubreq?: JobSubrequestBudget },
): Promise<void> {
  if (payload.collectors != null || payload.victims != null || payload.downstream != null) {
    await applyColdcardWatchSyncBatch(
      store,
      payload as unknown as Parameters<typeof applyColdcardWatchSyncBatch>[1],
      { jobSubreq: opts?.jobSubreq, minExpandSats: config.minExpandSats },
    );
    return;
  }
  let data;
  try {
    data = await fetchColdcardWatch(config.coldcardwatchBase, store);
  } catch (err) {
    await store.setSourceSyncError("coldcardwatch", formatErrorMessage(err));
    throw err;
  }
  const prev = await store.getSourceSync("coldcardwatch");
  const lastAddressCount = data.collectors.length + data.victims.length;
  if (prev?.lastContentHash === data.contentHash) {
    await store.upsertSourceSync("coldcardwatch", { lastContentHash: data.contentHash });
    return;
  }
  const existing = await store.getAddressesMap([
    ...data.collectors,
    ...data.victims,
    ...data.downstream,
  ]);
  const collectors = partitionSourceHackers(data.collectors, existing).ingest;
  const victims = partitionSourceMissing(data.victims, existing).missing;
  const downstream = partitionSourceMissing(data.downstream, existing).missing;
  if (sourceDeltaEmpty({ hackers: collectors, victims, downstream })) {
    await store.upsertSourceSync("coldcardwatch", {
      lastAddressCount,
      lastContentHash: data.contentHash,
    });
    return;
  }
  await enqueueColdcardWatchBatchJobs(
    store,
    { collectors, victims, downstream, contentHash: data.contentHash },
    config.syncAddressesPerJob,
    lastAddressCount,
  );
}

async function syncVercelTrackers(
  store: Store,
  config: AppConfig,
  payload: Record<string, unknown>,
  opts?: { jobSubreq?: JobSubrequestBudget },
): Promise<void> {
  if (payload.source === "coldcard_hack_tracker" && payload.addresses != null) {
    await applyColdcardHackTrackerSyncBatch(
      store,
      payload as unknown as Parameters<typeof applyColdcardHackTrackerSyncBatch>[1],
      { jobSubreq: opts?.jobSubreq },
    );
    return;
  }
  if (payload.source === "coldcard_sweep_watch" && (payload.collectors != null || payload.vaults != null)) {
    await applyColdcardSweepWatchSyncBatch(
      store,
      payload as unknown as Parameters<typeof applyColdcardSweepWatchSyncBatch>[1],
      { jobSubreq: opts?.jobSubreq },
    );
    return;
  }

  let hackData: Awaited<ReturnType<typeof fetchColdcardHackTracker>> | undefined;
  let sweepData: Awaited<ReturnType<typeof fetchColdcardSweepWatch>> | undefined;
  let hackErr: unknown;
  let sweepErr: unknown;
  try {
    hackData = await fetchColdcardHackTracker(config.coldcardHackTrackerBase, store);
  } catch (err) {
    hackErr = err;
    await store.setSourceSyncError("coldcard_hack_tracker", formatErrorMessage(err));
  }
  try {
    sweepData = await fetchColdcardSweepWatch(config.coldcardSweepWatchBase, store);
  } catch (err) {
    sweepErr = err;
    await store.setSourceSyncError("coldcard_sweep_watch", formatErrorMessage(err));
  }
  if (hackErr || sweepErr || !hackData || !sweepData) {
    throw hackErr ?? sweepErr ?? new Error("Vercel tracker fetch failed");
  }

  const prevHack = await store.getSourceSync("coldcard_hack_tracker");
  const prevSweep = await store.getSourceSync("coldcard_sweep_watch");
  const hackUnchanged = prevHack?.lastContentHash === hackData.contentHash;
  const sweepUnchanged = prevSweep?.lastContentHash === sweepData.contentHash;
  if (hackUnchanged && sweepUnchanged) {
    await store.upsertSourceSync("coldcard_hack_tracker", { lastContentHash: hackData.contentHash });
    await store.upsertSourceSync("coldcard_sweep_watch", { lastContentHash: sweepData.contentHash });
    return;
  }

  if (!hackUnchanged) {
    const existing = await store.getAddressesMap(hackData.addresses);
    const addresses = partitionSourceHackers(hackData.addresses, existing).ingest;
    if (addresses.length === 0) {
      await store.upsertSourceSync("coldcard_hack_tracker", {
        lastAddressCount: hackData.addresses.length,
        lastContentHash: hackData.contentHash,
      });
    } else {
      await enqueueColdcardHackTrackerBatchJobs(
        store,
        { addresses, contentHash: hackData.contentHash },
        config.syncAddressesPerJob,
        hackData.addresses.length,
      );
    }
  }
  if (!sweepUnchanged) {
    const existing = await store.getAddressesMap([...sweepData.collectors, ...sweepData.vaults]);
    const collectors = partitionSourceHackers(sweepData.collectors, existing).ingest;
    const vaults = partitionSourceMissing(sweepData.vaults, existing).missing;
    if (sourceDeltaEmpty({ hackers: collectors, victims: vaults })) {
      await store.upsertSourceSync("coldcard_sweep_watch", {
        lastAddressCount: sweepData.collectors.length + sweepData.vaults.length,
        lastContentHash: sweepData.contentHash,
      });
    } else {
      await enqueueColdcardSweepWatchBatchJobs(
        store,
        { collectors, vaults, contentHash: sweepData.contentHash },
        config.syncAddressesPerJob,
        sweepData.collectors.length + sweepData.vaults.length,
      );
    }
  }
}

async function syncBitqueryColdcard(
  store: Store,
  config: AppConfig,
  payload: Record<string, unknown>,
  opts?: { jobSubreq?: JobSubrequestBudget },
): Promise<void> {
  if (payload.addresses != null) {
    await applyBitqueryColdcardSyncBatch(
      store,
      payload as unknown as Parameters<typeof applyBitqueryColdcardSyncBatch>[1],
      { jobSubreq: opts?.jobSubreq },
    );
    return;
  }
  let data;
  try {
    data = await fetchBitqueryColdcard(config.bitqueryColdcardCsvUrl, store);
  } catch (err) {
    await store.setSourceSyncError(BITQUERY_COLDCARD_SOURCE, formatErrorMessage(err));
    throw err;
  }
  const prev = await store.getSourceSync(BITQUERY_COLDCARD_SOURCE);
  const lastAddressCount = data.addresses.length;
  if (prev?.lastContentHash === data.contentHash) {
    await store.upsertSourceSync(BITQUERY_COLDCARD_SOURCE, { lastContentHash: data.contentHash });
    return;
  }
  const existing = await store.getAddressesMap(data.addresses);
  const { missing } = partitionSourceMissing(data.addresses, existing);
  if (missing.length === 0) {
    await store.upsertSourceSync(BITQUERY_COLDCARD_SOURCE, {
      lastAddressCount,
      lastContentHash: data.contentHash,
    });
    return;
  }
  await enqueueBitqueryColdcardBatchJobs(
    store,
    { addresses: missing, contentHash: data.contentHash },
    config.syncAddressesPerJob,
    lastAddressCount,
  );
}

function captureOpReturnJobOpts(
  budget: ReturnType<typeof createChainCallBudget>,
  jobSubreq?: JobSubrequestBudget,
  cpuGuard?: CpuGuard,
) {
  return {
    captureOpReturn: {
      allowGetTx: true,
      budget,
      jobSubreq,
      cpuGuard,
    },
  };
}

async function backfillOpReturn(
  store: Store,
  router: ChainRouter,
  config: AppConfig,
  opts?: { jobSubreq?: JobSubrequestBudget; cpuGuard?: CpuGuard },
): Promise<JobRunStats | undefined> {
  const budget = createChainCallBudget(config.maxChainCallsPerJob);
  const jobSubreq = opts?.jobSubreq;
  const cpuGuard = opts?.cpuGuard;
  const txids = await store.listTxidsMissingOpReturn(config.opReturnBackfillPerJob);
  let processed = 0;

  for (const txid of txids) {
    if (!budget.canCall() || jobSubreq?.exhausted() || cpuGuard?.exceeded()) break;
    await captureOpReturnForTx(store, router, txid, {
      allowGetTx: true,
      budget,
      jobSubreq,
      cpuGuard,
    });
    processed++;
  }

  const remaining = await store.hasTransactionsMissingOpReturn();
  if (remaining && !jobSubreq?.exhausted() && !cpuGuard?.exceeded()) {
    await store.enqueueJobIfAbsent(
      "backfill_op_return",
      {},
      JOB_PRIORITY.REFRESH_BALANCE,
      undefined,
      { dedupeTypes: ["backfill_op_return"] },
    );
  }

  return processed > 0 ? { continued: remaining } : undefined;
}

export async function processJob(
  store: Store,
  router: ChainRouter,
  config: AppConfig,
  job: Job,
  opts?: { jobSubreq?: JobSubrequestBudget; hackers?: Set<string>; cpuGuard?: CpuGuard },
): Promise<JobRunStats | undefined> {
  let result: JobRunStats | undefined;
  try {
    const payload = JSON.parse(job.payloadJson) as Record<string, unknown>;
    const jobOpts = { jobSubreq: opts?.jobSubreq, hackers: opts?.hackers, cpuGuard: opts?.cpuGuard };
    switch (job.type) {
      case "backfill_hacker_address":
        result = await backfillHacker(store, router, config, payload, jobOpts);
        break;
      case "audit_hacker_backfill":
        await auditHackerBackfill(store, router, config, payload.address as string);
        break;
      case "poll_hacker_address":
        await pollHacker(store, router, config, payload, jobOpts);
        break;
      case "poll_downstream_address":
        await pollDownstream(store, router, config, payload, jobOpts);
        break;
      case "expand_downstream":
        result = await expandDownstream(store, router, config, payload, jobOpts);
        break;
      case "refresh_live_balance":
        await refreshBalance(store, router, payload.address as string, config.minExpandSats);
        break;
      case "refresh_btc_usd_price": {
        const { usd, at } = await fetchMempoolBtcUsd(config.mempoolBase, store);
        await store.setBtcUsdPrice(usd, at);
        break;
      }
      case "backfill_op_return":
        result = await backfillOpReturn(store, router, config, jobOpts);
        break;
      case "sync_coldcardwatch":
        await syncColdcardwatch(store, config, payload, jobOpts);
        break;
      case "sync_vercel_trackers":
        await syncVercelTrackers(store, config, payload);
        break;
      case "sync_bitquery_coldcard":
        await syncBitqueryColdcard(store, config, payload, jobOpts);
        break;
      case "process_tx": {
        const hackers = opts?.hackers ?? (await getHackerAddressSet(store));
        await processTxForHackTrace(store, router, payload.txid as string, hackers, {
          maxGraphEdgesPerTx: config.maxGraphEdgesPerTx > 0 ? config.maxGraphEdgesPerTx : undefined,
          maxEdgesPerJob: config.maxEdgesPerJob > 0 ? config.maxEdgesPerJob : undefined,
          minExpandSats: config.minExpandSats,
          minVictimIngestSats: config.minVictimIngestSats,
          cpuGuard: opts?.cpuGuard,
        });
        break;
      }
      default:
        throw new Error(`Unknown job type: ${job.type}`);
    }
  } finally {
    await store.flushRecentHackerActivity(config.recentHackersLimit);
  }
  return result;
}

function formatJobDurationMs(ms: number | null): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = ms / 1000;
  if (totalSec >= 10) return `${Math.round(totalSec)}s`;
  return `${Math.round(totalSec * 10) / 10}s`;
}

function jobDurationMs(job: Job): number | null {
  if (!job.startedAt) return null;
  const startMs = new Date(job.startedAt).getTime();
  if (!Number.isFinite(startMs)) return null;
  const durationMs = Date.now() - startMs;
  return durationMs >= 0 ? durationMs : null;
}

async function isPacingBlocked(store: Store, deadlineMs?: number): Promise<boolean> {
  const state = await store.getSchedulerState();
  const nextAtIso = state?.nextProviderCallAt ?? null;
  if (!nextAtIso) return false;
  const nextAt = new Date(nextAtIso).getTime();
  if (!Number.isFinite(nextAt)) return false;
  const now = Date.now();
  if (nextAt <= now) return false;
  if (deadlineMs != null && nextAt >= deadlineMs) return true;
  return nextAt > now;
}

type ClaimSlotResult = Job | null | "pair_wait";

type IngestCandidateCache = {
  rows: Job[] | null;
};

async function ingestCandidatesForPick(
  store: Store,
  cache: IngestCandidateCache,
  claimedIds: number[],
): Promise<Job[]> {
  const usable = (cache.rows ?? []).filter((j) => !claimedIds.includes(j.id));
  if (usable.length > 0) return usable;
  if (cache.rows != null && claimedIds.length === 0) return [];
  cache.rows = await store.listPendingIngestCandidates(32);
  return cache.rows.filter((j) => !claimedIds.includes(j.id));
}

async function claimJobForSlot(
  store: Store,
  config: AppConfig,
  slot: number,
  ctx: {
    chainSlotUsed: boolean;
    pacingBlocked: boolean;
    claimedIds: number[];
    budget?: SubrequestBudget;
    candidateCache: IngestCandidateCache;
  },
): Promise<ClaimSlotResult> {
  const maxEstimatedSubreq =
    ctx.budget && ctx.budget.limit() > 0
      ? ctx.budget.remaining() - config.scheduleSubrequestReserve - 2
      : undefined;
  const pickOpts = {
    excludeIds: ctx.claimedIds,
    maxEstimatedSubreq,
  };

  const loadCandidates = () => ingestCandidatesForPick(store, ctx.candidateCache, ctx.claimedIds);

  if (slot === 0) {
    const schedState = await store.getSchedulerState();
    const maintCounter = schedState?.maintenanceCronCounter ?? 0;
    const ageBoost = toClaimAgeBoost(config);
    const maintSlice =
      config.maintSliceEveryNCrons > 0 &&
      config.maintSliceMinWaitSec > 0 &&
      maintCounter % config.maintSliceEveryNCrons === 0;
    if (maintSlice) {
      const aged = await store.claimOldestMaintCosmeticJob(config.maintSliceMinWaitSec, {
        excludeIds: [...ctx.claimedIds],
        eligibleTypes: MAINT_COSMETIC_JOB_TYPES,
      });
      if (aged) return aged;
    }
    const pollSlice =
      config.pollSliceEveryNCrons > 0 && maintCounter % config.pollSliceEveryNCrons === 0;
    if (!pollSlice) {
      const pick = pickIngestCandidate(await loadCandidates(), config, {
        ...pickOpts,
        preferContinuation: true,
      });
      if (pick) return await store.claimIngestJobById(pick.id);
    }
    return await store.claimNextJob(ageBoost);
  }

  if (ctx.chainSlotUsed || ctx.pacingBlocked) {
    const pick = pickIngestCandidate(await loadCandidates(), config, {
      ...pickOpts,
      requireNoChainAtStart: true,
      preferProcessOnly: true,
    });
    if (!pick) return "pair_wait";
    return await store.claimIngestJobById(pick.id);
  }

  const pick = pickIngestCandidate(await loadCandidates(), config, {
    ...pickOpts,
    preferProcessOnly: true,
  });
  if (pick) return await store.claimIngestJobById(pick.id);
  return await store.claimNextJob(toClaimAgeBoost(config));
}

async function markChainSlotAfterJob(store: Store, config: AppConfig, job: Job): Promise<boolean> {
  const payload = parseJobPayload(job.payloadJson);
  if (jobNeedsChainCallAtStart(job.type, payload, config)) return true;
  const state = await store.getSchedulerState();
  const nextAtIso = state?.nextProviderCallAt ?? null;
  if (!nextAtIso) return false;
  return new Date(nextAtIso).getTime() > Date.now();
}

/** Handle job failure: log, defer or fail, return whether to stop claiming more jobs this tick. */
export async function handleJobFailure(
  store: Store,
  config: AppConfig,
  job: Job,
  err: unknown,
  logColor = false,
  logColorMode?: IndexerLogColorMode,
): Promise<boolean> {
  const attempt = job.attempts + 1;
  const message = formatErrorMessage(err);
  logJobFail(job, err, { attempt, color: logColor, colorMode: logColorMode });

  if (err instanceof RateLimitNotReadyError) {
    if (isIngestJobType(job.type) && attempt >= config.jobDeferAfterAttempts) {
      const runAfter = new Date(Date.now() + config.jobDeferSec * 1000).toISOString();
      await store.deferJob(job.id, message, runAfter);
      logJobDefer(job, { attempt, deferSec: config.jobDeferSec, runAfter, color: logColor, colorMode: logColorMode });
    } else {
      await store.failJob(job.id, message, err.retryAt);
    }
    return true;
  }

  if (err instanceof D1QuotaExceededError) {
    await store.setD1QuotaPaused(err.kind, err.retryAt);
    await store.failJob(job.id, message, err.retryAt);
    return true;
  }

  if (isRateLimitError(err)) {
    const state = await store.getSchedulerState();
    const otherAvailable = store.hasAvailableChainProvider(state);
    const retryAt = otherAvailable
      ? (state?.nextProviderCallAt ?? new Date(Date.now() + config.rateLimitMs).toISOString())
      : ((await store.earliestProviderRetryAt()) ??
        new Date(Date.now() + config.apiThresholdBaseSec * 1000).toISOString());
    await store.failJob(job.id, message, retryAt);
    return !otherAvailable;
  }

  const backoff = Math.min(300, 30 * attempt);
  await store.failJob(job.id, message, new Date(Date.now() + backoff * 1000).toISOString());
  return false;
}

export async function processJobs(
  store: Store,
  router: ChainRouter,
  config: AppConfig,
  opts?: {
    deadlineMs?: number;
    jobDetails?: boolean;
    logColor?: boolean;
    logColorMode?: IndexerLogColorMode;
    subrequestBudget?: SubrequestBudget;
    jobsPerTick?: number;
    ingestCandidates?: Job[];
  },
): Promise<ProcessJobsResult> {
  const jobDetails = opts?.jobDetails ?? false;
  const logColor = opts?.logColor ?? false;
  const logColorMode = opts?.logColorMode;
  const budget = opts?.subrequestBudget;
  const jobsPerTick = opts?.jobsPerTick ?? config.jobsPerTick;
  let processed = 0;
  let stopReason: TickStopReason = "jobs_cap";
  let cachedHackers: Set<string> | undefined;
  let chainSlotUsed = await isPacingBlocked(store, opts?.deadlineMs);
  const claimedIds: number[] = [];
  const candidateCache: IngestCandidateCache = {
    rows: opts?.ingestCandidates !== undefined ? opts.ingestCandidates : null,
  };
  for (let i = 0; i < jobsPerTick; i++) {
    if (opts?.deadlineMs != null && Date.now() >= opts.deadlineMs) {
      stopReason = "deadline";
      break;
    }
    if (budget && budget.limit() > 0) {
      const reserve = config.scheduleSubrequestReserve;
      if (budget.remaining() <= reserve + 2) {
        stopReason = "subreq";
        break;
      }
    }
    if (!store.canUseSubrequests(1)) {
      stopReason = "subreq";
      break;
    }
    const pacingBlocked = await isPacingBlocked(store, opts?.deadlineMs);
    const claimResult = await claimJobForSlot(store, config, i, {
      chainSlotUsed,
      pacingBlocked,
      claimedIds,
      budget,
      candidateCache,
    });
    if (claimResult === "pair_wait") {
      stopReason = "pair_wait";
      break;
    }
    const job = claimResult;
    if (!job) {
      stopReason = "idle";
      break;
    }
    claimedIds.push(job.id);
    if (jobDetails) {
      logJobStart(job, { color: logColor, colorMode: logColorMode, claimMeta: jobClaimMeta(job, config, i) });
    }
    if (jobNeedsHackersSet(job.type) && !cachedHackers) {
      cachedHackers = await getHackerAddressSet(store);
    }
    const subreqBefore = budget?.used() ?? 0;
    const jobSubreq = createJobSubrequestBudget(config.maxSubrequestsPerJob, budget, subreqBefore);
    const cpuGuard = createCpuGuardFromConfig(config.jobCpuGuardMs);
    const hackers = jobNeedsHackersSet(job.type) ? cachedHackers : undefined;
    try {
      let runStats: JobRunStats | undefined;
      if (job.type === "sync_coldcardwatch") {
        await syncColdcardwatch(
          store,
          config,
          JSON.parse(job.payloadJson) as Record<string, unknown>,
          { jobSubreq },
        );
      } else if (job.type === "sync_vercel_trackers") {
        await syncVercelTrackers(
          store,
          config,
          JSON.parse(job.payloadJson) as Record<string, unknown>,
          { jobSubreq },
        );
      } else if (job.type === "sync_bitquery_coldcard") {
        await syncBitqueryColdcard(
          store,
          config,
          JSON.parse(job.payloadJson) as Record<string, unknown>,
          { jobSubreq },
        );
      } else {
        runStats = await processJob(store, router, config, job, { jobSubreq, hackers, cpuGuard });
      }
      await store.completeJob(job.id);
      await store.maybeClearQueueSchedulingPause();
      processed++;
      const workSubreq = (budget?.used() ?? 0) - subreqBefore;
      const queueDepth = await store.getPendingQueueDepthAll();
      logJobDone(job, formatJobDurationMs(jobDurationMs(job)), queueDepth, {
        color: logColor,
        colorMode: logColorMode,
        runStats,
        workSubreq: budget && budget.limit() > 0 ? workSubreq : undefined,
      });
      if (budget && budget.limit() > 0 && budget.remaining() <= config.scheduleSubrequestReserve + 2) {
        stopReason = "subreq";
        break;
      }
      if (await markChainSlotAfterJob(store, config, job)) {
        chainSlotUsed = true;
      }
    } catch (err) {
      if (err instanceof EnqueueBlockedError) {
        const deferSec = 90;
        const runAfter = new Date(Date.now() + deferSec * 1000).toISOString();
        const message =
          err.reason === "queue_paused" ? "queue_scheduling_paused" : "expand_enqueue_cap";
        await store.deferJob(job.id, message, runAfter);
        logJobDefer(job, {
          attempt: job.attempts + 1,
          deferSec,
          runAfter,
          reason: err.reason,
          color: logColor,
          colorMode: logColorMode,
        });
        continue;
      }
      if (await handleJobFailure(store, config, job, err, logColor, logColorMode)) {
        if (err instanceof RateLimitNotReadyError) {
          stopReason = "pacing";
          chainSlotUsed = true;
        } else {
          stopReason = "subreq";
        }
        break;
      }
    }
  }
  return { processed, stopReason };
}
