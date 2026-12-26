import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Monitor } from "../monitor.mjs";

test("registration validates names, timeouts, targets and duplicates", t => {
  const monitor = new Monitor();
  t.after(() => monitor.close());
  const sample = { name: "Checkout", target: "checkout", timeoutMs: 1000, mode: "sample" };
  assert.throws(() => monitor.register({ ...sample, name: null }), /between 1 and 60/);
  assert.throws(() => monitor.register({ ...sample, timeoutMs: 20 }), /timeout/);
  assert.throws(() => monitor.register({ ...sample, target: "unknown" }), /sample scenario/);
  assert.throws(() => monitor.register({ ...sample, mode: "live" }), /disabled/);
  assert.equal(monitor.register(sample), 1);
  assert.throws(() => monitor.register(sample), /already registered/);
});

test("records successes and failures, enforces cooldowns, and retains 100 checks", async t => {
  let now = Date.UTC(2026, 11, 4);
  const monitor = new Monitor({ now: () => now });
  t.after(() => monitor.close());
  const id = monitor.register({ name: "Checkout", target: "checkout", timeoutMs: 1500, mode: "sample" });
  assert.equal((await monitor.check(id)).status, 200);
  await assert.rejects(monitor.check(id), /recent check/);
  now += 1200;
  await assert.rejects(monitor.check(id), /next check/);
  now += 15000;
  assert.equal((await monitor.check(id)).failure, null);
  now += 15000;
  assert.equal((await monitor.check(id)).failure, "Simulated HTTP 503.");
  for (let i = 0; i < 100; i++) {
    now += 15000;
    await monitor.check(id);
  }
  assert.equal(monitor.history(id).length, 100);
  monitor.delete(id);
  assert.deepEqual(monitor.endpoints(), []);
  assert.deepEqual(monitor.history(id), []);
});

