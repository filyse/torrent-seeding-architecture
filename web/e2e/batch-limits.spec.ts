import { expect, test } from "@playwright/test";

if (process.env.TEST_CHROMIUM) test.use({ launchOptions: { executablePath: process.env.TEST_CHROMIUM } });

test("batch applies only selected directions and retries failures", async ({ page }) => {
  test.skip(!process.env.PLAYWRIGHT_BASE_URL);
  const engines = "a1 a2 a3 b1 b2 b3 b4 b5 b6 c1".split(" ").map((id, i) => ({
    id, online: true, disk_free: (i < 3 ? 2300 : 111 + i) * 1024 ** 3,
    download_limit: (i + 1) * 1024000, upload_limit: 20480000,
  }));
  const writes: string[] = [];
  const links = ["a","b","c"].map((id,i) => ({
    id, name: "WAN " + (i + 1), engines: engines.filter(e => e.id.startsWith(id)).map(e => e.id),
  }));
  await page.routeWebSocket("**/api/v1/ws", () => {});
  await page.route("**/api/v1/**", async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname.slice(7);
    const data: Record<string, unknown> = {
      "/auth/me": { role: "admin", name: "admin" }, "/network/links": { links }, "/engines": engines,
    };
    if (req.method() === "POST") {
      const id = path.split("/")[2];
      writes.push(id);
      if (id === "b1" && writes.length === 2) return route.fulfill({ status: 503, json: { detail: "offline" } });
      const engine = engines.find(e => e.id === id)!;
      Object.assign(engine, req.postDataJSON());
      return route.fulfill({ json: engine });
    }
    await route.fulfill({ json: data[path] ?? [] });
  });
  await page.goto("/settings");
  await page.getByRole("tab", { name: "Лимиты" }).click();
  const checks = page.locator(".batch-table input");
  const inputs = page.locator(".batch-fields input");
  const save = page.locator(".batch-editor button");
  await expect(checks).toHaveCount(10);
  await page.getByText("WAN 1", { exact: true }).first().click();
  await expect(page.locator(".batch-table :checked")).toHaveCount(3);
  await checks.nth(1).uncheck();
  await checks.nth(2).uncheck();
  await checks.nth(3).check();
  engines[0].download_limit = 7654321;
  await inputs.last().fill("12345");
  await save.click();
  await expect(page.locator(".batch-result")).toContainText("Не удалось сохранить — b1");
  expect(writes).toEqual(["a1", "b1"]);
  expect(engines[0].download_limit).toBe(7654321);
  expect(engines[0].upload_limit).toBe(12345 * 1024);
  await expect(page.locator(".batch-table :checked")).toHaveCount(1);
  await save.click();
  await expect(page.locator(".batch-result")).toContainText("Сохранено 1 из 1");
  await inputs.first().fill("0");
  await save.click();
  await expect(save).toBeDisabled();
  expect(engines[3].download_limit).toBe(0);
  expect(engines[3].upload_limit).toBe(12345 * 1024);
  expect(writes).toEqual(["a1","b1","b1","b1"]);
  for (const width of [1280, 820, 390, 320]) {
    await page.setViewportSize({ width, height: 850 });
    for (const tab of await page.locator(".limit-tabs button").all()) {
      await tab.click();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
  }
});
