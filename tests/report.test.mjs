import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Monitor } from "../monitor.mjs";

test("report reads existing history without creating missing databases or leaking names", async t => {
  const dir = mkdtempSync(join(tmpdir(), "report-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "history.sqlite");
  const report = () => spawnSync(process.execPath, [fileURLToPath(new URL("../report.mjs", import.meta.url))],
    { encoding: "utf8", env: { ...process.env, MONITOR_DB: path } });
  assert.equal(report().status, 1);
  assert.equal(existsSync(path), false);
  const monitor = new Monitor({ path, now: () => 123 });
  try {
    for (const target of ["outage", "catalog"]) {
      monitor.register({ target, mode: "sample", name: "Private", timeoutMs: 500 });
    }
    await monitor.check(1);
    monitor.setPaused(1, true);
    const result = report();
    assert.equal(result.status, 0);
    assert.deepEqual(JSON.parse(result.stdout).endpoints, [
      { id: 1, mode: "sample", paused: 1, retained: 1, successful: 0, open_since_ms: 123 },
      { id: 2, mode: "sample", paused: 0, retained: 0, successful: 0, open_since_ms: null },
    ]);
  } finally {
    monitor.close();
  }
});

function temporaryReport(t) {
  const dir = mkdtempSync(join(tmpdir(), "slo-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "history.sqlite");
  const run = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL("../report.mjs", import.meta.url)), ...args],
    { encoding: "utf8", env: { ...process.env, MONITOR_DB: path } });
  return { path, run };
}

test("SLO windows are per endpoint, preserve retained counts and include failures after recovery", async t => {
  const { path, run } = temporaryReport(t);
  let now = 0;
  const monitor = new Monitor({ path, now: () => now });
  t.after(() => monitor.close());
  for (const target of ["checkout", "catalog", "outage"]) {
    monitor.register({ target, mode: "sample", name: "Private", timeoutMs: 500 });
  }
  for (const id of [1, 1, 1, 2, 1, 1]) {
    now += 20000;
    await monitor.check(id);
  }
  monitor.setPaused(1, true);
  const snapshot = run("--slo", "80.00", "--last", "5");
  assert.equal(snapshot.status, 0);
  assert.doesNotMatch(snapshot.stdout, /Private|checkout|503/);
  const [checkout, catalog, unknown] = JSON.parse(snapshot.stdout).endpoints;
  assert.equal(checkout.open_since_ms, null);
  assert.equal(checkout.paused, 1);
  assert.deepEqual(checkout.slo, {
    target_percent: 80, last_checks: 5, samples: 5, earliest_ms: 20000, latest_ms: 120000,
    failures: 1, observed_percent: 80, allowed_failures: 1, remaining_failures: 0, status: "met",
  });
  assert.equal(catalog.slo.samples, 1);
  assert.equal(catalog.slo.observed_percent, 100);
  assert.equal(catalog.slo.earliest_ms, 80000);
  assert.equal(unknown.slo.status, "unknown");
  for (const key of ["observed_percent", "earliest_ms", "latest_ms", "allowed_failures", "remaining_failures"]) {
    assert.equal(unknown.slo[key], null);
  }
  const stricter = JSON.parse(run("--slo", "80.01").stdout).endpoints[0].slo;
  assert.equal(stricter.status, "breached");
  assert.equal(stricter.remaining_failures, -1);
  const recent = JSON.parse(run("--slo", "100", "--last", "2").stdout).endpoints[0];
  assert.equal(recent.retained, 5);
  assert.equal(recent.successful, 4);
  assert.equal(recent.slo.samples, 2);
  assert.equal(recent.slo.earliest_ms, 100000);
  assert.equal(recent.slo.status, "met");
});

test("malformed SLO settings fail before opening a database", t => {
  const { run, path } = temporaryReport(t);
  for (const args of [["--slo"], ["--slo", "0"], ["--slo", "100.01"], ["--slo", "99.999"],
    ["--slo", "99", "--last", "0"], ["--slo", "99", "--last", "101"], ["--last", "4"]]) {
    const result = run(...args);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Usage:/);
    assert.equal(result.stdout, "");
  }
  assert.equal(existsSync(path), false);
});

