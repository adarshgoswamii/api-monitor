import { randomBytes } from "node:crypto";
import { readFile, mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Monitor, demoTargets, p95, recoveryTime } from "./monitor.mjs";
import { InputError, probeEndpoint } from "./probe.mjs";

const port = Number(process.env.PORT ?? 3003);
const path = process.env.MONITOR_DB ?? fileURLToPath(new URL("./data/monitor.sqlite", import.meta.url));
const intervalMs = Number(process.env.MONITOR_INTERVAL_MS ?? 60000);
if (!Number.isInteger(port) || port < 1 || port > 65535 ||
    !Number.isInteger(intervalMs) || intervalMs < 15000 || intervalMs > 3600000) {
  throw new Error("Use a valid PORT and a MONITOR_INTERVAL_MS from 15000 to 3600000.");
}
const hosts = new Set((process.env.MONITOR_ALLOWED_HOSTS ?? "").toLowerCase().split(",").map(host => host.trim()).filter(Boolean));
const proxyConfigured = Object.entries(process.env).some(([key, value]) => /^(https?|all)_proxy$/i.test(key) && value);
if (hosts.size && proxyConfigured) {
  throw new Error("This installation requires direct, policy-approved egress for DNS pinning. Live probes cannot start with a proxy configured.");
}
if (path !== ":memory:") {
  process.umask(0o077);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
}
const css = await readFile(new URL("./public/styles.css", import.meta.url));
const monitor = new Monitor({ path, probe: hosts.size ? probeEndpoint : undefined, allowedHosts: hosts });
const token = randomBytes(24).toString("hex");
const html = value => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const time = timestamp => new Date(timestamp).toISOString().replace("T", " ").slice(0, 19) + " UTC";

function form(action, fields, id) {
  return `<form method="post" action="/actions">
    <input type="hidden" name="csrf" value="${token}">
    <input type="hidden" name="action" value="${action}">
    ${id ? `<input type="hidden" name="id" value="${id}">` : ""}
    ${fields}</form>`;
}

function registration(openSample) {
  const targets = [...demoTargets].map(([id, target]) => `<option value="${id}">${target.label}</option>`).join("");
  const timeout = '<label>Timeout (ms)<input name="timeout" type="number" value="1500" min="250" max="10000" step="1" required></label>';
  return `<section aria-labelledby="add-heading"><h2 id="add-heading">Register endpoint</h2>
    <details${openSample ? " open" : ""}><summary>Sample scenario</summary>
    ${form("sample", `<div class="fields"><label>Name<input name="name" required maxlength="60" placeholder="Checkout API"></label>
    <label>Scenario<select name="target">${targets}</select></label>${timeout}<button>Add sample</button></div>`)}</details>
    ${hosts.size ? `<details><summary>Live HTTPS endpoint</summary>
      <p>Approved hosts: ${html([...hosts].join(", "))}</p>
      ${form("live", `<div class="fields"><label>Name<input name="name" required maxlength="60"></label>
      <label>HTTPS URL<input name="target" type="url" required maxlength="1024"></label>${timeout}
      <button>Add endpoint</button></div>`)}</details>` : ""}
    </section>`;
}

