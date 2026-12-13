const assert = require("node:assert/strict");
const { test } = require("node:test");
const { chromium } = require("playwright");

test("registers a sample, schedules checks, renders history and removes the endpoint", async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const url = process.env.MONITOR_URL || "http://127.0.0.1:3003/";
    assert.equal((await page.goto(url)).status(), 200);
    await page.keyboard.press("Tab");
    assert.equal(await page.locator(":focus").textContent(), "Skip to dashboard");
    await page.getByLabel("Name", { exact: true }).fill("QA Checkout");
    await page.getByLabel("Scenario").selectOption("checkout");
    await page.getByLabel("Timeout (ms)").fill("1500");
    await page.getByRole("button", { name: "Add sample" }).click();
    await page.getByText("Endpoint registered.", { exact: true }).waitFor();
    const card = page.locator(".endpoint").filter({ has: page.getByRole("heading", { name: "QA Checkout" }) });
    for (let attempt = 0; attempt < 7 && !(await card.getByText("Available", { exact: true }).isVisible()); attempt++) {
      await page.waitForTimeout(600);
      await page.reload();
    }
    await card.getByText("Available", { exact: true }).waitFor({ timeout: 2000 });
    await card.getByText("Check history", { exact: true }).click();
    assert.equal(await card.locator("tbody tr").count(), 1);
    assert.equal(await card.locator("meter").count(), 1);
    assert.equal(await card.locator("tbody td").nth(1).textContent(), "200");
    await card.getByRole("button", { name: "Check now" }).click();
    await page.getByRole("alert").waitFor();
    assert.match(await page.getByRole("alert").textContent(), /recent check|next check/);
    await card.getByRole("button", { name: "Pause schedule" }).click();
    await card.getByText("Paused", { exact: true }).waitFor();
    await page.reload();
    await card.getByRole("button", { name: "Resume schedule" }).click();
    await card.getByText("Available", { exact: true }).waitFor();
    await card.getByText("Remove endpoint", { exact: true }).click();
    await card.getByRole("button", { name: "Confirm removal" }).click();
    await card.waitFor({ state: "detached" });

    const forged = await page.request.post(new URL("actions", url).href, {
      form: { action: "sample", name: "Forged", target: "catalog", timeout: "1500" },
    });
    assert.equal(forged.status(), 403);
    const name = "<Test>" + "x".repeat(50);
    await page.getByLabel("Name", { exact: true }).fill(name);
    await page.getByLabel("Scenario").selectOption("outage");
    await page.getByRole("button", { name: "Add sample" }).click();
    await page.getByText("Endpoint registered.", { exact: true }).waitFor();
    const alert = page.getByRole("region", { name: "Open incidents" });
    for (let attempt = 0; attempt < 10 && !(await alert.isVisible()); attempt++) {
      await page.waitForTimeout(600);
      await page.reload();
    }
    assert.equal(await alert.getByRole("link").textContent({ timeout: 2000 }), name);
    await alert.getByRole("link").click();
    await page.getByText("Incident history (UTC)").click();
    assert.match(await page.locator(".endpoint details ol").textContent(), /Failed checks: 1/);
    assert.equal(await page.locator(".metrics div").filter({ hasText: "p95" }).locator("dd").textContent(), "182 ms");
    for (const width of [1280, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
  } finally {
    await browser.close();
  }
});
