import { DatabaseSync } from "node:sqlite";
import { InputError, validateUrl } from "./probe.mjs";

export const demoTargets = new Map([
  ["outage", { label: "Outage and recovery", samples: [[503, 182], [503, 210], [200, 73]] }],
  ["catalog", { label: "Catalog API", samples: [[200, 44], [200, 61], [200, 55], [200, 72], [200, 48]] }],
  ["checkout", { label: "Checkout API", samples: [[200, 103], [200, 115], [503, 190], [200, 98], [200, 121]] }],
  ["search", { label: "Search API", samples: [[200, 79], [null, 1500], [200, 96], [200, 85], [200, 89]] }],
]);
const historyLimit = 100;
const endpointLimit = 12;

export function p95(rows) {
  const times = rows.map(row => row.latency_ms).sort((a, b) => a - b);
  return times.length ? times[Math.ceil(times.length * 0.95) - 1] : null;
}

export class Monitor {
  #db;
  #probe;
  #allowed;
  #now;
  #active = false;
  #internalFailures = new Map();
  #lastStart = -Infinity;

  constructor({ path = ":memory:", probe, allowedHosts = new Set(), now = Date.now } = {}) {
    this.#db = new DatabaseSync(path);
    this.#probe = probe;
    this.#allowed = allowedHosts;
    this.#now = now;
    this.#db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS endpoints (
        id INTEGER PRIMARY KEY, name TEXT NOT NULL, target TEXT NOT NULL UNIQUE,
        timeout_ms INTEGER NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('sample', 'live')),
        checks_run INTEGER NOT NULL DEFAULT 0,
        paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0, 1))
      );
      CREATE TABLE IF NOT EXISTS checks (
        id INTEGER PRIMARY KEY, endpoint_id INTEGER NOT NULL REFERENCES endpoints(id) ON DELETE CASCADE,
        checked_at INTEGER NOT NULL, status INTEGER, latency_ms INTEGER NOT NULL, failure TEXT
      );
      CREATE INDEX IF NOT EXISTS checks_endpoint ON checks (endpoint_id, id DESC);
    `);
    // Preserve endpoint IDs and history when opening a database from the first prototype.
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      // Old dashboard forms retain endpoint IDs. Keep the highest allocated ID
      // even after deletion, without rebuilding tables referenced by history.
      this.#db.exec(`
        CREATE TABLE IF NOT EXISTS endpoint_sequence (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1), last_id INTEGER NOT NULL
        );
        INSERT OR IGNORE INTO endpoint_sequence SELECT 1, COALESCE(MAX(id), 0) FROM endpoints;
        CREATE TRIGGER IF NOT EXISTS advance_endpoint_sequence AFTER INSERT ON endpoints
        BEGIN
          UPDATE endpoint_sequence SET last_id = MAX(last_id, NEW.id);
        END;
      `);
      if (!this.#db.prepare("PRAGMA table_info(endpoints)").all().some(column => column.name === "paused")) {
        this.#db.exec("ALTER TABLE endpoints ADD COLUMN paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0, 1))");
      }
      if (!this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='incidents'").get()) {
        this.#db.exec(`
          CREATE TABLE incidents (
            id INTEGER PRIMARY KEY, endpoint_id INTEGER NOT NULL REFERENCES endpoints(id) ON DELETE CASCADE,
            opened_at INTEGER NOT NULL, resolved_at INTEGER, failures INTEGER NOT NULL, last_failure TEXT NOT NULL
          );
          CREATE UNIQUE INDEX one_active_incident ON incidents(endpoint_id) WHERE resolved_at IS NULL;
          CREATE INDEX incident_history ON incidents(endpoint_id, id DESC);
        `);
        for (const row of this.#db.prepare("SELECT endpoint_id, checked_at, failure FROM checks ORDER BY id").all()) {
          this.#recordOutcome(row.endpoint_id, row.checked_at, row.failure);
        }
      }
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      this.#db.close();
      throw error;
    }
  }

  register({ name, target, timeoutMs, mode }) {
    const title = typeof name === "string" ? name.trim() : "";
    if (!title || title.length > 60 || /[\p{Cc}]/u.test(title)) {
      throw new InputError("Enter a name between 1 and 60 characters.");
    }
    if (!Number.isInteger(timeoutMs) || timeoutMs < 250 || timeoutMs > 10000) {
      throw new InputError("Set a timeout from 250 to 10,000 ms.");
    }
    if (this.endpoints().length >= endpointLimit) throw new InputError("Endpoint limit reached.");
    if (mode === "sample") {
      if (!demoTargets.has(target)) throw new InputError("Choose a sample scenario.");
    } else if (mode === "live" && this.#probe) {
      target = validateUrl(target, this.#allowed).href;
    } else {
      throw new InputError("Live probes are disabled.");
    }
    if (this.#db.prepare("SELECT id FROM endpoints WHERE target = ?").get(target)) {
      throw new InputError("That endpoint is already registered.");
    }
    const result = this.#db.prepare(
      `INSERT INTO endpoints (id, name, target, timeout_ms, mode)
       SELECT last_id + 1, ?, ?, ?, ? FROM endpoint_sequence`,
    ).run(title, target, timeoutMs, mode);
    return Number(result.lastInsertRowid);
  }

  endpoints() {
    return this.#db.prepare("SELECT * FROM endpoints ORDER BY id").all();
  }

  history(id) {
    return this.#db.prepare("SELECT * FROM checks WHERE endpoint_id = ? ORDER BY id DESC").all(id);
  }

  incidents(id) {
    return this.#db.prepare("SELECT * FROM incidents WHERE endpoint_id = ? ORDER BY id DESC").all(id);
  }

  #recordOutcome(id, time, failure) {
    if (failure === null) {
      this.#db.prepare("UPDATE incidents SET resolved_at = ? WHERE endpoint_id = ? AND resolved_at IS NULL").run(time, id);
      return;
    }
    this.#db.prepare(`
      INSERT INTO incidents (endpoint_id, opened_at, failures, last_failure) VALUES (?, ?, 1, ?)
      ON CONFLICT(endpoint_id) WHERE resolved_at IS NULL
      DO UPDATE SET failures = failures + 1, last_failure = excluded.last_failure
    `).run(id, time, failure);
    this.#db.prepare(`DELETE FROM incidents WHERE endpoint_id = ? AND id IN
      (SELECT id FROM incidents WHERE endpoint_id = ? ORDER BY id DESC LIMIT -1 OFFSET 20)`).run(id, id);
  }

  setPaused(id, paused) {
    if (!this.#db.prepare("UPDATE endpoints SET paused = ? WHERE id = ?").run(Number(paused), id).changes) {
      throw new InputError("Endpoint not found.");
    }
  }

  canCheck(endpoint) {
    if (endpoint.mode === "sample") return true;
    if (!this.#probe) return false;
    try {
      validateUrl(endpoint.target, this.#allowed);
      return true;
    } catch (error) {
      if (error instanceof InputError) return false;
      throw error;
    }
  }

  nextScheduled(intervalMs) {
    // A clock correction can leave the latest stored check in the future.
    const now = this.#now();
    return this.#db.prepare(`
      SELECT e.id, e.mode, e.target
      FROM endpoints e LEFT JOIN checks latest ON latest.id = (
        SELECT c.id FROM checks c WHERE c.endpoint_id = e.id ORDER BY c.id DESC LIMIT 1
      )
      WHERE e.paused = 0 AND (latest.id IS NULL OR latest.checked_at <= ? OR latest.checked_at > ?)
      -- Unchecked endpoints first, then oldest insertion even across clock jumps.
      ORDER BY latest.id, e.id
    `).all(now - intervalMs, now).find(endpoint => {
      const failedAt = this.#internalFailures.get(endpoint.id);
      // An internal error leaves no check row. Avoid retrying the same endpoint every tick.
      if (failedAt !== undefined && now >= failedAt && now - failedAt < intervalMs) return false;
      return this.canCheck(endpoint);
    })?.id;
  }

  async check(id, { intervalMs = 15000 } = {}) {
    const endpoint = this.#db.prepare("SELECT * FROM endpoints WHERE id = ?").get(id);
    if (!endpoint) throw new InputError("Endpoint not found.");
    if (!this.canCheck(endpoint)) throw new InputError("Live probes are disabled.");
    const now = this.#now();
    const last = this.#db.prepare("SELECT checked_at FROM checks WHERE endpoint_id = ? ORDER BY id DESC LIMIT 1").get(id);
    if (this.#active || (now >= this.#lastStart && now - this.#lastStart < 1000)) throw new InputError("A recent check is still being processed. Try again shortly.");
    if (last && now >= last.checked_at && now - last.checked_at < intervalMs) {
      throw new InputError(`The next check is available in ${Math.ceil((intervalMs - now + last.checked_at) / 1000)}s.`);
    }
    this.#active = true;
    this.#lastStart = now;
    try {
      let result;
      if (endpoint.mode === "sample") {
        const { samples } = demoTargets.get(endpoint.target);
        const [status, latencyMs] = samples[endpoint.checks_run % samples.length];
        result = status === null || latencyMs > endpoint.timeout_ms
          ? { status: null, failure: "Simulated timeout.", latencyMs: endpoint.timeout_ms }
          : { status, failure: status < 300 ? null : `Simulated HTTP ${status}.`, latencyMs };
      } else {
        result = await this.#probe(endpoint.target, { allowedHosts: this.#allowed, timeoutMs: endpoint.timeout_ms });
      }
      this.#db.exec("BEGIN");
      try {
        this.#db.prepare(
          "INSERT INTO checks (endpoint_id, checked_at, status, latency_ms, failure) VALUES (?, ?, ?, ?, ?)",
        ).run(id, now, result.status, result.latencyMs, result.failure);
        this.#recordOutcome(id, now, result.failure);
        this.#db.prepare("UPDATE endpoints SET checks_run = checks_run + 1 WHERE id = ?").run(id);
        this.#db.prepare(`DELETE FROM checks WHERE endpoint_id = ? AND id IN
          (SELECT id FROM checks WHERE endpoint_id = ? ORDER BY id DESC LIMIT -1 OFFSET ?)`).run(id, id, historyLimit);
        this.#db.exec("COMMIT");
      } catch (error) {
        this.#db.exec("ROLLBACK");
        throw error;
      }
      this.#internalFailures.delete(id);
      return result;
    } catch (error) {
      this.#internalFailures.set(id, this.#now());
      throw error;
    } finally {
      this.#active = false;
    }
  }

  delete(id) {
    if (this.#active) throw new InputError("Wait for the current check to finish.");
    if (!this.#db.prepare("DELETE FROM endpoints WHERE id = ?").run(id).changes) {
      throw new InputError("Endpoint not found.");
    }
    this.#internalFailures.delete(id);
  }

  close() {
    this.#db.close();
  }
}

// Checks bound the observed incident window. A clock reset can invert timestamps.
export function recoveryTime({ opened_at, resolved_at }) {
  if (resolved_at === null || resolved_at < opened_at) return "unknown";
  const seconds = Math.floor((resolved_at - opened_at) / 1000);
  if (!seconds) return "under 1s";
  return [Math.floor(seconds / 3600) + "h", Math.floor(seconds / 60) % 60 + "m",
    seconds % 60 + "s"].filter(part => !part.startsWith("0")).join(" ");
}
