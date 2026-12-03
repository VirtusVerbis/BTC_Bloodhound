import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  maintainOneHacker,
  scheduleBtcUsdPriceRefresh,
  scheduleDownstreamCrawl,
} from "./crawl.js";
import { JOB_PRIORITY } from "../config.js";
import type { AppConfig } from "../config.js";
import type { Store } from "@cointrace/db";
import type { ChainRouter } from "../chain/router.js";
import { fetchMempoolBtcUsd } from "../price/mempoolPrices.js";
import { createUnlimitedSubrequestBudget } from "./subrequestBudget.js";

vi.mock("../price/mempoolPrices.js", () => ({
  fetchMempoolBtcUsd: vi.fn(),
}));

const unlimitedBudget = createUnlimitedSubrequestBudget();
const mockRouter = {} as ChainRouter;

const BACKFILL_DEDUPE = {
  dedupeTypes: ["backfill_hacker_address", "audit_hacker_backfill"],
};

function baseConfig(): AppConfig {
  return {
    databaseUrl: "file:./test.db",
    esploraBase: "https://blockstream.info/api",
    mempoolBase: "https://mempool.space/api",
    rateLimitMs: 3000,
    jobsPerTick: 1,
    tickBudgetMs: 50_000,
    runningJobStaleMs: 120_000,
    cronIntervalSec: 60,
    crawlEnqueuePerCron: 5,
    pollHackerEnqueuePerCron: 1,
    hackerMaintenanceEveryNCrons: 10,
    downstreamPollIntervalSec: 600,
    downstreamPollEnqueuePerCron: 10,
    maxCrawlDepth: 5,
    maxGraphDepth: 2,
    minEdgeSats: 1000,
    minExpandSats: 1000,
    minVictimIngestSats: 1000,
    balanceRefreshIntervalSec: 300,
    btcUsdPriceRefreshIntervalSec: 60,
    coldcardwatchSyncIntervalSec: 3600,
    coldcardwatchBase: "https://coldcardwatch.com",
    vercelTrackersSyncIntervalSec: 3600,
    coldcardSweepWatchBase: "https://coldcard-watch.vercel.app",
    coldcardHackTrackerBase: "https://coldcard-hack-tracker.vercel.app",
    bitqueryColdcardSyncIntervalSec: 3600,
    bitqueryColdcardCsvUrl: "https://bitquery.io/coldcard-hack/downloads/coldcard-attacker-addresses.csv",
    monitoringStaleSec: 600,
    apiThresholdCooldownSec: 300,
    apiThresholdBaseSec: 300,
    apiThresholdMaxSec: 3600,
    backfillTxsPerJob: 5,
    maxChainCallsPerJob: 0,
    backfillMaxTxs: 10000,
    backfillHealAuditIntervalSec: 86400,
    backfillHealAuditPerCron: 1,
    backfillHealTxSlack: 5,
    seedFilePath: "./config/watchlist.seed.json",
    localWatchlistPath: "./config/watchlist.local.json",
    seedDataJson: null,
    localWatchlistDataJson: null,
    indexerRebuildMode: false,
    processTxRebuildPriority: JOB_PRIORITY.PROCESS_TX_REBUILD,
    corsOrigins: ["http://localhost:5173"],
    corsOriginsFromEnv: false,
    environment: "test",
    getRateLimit: 120,
    getRateWindowSec: 60,
    graphRateLimit: 30,
    graphRateWindowSec: 60,
    graphContinuationRateLimit: 120,
    graphPageSizeDefault: 500,
    graphPageSizeMax: 1000,
    maxGraphVictims: 1000,
    maxGraphDownstream: 1000,
    maxQueueDepth: 360,
    queueSchedulingResumeDepth: 180,
    queueDrainFirstDepth: 1,
    jobsPerTickMax: 3,
    queueDepthPerExtraJob: 40,
    queueSoftThrottleDepth: 80,
    maxPendingExpandPerAddress: 2,
    maxPendingExpandGlobal: 40,
    maxPendingBackfillGlobal: 3,
    maxPendingAuditGlobal: 1,
    pollSliceEveryNCrons: 4,
    indexerJobDetails: false,
    indexerLogColor: false,
    jobDeferAfterAttempts: 20,
    jobDeferSec: 86400,
    subrequestLimitPerInvocation: 0,
    scheduleSubrequestReserve: 38,
    scheduleReserveMaintExtra: 10,
    maxSubrequestsPerJob: 0,
    maxEdgesPerJob: 0,
    maxGraphEdgesPerTx: 0,
    d1BatchSize: 8,
    syncAddressesPerJob: 5,
    jobCpuGuardMs: 0,
    cronQuotaUtilizationPct: 100,
    chainPrimaryProvider: "esplora",
    hackersPollMs: 3_600_000,
    hackersPollMsSidecar: 60_000,
    indexerLogColorMode: "default",
    sidecarHeartbeatSec: 30,
    sweepRelayMinReceiveRatio: 0.7,
    sweepRelayMinVoutCount: 20,
    sweepRelayMinSpendTargetShare: 0.8,
    spendFanoutMinVoutCount: 20,
    spendFanoutMinOutputAddresses: 10,
    spendFanoutTopK: 5,
    graphBundleMinEdges: 2,
    jobReclaimDeferAfter: 3,
    jobReclaimDeferSec: 86400,
    backfillSkipReceivesPerJob: 25,
    traceFlaggedHackerReceives: true,
    maxVoutCountSkipGetTx: 20,
    ageBoostEnabled: true,
    ageBoostIntervalSec: 900,
    ageBoostMax: 4,
    maintSliceEveryNCrons: 10,
    maintSliceMinWaitSec: 3600,
    opReturnBackfillPerJob: 3,
    opReturnBackfillEveryNCrons: 10,
    jobDoneRetentionDays: 5,
    jobPruneIntervalDays: 5,
    jobPruneBatchSize: 500,
    jobPruneMaxBatchesPerRun: 20,
    jobPruneMaxDeletesPerRun: 10_000,
    jobPruneEnabled: true,
    jobCompletedAtBackfillBatchSize: 500,
    jobCompletedAtBackfillMaxBatchesPerTick: 5,
    rateLimitPruneInactiveDays: 7,
    rateLimitPruneBatchSize: 200,
    rateLimitPruneMaxBatchesPerRun: 10,
    syncStateOrphanPruneBatchSize: 500,
    syncStateOrphanPruneMaxBatchesPerRun: 10,
    maintenanceMaxBatchesPerTick: 25,
    maintenanceMaxWritesPerTick: 12_000,
  };
}

