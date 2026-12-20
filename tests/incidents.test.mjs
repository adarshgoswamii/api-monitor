import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Monitor, p95, recoveryTime } from "../monitor.mjs";

const sample = { name: "Test", target: "outage", mode: "sample", timeoutMs: 500 };

test("incident stays open through pause and restart, resolves and reopens independently", async t => {
  const dir = mkdtempSync(join(tmpdir(), "incident-"));
  let time = 0;
  const options = { path: join(dir, "db"), now: () => time };
  let monitor = new Monitor(options);
  t.after(() => { monitor.close(); rmSync(dir, { recursive: true }); });
  const id = monitor.register(sample);
  await monitor.check(id);
  monitor.setPaused(id, true);
  assert.equal(monitor.incidents(id)[0].resolved_at, null);
  monitor.close();
  monitor = new Monitor(options);
  time += 15000;
  await monitor.check(id);
  const [first] = monitor.incidents(id);
  assert.equal(first.opened_at, 0);
  assert.equal(first.failures, 2);
  assert.equal(first.resolved_at, null);
  monitor.close();
  // Simulate upgrading a database with only retained checks.
  const old = new DatabaseSync(options.path);
  old.exec("DROP TABLE incidents");
  old.close();
  monitor = new Monitor(options);
  assert.deepEqual(monitor.incidents(id), [first]);
  time += 15000;
  await monitor.check(id);
  assert.equal(monitor.incidents(id)[0].resolved_at, time);
  time += 15000;
  await monitor.check(id);
  assert.equal(monitor.incidents(id).length, 2);
  assert.equal(monitor.incidents(id)[0].failures, 1);
  monitor.delete(id);
  assert.deepEqual(monitor.incidents(id), []);
});

test("keeps only the latest 20 incidents per endpoint", async t => {
  let time = 0;
  const monitor = new Monitor({ now: () => time });
  t.after(() => monitor.close());
  const id = monitor.register(sample);
  for (let i = 0; i < 63; i++, time += 15000) await monitor.check(id);
  assert.equal(monitor.incidents(id).length, 20);
  assert.equal(monitor.incidents(id).at(-1).opened_at, 45000);
});

test("p95 uses nearest rank including timeout durations", () => {
  assert.equal(p95([]), null);
  const rows = Array.from({ length: 20 }, (_, i) => ({ latency_ms: i + 1 })).reverse();
  assert.equal(p95(rows), 19);
  assert.equal(p95([{ latency_ms: 500, failure: "timeout" }]), 500);
});

test("a failed incident write rolls back the check and leaves the sample retryable", async t => {
  const dir = mkdtempSync(join(tmpdir(), "incident-"));
  const path = join(dir, "db");
  let now = 0;
  const monitor = new Monitor({ path, now: () => now });
  const db = new DatabaseSync(path);
  t.after(() => {
    db.close();
    monitor.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const id = monitor.register(sample);
  db.exec(`CREATE TRIGGER fail_incident BEFORE INSERT ON incidents
           BEGIN SELECT RAISE(ABORT, 'incident unavailable'); END;`);
  await assert.rejects(monitor.check(id), /incident unavailable/);
  assert.deepEqual(monitor.history(id), []);
  assert.deepEqual(monitor.incidents(id), []);
  assert.equal(monitor.endpoints()[0].checks_run, 0);

  db.exec("DROP TRIGGER fail_incident");
  now += 15000;
  assert.equal((await monitor.check(id)).latencyMs, 182);
  assert.equal(monitor.history(id).length, 1);
  assert.equal(monitor.incidents(id)[0].failures, 1);
});

test("observed recovery duration handles subsecond checks and clock resets", () => {
  const duration = resolved_at => recoveryTime({ opened_at: 1000, resolved_at });
  assert.equal(duration(null), "unknown");
  assert.equal(duration(500), "unknown");
  assert.equal(duration(1200), "under 1s");
  assert.equal(duration(61000), "1m");
  assert.equal(duration(3662000), "1h 1m 1s");
});
