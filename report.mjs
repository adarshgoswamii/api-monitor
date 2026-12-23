import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const usage = "Usage: node report.mjs [--latency] [--fail-on-incident] [--max-age SECONDS] [--slo PERCENT [--last CHECKS]]";

function parseMaxAge() {
  const index = args.indexOf("--max-age");
  if (index < 0) return null;
  const [, seconds] = args.splice(index, 2);
  if (!/^[1-9]\d*$/.test(seconds) || !Number.isSafeInteger(Number(seconds) * 1000)) {
    throw new Error(usage);
  }
  return Number(seconds) * 1000;
}

function freshness(start, now, limit) {
  if (start === null) return { status: "unknown", age_ms: null };
  if (start > now) return { status: "clock_skew", age_ms: null };
  const age = now - start;
  return { status: age > limit ? "stale" : "fresh", age_ms: age };
}

function parseObjective() {
  if (!args.length) return null;
  const [flag, percent, lastFlag, count] = args;
  if (flag !== "--slo" || !/^(?:0|[1-9]\d{0,2})(?:\.\d{1,2})?$/.test(percent)
      || (args.length !== 2 && !(args.length === 4 && lastFlag === "--last" && /^(?:[1-9]\d?|100)$/.test(count)))) {
    throw new Error(usage);
  }
  const [whole, fraction = ""] = percent.split(".");
  const basisPoints = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (basisPoints < 1 || basisPoints > 10000) throw new Error(usage);
  return { basisPoints, last: Number(count ?? 100) };
}

function distribution(times) {
  times.sort((a, b) => a - b);
  const rank = percent => times[Math.ceil(times.length * percent / 100) - 1] ?? null;
  return { samples: times.length, p50_ms: rank(50), p95_ms: rank(95), max_ms: times.at(-1) ?? null };
}

function budget(row, objective) {
  const { samples, successes, earliest_ms, latest_ms } = row;
  const failures = samples - successes;
  // Compare whole failed checks against the exact target, before display rounding.
  const allowed = Math.floor(samples * (10000 - objective.basisPoints) / 10000);
  return {
    target_percent: objective.basisPoints / 100, last_checks: objective.last,
    samples, earliest_ms, latest_ms, failures,
    observed_percent: samples ? Number((successes * 100 / samples).toFixed(2)) : null,
    allowed_failures: samples ? allowed : null,
    remaining_failures: samples ? allowed - failures : null,
    status: !samples ? "unknown" : failures <= allowed ? "met" : "breached",
  };
}

const path = process.env.MONITOR_DB ?? fileURLToPath(new URL("./data/monitor.sqlite", import.meta.url));
let db;
try {
  const latencyFlag = args.indexOf("--latency");
  if (latencyFlag >= 0) args.splice(latencyFlag, 1);
  const incidentFlag = args.indexOf("--fail-on-incident");
  if (incidentFlag >= 0) args.splice(incidentFlag, 1);
  const maxAgeMs = parseMaxAge();
  const objective = parseObjective();
  db = new DatabaseSync(path, { readOnly: true });
  const rows = db.prepare(`
    WITH ranked AS (
      SELECT endpoint_id, id, failure, latency_ms, checked_at,
             ROW_NUMBER() OVER (PARTITION BY endpoint_id ORDER BY id DESC) AS position
      FROM checks
    )
    SELECT e.id, e.mode, e.paused, COUNT(c.id) AS retained,
           COUNT(c.id) - COUNT(c.failure) AS successful,
           (SELECT opened_at FROM incidents WHERE endpoint_id = e.id
            AND resolved_at IS NULL) AS open_since_ms,
           COUNT(c.id) FILTER (WHERE position <= $limit) AS samples,
           COUNT(c.id) FILTER (WHERE position <= $limit AND failure IS NULL) AS successes,
           MAX(checked_at) FILTER (WHERE position = 1) AS last_start,
           json_group_array(latency_ms) FILTER (WHERE $latency AND position <= $limit) AS timings,
           MIN(checked_at) FILTER (WHERE position <= $limit) AS earliest_ms,
           MAX(checked_at) FILTER (WHERE position <= $limit) AS latest_ms
    FROM endpoints e LEFT JOIN ranked c ON c.endpoint_id = e.id
    GROUP BY e.id ORDER BY e.id
  `).all({ $latency: Number(latencyFlag >= 0), $limit: objective?.last ?? 100 });
  // Use one observation time and insertion order, even after a backward clock correction.
  const now = Date.now();
  const endpoints = rows.map(({ timings, last_start, samples, successes, earliest_ms, latest_ms, ...row }) => {
    if (latencyFlag >= 0) row.latency = distribution(JSON.parse(timings));
    if (maxAgeMs !== null) row.freshness = freshness(last_start, now, maxAgeMs);
    if (objective) row.slo = budget({ samples, successes, earliest_ms, latest_ms }, objective);
    return row;
  });
  console.log(JSON.stringify({ endpoints }));
  // Keep stdout usable for diagnostics while distinguishing outages from CLI errors.
  if (incidentFlag >= 0 && endpoints.some(row => row.open_since_ms !== null)) {
    process.exitCode = 3;
  }
} catch (error) {
  const invalid = error.message === usage;
  console.error(invalid ? usage : "Cannot read monitor history. Check MONITOR_DB and initialize the database with server.mjs.");
  process.exitCode = invalid ? 2 : 1;
} finally {
  db?.close();
}