function mockStore(overrides: Partial<Store> = {}): Store {
  return {
    listHackers: vi.fn().mockResolvedValue([]),
    listHackersCached: vi.fn().mockResolvedValue([]),
    refreshFlaggedHackersCache: vi.fn().mockResolvedValue([]),
    refreshSyncSnapshot: vi.fn().mockResolvedValue(undefined),
    maybeRefreshSyncSnapshot: vi.fn().mockResolvedValue(undefined),
    ensureDownstreamTreeDepth: vi.fn().mockResolvedValue(undefined),
    ensurePollDueCacheParams: vi.fn().mockResolvedValue(undefined),
    hasPendingJob: vi.fn().mockResolvedValue(false),
    countActiveJobs: vi.fn().mockResolvedValue(0),
    hasActiveJob: vi.fn().mockResolvedValue(false),
    getAddress: vi.fn(),
    getBackfillState: vi.fn(),
    getSyncState: vi.fn(),
    enqueueJob: vi.fn(),
    enqueueJobIfAbsent: vi.fn().mockResolvedValue(1),
    claimNextHackerPollIndex: vi.fn().mockResolvedValue(0),
    incrementMaintenanceCronCounter: vi.fn().mockResolvedValue(10),
    getBtcUsdPrice: vi.fn().mockResolvedValue(null),
    getSchedulerState: vi.fn().mockResolvedValue(null),
    getQueueDepth: vi.fn().mockResolvedValue(0),
    getPendingQueueDepthAll: vi.fn().mockResolvedValue(0),
    getSourceSync: vi.fn().mockResolvedValue(null),
    getCrawlEnqueueCandidates: vi.fn().mockResolvedValue([]),
    listDownstreamForPoll: vi.fn().mockResolvedValue([]),
    setExpandStatus: vi.fn().mockResolvedValue(undefined),
    setBtcUsdRefreshAttemptAt: vi.fn().mockResolvedValue(undefined),
    setBtcUsdPrice: vi.fn().mockResolvedValue(undefined),
    isD1QuotaBlocked: vi.fn().mockResolvedValue(false),
    backfillDoneJobCompletedAt: vi.fn().mockResolvedValue({ affected: 0, batches: 0, complete: true }),
    seedLastCompletedJobCache: vi.fn().mockResolvedValue(false),
    countDoneJobsWithNullCompletedAt: vi.fn().mockResolvedValue(0),
    pruneDoneJobs: vi.fn().mockResolvedValue({ affected: 0, batches: 0, complete: true }),
    pruneStaleRateLimits: vi.fn().mockResolvedValue({ affected: 0, batches: 0, complete: true }),
    pruneOrphanSyncState: vi.fn().mockResolvedValue({ affected: 0, batches: 0, complete: true }),
    updateSchedulerState: vi.fn().mockResolvedValue(undefined),
    reconcileCheapCounters: vi.fn().mockResolvedValue(undefined),
    reconcileStatsCounters: vi.fn().mockResolvedValue(undefined),
    countTransactionsMissingOpReturn: vi.fn().mockResolvedValue(0),
    hasTransactionsMissingOpReturn: vi.fn().mockResolvedValue(false),
    ...overrides,
  } as unknown as Store;
}