function endpointCard(endpoint) {
  const rows = monitor.history(endpoint.id);
  const latest = rows[0];
  const successes = rows.filter(row => row.failure === null).length;
  const availability = rows.length ? `${(successes / rows.length * 100).toFixed(1)}%` : "—";
  const scale = Math.max(1, ...rows.slice(0, 6).map(row => row.latency_ms));
  const unavailable = !monitor.canCheck(endpoint);
  const status = unavailable ? "Disabled" : endpoint.paused ? "Paused" :
    latest ? (latest.failure ? "Failed" : "Available") : "Waiting";
  const chart = rows.slice(0, 6).map(row => `
    <li><span>${time(row.checked_at).slice(11, 19)}</span>
      <meter min="0" max="${scale}" value="${row.latency_ms}" aria-label="Latency at ${time(row.checked_at)}">${row.latency_ms} ms</meter>
      <span>${row.latency_ms} ms</span></li>`).join("");
  const table = rows.map(row => `<tr><td>${time(row.checked_at)}</td>
    <td>${row.status ?? "—"}</td><td>${row.latency_ms} ms</td><td>${html(row.failure ?? "OK")}</td></tr>`).join("");
  return `<article class="endpoint" id="endpoint-${endpoint.id}">
    <header><div><h3>${html(endpoint.name)}</h3>
      <p>${endpoint.mode === "sample" ? `Sample · ${demoTargets.get(endpoint.target).label}` : html(endpoint.target)}
      · ${endpoint.timeout_ms} ms timeout</p></div><span class="status ${status.toLowerCase()}">${status}</span></header>
    <dl class="metrics"><div><dt>Observed availability</dt><dd>${availability}</dd></div>
      <div><dt>Last latency</dt><dd>${latest ? `${latest.latency_ms} ms` : "—"}</dd></div>
      <div><dt>p95 latency</dt><dd>${rows.length ? `${p95(rows)} ms` : "—"}</dd></div>
      <div><dt>Successful / stored checks</dt><dd>${successes} / ${rows.length}</dd></div></dl>
    ${latest?.failure ? `<p class="failure">${html(latest.failure)}</p>` : ""}
    ${rows.length ? `<h4>Recent latency (UTC)</h4><ol class="chart">${chart}</ol>
      <details><summary>Check history</summary><div class="table-scroll"><table>
      <caption class="visually-hidden">History for ${html(endpoint.name)}</caption>
      <thead><tr><th scope="col">Time</th><th scope="col">HTTP</th><th scope="col">Latency</th><th scope="col">Result</th></tr></thead>
      <tbody>${table}</tbody></table></div></details>` : '<p class="muted">Waiting for the first check.</p>'}
    ${endpoint.incidents.length ? `<details><summary>Incident history (UTC)</summary>
      <ol>${endpoint.incidents.map(item => `<li><strong>${time(item.opened_at)}</strong> ·
        ${item.resolved_at === null ? "Open" : `Recovered ${time(item.resolved_at)} · Observed duration ${recoveryTime(item)}`} ·
        Failed checks: ${item.failures} · ${html(item.last_failure)}</li>`).join("")}</ol></details>` : ""}
    <div class="controls">
      ${unavailable ? '<p class="muted">Live checks are disabled for this endpoint.</p>' : `
        ${form("check", '<button>Check now</button>', endpoint.id)}
        ${form(endpoint.paused ? "resume" : "pause",
          `<button class="secondary">${endpoint.paused ? "Resume schedule" : "Pause schedule"}</button>`, endpoint.id)}
      `}
      <details><summary>Remove endpoint</summary><p>This removes its stored history.</p>
        ${form("remove", '<button class="secondary">Confirm removal</button>', endpoint.id)}</details>
    </div></article>`;
}