test("persists history across database reopen", async () => {
  const directory = mkdtempSync(join(tmpdir(), "api-monitor-"));
  const path = join(directory, "history.sqlite");
  try {
    let monitor = new Monitor({ path });
    const id = monitor.register({ name: "Search", target: "search", timeoutMs: 250, mode: "sample" });
    await monitor.check(id);
    monitor.close();
    monitor = new Monitor({ path });
    try {
      assert.equal(monitor.endpoints()[0].name, "Search");
      assert.equal(monitor.history(id)[0].status, 200);
    } finally {
      monitor.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("live endpoints use validated targets and pass the configured timeout", async t => {
  const allowedHosts = new Set(["status.example.com"]);
  const monitor = new Monitor({
    allowedHosts,
    probe: async (target, options) => {
      assert.equal(target, "https://status.example.com/health");
      assert.deepEqual(options, { allowedHosts, timeoutMs: 600 });
      return { status: 204, failure: null, latencyMs: 12 };
    },
  });
  t.after(() => monitor.close());
  const live = { name: "Status", timeoutMs: 600, mode: "live" };
  assert.throws(() => monitor.register({ ...live, target: "https://internal.example.com/" }), /approved hostname/);
  const id = monitor.register({ ...live, target: "https://status.example.com/health" });
  assert.equal((await monitor.check(id)).status, 204);
  assert.equal(monitor.history(id)[0].latency_ms, 12);
});

test("pause persists, preserves history, and excludes only scheduled checks", async () => {
  let now = 100000;
  const directory = mkdtempSync(join(tmpdir(), "api-monitor-"));
  const path = join(directory, "paused.sqlite");
  let monitor = new Monitor({ path, now: () => now });
  try {
    const catalog = monitor.register({ name: "Catalog", target: "catalog", timeoutMs: 1500, mode: "sample" });
    const search = monitor.register({ name: "Search", target: "search", timeoutMs: 1500, mode: "sample" });
    assert.equal(monitor.nextScheduled(60000), catalog);
    await monitor.check(catalog);
    assert.equal(monitor.nextScheduled(60000), search);
    monitor.setPaused(catalog, true);
    monitor.setPaused(search, true);
    now += 60000;
    assert.equal(monitor.nextScheduled(60000), undefined);
    assert.equal((await monitor.check(catalog)).status, 200);
    monitor.close();
    monitor = new Monitor({ path, now: () => now });
    assert.equal(monitor.endpoints()[0].paused, 1);
    assert.equal(monitor.history(catalog).length, 2);
    monitor.setPaused(search, false);
    assert.equal(monitor.nextScheduled(60000), search);
  } finally {
    monitor.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("upgrades the original database schema without changing stored checks", async () => {
  const directory = mkdtempSync(join(tmpdir(), "api-monitor-"));
  const path = join(directory, "legacy.sqlite");
  const legacy = new DatabaseSync(path);
  legacy.exec(`
    CREATE TABLE endpoints (id INTEGER PRIMARY KEY, name TEXT NOT NULL, target TEXT NOT NULL UNIQUE,
      timeout_ms INTEGER NOT NULL, mode TEXT NOT NULL, checks_run INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE checks (id INTEGER PRIMARY KEY, endpoint_id INTEGER NOT NULL REFERENCES endpoints(id) ON DELETE CASCADE,
      checked_at INTEGER NOT NULL, status INTEGER, latency_ms INTEGER NOT NULL, failure TEXT);
    INSERT INTO endpoints VALUES (7, 'Catalog', 'catalog', 1500, 'sample', 1);
    INSERT INTO checks VALUES (1, 7, 1000, 200, 44, NULL);
  `);
  legacy.close();
  const monitor = new Monitor({ path, now: () => 2000 });
  try {
    assert.equal(monitor.endpoints()[0].paused, 0);
    assert.equal(monitor.history(7)[0].latency_ms, 44);
    assert.equal(monitor.nextScheduled(60000), undefined);
    monitor.setPaused(7, true);
    const next = monitor.register({ name: "Search", target: "search", timeoutMs: 600, mode: "sample" });
    assert.ok(next > 7);
    assert.equal(monitor.endpoints()[0].paused, 1);
  } finally {
    monitor.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("stale dashboard actions cannot affect a replacement endpoint", async t => {
  const monitor = new Monitor();
  t.after(() => monitor.close());
  const sample = { name: "Catalog", target: "catalog", timeoutMs: 1500, mode: "sample" };
  const oldId = monitor.register(sample);
  monitor.delete(oldId);
  const replacement = monitor.register(sample);

  assert.throws(() => monitor.setPaused(oldId, true), /not found/);
  await assert.rejects(monitor.check(oldId), /not found/);
  assert.throws(() => monitor.delete(oldId), /not found/);
  assert.equal(monitor.endpoints()[0].id, replacement);
  assert.equal(monitor.endpoints()[0].paused, 0);
  assert.deepEqual(monitor.history(replacement), []);
});

test("endpoint IDs stay retired after reopening an empty database", t => {
  const directory = mkdtempSync(join(tmpdir(), "api-monitor-"));
  const path = join(directory, "history.sqlite");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const sample = { name: "Checkout", target: "checkout", timeoutMs: 600, mode: "sample" };
  const first = new Monitor({ path });
  const oldId = first.register(sample);
  first.delete(oldId);
  first.close();

  const reopened = new Monitor({ path });
  try {
    assert.ok(reopened.register(sample) > oldId);
  } finally {
    reopened.close();
  }
});

test("a backward clock correction does not stall scheduled checks", async t => {
  let now = 3600000;
  const monitor = new Monitor({ now: () => now });
  t.after(() => monitor.close());
  const id = monitor.register({ name: "Catalog", target: "catalog", timeoutMs: 500, mode: "sample" });
  await monitor.check(id);
  now -= 1800000;
  assert.equal(monitor.nextScheduled(60000), id);
  await monitor.check(id, { intervalMs: 60000 });
  assert.equal(monitor.nextScheduled(60000), undefined);
  await assert.rejects(monitor.check(id), /recent check/);
  now += 59999;
  await assert.rejects(monitor.check(id, { intervalMs: 60000 }), /next check/);
  now++;
  assert.equal(monitor.nextScheduled(60000), id);
});

test("manual checks recover after a clock correction", async t => {
  let now = 90000;
  const monitor = new Monitor({ now: () => now });
  t.after(() => monitor.close());
  const id = monitor.register({ name: "Search", target: "search", timeoutMs: 500, mode: "sample" });
  await monitor.check(id);
  now = 10000;
  await monitor.check(id);
  now += 1000;
  await assert.rejects(monitor.check(id), /next check/);
  assert.equal(monitor.history(id).length, 2);
});

test("a pending probe blocks overlapping checks and deletion, then releases on rejection", async t => {
  let now = 0;
  const pending = Promise.withResolvers();
  const monitor = new Monitor({
    now: () => now, allowedHosts: new Set(["status.example.com"]), probe: () => pending.promise,
  });
  t.after(() => monitor.close());
  const live = monitor.register({ name: "Live", mode: "live", target: "https://status.example.com/", timeoutMs: 5000 });
  const sample = monitor.register({ name: "Catalog", mode: "sample", target: "catalog", timeoutMs: 500 });
  const running = monitor.check(live);
  now += 2000; // Beyond the start cooldown, while the first probe is still pending.
  await assert.rejects(monitor.check(sample), /still being processed/);
  assert.throws(() => monitor.delete(live), /current check/);
  pending.reject(new Error("transport stopped"));
  await assert.rejects(running, /transport stopped/);
  assert.deepEqual(monitor.history(live), []);
  assert.equal((await monitor.check(sample)).status, 200);
  monitor.delete(live);
});

test("removing one allowed host skips it without recording a false outage", async t => {
  const allowedHosts = new Set(["one.example.com", "two.example.com"]);
  const monitor = new Monitor({ allowedHosts, probe: () => assert.fail("unexpected probe") });
  t.after(() => monitor.close());
  const register = name => monitor.register({ name, mode: "live", timeoutMs: 500,
    target: "https://" + name + ".example.com/" });
  const first = register("one");
  const second = register("two");
  allowedHosts.delete("one.example.com");
  assert.equal(monitor.nextScheduled(60000), second);
  await assert.rejects(monitor.check(first), /disabled/);
  assert.deepEqual(monitor.incidents(first), []);
  allowedHosts.add("one.example.com");
  assert.equal(monitor.nextScheduled(60000), first);
});

test("history pruning is per endpoint and preserves an older open incident", async t => {
  let now = 0;
  const monitor = new Monitor({ now: () => now });
  t.after(() => monitor.close());
  const register = target => monitor.register({ target, mode: "sample", name: target, timeoutMs: 500 });
  const quiet = register("outage");
  const busy = register("catalog");
  await monitor.check(quiet);
  for (let i = 1; i <= 105; i++) {
    now += 15000;
    await monitor.check(busy);
  }
  const retained = monitor.history(busy);
  assert.equal(retained.length, 100);
  assert.equal(retained[0].checked_at, now);
  assert.equal(retained.at(-1).checked_at, 6 * 15000);
  assert.equal(monitor.history(quiet)[0].status, 503);
  assert.equal(monitor.incidents(quiet)[0].resolved_at, null);
  monitor.delete(busy);
  assert.equal(monitor.history(quiet).length, 1);
  assert.equal(monitor.incidents(quiet)[0].failures, 1);
});

test("an overdue endpoint cannot repeatedly overtake a peer after clock rollback", async t => {
  let now = 3600000;
  const monitor = new Monitor({ now: () => now });
  t.after(() => monitor.close());
  const register = target => monitor.register({ name: target, target, mode: "sample", timeoutMs: 500 });
  const first = register("catalog");
  const second = register("search");
  await monitor.check(first);
  now += 15000;
  await monitor.check(second);
  now = 0;
  assert.equal(monitor.nextScheduled(15000), first);
  await monitor.check(first);
  now += 15000; // Both are eligible again, but only one has run since rollback.
  assert.equal(monitor.nextScheduled(15000), second);
});

test("internal probe errors yield the scheduler to other endpoints without faking downtime", async t => {
  let now = 0;
  const monitor = new Monitor({
    now: () => now, allowedHosts: new Set(["status.example.com"]),
    probe: async () => { throw new Error("probe stopped"); },
  });
  t.after(() => monitor.close());
  const live = monitor.register({ name: "Live", mode: "live", target: "https://status.example.com/", timeoutMs: 500 });
  const peer = monitor.register({ name: "Catalog", target: "catalog", timeoutMs: 500, mode: "sample" });
  await assert.rejects(monitor.check(live), /probe stopped/);
  now = 3000;
  assert.equal(monitor.nextScheduled(15000), peer);
  await monitor.check(peer);
  now = 14999;
  assert.equal(monitor.nextScheduled(15000), undefined);
  now++;
  assert.equal(monitor.nextScheduled(15000), live);
  assert.deepEqual(monitor.history(live), []);
  assert.deepEqual(monitor.incidents(live), []);
});