test("freshness distinguishes stale, missing and future checks across clock corrections", async t => {
  const { path, run } = temporaryReport(t);
  const reference = Date.now();
  let now = reference + 3600000;
  const monitor = new Monitor({ path, now: () => now });
  t.after(() => monitor.close());
  for (const target of ["checkout", "catalog", "outage", "search"]) {
    monitor.register({ target, mode: "sample", name: target, timeoutMs: 500 });
  }
  await monitor.check(1);
  now += 20000;
  await monitor.check(2);
  now = reference - 3600000;
  await monitor.check(1);
  monitor.setPaused(1, true);
  now = reference;
  await monitor.check(3);
  const result = run("--slo", "95", "--max-age", "300");
  assert.equal(result.status, 0);
  const rows = JSON.parse(result.stdout).endpoints;
  assert.deepEqual(rows.map(row => row.freshness.status), ["stale", "clock_skew", "fresh", "unknown"]);
  assert.ok(rows[0].freshness.age_ms >= 3600000);
  assert.equal(rows[0].slo.status, "met");
  assert.equal(rows[1].freshness.age_ms, null);
  assert.equal(rows[2].slo.status, "breached");
  assert.equal(rows[3].freshness.age_ms, null);
});

test("max age requires one safe positive integer in seconds", t => {
  const { run } = temporaryReport(t);
  for (const args of [[], ["0"], ["1.5"], ["-1"], ["9007199254740991"], ["1", "--max-age", "2"]]) {
    assert.equal(run("--max-age", ...args).status, 2);
  }
});

test("incident exit status preserves JSON and clears after recovery even if the SLO still fails", async t => {
  const { path, run } = temporaryReport(t);
  const flag = "--fail-on-incident";
  assert.equal(run(flag, flag).status, 2);
  assert.equal(run(flag).status, 1);
  let now = 0;
  const monitor = new Monitor({ path, now: () => now });
  t.after(() => monitor.close());
  const id = monitor.register({ target: "outage", mode: "sample", name: "Demo", timeoutMs: 500 });
  assert.equal(run(flag).status, 0);
  await monitor.check(id);
  monitor.setPaused(id, true);
  const normal = run();
  assert.equal(normal.status, 0);
  const alert = run(flag);
  assert.equal(alert.status, 3);
  assert.equal(alert.stdout, normal.stdout);
  assert.equal(JSON.parse(alert.stdout).endpoints[0].open_since_ms, 0);
  now += 20000;
  await monitor.check(id);
  now += 20000;
  await monitor.check(id);
  const recovery = run("--slo", "100", flag);
  assert.equal(recovery.status, 0);
  assert.equal(JSON.parse(recovery.stdout).endpoints[0].slo.status, "breached");
});

test("latency ranks include timeouts, isolate endpoints and respect the SLO window", async t => {
  const { path, run } = temporaryReport(t);
  let now = 0;
  const monitor = new Monitor({ path, now: () => now });
  t.after(() => monitor.close());
  for (const target of ["search", "catalog"]) {
    monitor.register({ target, mode: "sample", name: target, timeoutMs: 500 });
  }
  for (let i = 0; i < 5; i++) {
    await monitor.check(1);
    now += 15000;
  }
  const [search, catalog] = JSON.parse(run("--latency").stdout).endpoints;
  assert.deepEqual(search.latency, { samples: 5, p50_ms: 89, p95_ms: 500, max_ms: 500 });
  assert.deepEqual(catalog.latency, { samples: 0, p50_ms: null, p95_ms: null, max_ms: null });
  const recent = JSON.parse(run("--slo", "100", "--last", "2", "--latency").stdout).endpoints[0];
  assert.deepEqual(recent.latency, { samples: 2, p50_ms: 85, p95_ms: 89, max_ms: 89 });
  assert.equal(recent.slo.samples, recent.latency.samples);
  const window = JSON.parse(run("--last", "2", "--latency", "--failures").stdout).endpoints[0];
  assert.deepEqual(window.latency, recent.latency);
  assert.equal(window.failure_counts.no_status, 0);
  assert.equal(window.retained, 5);
  assert.equal("slo" in window, false);
  for (const size of ["0", "101", "1.5"]) {
    assert.equal(run("--latency", "--last", size).status, 2);
  }
  assert.equal(run("--recovery", "--last", "5").status, 2);
  assert.equal(run("--latency", "--latency").status, 2);
});