describe("maintainOneHacker", () => {
  const ts = Date.now();

  it("enqueues backfill when hacker is backfilling and no job exists", async () => {
    const addr = "bc1qhack";
    const store = mockStore({
      getAddress: vi.fn().mockResolvedValue({ address: addr, expandStatus: "backfilling" }),
      getBackfillState: vi.fn().mockResolvedValue({
        payload: { chainCursor: "txabc", pagesExhausted: false },
        backfillComplete: false,
        lastBackfillAuditAt: null,
        chainTxCountAtAudit: null,
      }),
    });

    await maintainOneHacker(store, baseConfig(), { address: addr }, ts);

    expect(store.enqueueJobIfAbsent).toHaveBeenCalledWith(
      "backfill_hacker_address",
      expect.objectContaining({ address: addr, chainCursor: "txabc" }),
      JOB_PRIORITY.BACKFILL_HACKER,
      undefined,
      expect.objectContaining({ ...BACKFILL_DEDUPE, address: addr }),
    );
  });

  it("enqueues backfill when expanded but backfill_complete is false", async () => {
    const addr = "bc1qhack";
    const store = mockStore({
      getAddress: vi.fn().mockResolvedValue({ address: addr, expandStatus: "expanded" }),
      getBackfillState: vi.fn().mockResolvedValue({
        payload: null,
        backfillComplete: false,
        lastBackfillAuditAt: null,
        chainTxCountAtAudit: null,
      }),
    });

    await maintainOneHacker(store, baseConfig(), { address: addr }, ts);

    expect(store.enqueueJobIfAbsent).toHaveBeenCalledWith(
      "backfill_hacker_address",
      { address: addr },
      JOB_PRIORITY.BACKFILL_HACKER,
      undefined,
      expect.objectContaining({ ...BACKFILL_DEDUPE, address: addr }),
    );
  });

  it("enqueues audit when expanded, complete, and audit is due", async () => {
    const addr = "bc1qhack";
    const store = mockStore({
      getAddress: vi.fn().mockResolvedValue({ address: addr, expandStatus: "expanded" }),
      getBackfillState: vi.fn().mockResolvedValue({
        payload: null,
        backfillComplete: true,
        lastBackfillAuditAt: null,
        chainTxCountAtAudit: null,
      }),
    });

    await maintainOneHacker(store, baseConfig(), { address: addr }, ts);

    expect(store.enqueueJobIfAbsent).toHaveBeenCalledWith(
      "audit_hacker_backfill",
      { address: addr },
      JOB_PRIORITY.AUDIT_HACKER_BACKFILL,
      undefined,
      expect.objectContaining({ ...BACKFILL_DEDUPE, address: addr }),
    );
  });

  it("calls atomic enqueue for backfilling hacker even when duplicate would be skipped", async () => {
    const addr = "bc1qhack";
    const store = mockStore({
      enqueueJobIfAbsent: vi.fn().mockResolvedValue(null),
      getAddress: vi.fn().mockResolvedValue({ address: addr, expandStatus: "backfilling" }),
      getBackfillState: vi.fn().mockResolvedValue({
        payload: { chainCursor: "txabc", pagesExhausted: false },
        backfillComplete: false,
        lastBackfillAuditAt: null,
        chainTxCountAtAudit: null,
      }),
    });

    await maintainOneHacker(
      store,
      baseConfig(),
      { address: addr, liveBalanceAt: new Date().toISOString() },
      ts,
    );

    expect(store.enqueueJobIfAbsent).toHaveBeenCalledWith(
      "backfill_hacker_address",
      expect.objectContaining({ address: addr }),
      JOB_PRIORITY.BACKFILL_HACKER,
      undefined,
      expect.objectContaining({ ...BACKFILL_DEDUPE, address: addr }),
    );
  });

  it("does not enqueue refresh_live_balance when poll is due", async () => {
    const addr = "bc1qhack";
    const store = mockStore({
      getAddress: vi.fn().mockResolvedValue({ address: addr, expandStatus: "expanded" }),
      getBackfillState: vi.fn().mockResolvedValue({
        payload: null,
        backfillComplete: true,
        lastBackfillAuditAt: new Date(ts).toISOString(),
        chainTxCountAtAudit: 10,
      }),
      getSyncState: vi.fn().mockResolvedValue(null),
    });

    await maintainOneHacker(store, baseConfig(), { address: addr }, ts);

    expect(store.enqueueJobIfAbsent).toHaveBeenCalledWith(
      "poll_hacker_address",
      { address: addr },
      JOB_PRIORITY.POLL_HACKER,
      undefined,
      { address: addr },
    );
    expect(store.enqueueJobIfAbsent).not.toHaveBeenCalledWith(
      "refresh_live_balance",
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  it("does not enqueue refresh_live_balance when audit is due", async () => {
    const addr = "bc1qhack";
    const store = mockStore({
      getAddress: vi.fn().mockResolvedValue({ address: addr, expandStatus: "expanded" }),
      getBackfillState: vi.fn().mockResolvedValue({
        payload: null,
        backfillComplete: true,
        lastBackfillAuditAt: null,
        chainTxCountAtAudit: null,
      }),
      getSyncState: vi.fn().mockResolvedValue({ lastPolledAt: new Date(ts).toISOString() }),
    });

    await maintainOneHacker(store, baseConfig(), { address: addr }, ts);

    expect(store.enqueueJobIfAbsent).toHaveBeenCalledWith(
      "audit_hacker_backfill",
      { address: addr },
      JOB_PRIORITY.AUDIT_HACKER_BACKFILL,
      undefined,
      expect.objectContaining({ ...BACKFILL_DEDUPE, address: addr }),
    );
    expect(store.enqueueJobIfAbsent).not.toHaveBeenCalledWith(
      "refresh_live_balance",
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  it("enqueues refresh_live_balance for a backfilling hacker with stale balance", async () => {
    const addr = "bc1qhack";
    const store = mockStore({
      getAddress: vi.fn().mockResolvedValue({ address: addr, expandStatus: "backfilling" }),
      getBackfillState: vi.fn().mockResolvedValue({
        payload: { chainCursor: "txabc", pagesExhausted: false },
        backfillComplete: false,
        lastBackfillAuditAt: null,
        chainTxCountAtAudit: null,
      }),
    });

    await maintainOneHacker(store, baseConfig(), { address: addr }, ts);

    expect(store.enqueueJobIfAbsent).toHaveBeenCalledWith(
      "refresh_live_balance",
      { address: addr },
      JOB_PRIORITY.REFRESH_BALANCE,
      undefined,
      { address: addr },
    );
    expect(store.enqueueJobIfAbsent).not.toHaveBeenCalledWith(
      "poll_hacker_address",
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  it("skips poll refresh and audit when throttled", async () => {
    const addr = "bc1qhack";
    const store = mockStore({
      getAddress: vi.fn().mockResolvedValue({ address: addr, expandStatus: "expanded" }),
      getBackfillState: vi.fn().mockResolvedValue({
        payload: null,
        backfillComplete: true,
        lastBackfillAuditAt: null,
        chainTxCountAtAudit: null,
      }),
      getSyncState: vi.fn().mockResolvedValue(null),
    });

    await maintainOneHacker(store, baseConfig(), { address: addr }, ts, { throttled: true });

    expect(store.enqueueJobIfAbsent).not.toHaveBeenCalled();
  });

  it("still resumes backfill when throttled", async () => {
    const addr = "bc1qhack";
    const store = mockStore({
      getAddress: vi.fn().mockResolvedValue({ address: addr, expandStatus: "backfilling" }),
      getBackfillState: vi.fn().mockResolvedValue({
        payload: { chainCursor: "txabc", pagesExhausted: false },
        backfillComplete: false,
        lastBackfillAuditAt: null,
        chainTxCountAtAudit: null,
      }),
    });

    await maintainOneHacker(store, baseConfig(), { address: addr }, ts, { throttled: true });

    expect(store.enqueueJobIfAbsent).toHaveBeenCalledWith(
      "backfill_hacker_address",
      expect.objectContaining({ address: addr, chainCursor: "txabc" }),
      JOB_PRIORITY.BACKFILL_HACKER,
      undefined,
      expect.objectContaining({ ...BACKFILL_DEDUPE, address: addr }),
    );
    expect(store.enqueueJobIfAbsent).not.toHaveBeenCalledWith(
      "refresh_live_balance",
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });
});

describe("scheduleDownstreamCrawl", () => {
  it("skips all cron enqueue when rebuild is active", async () => {
    const store = mockStore({
      hasActiveJob: vi.fn().mockResolvedValue(true),
      listHackersCached: vi.fn().mockResolvedValue([{ address: "bc1qhack", liveBalanceAt: null }]),
      getSourceSync: vi.fn().mockResolvedValue(null),
      getCrawlEnqueueCandidates: vi.fn().mockResolvedValue([{ address: "bc1qdown" }]),
      listDownstreamForPoll: vi.fn().mockResolvedValue([{ address: "bc1qdown2" }]),
    });

    await scheduleDownstreamCrawl(store, baseConfig(), unlimitedBudget, 0);

    expect(store.enqueueJobIfAbsent).not.toHaveBeenCalled();
  });

  it("skips hacker maintenance when counter is not divisible by stride", async () => {
    const store = mockStore({
      incrementMaintenanceCronCounter: vi.fn().mockResolvedValue(7),
      listHackersCached: vi.fn().mockResolvedValue([{ address: "bc1qa" }]),
      getSourceSync: vi.fn().mockResolvedValue({ lastSyncAt: new Date().toISOString() }),
      getCrawlEnqueueCandidates: vi.fn().mockResolvedValue([]),
      listDownstreamForPoll: vi.fn().mockResolvedValue([]),
    });

    await scheduleDownstreamCrawl(store, baseConfig(), unlimitedBudget, 0);

    expect(store.listHackersCached).toHaveBeenCalled();
    expect(store.getBackfillState).not.toHaveBeenCalled();
  });

  it("skips poll when backfill is not complete on maintenance tick", async () => {
    const store = mockStore({
      listHackersCached: vi.fn().mockResolvedValue([{ address: "bc1qa" }]),
      getBackfillState: vi.fn().mockResolvedValue({ backfillComplete: false }),
      getSourceSync: vi.fn().mockResolvedValue({ lastSyncAt: new Date().toISOString() }),
      claimNextHackerPollIndex: vi.fn().mockResolvedValue(0),
      getCrawlEnqueueCandidates: vi.fn().mockResolvedValue([]),
      listDownstreamForPoll: vi.fn().mockResolvedValue([]),
    });

    await scheduleDownstreamCrawl(store, baseConfig(), unlimitedBudget, 0);

    expect(store.enqueueJobIfAbsent).not.toHaveBeenCalledWith(
      "poll_hacker_address",
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  it("calls listHackersCached once per tick", async () => {
    const hackers = [{ address: "bc1qa" }, { address: "bc1qb" }];
    const store = mockStore({
      incrementMaintenanceCronCounter: vi.fn().mockResolvedValue(10),
      listHackersCached: vi.fn().mockResolvedValue(hackers),
      getBackfillState: vi.fn().mockResolvedValue({ backfillComplete: true }),
      getSyncState: vi.fn().mockResolvedValue(null),
      getSourceSync: vi.fn().mockResolvedValue({ lastSyncAt: new Date().toISOString() }),
      claimNextHackerPollIndex: vi.fn().mockResolvedValue(0),
      getCrawlEnqueueCandidates: vi.fn().mockResolvedValue([]),
      listDownstreamForPoll: vi.fn().mockResolvedValue([]),
    });

    await scheduleDownstreamCrawl(store, baseConfig(), unlimitedBudget, 0);

    expect(store.refreshFlaggedHackersCache).not.toHaveBeenCalled();
    expect(store.listHackersCached).toHaveBeenCalledOnce();
    expect(store.maybeRefreshSyncSnapshot).toHaveBeenCalledOnce();
    expect(store.listHackers).not.toHaveBeenCalled();
  });

  it("maintains exactly one hacker per maintenance tick", async () => {
    const hackers = [{ address: "bc1qa" }, { address: "bc1qb" }, { address: "bc1qc" }];
    const getBackfillState = vi.fn().mockResolvedValue({ backfillComplete: true });
    const getSyncState = vi.fn().mockResolvedValue(null);
    const store = mockStore({
      listHackersCached: vi.fn().mockResolvedValue(hackers),
      getBackfillState,
      getSyncState,
      getSourceSync: vi.fn().mockResolvedValue({ lastSyncAt: new Date().toISOString() }),
      claimNextHackerPollIndex: vi.fn().mockResolvedValue(0),
      getCrawlEnqueueCandidates: vi.fn().mockResolvedValue([]),
      listDownstreamForPoll: vi.fn().mockResolvedValue([]),
    });

    await scheduleDownstreamCrawl(store, baseConfig(), unlimitedBudget, 0);

    const pollCalls = (store.enqueueJobIfAbsent as ReturnType<typeof vi.fn>).mock.calls.filter(
      (c) => c[0] === "poll_hacker_address",
    );
    expect(pollCalls).toHaveLength(1);
    expect(pollCalls[0]![1]).toEqual({ address: "bc1qa" });
    expect(store.claimNextHackerPollIndex).toHaveBeenCalledWith(3);
    expect(getBackfillState).toHaveBeenCalledWith("bc1qa");
    expect(getBackfillState).not.toHaveBeenCalledWith("bc1qb");
    expect(getBackfillState).not.toHaveBeenCalledWith("bc1qc");
  });

  it("round-robins maintenance starting from hacker_poll_index", async () => {
    const hackers = [{ address: "bc1qa" }, { address: "bc1qb" }];
    const store = mockStore({
      listHackersCached: vi.fn().mockResolvedValue(hackers),
      getBackfillState: vi.fn().mockResolvedValue({ backfillComplete: true }),
      getSyncState: vi.fn().mockResolvedValue(null),
      getSourceSync: vi.fn().mockResolvedValue({ lastSyncAt: new Date().toISOString() }),
      claimNextHackerPollIndex: vi.fn().mockResolvedValue(1),
      getCrawlEnqueueCandidates: vi.fn().mockResolvedValue([]),
      listDownstreamForPoll: vi.fn().mockResolvedValue([]),
    });

    await scheduleDownstreamCrawl(store, baseConfig(), unlimitedBudget, 0);

    expect(store.enqueueJobIfAbsent).toHaveBeenCalledWith(
      "poll_hacker_address",
      { address: "bc1qb" },
      JOB_PRIORITY.POLL_HACKER,
      undefined,
      { address: "bc1qb" },
    );
    expect(store.claimNextHackerPollIndex).toHaveBeenCalledWith(2);
  });

  it("enqueues backfill heal for backfilling hacker on maintenance tick", async () => {
    const addr = "bc1qhack";
    const store = mockStore({
      listHackersCached: vi.fn().mockResolvedValue([{ address: addr }]),
      getAddress: vi.fn().mockResolvedValue({ address: addr, expandStatus: "backfilling" }),
      getBackfillState: vi.fn().mockResolvedValue({
        payload: { chainCursor: "txabc", pagesExhausted: false },
        backfillComplete: false,
        lastBackfillAuditAt: null,
        chainTxCountAtAudit: null,
      }),
      getSourceSync: vi.fn().mockResolvedValue({ lastSyncAt: new Date().toISOString() }),
      claimNextHackerPollIndex: vi.fn().mockResolvedValue(0),
      getCrawlEnqueueCandidates: vi.fn().mockResolvedValue([]),
      listDownstreamForPoll: vi.fn().mockResolvedValue([]),
    });

    await scheduleDownstreamCrawl(store, baseConfig(), unlimitedBudget, 0);

    expect(store.enqueueJobIfAbsent).toHaveBeenCalledWith(
      "backfill_hacker_address",
      expect.objectContaining({ address: addr, chainCursor: "txabc" }),
      JOB_PRIORITY.BACKFILL_HACKER,
      undefined,
      expect.objectContaining({ ...BACKFILL_DEDUPE, address: addr }),
    );
  });

  it("refills one pending hacker backfill when under the global cap", async () => {
    const addr = "bc1qpending";
    const store = mockStore({
      incrementMaintenanceCronCounter: vi.fn().mockResolvedValue(7),
      listHackersCached: vi.fn().mockResolvedValue([{ address: addr }]),
      getAddress: vi.fn().mockResolvedValue({ address: addr, expandStatus: "pending" }),
      getBackfillState: vi.fn().mockResolvedValue({ payload: null, backfillComplete: false }),
      getSourceSync: vi.fn().mockResolvedValue({ lastSyncAt: new Date().toISOString() }),
      countActiveJobs: vi.fn().mockResolvedValue(1),
      claimNextHackerPollIndex: vi.fn().mockResolvedValue(0),
      getCrawlEnqueueCandidates: vi.fn().mockResolvedValue([]),
      listDownstreamForPoll: vi.fn().mockResolvedValue([]),
    });

    await scheduleDownstreamCrawl(store, baseConfig(), unlimitedBudget, 0);

    expect(store.enqueueJobIfAbsent).toHaveBeenCalledWith(
      "backfill_hacker_address",
      { address: addr },
      JOB_PRIORITY.BACKFILL_HACKER,
      undefined,
      expect.objectContaining({ ...BACKFILL_DEDUPE, address: addr }),
    );
  });

  it("does not refill backfill when the global cap is reached", async () => {
    const addr = "bc1qpending";
    const store = mockStore({
      incrementMaintenanceCronCounter: vi.fn().mockResolvedValue(7),
      listHackersCached: vi.fn().mockResolvedValue([{ address: addr }]),
      getAddress: vi.fn().mockResolvedValue({ address: addr, expandStatus: "pending" }),
      getSourceSync: vi.fn().mockResolvedValue({ lastSyncAt: new Date().toISOString() }),
      countActiveJobs: vi.fn().mockResolvedValue(3),
      claimNextHackerPollIndex: vi.fn().mockResolvedValue(0),
      getCrawlEnqueueCandidates: vi.fn().mockResolvedValue([]),
      listDownstreamForPoll: vi.fn().mockResolvedValue([]),
    });

    await scheduleDownstreamCrawl(store, baseConfig(), unlimitedBudget, 0);

    expect(store.enqueueJobIfAbsent).not.toHaveBeenCalledWith(
      "backfill_hacker_address",
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  it("skips crawl and poll enqueue when queue depth is at soft throttle threshold", async () => {
    const store = mockStore({
      getSchedulerState: vi.fn().mockResolvedValue({ queueSchedulingPaused: 0, pendingJobCount: 80 }),
      incrementMaintenanceCronCounter: vi.fn().mockResolvedValue(10),
      listHackersCached: vi.fn().mockResolvedValue([{ address: "bc1qa" }]),
      getBackfillState: vi.fn().mockResolvedValue({ backfillComplete: true }),
      getSyncState: vi.fn().mockResolvedValue(null),
      getSourceSync: vi.fn().mockResolvedValue({ lastSyncAt: new Date().toISOString() }),
      getCrawlEnqueueCandidates: vi.fn().mockResolvedValue([{ address: "bc1qdown" }]),
      listDownstreamForPoll: vi.fn().mockResolvedValue([{ address: "bc1qdown2" }]),
    });

    const stats = await scheduleDownstreamCrawl(store, baseConfig(), unlimitedBudget, 0);

    expect(stats.throttled).toBe(true);
    expect(stats.crawlEnqueued).toBe(0);
    expect(stats.pollEnqueued).toBe(0);
    expect(store.getCrawlEnqueueCandidates).not.toHaveBeenCalled();
    expect(store.listDownstreamForPoll).not.toHaveBeenCalled();
    expect(store.pruneDoneJobs).toHaveBeenCalledOnce();
    expect(store.maybeRefreshSyncSnapshot).toHaveBeenCalledOnce();
    expect(store.enqueueJobIfAbsent).not.toHaveBeenCalledWith(
      "poll_hacker_address",
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
    expect(store.enqueueJobIfAbsent).not.toHaveBeenCalledWith(
      "refresh_live_balance",
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
    expect(store.enqueueJobIfAbsent).not.toHaveBeenCalledWith(
      "audit_hacker_backfill",
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  it("still enqueues backfill resume on a throttled maintenance tick", async () => {
    const addr = "bc1qhack";
    const store = mockStore({
      getSchedulerState: vi.fn().mockResolvedValue({ queueSchedulingPaused: 0, pendingJobCount: 80 }),
      incrementMaintenanceCronCounter: vi.fn().mockResolvedValue(10),
      listHackersCached: vi.fn().mockResolvedValue([{ address: addr }]),
      getAddress: vi.fn().mockResolvedValue({ address: addr, expandStatus: "backfilling" }),
      getBackfillState: vi.fn().mockResolvedValue({
        payload: { chainCursor: "txabc", pagesExhausted: false },
        backfillComplete: false,
        lastBackfillAuditAt: null,
        chainTxCountAtAudit: null,
      }),
      getSourceSync: vi.fn().mockResolvedValue({ lastSyncAt: new Date().toISOString() }),
      claimNextHackerPollIndex: vi.fn().mockResolvedValue(0),
      getCrawlEnqueueCandidates: vi.fn().mockResolvedValue([{ address: "bc1qdown" }]),
      listDownstreamForPoll: vi.fn().mockResolvedValue([{ address: "bc1qdown2" }]),
    });

    const stats = await scheduleDownstreamCrawl(store, baseConfig(), unlimitedBudget, 0);

    expect(stats.throttled).toBe(true);
    expect(stats.crawlEnqueued).toBe(0);
    expect(store.enqueueJobIfAbsent).toHaveBeenCalledWith(
      "backfill_hacker_address",
      expect.objectContaining({ address: addr, chainCursor: "txabc" }),
      JOB_PRIORITY.BACKFILL_HACKER,
      undefined,
      expect.objectContaining({ ...BACKFILL_DEDUPE, address: addr }),
    );
    expect(store.enqueueJobIfAbsent).not.toHaveBeenCalledWith(
      "refresh_live_balance",
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  it("enqueues crawl and poll when queue depth is below soft throttle threshold", async () => {
    const store = mockStore({
      getSchedulerState: vi.fn().mockResolvedValue({ queueSchedulingPaused: 0, pendingJobCount: 10 }),
      incrementMaintenanceCronCounter: vi.fn().mockResolvedValue(11),
      listHackersCached: vi.fn().mockResolvedValue([{ address: "bc1qh1" }]),
      claimNextHackerPollIndex: vi.fn().mockResolvedValue(0),
      getSourceSync: vi.fn().mockResolvedValue({ lastSyncAt: new Date().toISOString() }),
      getCrawlEnqueueCandidates: vi.fn().mockResolvedValue([{ address: "bc1qdown" }]),
      listDownstreamForPoll: vi.fn().mockResolvedValue([{ address: "bc1qdown2" }]),
      enqueueJobIfAbsent: vi
        .fn()
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(2),
    });

    const stats = await scheduleDownstreamCrawl(store, baseConfig(), unlimitedBudget, 0);

    expect(stats.throttled).toBe(false);
    expect(stats.crawlEnqueued).toBe(1);
    expect(stats.pollEnqueued).toBe(1);
    expect(store.getCrawlEnqueueCandidates).toHaveBeenCalledWith("bc1qh1", 5, 5, 1000);
    expect(store.listDownstreamForPoll).toHaveBeenCalled();
  });

  it("does not enqueue external sync while the queue is throttled", async () => {
    const store = mockStore({
      getSchedulerState: vi.fn().mockResolvedValue({ queueSchedulingPaused: 0, pendingJobCount: 80 }),
      getSourceSync: vi.fn().mockResolvedValue(null),
      listHackersCached: vi.fn().mockResolvedValue([]),
    });

    await scheduleDownstreamCrawl(store, baseConfig(), unlimitedBudget, 0);

    expect(store.enqueueJobIfAbsent).not.toHaveBeenCalledWith(
      "sync_coldcardwatch",
      expect.anything(),
      expect.anything(),
    );
    expect(store.enqueueJobIfAbsent).not.toHaveBeenCalledWith(
      "sync_vercel_trackers",
      expect.anything(),
      expect.anything(),
    );
    expect(store.enqueueJobIfAbsent).not.toHaveBeenCalledWith(
      "sync_bitquery_coldcard",
      expect.anything(),
      expect.anything(),
    );
  });

  it("enqueues external sync when the interval is due and the queue is under the throttle", async () => {
    const store = mockStore({
      getSchedulerState: vi.fn().mockResolvedValue({ queueSchedulingPaused: 0, pendingJobCount: 10 }),
      getSourceSync: vi.fn().mockResolvedValue(null),
      listHackersCached: vi.fn().mockResolvedValue([]),
      incrementMaintenanceCronCounter: vi.fn().mockResolvedValue(1),
    });

    await scheduleDownstreamCrawl(store, baseConfig(), unlimitedBudget, 0);

    expect(store.enqueueJobIfAbsent).toHaveBeenCalledWith(
      "sync_coldcardwatch",
      {},
      JOB_PRIORITY.SYNC_COLDCARDWATCH,
    );
    expect(store.enqueueJobIfAbsent).toHaveBeenCalledWith(
      "sync_vercel_trackers",
      {},
      JOB_PRIORITY.SYNC_VERCEL_TRACKERS,
    );
    expect(store.enqueueJobIfAbsent).toHaveBeenCalledWith(
      "sync_bitquery_coldcard",
      {},
      JOB_PRIORITY.SYNC_BITQUERY_COLDCARD,
    );
  });

  it("skips enqueue when D1 write quota is blocked", async () => {
    const store = mockStore({
      isD1QuotaBlocked: vi.fn().mockImplementation(async (kind?: string) => kind === "write"),
    });

    const stats = await scheduleDownstreamCrawl(store, baseConfig(), unlimitedBudget, 0);

    expect(stats.skipNonCritical).toBe(true);
    expect(stats.crawlEnqueued).toBe(0);
    expect(store.enqueueJobIfAbsent).not.toHaveBeenCalled();
  });
});

describe("scheduleBtcUsdPriceRefresh", () => {
  beforeEach(() => {
    vi.mocked(fetchMempoolBtcUsd).mockReset();
    vi.mocked(fetchMempoolBtcUsd).mockResolvedValue({
      usd: 65000,
      at: new Date().toISOString(),
    });
  });

  it("fetches and stores when no price is stored", async () => {
    const store = mockStore({
      getBtcUsdPrice: vi.fn().mockResolvedValue(null),
    });

    const mode = await scheduleBtcUsdPriceRefresh(store, mockRouter, baseConfig(), unlimitedBudget, 0);

    expect(mode).toBe("inline");

    expect(store.setBtcUsdRefreshAttemptAt).toHaveBeenCalledOnce();
    expect(fetchMempoolBtcUsd).toHaveBeenCalledWith("https://mempool.space/api", store);
    expect(store.setBtcUsdPrice).toHaveBeenCalledWith(65000, expect.any(String));
    expect(store.enqueueJobIfAbsent).not.toHaveBeenCalled();
  });

  it("fetches when price is stale and no recent attempt", async () => {
    const staleAt = new Date(Date.now() - 120_000).toISOString();
    const store = mockStore({
      getBtcUsdPrice: vi.fn().mockResolvedValue({ usd: 64000, at: staleAt }),
      getSchedulerState: vi.fn().mockResolvedValue(null),
    });

    await scheduleBtcUsdPriceRefresh(store, mockRouter, baseConfig(), unlimitedBudget, 0);

    expect(fetchMempoolBtcUsd).toHaveBeenCalledOnce();
    expect(store.setBtcUsdPrice).toHaveBeenCalled();
  });

  it("skips when price is fresh", async () => {
    const freshAt = new Date().toISOString();
    const store = mockStore({
      getBtcUsdPrice: vi.fn().mockResolvedValue({ usd: 64000, at: freshAt }),
    });

    const mode = await scheduleBtcUsdPriceRefresh(store, mockRouter, baseConfig(), unlimitedBudget, 0);

    expect(mode).toBe("fresh");

    expect(fetchMempoolBtcUsd).not.toHaveBeenCalled();
    expect(store.setBtcUsdPrice).not.toHaveBeenCalled();
    expect(store.setBtcUsdRefreshAttemptAt).not.toHaveBeenCalled();
  });

  it("skips fetch when attempt is within interval (hourly gate)", async () => {
    const staleAt = new Date(Date.now() - 120_000).toISOString();
    const recentAttempt = new Date(Date.now() - 30_000).toISOString();
    const store = mockStore({
      getBtcUsdPrice: vi.fn().mockResolvedValue({ usd: 64000, at: staleAt }),
      getSchedulerState: vi.fn().mockResolvedValue({ btcUsdRefreshAttemptAt: recentAttempt }),
    });

    await scheduleBtcUsdPriceRefresh(store, mockRouter, baseConfig(), unlimitedBudget, 0);

    expect(fetchMempoolBtcUsd).not.toHaveBeenCalled();
    expect(store.setBtcUsdPrice).not.toHaveBeenCalled();
    expect(store.setBtcUsdRefreshAttemptAt).not.toHaveBeenCalled();
  });

  it("keeps last price when fetch throws", async () => {
    vi.mocked(fetchMempoolBtcUsd).mockRejectedValue(new Error("network error"));
    const store = mockStore({
      getBtcUsdPrice: vi.fn().mockResolvedValue(null),
    });

    await scheduleBtcUsdPriceRefresh(store, mockRouter, baseConfig(), unlimitedBudget, 0);

    expect(store.setBtcUsdRefreshAttemptAt).toHaveBeenCalledOnce();
    expect(store.setBtcUsdPrice).not.toHaveBeenCalled();
  });

  it("does not retry fetch within interval after failure", async () => {
    vi.mocked(fetchMempoolBtcUsd).mockRejectedValue(new Error("network error"));
    const staleAt = new Date(Date.now() - 120_000).toISOString();
    let attemptAt: string | null = null;
    const store = mockStore({
      getBtcUsdPrice: vi.fn().mockResolvedValue({ usd: 64000, at: staleAt }),
      getSchedulerState: vi.fn().mockImplementation(async () =>
        attemptAt ? { btcUsdRefreshAttemptAt: attemptAt } : null,
      ),
      setBtcUsdRefreshAttemptAt: vi.fn().mockImplementation(async (at: string) => {
        attemptAt = at;
      }),
    });

    await scheduleBtcUsdPriceRefresh(store, mockRouter, baseConfig(), unlimitedBudget, 0);
    await scheduleBtcUsdPriceRefresh(store, mockRouter, baseConfig(), unlimitedBudget, 0);

    expect(fetchMempoolBtcUsd).toHaveBeenCalledOnce();
    expect(store.setBtcUsdPrice).not.toHaveBeenCalled();
  });

  it("skips when D1 write quota is blocked", async () => {
    const store = mockStore({
      isD1QuotaBlocked: vi.fn().mockImplementation(async (kind?: string) => kind === "write"),
    });

    const mode = await scheduleBtcUsdPriceRefresh(store, mockRouter, baseConfig(), unlimitedBudget, 0);

    expect(mode).toBe("skip");
    expect(fetchMempoolBtcUsd).not.toHaveBeenCalled();
    expect(store.enqueueJobIfAbsent).not.toHaveBeenCalled();
  });
});
