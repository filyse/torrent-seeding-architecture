import { expect, test } from "@playwright/test";

if (process.env.TEST_CHROMIUM) test.use({ launchOptions: { executablePath: process.env.TEST_CHROMIUM } });

test("queue settings and label quotas fit desktop and mobile", async ({ page }) => {
  test.skip(!process.env.PLAYWRIGHT_BASE_URL);
  let empty = false;
  const writes: string[] = [];
  await page.routeWebSocket("**/api/v1/ws", () => {});
  await page.route("**/api/v1/**", async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname.slice(7);
    if (req.method() !== "GET") writes.push(path);
    const data: Record<string, unknown> = {
      "/auth/me": { role: "admin", name: "admin" }, "/network/links": { links: [] },
      "/speed-policy": { revision: 0, policy: {}, pending: [], history: [], now: 0 },
      "/settings/upload": { max_parallel_uploads: 4, chunk_concurrency: 4 },
      "/settings/work-queues": { migrate_per_engine: 4, hash_per_engine: 2, disk_per_engine: 4 },
      "/labels": ["Active Adel", "A".repeat(100)],
      "/quotas": empty ? [] : [{ label: "Active Adel", enabled: true, uploaded_total: 536870912, upload_quota: 1073741824, percent: 50 }],
    };
    await route.fulfill({ json: data[path] ?? [] });
  });
  await page.goto("/settings");
  await page.getByRole("tab", { name: "Лимиты" }).click();
  const panel = page.locator(".limit-editor:visible");
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (const tab of ["Загрузка и очереди", "Квоты по меткам"]) {
      await page.locator(".limit-tabs").getByText(tab).click();
      if (tab.startsWith("Загрузка")) {
        await expect(panel.locator("input")).toHaveCount(5);
        await expect(panel.locator("input").nth(3)).toHaveValue("2");
      } else {
        await expect(panel.locator(".quota-meta")).toContainText("50%");
        const actions = panel.locator(".quota-entries button");
        const tops = await actions.evaluateAll(buttons => buttons.map(b => b.offsetTop));
        expect(new Set(tops).size).toBe(1);
        await panel.locator("select").selectOption({ index: 1 }, { force: true });
      }
      expect(await panel.evaluate(p => p.scrollWidth - p.clientWidth)).toBeLessThanOrEqual(1);
    }
  }
  empty = true;
  await panel.locator(".quota-heading button").click();
  await expect(panel).toContainText("Квоты не заданы");
  expect(writes).toEqual([]);
});