test("incident thresholds use consecutive failures per endpoint, independent of the SLO window", async t => {
  const { path, run } = temporaryReport(t);
  let now = 0;
  const monitor = new Monitor({ path, now: () => now });
  t.after(() => monitor.close());
  const id = monitor.register({ target: "outage", mode: "sample", name: "Test", timeoutMs: 500 });
  const args = ["--fail-on-incident", "--min-failures", "2", "--slo", "95", "--last", "1"];
  for (const [count, status] of [[1, 0], [2, 3], [0, 0], [1, 0]]) {
    await monitor.check(id);
    now += 15000;
    const result = run(...args);
    assert.equal(result.status, status);
    const [row] = JSON.parse(result.stdout).endpoints;
    assert.equal(row.consecutive_failures, count);
    assert.equal(row.slo.samples, 1);
  }
  assert.equal(run("--min-failures", "2").status, 2);
  assert.equal(run("--fail-on-incident", "--min-failures", "0").status, 2);
});

test("recovery stats exclude open incidents without multiplying checks", async t => {
  const { path, run } = temporaryReport(t);
  let now = 0;
  const monitor = new Monitor({ path, now: () => now });
  t.after(() => monitor.close());
  for (const target of ["outage", "catalog"]) {
    monitor.register({ target, mode: "sample", name: "Example", timeoutMs: 500 });
  }
  for (const time of [0, 15000, 30000, 45000, 75000, 105000, 120000]) {
    now = time;
    await monitor.check(1);
  }
  const [sample, idle] = JSON.parse(run("--recovery", "--slo", "90", "--last", "1").stdout).endpoints;
  assert.deepEqual(sample.recovery, { resolved: 2, clock_skew: 0, mean_ms: 45000, longest_ms: 60000 });
  assert.equal(sample.retained, 7);
  assert.deepEqual(idle.recovery, { resolved: 0, clock_skew: 0, mean_ms: null, longest_ms: null });
  assert.equal(run("--recovery", "--recovery").status, 2);
});

test("failure classes distinguish missing status from HTTP errors in each SLO window", async t => {
  const { path, run } = temporaryReport(t);
  let now = 0;
  const monitor = new Monitor({ path, now: () => now });
  t.after(() => monitor.close());
  for (const target of ["outage", "search", "catalog"]) {
    monitor.register({ target, mode: "sample", name: "Private", timeoutMs: 500 });
  }
  for (const id of [1, 2, 1, 2, 1]) {
    await monitor.check(id);
    now += 15000;
  }
  const result = run("--failures", "--slo", "95", "--last", "2");
  assert.equal(result.status, 0);
  assert.doesNotMatch(result.stdout, /Private|503|timeout|Simulated/);
  const [outage, search, idle] = JSON.parse(result.stdout).endpoints;
  const zero = { no_status: 0, http_4xx: 0, http_5xx: 0, other_http: 0 };
  assert.deepEqual(outage.failure_counts, { ...zero, http_5xx: 1 });
  assert.deepEqual(search.failure_counts, { ...zero, no_status: 1 });
  assert.deepEqual(idle.failure_counts, zero);
  const withoutSlo = run("--failures", "--last", "2");
  assert.equal(withoutSlo.status, 0);
  assert.deepEqual(JSON.parse(withoutSlo.stdout).endpoints[0].failure_counts,
    JSON.parse(result.stdout).endpoints[0].failure_counts);
  assert.equal(run("--failures", "--failures").status, 2);
});

test("freshness gate ignores paused endpoints and preserves incident precedence", async t => {
  const { path, run } = temporaryReport(t);
  const flag = "--fail-on-stale";
  const gate = (...extra) => run(flag, "--max-age", "300", ...extra);
  assert.equal(run(flag).status, 2);
  assert.equal(gate(flag).status, 2);
  let now = 0;
  const monitor = new Monitor({ path, now: () => now });
  t.after(() => monitor.close());
  const id = monitor.register({ target: "outage", mode: "sample", name: "Demo", timeoutMs: 500 });
  assert.equal(gate().status, 4);
  await monitor.check(id);
  const stale = gate();
  assert.equal(stale.status, 4);
  assert.equal(JSON.parse(stale.stdout).endpoints[0].freshness.status, "stale");
  assert.equal(gate("--fail-on-incident").status, 3);
  monitor.setPaused(id, true);
  assert.equal(gate().status, 0);
  monitor.setPaused(id, false);
  now = Date.now() + 3600000;
  await monitor.check(id);
  assert.equal(gate().status, 4);
  now = Date.now();
  await monitor.check(id);
  assert.equal(gate().status, 0);
});

