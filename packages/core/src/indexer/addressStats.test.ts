import { describe, expect, it, vi } from "vitest";
import { openDatabase, runMigrations, Store } from "@cointrace/db";
import type { ChainAddressStats } from "../chain/types.js";
import {
  applyAddressStats,
  canSkipAddressTxsPoll,
  lastObservedTxCountPatch,
  liveBalanceSatsFromStats,
  observedTxCountFromStats,
  shouldEnqueueRefreshLiveBalance,
} from "./addressStats.js";

const stats = (overrides: Partial<ChainAddressStats["chain_stats"]> = {}, mempool?: ChainAddressStats["mempool_stats"]): ChainAddressStats => ({
  chain_stats: {
    funded_txo_sum: 1000,
    spent_txo_sum: 400,
    tx_count: 10,
    ...overrides,
  },
  ...(mempool ? { mempool_stats: mempool } : {}),
});

describe("address stats helpers", () => {
  it("computes live balance from chain plus mempool sums", () => {
    expect(
      liveBalanceSatsFromStats(
        stats({}, { funded_txo_sum: 50, spent_txo_sum: 10, tx_count: 1 }),
      ),
    ).toBe(640);
  });

  it("treats missing mempool_stats as zero for balance and count", () => {
    expect(liveBalanceSatsFromStats(stats())).toBe(600);
    expect(observedTxCountFromStats(stats())).toBe(10);
  });

  it("adds mempool tx_count to observed total", () => {
    expect(observedTxCountFromStats(stats({}, { funded_txo_sum: 0, spent_txo_sum: 0, tx_count: 2 }))).toBe(12);
    expect(observedTxCountFromStats(stats({}, { funded_txo_sum: 0, spent_txo_sum: 0 }))).toBe(10);
  });

  it("writes live balance via applyAddressStats", async () => {
    const upsertAddress = vi.fn();
    const store = { upsertAddress } as unknown as Store;
    const result = await applyAddressStats(store, "bc1q", stats({ funded_txo_sum: 200, spent_txo_sum: 50, tx_count: 3 }));
    expect(result.liveBalanceSats).toBe(150);
    expect(result.observedTxCount).toBe(3);
    expect(upsertAddress).toHaveBeenCalledWith(
      expect.objectContaining({
        address: "bc1q",
        liveBalanceSats: 150,
        liveBalanceAt: expect.any(String),
      }),
    );
  });

  it("skips /txs only when lastSeen and stored count both match", () => {
    expect(
      canSkipAddressTxsPoll({ lastSeenTxid: "tip", lastObservedTxCount: 10, observedTxCount: 10 }),
    ).toBe(true);
    expect(
      canSkipAddressTxsPoll({ lastSeenTxid: null, lastObservedTxCount: 10, observedTxCount: 10 }),
    ).toBe(false);
    expect(
      canSkipAddressTxsPoll({ lastSeenTxid: "tip", lastObservedTxCount: null, observedTxCount: 10 }),
    ).toBe(false);
    expect(
      canSkipAddressTxsPoll({ lastSeenTxid: "tip", lastObservedTxCount: 9, observedTxCount: 10 }),
    ).toBe(false);
  });

  it("patches lastObservedTxCount only when defined", () => {
    expect(lastObservedTxCountPatch(7)).toEqual({ lastObservedTxCount: 7 });
    expect(lastObservedTxCountPatch(undefined)).toEqual({});
  });

  it("skips refresh enqueue when poll or audit will fetch stats", () => {
    expect(shouldEnqueueRefreshLiveBalance({ balanceStale: true, pollDue: true, auditDue: false })).toBe(false);
    expect(shouldEnqueueRefreshLiveBalance({ balanceStale: true, pollDue: false, auditDue: true })).toBe(false);
    expect(shouldEnqueueRefreshLiveBalance({ balanceStale: true, pollDue: false, auditDue: false })).toBe(true);
    expect(shouldEnqueueRefreshLiveBalance({ balanceStale: false, pollDue: false, auditDue: false })).toBe(false);
  });

  it("records a flagged hacker when live balance moves by at least minExpandSats", async () => {
    const { sqlite, db } = openDatabase(":memory:");
    runMigrations(sqlite);
    const store = new Store(db);
    await store.upsertAddress({
      address: "hack1",
      role: "hacker",
      isFlaggedHacker: true,
      hopFromHacker: 0,
      liveBalanceSats: 500_000,
    });
    await applyAddressStats(
      store,
      "hack1",
      stats({ funded_txo_sum: 200_000, spent_txo_sum: 0, tx_count: 4 }),
      { minExpandSats: 100_000 },
    );
    await store.flushRecentHackerActivity(5);
    const recent = await store.getRecentHackersActivity();
    expect(recent).toEqual([
      expect.objectContaining({ address: "hack1", victims: 0, downstream: 0, moved: 1 }),
    ]);
    expect((await store.getAddress("hack1"))?.lastGraphActivityAt).toEqual(expect.any(String));
  });

  it("bumps lastGraphActivityAt when balance is unchanged and does not count moved", async () => {
    const { sqlite, db } = openDatabase(":memory:");
    runMigrations(sqlite);
    const store = new Store(db);
    await store.upsertAddress({
      address: "hack1",
      role: "hacker",
      isFlaggedHacker: true,
      hopFromHacker: 0,
      liveBalanceSats: 600,
    });
    const rootsSpy = vi.spyOn(store, "findRootHackersForSpenders");
    await applyAddressStats(store, "hack1", stats(), { minExpandSats: 100_000, previousObservedTxCount: 10 });
    await store.flushRecentHackerActivity(5);
    expect(await store.getRecentHackersActivity()).toEqual([]);
    expect((await store.getAddress("hack1"))?.lastGraphActivityAt).toEqual(expect.any(String));
    expect(rootsSpy).not.toHaveBeenCalled();
  });

  it("ignores balance noise below minExpandSats", async () => {
    const { sqlite, db } = openDatabase(":memory:");
    runMigrations(sqlite);
    const store = new Store(db);
    await store.upsertAddress({
      address: "hack1",
      role: "hacker",
      isFlaggedHacker: true,
      hopFromHacker: 0,
      liveBalanceSats: 500_000,
    });
    await applyAddressStats(
      store,
      "hack1",
      stats({ funded_txo_sum: 450_000, spent_txo_sum: 0, tx_count: 4 }),
      { minExpandSats: 100_000 },
    );
    await store.flushRecentHackerActivity(5);
    expect(await store.getRecentHackersActivity()).toEqual([]);
  });

  it("records a tx-count increase and attributes a downstream address to its root", async () => {
    const { sqlite, db } = openDatabase(":memory:");
    runMigrations(sqlite);
    const store = new Store(db);
    await store.upsertAddress({
      address: "hack1",
      role: "hacker",
      isFlaggedHacker: true,
      hopFromHacker: 0,
      liveBalanceSats: 600,
    });
    await store.upsertAddress({
      address: "down1",
      role: "downstream",
      hopFromHacker: 1,
      liveBalanceSats: 1_000_000,
    });
    await store.upsertEdge({
      fromAddress: "hack1",
      toAddress: "down1",
      txid: "fund",
      amountSats: 1_000_000,
      direction: "out_from_hacker",
      hopFromHacker: 1,
    });
    await store.upsertSyncState("hack1", { lastSeenTxid: "tip", lastObservedTxCount: 10 });

    await applyAddressStats(store, "hack1", stats({ tx_count: 11 }), {
      minExpandSats: 100_000,
      previousObservedTxCount: 10,
    });
    await applyAddressStats(
      store,
      "down1",
      stats({ funded_txo_sum: 400_000, spent_txo_sum: 0, tx_count: 2 }),
      { minExpandSats: 100_000 },
    );
    await store.flushRecentHackerActivity(5);

    const recent = await store.getRecentHackersActivity();
    expect(recent).toEqual([
      expect.objectContaining({ address: "hack1", moved: 2 }),
    ]);
  });
});
