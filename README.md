# API Monitor

API Monitor records HTTP status, time to response headers and check failures. Its dashboard shows the latest result, observed availability, a latency chart, and timestamped history. Observed availability is the fraction of retained checks that succeeded.

## Start locally

Use Node.js 24 with its built-in SQLite module. From the repository root:

```sh
node server.mjs
```

Open `http://127.0.0.1:3003/`. Register a sample scenario and refresh the dashboard after the first scheduled check. Pause or resume the schedule without losing history. While paused, you can still run a manual check. Checkout includes a simulated HTTP failure. Search includes a simulated timeout. Sample results and latency are generated from fixtures. Live endpoint latency is measured from URL validation through the final response headers, including DNS and redirects.

The monitor runs one check at a time. Each endpoint is scheduled at most once a minute by default. Manual checks use a 15-second per-endpoint cooldown and a one-second global start interval. SQLite stores up to 100 results per endpoint. Removing an endpoint also removes its history. The dashboard supports up to 12 endpoints.

The scheduler prioritizes unchecked endpoints, then the earliest recorded check by insertion order among due endpoints. After a backward clock adjustment, endpoints with future timestamps remain eligible without losing their turn to newly checked peers.

If the probe throws or SQLite cannot store a result, automatic retries for that endpoint wait one scheduling interval so other endpoints can run. This delay lives in memory and clears on restart or a successful manual recording. Internal errors do not create outage samples. Ordinary HTTP failures and timeouts still count.

## Try an incident

Choose **Outage and recovery** and add the sample. Refresh after the first check to see an alert linking to the endpoint. The sample repeats two HTTP 503 responses followed by a success. The second failure updates the same incident. The success removes the alert and records the recovery time under **Incident history (UTC)**.

- Alerts appear locally on refresh. No email or webhook is sent.
- Pausing a schedule leaves an open incident in place. A successful manual or scheduled check resolves it.
- SQLite retains the latest 20 incidents per endpoint across restarts. On upgrade, the monitor reconstructs incidents from retained checks, so an older outage may have an incomplete start time or count.
- The p95 latency is the nearest-rank 95th percentile of up to 100 stored checks, including failures and timeouts. With fewer than 20 checks it equals the slowest result.

## Configuration and outbound requests

