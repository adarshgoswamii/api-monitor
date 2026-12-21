import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const path = process.env.MONITOR_DB ?? fileURLToPath(new URL("./data/monitor.sqlite", import.meta.url));
let db;
try {
  db = new DatabaseSync(path, { readOnly: true });
  const endpoints = db.prepare(`
    SELECT e.id, e.mode, e.paused, COUNT(c.id) AS retained,
           COUNT(c.id) - COUNT(c.failure) AS successful,
           (SELECT opened_at FROM incidents WHERE endpoint_id = e.id
            AND resolved_at IS NULL) AS open_since_ms
    FROM endpoints e LEFT JOIN checks c ON c.endpoint_id = e.id
    GROUP BY e.id ORDER BY e.id
  `).all();
  console.log(JSON.stringify({ endpoints }));
} catch {
  console.error("Cannot read monitor history. Check MONITOR_DB and initialize the database with server.mjs.");
  process.exitCode = 1;
} finally {
  db?.close();
}
