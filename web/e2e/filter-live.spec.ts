import { expect, test } from "@playwright/test";

if (process.env.TEST_CHROMIUM) test.use({ launchOptions: { executablePath: process.env.TEST_CHROMIUM } });

for (const [index, name] of ["Раздача", "Есть пиры", "Example", "b1"].entries()) {
  test("open filter updates without session events: " + name, async ({ page }) => {
    test.skip(!process.env.PLAYWRIGHT_BASE_URL, "Set PLAYWRIGHT_BASE_URL");
    let count = 1;
    let requests = 0;
    await page.routeWebSocket("**/api/v1/ws", () => {});
    await page.route("**/api/v1/**", async (route) => {
      const path = new URL(route.request().url()).pathname.slice("/api/v1".length);
      if (path === "/torrents/facets") requests++;
      const size = 17 * 1024 ** 4 + count * 1024 ** 3;
      const data: Record<string, unknown> = {
        "/auth/me": { role: "admin", username: "test" },
        "/torrents": { items: [], total: 0, limit: 50, offset: 0 },
        "/labels": ["Example"],
        "/session/stats": {},
        "/torrents/facets": {
          total: count, total_size: size, states: { peers: count }, statuses: { seeding: count },
          labels: count === 1 ? { Example: count } : { Example: count, NewLabel: 1 },
          engines: { a10: 0, a2: 0, a1: 0, b1: count, b2: 0, b3: 0, b4: 0, b5: 0, b6: 0, ...(count > 1 ? { c1: 1 } : {}) },
          label_sizes: { Example: size }, engine_sizes: { b1: size },
        },
      };
      await route.fulfill({ json: data[path] ?? [] });
    });
    await page.goto("/");
    await page.locator(".filter-btn").click();
    const filter = page.locator(".filter-popover select").nth(index);
    const trigger = page.locator(".filter-trigger").nth(index);
    await expect(filter).toHaveCSS("pointer-events", "none");
    // Имитируем обработчик, который перехватывает mousedown до самого поля.
    await page.evaluate(() => document.addEventListener("mousedown", event => {
      if (event.target instanceof HTMLSelectElement) event.stopPropagation();
    }, true));
    if (index === 2) {
      const state = page.locator(".filter-trigger").nth(1);
      for (let n = 0; n < 10; n++) {
        await state.click();
        await expect(page.locator(".cselect-panel")).toHaveCount(1);
        await state.click();
      }
      await trigger.click();
      await expect(page.locator(".cselect-panel")).toContainText("Example");
      expect(await filter.evaluate(s => s.matches(":open"))).toBe(false);
      await page.locator(".cselect-option").filter({hasText:"Example"}).click();
      await expect(filter).toHaveValue("Example");
      if (!await trigger.isVisible()) await page.locator(".filter-btn").click();
    }
    const response = page.waitForResponse("**/torrents/facets");
    for (let attempt = 0; attempt < 3; attempt++) {
      const width = await filter.evaluate(s => s.clientWidth);
      await trigger.click({position: { x: attempt === 0 ? 20 : width - 14, y: 16 }});
      expect(await filter.evaluate(s => s.matches(":open"))).toBe(false);
      await expect(page.locator(".cselect-panel")).toHaveCount(attempt === 1 ? 0 : 1);
    }
    await response;
    const panel = page.locator(".cselect-panel");
    const item = panel.locator(".cselect-option").filter({ hasText: name });
    await expect(item).toContainText("1 шт");
    if (index === 3) {
      await expect(panel.locator(".is-group.is-disabled")).toHaveText(["Группа A", "Группа B"]);
      await expect(panel.locator(".cselect-option").first()).toContainText("Все движки");
      await expect(panel.locator(".is-nested").nth(1)).toHaveText(/^a2 /);
      await panel.evaluate(el => { el.scrollTop = 40; });
    }
    const start = Date.now();
    count = 2;
    await expect(item).toContainText("2 шт", { timeout: 3600 });
    console.log(name, Date.now() - start, "ms");
    if (index === 2) await expect(panel).toContainText("NewLabel");
    if (index === 3) {
      await expect(panel.locator(".is-group")).toHaveText(["Группа A", "Группа B", "Группа C"]);
      await expect(panel.locator(".is-nested").last()).toContainText("c1");
      expect(await panel.evaluate(el => el.scrollTop)).toBe(40);
    }
    if (index >= 2) await expect(item).toContainText("17.002 TB");
    await expect(panel).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await expect(page.locator(".filter-popover")).toBeHidden();
    const closed = requests;
    await page.waitForTimeout(2300);
    expect(requests).toBe(closed);
  });
}

test.describe("filter input modes", () => {
  test.use({ hasTouch: true });
  test("mouse and F4 use the styled list, taps keep the native picker", async ({ page }) => {
    test.skip(!process.env.PLAYWRIGHT_BASE_URL);
    await page.routeWebSocket("**/api/v1/ws", () => {});
    await page.route("**/api/v1/**", route => {
      const data: Record<string, unknown> = {
        "/auth/me": { role: "admin", name: "test" },
        "/torrents": { items: [], total: 0, limit: 50, offset: 0 },
        "/torrents/facets": { total: 0, statuses: {}, states: {}, engines: {}, labels: {} },
        "/session/stats": {},
      };
      return route.fulfill({ json: data[new URL(route.request().url()).pathname.slice(7)] ?? [] });
    });
    await page.goto("/");
    const filter = page.locator(".filter-popover select").first();
    const custom = page.locator(".cselect-panel");
    for (const action of ["mouse", "F4", "touch"]) {
      await page.locator(".filter-btn").click();
      if (action === "touch") await filter.tap();
      else if (action === "mouse") await filter.click();
      else await filter.press("F4");
      await expect(custom).toHaveCount(action === "touch" ? 0 : 1);
      expect(await filter.evaluate(s => s.matches(":open"))).toBe(action === "touch");
      await page.keyboard.press("Escape");
    }
  });
});