| Setting | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3003` | Loopback port for the dashboard |
| `MONITOR_DB` | `data/monitor.sqlite` | Local SQLite file. Use `:memory:` for a disposable run |
| `MONITOR_INTERVAL_MS` | `60000` | Scheduled interval per endpoint, from 15000 to 3600000 ms |
| `MONITOR_ALLOWED_HOSTS` | Empty | Exact, comma-separated public hostnames that an operator owns or is authorized to check |

Live probes require authorized direct egress where the validated DNS address can be pinned. A configured environment proxy disables live startup with a nonempty allowlist. Use sample mode on managed proxy networks. With live monitoring enabled, URLs must use HTTPS on port 443 without credentials, query strings or fragments. Paths should contain no secrets. Probes perform HEAD requests and count 2xx statuses as success.

The probe checks every DNS answer, rejects private, link-local, loopback and reserved address ranges, pins the chosen address while preserving TLS hostname validation, and reapplies the same controls to every redirect. The probe follows at most three redirects and stops before repeating a normalized URL, avoiding another DNS lookup for a redirect loop. Within each redirect hop, up to three distinct vetted DNS answers may be tried for connection failures or an exhausted per-address time budget; HTTP responses and certificate errors are not retried. For dual-stack hosts the second attempt switches address families, even if the resolver lists many addresses of one family first. A shared timeout covers DNS, address failover and redirects. Response bodies are not retained. The dashboard binds to loopback and uses a form token and Host validation on mutations. This is a single-user tool. Public deployment would require authentication, network policy, and a long-running host with durable storage.

## Verification

```sh
node --test tests/*.test.mjs
```

Tests use mocked DNS and HTTP responses for SSRF, redirect, timeout and failure scenarios. The SQLite tests verify validation, limits, persistence, pause and resume, migration from the first prototype, and history retention. With a fresh sample server and Playwright available:

```sh
CHROMIUM_PATH=/usr/bin/chromium node --test tests/browser.cjs
```

The browser test covers dashboard alerts, incident history, scheduling, check history, cooldown, pause and resume, deletion, responsive layout and rejection of unauthorized form submissions.

MIT. See [LICENSE](LICENSE).

## Export a local status snapshot

Run `node report.mjs > status.json` with Node.js 24 against an initialized, file-backed database. Set `MONITOR_DB` to the same file as the server. This read-only command performs no network checks and omits names, URLs and failure messages.

Each endpoint includes its ID, mode, pause flag (0 or 1), retained and successful check counts, and the open incident start in Unix milliseconds or null. Zero retained checks means availability is unknown. The command exits with status 1 if the database cannot be read.

### Check an availability objective

To see whether an endpoint has recovered recently while retaining its broader history, compare two snapshots from the same initialized database:

```sh
node report.mjs --slo 99.9
node report.mjs --slo 95 --last 20
```

Each endpoint keeps its full retained counts and gains an `slo` object for the most recent requested checks, in insertion order. The default is 100 checks. If fewer exist, the calculation uses only actual observations. Sample and live endpoints are reported separately. Manual checks count, paused endpoints retain their last observations, and missing checks do not count as successes or failures. Inspect `samples`, `earliest_ms` and `latest_ms` (Unix milliseconds) for sparse or stale data.

At 95% over 20 checks, one failure meets the target with zero remaining failures. Two failures give `status: "breached"` and `remaining_failures: -1`. The allowance is the number of whole failures permitted in this observed window, rounded down before comparing. With no samples, status is `unknown` and percentages for observed availability and budget counts are null. With at most 100 retained checks, a 99.9% target permits no failures. This sample-based measure cannot establish monthly uptime or predict how many future failures are safe as the window rolls.

Targets accept 0.01 through 100 percent with at most two decimal places. The optional check count accepts integers 1–100. Invalid arguments exit with code 2. A readable report exits successfully even when an objective is breached, so automated consumers should check each `slo.status`.

### Detect stale observations

A healthy last check can hide a stopped scheduler. Run `node report.mjs --max-age 180 --slo 95 --last 20` to flag data older than three minutes separately from availability. Choose a positive whole number of seconds that allows for check intervals and scheduling delays.

Each endpoint gains `freshness.status` and `freshness.age_ms`. The latest inserted check's start time determines age, including manual checks. At the threshold the check is still `fresh`. Older data is `stale`. Missing checks produce `unknown` and future timestamps produce `clock_skew`, both with null age. A failed check can be fresh. Inspect `paused` before alerting on a stale endpoint.

### Signal open incidents to a shell job

`node report.mjs --fail-on-incident` writes the same JSON and exits with code 3 if any incident is open. This includes sample and paused endpoints. A recovery clears the alert even when historical availability is still below target. Exit 0 means no recorded open incidents. It cannot prove that checks are running.

```sh
status=0
node report.mjs --fail-on-incident --max-age 180 > status.json || status=$?
case "$status" in
  0) echo "No open incidents" ;;
  3) echo "Open incident detected. Inspect status.json" >&2 ;;
  *) echo "Report failed. Check arguments and database access" >&2 ;;
esac
exit "$status"
```

Use a database with only live endpoints for operational alerts. The report reads stored data without contacting monitored services.

### Report latency alongside availability

Run `node report.mjs --latency` to inspect the last 100 retained checks per endpoint, or `node report.mjs --latency --slo 95 --last 20` to compare latency and availability over the same recent window. Each endpoint gains a `latency` object containing `samples`, `p50_ms`, `p95_ms` and `max_ms`. Missing timings are null when no checks exist.

The nearest-rank calculation includes failures and timeout durations, so slow failures remain visible. With fewer than 20 observations, p95 equals the maximum. Check the sample count before interpreting a spike.

### Ignore a single transient failure in a shell alert

Use `node report.mjs --fail-on-incident --min-failures 2` to return exit code 3 only when at least one endpoint has failed twice or more in a row. A single failed check still opens an incident. The option changes the shell signal only and adds `consecutive_failures` per endpoint to the JSON.

The count comes from the open incident, independent of the retained history and any `--last` window. A successful check resets the count to zero. Pausing preserves it. The threshold must be a positive integer and requires `--fail-on-incident`.

### Measure recovery after an outage

Run `node report.mjs --recovery` to see each endpoint's resolved incident count, mean and longest observed recovery in milliseconds. This uses retained incidents (up to 20 including any open one), independently of the SLO check window. The interval runs from the first failed check to the first successful one, so pauses and probe frequency affect the estimate. Open incidents are excluded. A resolution before its opening increments `clock_skew` within `resolved` but contributes no duration. With no usable intervals, both durations are null.

### Diagnose a missed availability target

Run `node report.mjs --failures --slo 95 --last 20`. Each endpoint's `failure_counts` groups the window's failed checks into HTTP 4xx, 5xx, other HTTP and no recorded status. The four counts sum to `slo.failures`. Missing status can mean a timeout, a connection problem or a blocked request. The report omits raw error messages. Use `--failures` alone for all retained checks and inspect `retained` to distinguish an empty history from a healthy one.

### Alert on missing observations

Run `node report.mjs --max-age 180 --fail-on-stale > status.json` to detect a stopped scheduler even when the last probe succeeded. Exit 4 means an unpaused endpoint has an old, missing or future check. Paused endpoints remain in JSON but are ignored by this gate. An empty inventory passes. Add `--fail-on-incident` to check outages too. An incident meeting the configured threshold takes precedence (exit 3).

### Inspect recent failures without setting an objective

Run `node report.mjs --last 10 --failures --latency` for a recent diagnostic window per endpoint. Choose 1 to 100 checks in insertion order. Both breakdowns use the same window, including when combined with an SLO. Retained totals, incident streaks and recovery statistics stay independent of the window. Without a breakdown or SLO, `--last` is rejected.

### Enforce availability in a deployment check

Run `node report.mjs --slo 99.9 --last 100 --fail-on-slo > availability.json`. Exit 5 means at least one active endpoint breached its objective or has no observations. The report still distinguishes these cases. A recovered endpoint can keep failing until the failure leaves its window. At 99.9% with 100 samples, even one failure breaks the budget.

Paused endpoints remain visible but do not block this check. An empty inventory passes. When combined, incident (3) and freshness (4) gates take precedence in that order.

### Distinguish flapping from a continuous outage

Run `node report.mjs --transitions --last 20 --failures`. Each endpoint reports how often adjacent checks changed from success to failure (`drops`) or failure to success (`recoveries`). For example, success → failure → failure → success gives one drop and one recovery. The first sample sets the baseline, even if it failed. Only checks inside the window count, in insertion order so clock corrections cannot reorder them.

### Guard against a cold monitoring history

Run `node report.mjs --slo 99 --last 100 --fail-on-slo --min-samples 20` before a rollout. A new endpoint with one successful probe can meet the percentage target but still lack evidence. The gate returns 5 if any active endpoint has too few checks. Each endpoint reports `slo.samples_needed` separately from its observed percentage and status. Choose a positive minimum no larger than the window. Paused endpoints remain visible without blocking the rollout.

### Separate response latency from failed probes

Run `node report.mjs --last 20 --latency --success-latency` to compare all attempts with successful responses. Fast failures can mask slow successful requests, while timeouts can inflate the overall p95. The report selects the most recent 20 checks per endpoint first, then excludes failures from `success_latency`. A window with no successes has zero samples and null timings.

### Detect missing monitoring coverage

Run `node report.mjs --min-active 2 --max-age 180 --fail-on-stale` to require two unpaused endpoints and recent checks. A fresh database or accidentally paused inventory can otherwise pass the freshness gate. The positive integer minimum counts configured, unpaused sample and live endpoints even before their first probe. For mixed databases, run `node report.mjs --mode live --min-active 1 --fail-on-incident`. This excludes simulated outages and prevents sample endpoints from satisfying live coverage. All gates and endpoint summaries use the selected mode. The report echoes the selection in `mode`. Use `--mode sample` to inspect simulations alone. With no matching endpoints, the report is empty and a positive coverage requirement returns 6.

The optional top-level `coverage` object reports `active`, `required` and `missing`. A shortfall returns exit 6 after the incident, freshness and SLO gates. Omitting the flag preserves the original report.

### Block a rollout on slow successful responses

Run `node report.mjs --last 20 --max-success-p95-ms 300 --slo 95 --fail-on-slo --min-active 1` to check responsiveness alongside availability and coverage. The positive integer limit applies to the nearest-rank p95 of successful checks within the latest 20 attempts. Equality passes. Failed probes stay in the availability denominator.

This enables `success_latency` and adds `max_allowed_p95_ms` and `status`. Exit 7 means an unpaused endpoint exceeded the limit (`breached`) or had no recent success (`unknown`). Earlier gates take precedence. Paused endpoints still report their latency. To prevent a single fast success from passing the gate, run `node report.mjs --last 20 --max-success-p95-ms 300 --min-success-samples 15`. The minimum must be between one and the window size (default 100). Only successes within that window count. Exit 7 also applies when an unpaused endpoint has a positive `success_latency.samples_needed`, even if its observed p95 meets the limit.

### Require a stable recovery

Run `node report.mjs --mode live --min-active 1 --min-success-streak 3 --max-age 120 --fail-on-stale` before resuming traffic. A single success closes an incident, but this gate requires three consecutive successes at the end of each active endpoint's history. A failed check resets the streak. The count is bounded by `--last` (default 100). The required value must be between one and that window size. Exit 8 indicates insufficient consecutive successes, including an unchecked endpoint. Earlier gates take precedence. Paused endpoints still show their streak.

### Detect missed probes after a scheduler restart

Run `node report.mjs --mode live --last 20 --max-gap 180 --max-age 180 --fail-on-stale --min-active 1`. A fresh check can hide a long monitoring outage. The cadence gate compares adjacent probe start times in insertion order, including failed checks. It measures gaps within the window only, so keep the separate freshness check for the time since the latest probe. Use positive whole seconds and a window of at least two checks.

Exit 9 signals an active endpoint with fewer than two samples, a backward clock jump or a gap strictly above the limit. Earlier gates take precedence. The report includes the longest nonnegative gap, count of excessive intervals and count of backward jumps. A gap alone cannot distinguish downtime from intentional pauses.
