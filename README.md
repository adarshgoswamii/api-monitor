# API Monitor

API Monitor records HTTP status, time to response headers and check failures. Its dashboard shows the latest result, observed availability, a latency chart, and timestamped history. Observed availability is the fraction of retained checks that succeeded.

## Start locally

Use Node.js 24 with its built-in SQLite module. From the repository root:

```sh
node server.mjs
```

Open `http://127.0.0.1:3003/`. Register a sample scenario and refresh the dashboard after the first scheduled check. Pause or resume the schedule without losing history. While paused, you can still run a manual check. Checkout includes a simulated HTTP failure. Search includes a simulated timeout. Sample results and latency are generated from fixtures. Live endpoint latency is measured from URL validation through the final response headers, including DNS and redirects.

The monitor runs one check at a time. Each endpoint is scheduled at most once a minute by default. Manual checks use a 15-second per-endpoint cooldown and a one-second global start interval. SQLite stores up to 100 results per endpoint. Removing an endpoint also removes its history. The dashboard supports up to 12 endpoints.

## Configuration and outbound requests

| Setting | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3003` | Loopback port for the dashboard |
| `MONITOR_DB` | `data/monitor.sqlite` | Local SQLite file. Use `:memory:` for a disposable run |
| `MONITOR_INTERVAL_MS` | `60000` | Scheduled interval per endpoint, from 15000 to 3600000 ms |
| `MONITOR_ALLOWED_HOSTS` | Empty | Exact, comma-separated public hostnames that an operator owns or is authorized to check |

Live probes require authorized direct egress where the validated DNS address can be pinned. A configured environment proxy disables live startup with a nonempty allowlist. Use sample mode on managed proxy networks. With live monitoring enabled, URLs must use HTTPS on port 443 without credentials, query strings or fragments. Paths should contain no secrets. Probes perform HEAD requests and count 2xx statuses as success.

The probe checks every DNS answer, rejects private, link-local, loopback and reserved address ranges, pins the chosen address while preserving TLS hostname validation, and reapplies the same controls to every redirect. A shared timeout covers DNS, requests and redirects. Response bodies are not retained. The dashboard binds to loopback and uses a form token and Host validation on mutations. This is a single-user tool. Public deployment would require authentication, network policy, and a long-running host with durable storage.

## Verification

```sh
node --test tests/*.test.mjs
```

Tests use mocked DNS and HTTP responses for SSRF, redirect, timeout and failure scenarios. The SQLite tests verify validation, limits, persistence, pause and resume, migration from the first prototype, and history retention. With a fresh sample server and Playwright available:

```sh
CHROMIUM_PATH=/usr/bin/chromium node --test tests/browser.cjs
```

The browser test covers scheduling, history, cooldown, pause and resume, deletion, responsive layout and rejection of unauthorized form submissions.

MIT. See [LICENSE](LICENSE).