test("SLO gate uses exact budgets after recovery and treats missing active data as unknown", async t => {
  const { path, run } = temporaryReport(t);
  const gate = (target, ...extra) => run("--slo", target, "--fail-on-slo", "--last", "5", ...extra);
  assert.equal(run("--fail-on-slo").status, 2);
  assert.equal(gate("80", "--fail-on-slo").status, 2);
  let now = 0;
  const monitor = new Monitor({ path, now: () => now });
  t.after(() => monitor.close());
  const id = monitor.register({ target: "checkout", mode: "sample", name: "Demo", timeoutMs: 500 });
  assert.equal(gate("80").status, 5);
  for (let n = 0; n < 5; n++) {
    now += 20000;
    await monitor.check(id);
  }
  assert.equal(gate("80").status, 0);
  const missed = gate("80.01", "--fail-on-incident");
  assert.equal(missed.status, 5);
  assert.equal(JSON.parse(missed.stdout).endpoints[0].slo.status, "breached");
  assert.equal(gate("80.01", "--max-age", "1", "--fail-on-stale").status, 4);
  monitor.setPaused(id, true);
  assert.equal(gate("100").status, 0);
});

test("transitions count only adjacent checks within each endpoint window in insertion order", async t => {
  const { path, run } = temporaryReport(t);
  let now = 200000;
  const monitor = new Monitor({ path, now: () => now });
  t.after(() => monitor.close());
  for (const target of ["checkout", "outage", "catalog"]) {
    monitor.register({ target, mode: "sample", name: "Demo", timeoutMs: 500 });
  }
  for (const id of [1, 2, 1, 2, 1, 1, 1]) {
    now -= 10000;
    await monitor.check(id);
  }
  const report = n => JSON.parse(run("--transitions", "--last", String(n)).stdout)
    .endpoints.map(row => row.transitions);
  assert.deepEqual(report(5), [
    { samples: 5, drops: 1, recoveries: 1 },
    { samples: 2, drops: 0, recoveries: 0 },
    { samples: 0, drops: 0, recoveries: 0 },
  ]);
  assert.deepEqual(report(3)[0], { samples: 3, drops: 0, recoveries: 1 });
  assert.deepEqual(report(1)[0], { samples: 1, drops: 0, recoveries: 0 });
  assert.equal(run("--transitions", "--transitions").status, 2);
});

test("SLO gates can require a minimum number of observations per active endpoint", async t => {
  const { path, run } = temporaryReport(t);
  let now = 10000;
  const monitor = new Monitor({ path, now: () => now });
  t.after(() => monitor.close());
  const id = monitor.register({ target: "catalog", mode: "sample", name: "Demo", timeoutMs: 500 });
  const gate = n => run("--slo", "99", "--last", "2", "--fail-on-slo", "--min-samples", n);
  assert.equal(gate("3").status, 2);
  assert.equal(gate("0").status, 2);
  assert.equal(run("--slo", "90", "--min-samples", "1").status, 2);
  await monitor.check(id);
  const partial = gate("2");
  assert.equal(partial.status, 5);
  const { slo } = JSON.parse(partial.stdout).endpoints[0];
  assert.equal(slo.status, "met");
  assert.equal(slo.samples_needed, 1);
  monitor.setPaused(id, true);
  assert.equal(gate("2").status, 0);
  monitor.setPaused(id, false);
  now += 20000;
  await monitor.check(id);
  assert.equal(gate("2").status, 0);
});

test("successful latency excludes failed probes without pulling in older successes", async t => {
  const { path, run } = temporaryReport(t);
  let now = 0;
  const monitor = new Monitor({ path, now: () => now });
  t.after(() => monitor.close());
  const id = monitor.register({ target: "checkout", mode: "sample", name: "Demo", timeoutMs: 500 });
  for (let i = 0; i < 3; i++) {
    now += 20000;
    await monitor.check(id);
  }
  const report = n => JSON.parse(run("--success-latency", "--latency", "--last", n).stdout).endpoints[0];
  assert.equal(report("3").latency.samples, 3);
  assert.equal(report("3").success_latency.samples, 2);
  assert.deepEqual(report("1").success_latency, { samples: 0, p50_ms: null, p95_ms: null, max_ms: null });
  assert.equal(run("--success-latency", "--last", "2").status, 0);
});

