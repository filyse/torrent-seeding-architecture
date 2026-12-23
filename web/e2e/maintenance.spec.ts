import { expect, test } from "@playwright/test";

if (process.env.TEST_CHROMIUM) test.use({ launchOptions: { executablePath: process.env.TEST_CHROMIUM } });

test("maintenance groups, search, dialogs and backup selection", async ({ page }) => {
  test.skip(!process.env.PLAYWRIGHT_BASE_URL);
  const writes: string[] = [];
  const items = Array.from({ length: 16 }, (_, i) => ({
    filename: "db-" + i + ".dump", size: 1048576,
    created_at: new Date(2026, 11, 10 + Math.min(i, 14), i === 15 ? 8 : 3).toISOString(),
  }));
  await page.routeWebSocket("**/api/v1/ws", () => {});
  await page.route("**/api/v1/**", async route => {
    const req = route.request();
    if (req.method() !== "GET") writes.push(req.url());
    const data: Record<string, unknown> = {
      "/auth/me": { role: "admin", name: "admin" }, "/network/links": { links: [] },
      "/speed-policy": { revision: 0, policy: {}, pending: [], history: [], now: 0 },
      "/components": { available: true, components: ["api","db","queue_worker","redis"].map(service =>
        ({ service, state: "running", status: "Up" })) },
      "/engines/registry": "a1 a2 a3 b1 b2 b3 b4 b5 b6 c1".split(" ").map(id =>
        ({ id, url: "https://example.org", enabled: true, in_pool: true, stale: id === "b3", source: "static" })),
      "/backups": { available: true, dir: "/backup", age_hours: 2, items,
        engine_meta: { available: true, engines: [ { engine_id: "a1" } ], latest_at: items[0].created_at, age_hours: 3 } },
    };
    await route.fulfill({ json: data[new URL(req.url()).pathname.slice(7)] ?? [] });
  });
  await page.goto("/settings");
  await page.setViewportSize({width: 1280, height: 1100});
  await page.getByRole("tab", { name: "Обслуживание" }).click();
  await expect(page.locator(".ops-group")).toHaveCount(3);
  await expect(page.locator(".ops-detail")).toContainText("db-15.dump");
  await expect(page.locator(".ops-timeline [aria-pressed=true]")).toBeInViewport({ ratio: 0.98 });
  await expect(page.locator(".backup-archives")).toContainText("3 ч назад");
  await expect(page.locator(".ops-detail strong")).toContainText("24 декабря");
  const strip = page.locator(".ops-timeline");
  const offset = () => strip.evaluate(node => node.scrollLeft);
  const end = await offset();
  expect(end).toBeGreaterThan(0);
  await strip.locator("button[aria-pressed=true]").hover();
  await page.mouse.wheel(0, -120);
  await expect.poll(offset).toBeLessThan(end);
  await page.mouse.wheel(0, 120);
  await expect.poll(offset).toBe(end);
  await expect(page.locator(".ops-detail .key-row")).toContainText("db-15.dump");
  expect(await strip.evaluate(node => node.dispatchEvent(
    new WheelEvent("wheel", { deltaY: 120, cancelable: true })
  ))).toBe(true);
  await page.locator(".ops input").fill("B3");
  await expect(page.locator(".ops-group:visible button:visible")).toHaveCount(1);
  await page.locator(".ops-group .is-down").click();
  await expect(page.locator("dialog")).toContainText("Дорегистрировать");
  const popup = page.locator("dialog[open]");
  const outside = () => page.mouse.click(8, 8);
  await popup.locator(".ops-fact").first().click();
  await expect(popup).toBeVisible();
  await popup.getByText("Восстановить", { exact:true }).click();
  await expect(popup).toHaveCount(2);
  await outside();
  await expect(popup).toHaveCount(1);
  await outside();
  await expect(popup).toHaveCount(0);
  await page.locator(".ops input").fill("");
  await page.locator(".ops-job").filter({hasText:"Перезапустить"}).click();
  await page.locator("dialog").getByText("Redis").click();

  await page.locator("dialog").getByText("Перезапустить").click();
  await expect(popup).toHaveCount(2);
  await page.keyboard.press("Escape");
  await expect(popup).toHaveCount(1);
  await popup.getByRole("button", { name:"Закрыть" }).click();
  await page.locator(".ops-detail select").selectOption({index: 1});
  await expect(page.locator(".ops-detail .key-row")).toContainText("db-14.dump");
  await page.locator(".ops-detail").getByText("Удалить").click();
  await expect(popup).toContainText("db-14.dump");
  await outside();
  await page.locator(".ops-detail").getByText("Восстановить БД").click();
  await popup.getByText("Отмена").click();
  await page.locator(".ops-timeline button").first().click();
  await expect(page.locator(".ops-detail")).toContainText("db-0.dump");
  await page.setViewportSize({ width: 390, height: 850 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.locator(".ops-group button").first().click();
  await expect(popup).toBeVisible();
  expect(await popup.evaluate(d => d.scrollWidth - d.clientWidth)).toBeLessThanOrEqual(1);
  await outside();
  await page.locator(".ops-job").filter({hasText:"Восстановить все"}).click();
  await outside();
  await expect(popup).toHaveCount(0);
  expect(writes).toEqual([]);
});
