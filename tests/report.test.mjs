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