test("coverage gate detects absent and paused monitors independently of probe history", async t => {
  const { path, run } = temporaryReport(t);
  const monitor = new Monitor({ path });
  t.after(() => monitor.close());
  assert.equal(run("--fail-on-stale", "--max-age", "60").status, 0);
  assert.equal(run("--min-active", "1").status, 6);
  for (const target of ["catalog", "outage"]) {
    monitor.register({ target, name: "Private", timeoutMs: 500, mode: "sample" });
  }
  assert.equal(run("--min-active", "2").status, 0);
  monitor.setPaused(1, true);
  const result = run("--min-active", "2");
  assert.equal(result.status, 6);
  assert.deepEqual(JSON.parse(result.stdout).coverage, { active: 1, required: 2, missing: 1 });
  assert.equal(run("--min-active", "2", "--max-age", "60", "--fail-on-stale").status, 4);
  await monitor.check(2);
  assert.equal(run("--min-active", "2", "--fail-on-incident").status, 3);
  monitor.setPaused(2, true);
  assert.equal(run("--min-active", "1").status, 6);
  assert.equal(JSON.parse(run().stdout).coverage, undefined);
  for (const args of [[], ["0"], ["1.5"], ["9007199254740992"], ["1", "--min-active", "2"]]) {
    assert.equal(run("--min-active", ...args).status, 2);
  }
});

test("successful p95 gate evaluates recent responses, fails closed on missing evidence and respects precedence", async t => {
  const { path, run } = temporaryReport(t);
  let now = 0;
  const monitor = new Monitor({ path, now: () => now });
  t.after(() => monitor.close());
  monitor.register({ target: "checkout", name: "Private", timeoutMs: 500, mode: "sample" });
  const gate = (...args) => run("--max-success-p95-ms", "115", ...args);
  assert.equal(gate().status, 7);
  for (let i = 0; i < 3; i++) {
    now += 20000;
    await monitor.check(1);
  }
  const result = gate("--last", "3", "--latency");
  assert.equal(result.status, 0);
  const [row] = JSON.parse(result.stdout).endpoints;
  assert.equal(row.latency.p95_ms, 190);
  assert.deepEqual(row.success_latency, {
    samples: 2, p50_ms: 103, p95_ms: 115, max_ms: 115, max_allowed_p95_ms: 115, status: "met",
  });
  const short = gate("--last", "1");
  assert.equal(short.status, 7);
  assert.equal(JSON.parse(short.stdout).endpoints[0].success_latency.status, "unknown");
  const slow = run("--max-success-p95-ms", "114", "--success-latency");
  assert.equal(slow.status, 7);
  assert.equal(JSON.parse(slow.stdout).endpoints[0].success_latency.status, "breached");
  assert.equal(gate("--last", "1", "--min-active", "2").status, 6);
  assert.equal(gate("--last", "1", "--fail-on-incident").status, 3);
  monitor.setPaused(1, true);
  assert.equal(gate("--last", "1").status, 0);
  for (const args of [[], ["0"], ["2.5"], ["9007199254740992"], ["5", "--max-success-p95-ms", "1"]]) {
    assert.equal(run("--max-success-p95-ms", ...args).status, 2);
  }
});

test("mode isolates live coverage and incident decisions from sample endpoints", async t => {
  const { path, run } = temporaryReport(t);
  const monitor = new Monitor({ path, allowedHosts: new Set(["example.org"]), probe: async () => {
    throw new Error("No network expected");
  } });
  t.after(() => monitor.close());
  monitor.register({ target: "outage", mode: "sample", name: "Demo", timeoutMs: 500 });
  await monitor.check(1);
  const live = () => run("--mode", "live", "--min-active", "1", "--fail-on-incident");
  assert.equal(live().status, 6);
  assert.deepEqual(JSON.parse(live().stdout).endpoints, []);
  monitor.register({ target: "https://example.org", mode: "live", name: "Private", timeoutMs: 500 });
  const result = live();
  assert.equal(result.status, 0);
  const report = JSON.parse(result.stdout);
  assert.equal(report.mode, "live");
  assert.deepEqual(report.endpoints.map(row => row.id), [2]);
  assert.equal(run("--mode", "sample", "--fail-on-incident").status, 3);
  assert.equal(run("--mode", "live", "--max-age", "1", "--fail-on-stale").status, 4);
  assert.equal(run("--fail-on-incident").status, 3);
  assert.equal(JSON.parse(run().stdout).mode, undefined);
  for (const args of [[], ["all"], ["sample", "--mode", "live"]]) {
    assert.equal(run("--mode", ...args).status, 2);
  }
});

