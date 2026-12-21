import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const usage = "Usage: node report.mjs [--slo PERCENT [--last CHECKS]]";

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
  const objective = parseObjective();
  db = new DatabaseSync(path, { readOnly: true });
  const endpoints = db.prepare(`
    WITH ranked AS (
      SELECT endpoint_id, id, failure, checked_at,
             ROW_NUMBER() OVER (PARTITION BY endpoint_id ORDER BY id DESC) AS position
      FROM checks
    )
    SELECT e.id, e.mode, e.paused, COUNT(c.id) AS retained,
           COUNT(c.id) - COUNT(c.failure) AS successful,
           (SELECT opened_at FROM incidents WHERE endpoint_id = e.id
            AND resolved_at IS NULL) AS open_since_ms,
           COUNT(c.id) FILTER (WHERE position <= $limit) AS samples,
           COUNT(c.id) FILTER (WHERE position <= $limit AND failure IS NULL) AS successes,
           MIN(checked_at) FILTER (WHERE position <= $limit) AS earliest_ms,
           MAX(checked_at) FILTER (WHERE position <= $limit) AS latest_ms
    FROM endpoints e LEFT JOIN ranked c ON c.endpoint_id = e.id
    GROUP BY e.id ORDER BY e.id
  `).all({ $limit: objective?.last ?? 100 }).map(({ samples, successes, earliest_ms, latest_ms, ...row }) => {
    if (objective) row.slo = budget({ samples, successes, earliest_ms, latest_ms }, objective);
    return row;
  });
  console.log(JSON.stringify({ endpoints }));
} catch (error) {
  const invalid = error.message === usage;
  console.error(invalid ? usage : "Cannot read monitor history. Check MONITOR_DB and initialize the database with server.mjs.");
  process.exitCode = invalid ? 2 : 1;
} finally {
  db?.close();
}
