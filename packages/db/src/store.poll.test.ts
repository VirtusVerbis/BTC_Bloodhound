import { describe, expect, it } from "vitest";
import { openDatabase, runMigrations, Store } from "./index.js";

describe("listDownstreamForPoll", () => {
  it("reserves a stale slot ahead of never-polled addresses", async () => {
    const { sqlite, db } = openDatabase(":memory:");
    runMigrations(sqlite);
    const store = new Store(db);

    await store.upsertAddress({
      address: "recent",
      role: "downstream",
      hopFromHacker: 1,
      expandStatus: "expanded",
    });
    await store.upsertAddress({
      address: "stale",
      role: "downstream",
      hopFromHacker: 1,
      expandStatus: "expanded",
    });
    await store.upsertSyncState("recent", { lastSeenTxid: "tx1" });
    sqlite
      .prepare("UPDATE sync_state SET last_polled_at = ? WHERE address = ?")
      .run("2020-01-01T00:00:00.000Z", "recent");

    const due = await store.listDownstreamForPoll(10, 5, 600);
    expect(due.map((r) => r.address)).toEqual(["recent", "stale"]);
  });

  it("reserves the single poll slot for the highest-inbound stale address", async () => {
    const { sqlite, db } = openDatabase(":memory:");
    runMigrations(sqlite);
    const store = new Store(db);

    await store.upsertAddress({
      address: "never",
      role: "downstream",
      hopFromHacker: 1,
      expandStatus: "expanded",
    });
    await store.upsertAddress({
      address: "small-stale",
      role: "downstream",
      hopFromHacker: 1,
      expandStatus: "expanded",
    });
    await store.upsertAddress({
      address: "whale-stale",
      role: "downstream",
      hopFromHacker: 1,
      expandStatus: "expanded",
    });
    await store.upsertSyncState("small-stale", { lastSeenTxid: "tx1" });
    await store.upsertSyncState("whale-stale", { lastSeenTxid: "tx2" });
    sqlite.prepare("UPDATE sync_state SET last_polled_at = ? WHERE address = ?").run("2020-01-01T00:00:00.000Z", "small-stale");
    sqlite.prepare("UPDATE sync_state SET last_polled_at = ? WHERE address = ?").run("2020-06-01T00:00:00.000Z", "whale-stale");
    sqlite.prepare("UPDATE addresses SET inbound_sats = ? WHERE address = ?").run(1_000, "small-stale");
    sqlite.prepare("UPDATE addresses SET inbound_sats = ? WHERE address = ?").run(4_000_000, "whale-stale");
    sqlite.prepare("UPDATE addresses SET inbound_sats = ? WHERE address = ?").run(9_000_000, "never");

    expect((await store.listDownstreamForPoll(1, 5, 600)).map((r) => r.address)).toEqual(["whale-stale"]);
  });

  it("countDownstreamPollDue matches poll-eligible downstream nodes", async () => {
    const { sqlite, db } = openDatabase(":memory:");
    runMigrations(sqlite);
    const store = new Store(db);

    await store.upsertAddress({
      address: "due",
      role: "downstream",
      hopFromHacker: 1,
      expandStatus: "expanded",
    });
    await store.upsertAddress({
      address: "recent",
      role: "downstream",
      hopFromHacker: 1,
      expandStatus: "expanded",
    });
    await store.upsertSyncState("recent", { lastSeenTxid: "tx1" });
    sqlite
      .prepare("UPDATE sync_state SET last_polled_at = ? WHERE address = ?")
      .run(new Date().toISOString(), "recent");

    expect(await store.countDownstreamPollDue(5, 600)).toBe(1);
    expect((await store.listDownstreamForPoll(10, 5, 600)).map((r) => r.address)).toEqual(["due"]);
  });

  it("countDownstreamPollDue matches listDownstreamForPoll for mixed poll states", async () => {
    const { sqlite, db } = openDatabase(":memory:");
    runMigrations(sqlite);
    const store = new Store(db);

    await store.upsertAddress({
      address: "never-polled",
      role: "downstream",
      hopFromHacker: 1,
      expandStatus: "expanded",
    });
    await store.upsertAddress({
      address: "stale-poll",
      role: "downstream",
      hopFromHacker: 1,
      expandStatus: "expanded",
    });
    await store.upsertAddress({
      address: "recent-poll",
      role: "downstream",
      hopFromHacker: 1,
      expandStatus: "expanded",
    });
    await store.upsertSyncState("stale-poll", { lastSeenTxid: "tx1" });
    await store.upsertSyncState("recent-poll", { lastSeenTxid: "tx2" });
    sqlite
      .prepare("UPDATE sync_state SET last_polled_at = ? WHERE address = ?")
      .run("2020-01-01T00:00:00.000Z", "stale-poll");
    sqlite
      .prepare("UPDATE sync_state SET last_polled_at = ? WHERE address = ?")
      .run(new Date().toISOString(), "recent-poll");

    const listed = await store.listDownstreamForPoll(10, 5, 600);
    expect(listed.map((r) => r.address).sort()).toEqual(["never-polled", "stale-poll"]);
    expect(await store.countDownstreamPollDue(5, 600)).toBe(2);
  });

  it("countDownstreamPollDue matches list for minExpandSats with mixed inbound and recent poll", async () => {
    const { sqlite, db } = openDatabase(":memory:");
    runMigrations(sqlite);
    const store = new Store(db);

    await store.upsertAddress({
      address: "under",
      role: "downstream",
      hopFromHacker: 1,
      expandStatus: "pending",
    });
    await store.upsertAddress({
      address: "over",
      role: "downstream",
      hopFromHacker: 1,
      expandStatus: "expanded",
    });
    await store.upsertAddress({
      address: "recent-over",
      role: "downstream",
      hopFromHacker: 1,
      expandStatus: "expanded",
    });
    await store.upsertEdge({
      fromAddress: "hack1",
      toAddress: "under",
      txid: "txu",
      amountSats: 50_000,
      direction: "out_from_hacker",
    });
    await store.upsertEdge({
      fromAddress: "hack1",
      toAddress: "over",
      txid: "txo",
      amountSats: 150_000,
      direction: "out_from_hacker",
    });
    await store.upsertEdge({
      fromAddress: "hack1",
      toAddress: "recent-over",
      txid: "txr",
      amountSats: 200_000,
      direction: "out_from_hacker",
    });
    await store.upsertSyncState("recent-over", { lastSeenTxid: "tx1" });
    sqlite
      .prepare("UPDATE sync_state SET last_polled_at = ? WHERE address = ?")
      .run(new Date().toISOString(), "recent-over");

    const listed = await store.listDownstreamForPoll(10, 5, 600, 100_000);
    expect(listed.map((r) => r.address)).toEqual(["over"]);
    expect(await store.countDownstreamPollDue(5, 600, 100_000)).toBe(1);
  });

  it("excludes nodes at max crawl depth", async () => {
    const { sqlite, db } = openDatabase(":memory:");
    runMigrations(sqlite);
    const store = new Store(db);

    await store.upsertAddress({
      address: "deep",
      role: "downstream",
      hopFromHacker: 5,
      expandStatus: "expanded",
    });

    const due = await store.listDownstreamForPoll(10, 5, 600);
    expect(due).toHaveLength(0);
  });

  it("getDownstreamMonitorStatsCached reuses poll due count when cache is fresh", async () => {
    const { sqlite, db } = openDatabase(":memory:");
    runMigrations(sqlite);
    const store = new Store(db);

    await store.upsertAddress({
      address: "due",
      role: "downstream",
      hopFromHacker: 1,
      expandStatus: "expanded",
    });
    await store.reconcileDownstreamTreeCount(5);

    const first = await store.getDownstreamMonitorStatsCached(5, 600);
    expect(first.downstreamPollDueCount).toBe(1);

    sqlite
      .prepare(
        "UPDATE scheduler_state SET downstream_poll_due_count = 999, downstream_poll_due_at = ? WHERE id = 1",
      )
      .run(new Date().toISOString());
    store.clearSchedulerStateCache();

    const cached = await store.getDownstreamMonitorStatsCached(5, 600);
    expect(cached.downstreamPollDueCount).toBe(999);
  });

  it("getDownstreamMonitorStatsCached recomputes when monitor snapshot is dirty", async () => {
    const { sqlite, db } = openDatabase(":memory:");
    runMigrations(sqlite);
    const store = new Store(db);

    await store.upsertAddress({
      address: "due",
      role: "downstream",
      hopFromHacker: 1,
      expandStatus: "expanded",
    });
    await store.reconcileDownstreamTreeCount(5);
    await store.getDownstreamMonitorStatsCached(5, 600);

    sqlite
      .prepare("UPDATE scheduler_state SET downstream_poll_due_count = 999 WHERE id = 1")
      .run();
    await store.markMonitorSnapshotDirty();

    const refreshed = await store.getDownstreamMonitorStatsCached(5, 600, { forceRefresh: true });
    expect(refreshed.downstreamPollDueCount).toBe(1);
  });

  it("getDownstreamMonitorStatsCached recomputes when cache TTL expires", async () => {
    const { sqlite, db } = openDatabase(":memory:");
    runMigrations(sqlite);
    const store = new Store(db);

    await store.upsertAddress({
      address: "due",
      role: "downstream",
      hopFromHacker: 1,
      expandStatus: "expanded",
    });
    await store.reconcileDownstreamTreeCount(5);
    await store.getDownstreamMonitorStatsCached(5, 600);

    sqlite
      .prepare(
        "UPDATE scheduler_state SET downstream_poll_due_count = 999, downstream_poll_due_at = ? WHERE id = 1",
      )
      .run("2020-01-01T00:00:00.000Z");
    store.clearSchedulerStateCache();

    const refreshed = await store.getDownstreamMonitorStatsCached(5, 600);
    expect(refreshed.downstreamPollDueCount).toBe(1);
  });

  it("touchSyncPoll decrements poll due count when cache is fresh", async () => {
    const { sqlite, db } = openDatabase(":memory:");
    runMigrations(sqlite);
    const store = new Store(db);

    await store.upsertAddress({
      address: "due",
      role: "downstream",
      hopFromHacker: 1,
      expandStatus: "expanded",
    });
    await store.reconcileDownstreamTreeCount(5);
    await store.getDownstreamMonitorStatsCached(5, 600);
    expect((await store.getDownstreamMonitorStatsCached(5, 600)).downstreamPollDueCount).toBe(1);

    await store.touchSyncPoll("due");

    expect((await store.getDownstreamMonitorStatsCached(5, 600)).downstreamPollDueCount).toBe(0);
    const state = await store.getSchedulerState();
    expect(state?.monitorSnapshotDirty).toBe(0);
  });

  it("upsertSyncState decrements poll due count when cache is fresh", async () => {
    const { sqlite, db } = openDatabase(":memory:");
    runMigrations(sqlite);
    const store = new Store(db);

    await store.upsertAddress({
      address: "due",
      role: "downstream",
      hopFromHacker: 1,
      expandStatus: "expanded",
    });
    await store.reconcileDownstreamTreeCount(5);
    await store.getDownstreamMonitorStatsCached(5, 600);
    expect((await store.getDownstreamMonitorStatsCached(5, 600)).downstreamPollDueCount).toBe(1);

    await store.upsertSyncState("due", { lastSeenTxid: "tx1", lastBlockHeight: 100 });

    expect((await store.getDownstreamMonitorStatsCached(5, 600)).downstreamPollDueCount).toBe(0);
    const state = await store.getSchedulerState();
    expect(state?.monitorSnapshotDirty).toBe(0);
  });

  it("upsertAddressesBatch increments poll due count without marking monitor dirty when cache is fresh", async () => {
    const { sqlite, db } = openDatabase(":memory:");
    runMigrations(sqlite);
    const store = new Store(db);

    await store.reconcileDownstreamTreeCount(5);
    await store.getDownstreamMonitorStatsCached(5, 600);
    expect((await store.getDownstreamMonitorStatsCached(5, 600)).downstreamPollDueCount).toBe(0);

    await store.upsertAddressesBatch([
      {
        address: "newdown",
        role: "downstream",
        hopFromHacker: 1,
        expandStatus: "expanded",
      },
    ]);

    expect((await store.getDownstreamMonitorStatsCached(5, 600)).downstreamPollDueCount).toBe(1);
    const state = await store.getSchedulerState();
    expect(state?.monitorSnapshotDirty).toBe(0);
  });

  it("upsertAddress increments poll due count when node becomes poll-eligible", async () => {
    const { sqlite, db } = openDatabase(":memory:");
    runMigrations(sqlite);
    const store = new Store(db);

    await store.reconcileDownstreamTreeCount(5);
    await store.getDownstreamMonitorStatsCached(5, 600);

    await store.upsertAddress({
      address: "newdown",
      role: "downstream",
      hopFromHacker: 1,
      expandStatus: "expanded",
    });

    expect((await store.getDownstreamMonitorStatsCached(5, 600)).downstreamPollDueCount).toBe(1);
    const state = await store.getSchedulerState();
    expect(state?.monitorSnapshotDirty).toBe(0);
  });

  it("getDownstreamMonitorStatsCached recomputes when minExpandSats cache param mismatches", async () => {
    const { sqlite, db } = openDatabase(":memory:");
    runMigrations(sqlite);
    const store = new Store(db);

    await store.upsertAddress({
      address: "small",
      role: "downstream",
      hopFromHacker: 1,
      expandStatus: "expanded",
    });
    sqlite.prepare("UPDATE addresses SET inbound_sats = 50000 WHERE address = 'small'").run();
    await store.reconcileDownstreamTreeCount(5);
    await store.getDownstreamMonitorStatsCached(5, 600, { minExpandSats: 0 });
    expect((await store.getDownstreamMonitorStatsCached(5, 600, { minExpandSats: 0 })).downstreamPollDueCount).toBe(
      1,
    );

    const withFloor = await store.getDownstreamMonitorStatsCached(5, 600, { minExpandSats: 100_000 });
    expect(withFloor.downstreamPollDueCount).toBe(0);
    expect((await store.getSchedulerState())?.downstreamPollMinExpandSats).toBe(100_000);
  });

  it("addInboundSats crossing minExpandSats adjusts poll due count when cache is fresh", async () => {
    const { sqlite, db } = openDatabase(":memory:");
    runMigrations(sqlite);
    const store = new Store(db);

    await store.ensurePollDueCacheParams(5, 600, 100_000);
    await store.upsertAddress({
      address: "bc1qdown",
      role: "downstream",
      hopFromHacker: 1,
      expandStatus: "expanded",
    });
    sqlite.prepare("UPDATE addresses SET inbound_sats = 90000 WHERE address = 'bc1qdown'").run();
    await store.reconcileDownstreamTreeCount(5);
    await store.getDownstreamMonitorStatsCached(5, 600, { minExpandSats: 100_000, forceRefresh: true });
    expect((await store.getDownstreamMonitorStatsCached(5, 600, { minExpandSats: 100_000 })).downstreamPollDueCount).toBe(
      0,
    );

    await store.addInboundSats("bc1qdown", 20_000);

    expect((await store.getSchedulerState())?.monitorSnapshotDirty).toBe(0);
    expect(
      (await store.getDownstreamMonitorStatsCached(5, 600, { minExpandSats: 100_000 })).downstreamPollDueCount,
    ).toBe(1);
  });

  it("addInboundSats crossing minExpandSats marks monitor snapshot dirty when cache is stale", async () => {
    const { sqlite, db } = openDatabase(":memory:");
    runMigrations(sqlite);
    const store = new Store(db);

    await store.ensurePollDueCacheParams(5, 600, 100_000);
    await store.upsertAddress({
      address: "bc1qdown",
      role: "downstream",
      hopFromHacker: 1,
      expandStatus: "expanded",
    });
    sqlite.prepare("UPDATE addresses SET inbound_sats = 90000 WHERE address = 'bc1qdown'").run();
    await store.reconcileDownstreamTreeCount(5);
    await store.getDownstreamMonitorStatsCached(5, 600, { minExpandSats: 100_000, forceRefresh: true });

    sqlite
      .prepare("UPDATE scheduler_state SET downstream_poll_due_at = ? WHERE id = 1")
      .run("2020-01-01T00:00:00.000Z");
    store.clearSchedulerStateCache();

    await store.addInboundSats("bc1qdown", 20_000);

    expect((await store.getSchedulerState())?.monitorSnapshotDirty).toBe(1);
    expect(
      (await store.getDownstreamMonitorStatsCached(5, 600, { minExpandSats: 100_000 })).downstreamPollDueCount,
    ).toBe(1);
    expect((await store.getSchedulerState())?.monitorSnapshotDirty).toBe(0);
  });

  it("addInboundSats crossing minExpandSats leaves the due count unchanged when recently polled", async () => {
    const { sqlite, db } = openDatabase(":memory:");
    runMigrations(sqlite);
    const store = new Store(db);

    await store.ensurePollDueCacheParams(5, 600, 100_000);
    await store.upsertAddress({
      address: "bc1qdown",
      role: "downstream",
      hopFromHacker: 1,
      expandStatus: "expanded",
    });
    sqlite.prepare("UPDATE addresses SET inbound_sats = 90000 WHERE address = 'bc1qdown'").run();
    await store.upsertSyncState("bc1qdown", { lastSeenTxid: "tx1" });
    await store.reconcileDownstreamTreeCount(5);
    await store.getDownstreamMonitorStatsCached(5, 600, { minExpandSats: 100_000, forceRefresh: true });

    await store.addInboundSats("bc1qdown", 20_000);

    expect((await store.getSchedulerState())?.monitorSnapshotDirty).toBe(0);
    expect(
      (await store.getDownstreamMonitorStatsCached(5, 600, { minExpandSats: 100_000 })).downstreamPollDueCount,
    ).toBe(0);
  });
});

describe("lastObservedTxCount", () => {
  it("persists on upsertSyncState and touchSyncPoll without clearing on a bare poll touch", async () => {
    const { sqlite, db } = openDatabase(":memory:");
    runMigrations(sqlite);
    const store = new Store(db);

    await store.upsertAddress({
      address: "bc1qobs",
      role: "hacker",
      hopFromHacker: 0,
      expandStatus: "expanded",
    });
    await store.upsertSyncState("bc1qobs", { lastSeenTxid: "tx1", lastObservedTxCount: 7 });
    expect((await store.getSyncState("bc1qobs"))?.lastObservedTxCount).toBe(7);

    await store.touchSyncPoll("bc1qobs");
    expect((await store.getSyncState("bc1qobs"))?.lastObservedTxCount).toBe(7);
    expect((await store.getSyncState("bc1qobs"))?.lastSeenTxid).toBe("tx1");

    await store.touchSyncPoll("bc1qobs", { lastObservedTxCount: 8 });
    expect((await store.getSyncState("bc1qobs"))?.lastObservedTxCount).toBe(8);
  });
});
