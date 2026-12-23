import { expect, test } from "@playwright/test";

if (process.env.TEST_CHROMIUM) test.use({ launchOptions: { executablePath: process.env.TEST_CHROMIUM } });

test("speed policy previews selection, timed WAN, clear and undo", async ({ page }) => {
  test.skip(!process.env.PLAYWRIGHT_BASE_URL);
  const engines = "a1 a2 a3 b1 b2 b3 b4 b5 b6 c1".split(" ").map((id, i) => ({
    id, online: true, disk_free: (i < 3 ? 2300 : 111 + i) * 1024 ** 3,
    download_limit: (i + 1) * 1024000, upload_limit: 20480000,
  }));
  const writes: Record<string, unknown>[] = [];
  const state = { revision: 0, policy: {}, pending: [], now: 1712000000, history: [], undo: { ids: ["a1"], items: {} } };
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
    if (path === "/speed-policy") {
      if (req.method() === "POST") {
        writes.push(req.postDataJSON());
        state.revision++;
      }
      return route.fulfill({ json: state });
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
  await inputs.last().fill("12345");
  page.once("dialog", d => d.dismiss());
  await save.click();
  expect(writes).toHaveLength(0);
  page.on("dialog", d => d.accept());
  await save.click();
  await expect(save).toBeDisabled();
  expect(writes[0]).toMatchObject({ ids: ["a1","b1"], download: null, upload: 12345 * 1024, revision: 0 });
  const menus = page.locator(".batch-editor select");
  await menus.first().selectOption("b");
  await expect(page.locator(".batch-table :checked")).toHaveCount(6);
  await menus.last().selectOption("15");
  await inputs.first().fill("1000");
  await save.click();
  await expect(save).toBeDisabled();
  expect(writes[1]).toMatchObject({ action: "wan", wan: "b", minutes: 15, download: 1024000, upload: null });
  await page.getByText("Снять все лимиты", { exact: true }).click();
  await expect.poll(() => writes.length).toBe(3);
  expect(writes[2]).toMatchObject({ action: "clear", revision: 2 });
  await page.getByText("Отменить последнее").click();
  await expect.poll(() => writes.length).toBe(4);
  expect(writes[3]).toMatchObject({ action: "undo", revision: 3 });
  for (const width of [1280, 820, 390, 320]) {
    await page.setViewportSize({ width, height: 850 });
    for (const tab of await page.locator(".limit-tabs button").all()) {
      await tab.click();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
  }
});