function dashboard(message = "", error = false) {
  const endpoints = monitor.endpoints().map(endpoint => ({ ...endpoint, incidents: monitor.incidents(endpoint.id) }));
  const open = endpoints.filter(endpoint => endpoint.incidents[0]?.resolved_at === null);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Endpoint Monitor</title><meta name="description" content="Inspect endpoint availability and response times.">
    <link rel="stylesheet" href="/styles.css"></head><body>
    <a class="skip" href="#main">Skip to dashboard</a>
    <header class="top"><div class="shell"><a href="/">Endpoint Monitor</a><a href="/">Refresh dashboard</a></div></header>
    <main class="shell" id="main"><h1>Endpoint health</h1>
      <p class="lede">Track HTTP outcomes, response time, and recent check history.</p>
      <p class="muted">Checks are scheduled every ${intervalMs / 1000}s per endpoint. Sample scenarios use simulated outcomes and latency.</p>
      ${message ? `<p class="feedback" role="${error ? "alert" : "status"}">${html(message)}</p>` : ""}
      ${open.length ? `<section class="failure" aria-label="Open incidents">
        <strong>Open incidents (${open.length})</strong>
        <ul>${open.map(({ id, name, incidents: [incident] }) => `<li>
          <a href="#endpoint-${id}">${html(name)}</a> since ${time(incident.opened_at)} ·
          Failed checks: ${incident.failures} · ${html(incident.last_failure)}</li>`).join("")}</ul>
        Refresh to see the latest results.</section>` : ""}
      ${registration(endpoints.length === 0 && hosts.size === 0)}
      <section aria-labelledby="endpoint-heading"><h2 id="endpoint-heading">Monitored endpoints</h2>
      ${endpoints.length ? `<div class="cards">${endpoints.map(endpointCard).join("")}</div>` :
        '<p class="empty">Register a sample scenario to collect your first result.</p>'}</section>
    </main></body></html>`;
}

function respond(response, status, type, body) {
  response.writeHead(status, {
    "Content-Type": `${type}; charset=utf-8`,
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

async function readForm(request) {
  if (request.headers["content-type"] !== "application/x-www-form-urlencoded") {
    throw new InputError("Invalid form submission.");
  }
  const length = Number(request.headers["content-length"]);
  if (!Number.isInteger(length) || length < 1 || length > 4096) {
    throw new InputError("The form submission is too large or is empty.");
  }
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 }, async (request, response) => {
  try {
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(request.headers.host)) {
      respond(response, 400, "text/plain", "Use the local API Monitor address.");
      return;
    }
    if (request.method === "GET" && request.url === "/styles.css") {
      respond(response, 200, "text/css", css);
      return;
    }
    if (request.method === "GET" && /^\/(?:\?.*)?$/.test(request.url)) {
      const url = new URL(request.url, `http://127.0.0.1:${port}`);
      respond(response, 200, "text/html", dashboard(url.searchParams.get("message")?.slice(0, 100)));
      return;
    }
    if (request.method !== "POST" || request.url !== "/actions") {
      respond(response, 404, "text/plain", "Page not found.");
      return;
    }

    const fields = await readForm(request);
    if (fields.get("csrf") !== token) {
      respond(response, 403, "text/plain", "Reload the dashboard before submitting this form.");
      return;
    }
    const action = fields.get("action");
    let message;
    if (action === "sample" || action === "live") {
      monitor.register({
        name: fields.get("name"), target: fields.get("target"), timeoutMs: Number(fields.get("timeout")), mode: action,
      });
      message = "Endpoint registered.";
    } else if (["check", "remove", "pause", "resume"].includes(action)) {
      const id = Number(fields.get("id"));
      if (!Number.isSafeInteger(id) || id < 1) throw new InputError("Endpoint not found.");
      if (action === "check") {
        await monitor.check(id);
        message = "Check recorded.";
      } else if (action === "remove") {
        monitor.delete(id);
        message = "Endpoint removed.";
      } else {
        monitor.setPaused(id, action === "pause");
        message = action === "pause" ? "Scheduled checks paused." : "Scheduled checks resumed.";
      }
    } else {
      throw new InputError("Unknown dashboard action.");
    }
    response.writeHead(303, { Location: `/?message=${encodeURIComponent(message)}` }).end();
  } catch (error) {
    if (error instanceof InputError) respond(response, 400, "text/html", dashboard(error.message, true));
    else respond(response, 500, "text/plain", "The monitor could not finish this request.");
  }
});

const schedule = setInterval(async () => {
  try {
    const id = monitor.nextScheduled(intervalMs);
    if (id !== undefined) await monitor.check(id, { intervalMs });
  } catch (error) {
    if (!(error instanceof InputError)) console.error("Could not store a scheduled check.");
  }
}, 3000);
schedule.unref();
server.listen(port, "127.0.0.1", () => console.log(`API Monitor listening on http://127.0.0.1:${port}/`));
