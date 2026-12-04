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