test("p95 evidence requires enough successes within the attempt window", async t => {
  const { path, run } = temporaryReport(t);
  let now = 0;
  const monitor = new Monitor({ path, now: () => now });
  t.after(() => monitor.close());
  monitor.register({ target: "checkout", name: "Private", timeoutMs: 500, mode: "sample" });
  const gate = (...args) => run("--max-success-p95-ms", "115", "--min-success-samples", ...args);
  for (let i = 0; i < 3; i++) {
    now += 20000;
    await monitor.check(1);
  }
  const short = gate("2", "--last", "2");
  assert.equal(short.status, 7);
  const [row] = JSON.parse(short.stdout).endpoints;
  assert.equal(row.success_latency.status, "met");
  assert.equal(row.success_latency.samples_needed, 1);
  const enough = gate("2", "--last", "3");
  assert.equal(enough.status, 0);
  assert.equal(JSON.parse(enough.stdout).endpoints[0].success_latency.samples_needed, 0);
  assert.equal(run("--min-success-samples", "2", "--success-latency").status, 2);
  for (const args of [[], ["0"], ["2.5"], ["101"], ["3", "--last", "2"]]) {
    assert.equal(gate(...args).status, 2);
  }
});

test("recovery requires trailing successes even after an incident closes", async t => {
  const { path, run } = temporaryReport(t);
  let now = 0;
  const monitor = new Monitor({ path, now: () => now });
  t.after(() => monitor.close());
  monitor.register({ target: "checkout", name: "Checkout", timeoutMs: 500, mode: "sample" });
  const gate = (...args) => run("--min-success-streak", "2", "--last", "3", ...args);
  assert.equal(gate().status, 8);
  for (const expected of [1, 2, 0, 1, 2]) {
    now += 20000;
    await monitor.check(1);
    const result = gate("--transitions");
    const [row] = JSON.parse(result.stdout).endpoints;
    assert.deepEqual(row.success_streak, { consecutive: expected, required: 2, needed: 2 - expected });
    assert.equal(result.status, expected === 2 ? 0 : 8);
    if (expected === 0) assert.equal(gate("--fail-on-incident").status, 3);
  }
  monitor.setPaused(1, true);
  assert.equal(run("--min-success-streak", "3").status, 0);
  for (const args of [[], ["0"], ["101"], ["3", "--last", "2"], ["1.1"]]) {
    assert.equal(run("--min-success-streak", ...args).status, 2);
  }
});

test("cadence detects hidden gaps and clock rollback within each selected window", async t => {
  const { path, run } = temporaryReport(t);
  let now = 10000;
  const monitor = new Monitor({ path, now: () => now });
  t.after(() => monitor.close());
  monitor.register({ target: "catalog", name: "Catalog", timeoutMs: 500, mode: "sample" });
  const gate = (...args) => run("--max-gap", "20", ...args);
  assert.equal(gate().status, 9);
  await monitor.check(1);
  assert.equal(gate().status, 9);
  now += 20001;
  await monitor.check(1);
  now += 20000;
  await monitor.check(1);
  const result = gate();
  assert.equal(result.status, 9);
  assert.deepEqual(JSON.parse(result.stdout).endpoints[0].cadence,
    { samples: 3, limit_ms: 20000, longest_ms: 20001, exceeded: 1, clock_skew: 0, status: "breached" });
  assert.equal(gate("--last", "2").status, 0);
  now -= 1;
  await monitor.check(1);
  const rollback = gate("--last", "2");
  assert.equal(rollback.status, 9);
  assert.equal(JSON.parse(rollback.stdout).endpoints[0].cadence.clock_skew, 1);
  monitor.setPaused(1, true);
  assert.equal(gate().status, 0);
  assert.equal(gate("--last", "1").status, 2);
  for (const value of ["0", "-1", "1.5", "9007199254740991"]) assert.equal(run("--max-gap", value).status, 2);
});
