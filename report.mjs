import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const usage = "Usage: node report.mjs [--mode live|sample] [--min-active COUNT] [--min-success-streak COUNT] [--max-gap SECONDS] [--transitions] [--failures] [--recovery] [--latency] [--success-latency] [--max-success-p95-ms MS [--min-success-samples COUNT]] [--fail-on-incident [--min-failures COUNT]] [--max-age SECONDS [--fail-on-stale]] [--slo PERCENT [--fail-on-slo [--min-samples N]]] [--last CHECKS]";

function parseSeconds(flag) {
  const index = args.indexOf(flag);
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
  const [flag, percent] = args;
  if (flag !== "--slo" || !/^(?:0|[1-9]\d{0,2})(?:\.\d{1,2})?$/.test(percent)
      || args.length !== 2) {
    throw new Error(usage);
  }
  const [whole, fraction = ""] = percent.split(".");
  const basisPoints = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (basisPoints < 1 || basisPoints > 10000) throw new Error(usage);
  return { basisPoints };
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
  const modeFlag = args.indexOf("--mode");
  let mode = null;
  if (modeFlag >= 0) {
    const [, value] = args.splice(modeFlag, 2);
    if (value !== "live" && value !== "sample") throw new Error(usage);
    mode = value;
  }
  const coverageFlag = args.indexOf("--min-active");
  let minActive = 0;
  if (coverageFlag >= 0) {
    const [, count] = args.splice(coverageFlag, 2);
    if (!/^[1-9]\d*$/.test(count) || !Number.isSafeInteger(Number(count))) throw new Error(usage);
    minActive = Number(count);
  }
  const transitionsFlag = args.indexOf("--transitions");
  if (transitionsFlag >= 0) args.splice(transitionsFlag, 1);
  const failureFlag = args.indexOf("--failures");
  if (failureFlag >= 0) args.splice(failureFlag, 1);
  const recoveryFlag = args.indexOf("--recovery");
  if (recoveryFlag >= 0) args.splice(recoveryFlag, 1);
  const successFlag = args.indexOf("--success-latency");
  if (successFlag >= 0) args.splice(successFlag, 1);
  const p95Flag = args.indexOf("--max-success-p95-ms");
  let maxP95 = null;
  if (p95Flag >= 0) {
    const [, ms] = args.splice(p95Flag, 2);
    if (!/^[1-9]\d*$/.test(ms) || !Number.isSafeInteger(Number(ms))) throw new Error(usage);
    maxP95 = Number(ms);
  }
  const includeSuccess = successFlag >= 0 || maxP95 !== null;
  const latencyFlag = args.indexOf("--latency");
  if (latencyFlag >= 0) args.splice(latencyFlag, 1);
  const incidentFlag = args.indexOf("--fail-on-incident");
  if (incidentFlag >= 0) args.splice(incidentFlag, 1);
  const thresholdFlag = args.indexOf("--min-failures");
  let minimum = 1;
  if (thresholdFlag >= 0) {
    const [, count] = args.splice(thresholdFlag, 2);
    if (incidentFlag < 0 || !/^[1-9]\d*$/.test(count) || !Number.isSafeInteger(Number(count))) {
      throw new Error(usage);
    }
    minimum = Number(count);
  }
  const freshnessFlag = args.indexOf("--fail-on-stale");
  if (freshnessFlag >= 0) args.splice(freshnessFlag, 1);
  const maxAgeMs = parseSeconds("--max-age");
  const maxGapMs = parseSeconds("--max-gap");
  if (freshnessFlag >= 0 && maxAgeMs === null) throw new Error(usage);
  const windowFlag = args.indexOf("--last");
  let limit = 100;
  if (windowFlag >= 0) {
    const [, count] = args.splice(windowFlag, 2);
    if (!/^(?:[1-9]\d?|100)$/.test(count)) throw new Error(usage);
    limit = Number(count);
  }
  if (maxGapMs && limit < 2) throw new Error(usage);
  const sloGate = args.indexOf("--fail-on-slo");
  if (sloGate >= 0) args.splice(sloGate, 1);
  const sampleFlag = args.indexOf("--min-samples");
  let required = 1;
  if (sampleFlag >= 0) {
    const [, count] = args.splice(sampleFlag, 2);
    if (sloGate < 0 || !/^[1-9]\d*$/.test(count) || Number(count) > limit) throw new Error(usage);
    required = Number(count);
  }
  const successSamplesFlag = args.indexOf("--min-success-samples");
  let minSuccessSamples = 0;
  if (successSamplesFlag >= 0) {
    const [, count] = args.splice(successSamplesFlag, 2);
    if (maxP95 === null || !/^[1-9]\d*$/.test(count) || Number(count) > limit) throw new Error(usage);
    minSuccessSamples = Number(count);
  }
  const streakFlag = args.indexOf("--min-success-streak");
  let minStreak = 0;
  if (streakFlag >= 0) {
    const [, count] = args.splice(streakFlag, 2);
    if (!/^[1-9]\d*$/.test(count) || Number(count) > limit) throw new Error(usage);
    minStreak = Number(count);
  }
  const objective = parseObjective();
  if (sloGate >= 0 && !objective) throw new Error(usage);
  if (windowFlag >= 0 && !objective && !includeSuccess && latencyFlag < 0 && failureFlag < 0 && transitionsFlag < 0 && !minStreak && !maxGapMs) throw new Error(usage);
  if (objective) objective.last = limit;
  db = new DatabaseSync(path, { readOnly: true });
  const rows = db.prepare(`
    WITH recovery AS (
      SELECT endpoint_id, COUNT(*) AS resolved,
             COUNT(*) FILTER (WHERE resolved_at < opened_at) AS invalid,
             AVG(resolved_at - opened_at) FILTER (WHERE resolved_at >= opened_at) AS mean_ms,
             MAX(resolved_at - opened_at) FILTER (WHERE resolved_at >= opened_at) AS longest_ms
      FROM incidents WHERE $recovery AND resolved_at IS NOT NULL GROUP BY endpoint_id
    ), ranked AS (
      SELECT endpoint_id, id, failure, status, latency_ms, checked_at,
             ROW_NUMBER() OVER (PARTITION BY endpoint_id ORDER BY id DESC) AS position
      FROM checks
    )
    SELECT r.resolved, r.invalid, r.mean_ms, r.longest_ms,
           e.id, e.mode, e.paused, COUNT(c.id) AS retained,
           COUNT(c.id) - COUNT(c.failure) AS successful,
           i.opened_at AS open_since_ms, COALESCE(i.failures, 0) AS streak,
           COUNT(c.id) FILTER (WHERE position <= $limit) AS samples,
           COUNT(c.id) FILTER (WHERE position <= $limit AND failure IS NULL) AS successes,
           json_group_array(failure IS NULL ORDER BY c.id)
             FILTER (WHERE $transitions AND position <= $limit) AS outcomes,
           json_group_array(status) FILTER (WHERE $failures AND position <= $limit AND failure IS NOT NULL) AS codes,
           json_group_array(checked_at ORDER BY c.id)
             FILTER (WHERE $gaps AND position <= $limit) AS starts,
           MAX(checked_at) FILTER (WHERE position = 1) AS last_start,
           json_group_array(latency_ms) FILTER (WHERE $latency AND position <= $limit) AS timings,
           json_group_array(latency_ms)
             FILTER (WHERE $success AND position <= $limit AND failure IS NULL) AS success_timings,
           MIN(checked_at) FILTER (WHERE position <= $limit) AS earliest_ms,
           MAX(checked_at) FILTER (WHERE position <= $limit) AS latest_ms
    FROM endpoints e LEFT JOIN ranked c ON c.endpoint_id = e.id
    LEFT JOIN incidents i ON i.endpoint_id = e.id AND i.resolved_at IS NULL
    LEFT JOIN recovery r ON r.endpoint_id = e.id
    WHERE $mode IS NULL OR e.mode = $mode
    GROUP BY e.id, i.opened_at, i.failures ORDER BY e.id
  `).all({ $gaps: Number(maxGapMs !== null), $mode: mode, $success: Number(includeSuccess), $transitions: Number(transitionsFlag >= 0 || minStreak > 0), $failures: Number(failureFlag >= 0), $recovery: Number(recoveryFlag >= 0), $latency: Number(latencyFlag >= 0), $limit: limit });
  // Use one observation time and insertion order, even after a backward clock correction.
  const now = Date.now();
  const endpoints = rows.map(({ starts, success_timings, outcomes, codes, resolved, invalid, mean_ms, longest_ms, streak, timings, last_start, samples, successes, earliest_ms, latest_ms, ...row }) => {
    if (maxGapMs) {
      const checks = JSON.parse(starts);
      let longest = null, skew = 0, exceeded = 0;
      for (let i = 1; i < checks.length; i++) {
        const gap = checks[i] - checks[i - 1];
        if (gap < 0) { skew++; continue; }
        longest = Math.max(longest ?? 0, gap);
        if (gap > maxGapMs) exceeded++;
      }
      row.cadence = { samples: checks.length, limit_ms: maxGapMs, longest_ms: longest,
        exceeded, clock_skew: skew, status: checks.length < 2 ? "unknown" : exceeded || skew ? "breached" : "met" };
    }
    const history = transitionsFlag >= 0 || minStreak ? JSON.parse(outcomes) : [];
    if (minStreak) {
      const consecutive = history.length - 1 - history.lastIndexOf(0);
      row.success_streak = { consecutive, required: minStreak, needed: Math.max(0, minStreak - consecutive) };
    }
    if (transitionsFlag >= 0) {
      let drops = 0, recoveries = 0;
      for (let i = 1; i < history.length; i++) {
        if (history[i] === history[i - 1]) continue;
        if (history[i]) recoveries++;
        else drops++;
      }
      row.transitions = { samples: history.length, drops, recoveries };
    }
    if (failureFlag >= 0) {
      const counts = { no_status: 0, http_4xx: 0, http_5xx: 0, other_http: 0 };
      for (const code of JSON.parse(codes)) {
        if (code === null) counts.no_status++;
        else if (code >= 400 && code < 500) counts.http_4xx++;
        else if (code >= 500 && code < 600) counts.http_5xx++;
        else counts.other_http++;
      }
      row.failure_counts = counts;
    }
    if (recoveryFlag >= 0) {
      row.recovery = { resolved: resolved ?? 0, clock_skew: invalid ?? 0, mean_ms, longest_ms };
    }
    if (thresholdFlag >= 0) row.consecutive_failures = streak;
    if (includeSuccess) row.success_latency = distribution(JSON.parse(success_timings));
    if (maxP95 !== null) {
      const observed = row.success_latency.p95_ms;
      if (minSuccessSamples) {
        row.success_latency.samples_needed = Math.max(0, minSuccessSamples - row.success_latency.samples);
      }
      row.success_latency.max_allowed_p95_ms = maxP95;
      row.success_latency.status = observed === null ? "unknown" : observed > maxP95 ? "breached" : "met";
    }
    if (latencyFlag >= 0) row.latency = distribution(JSON.parse(timings));
    if (maxAgeMs !== null) row.freshness = freshness(last_start, now, maxAgeMs);
    if (objective) row.slo = budget({ samples, successes, earliest_ms, latest_ms }, objective);
    if (sampleFlag >= 0) row.slo.samples_needed = Math.max(0, required - samples);
    return row;
  });
  const report = { endpoints };
  if (mode) report.mode = mode;
  if (minActive) {
    const active = endpoints.filter(row => !row.paused).length;
    report.coverage = { active, required: minActive, missing: Math.max(0, minActive - active) };
  }
  console.log(JSON.stringify(report));
  // Keep stdout usable for diagnostics while distinguishing outages from CLI errors.
  if (incidentFlag >= 0 && rows.some(row => row.streak >= minimum)) {
    process.exitCode = 3;
  } else if (freshnessFlag >= 0 && endpoints.some(row => !row.paused && row.freshness.status !== "fresh")) {
    process.exitCode = 4;
  } else if (sloGate >= 0 && endpoints.some(row => !row.paused && (row.slo.status !== "met" || row.slo.samples < required))) {
    process.exitCode = 5;
  } else if (report.coverage?.missing) {
    process.exitCode = 6;
  } else if (maxP95 !== null && endpoints.some(row => !row.paused &&
      (row.success_latency.status !== "met" || row.success_latency.samples_needed > 0))) {
    process.exitCode = 7;
  } else if (minStreak && endpoints.some(row => !row.paused && row.success_streak.needed)) {
    process.exitCode = 8;
  } else if (maxGapMs && endpoints.some(row => !row.paused && row.cadence.status !== "met")) {
    process.exitCode = 9;
  }
} catch (error) {
  const invalid = error.message === usage;
  console.error(invalid ? usage : "Cannot read monitor history. Check MONITOR_DB and initialize the database with server.mjs.");
  process.exitCode = invalid ? 2 : 1;
} finally {
  db?.close();
}
