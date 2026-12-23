import { expect, test } from "@playwright/test";

if (process.env.TEST_CHROMIUM) test.use({ launchOptions: { executablePath: process.env.TEST_CHROMIUM } });

test("audit chronology, filters, drawer and copy", async ({ page }) => {
  test.skip(!process.env.PLAYWRIGHT_BASE_URL);
  const entries = ["Изменение лимитов загрузки", "Перенос раздачи", "Создание копии БД", "Проверка движков"].map((summary,i) => ({
    id: 412-i, summary, actor: i%2 ? "marina" : "admin", role: i%2 ? "operator" : "admin",
    method: "POST", status: [200,409,201,403][i], ip: "192.0.2."+i,
    path: "/api/v1/"+["settings/upload","torrents/123/migrate","backups","jobs/engine-health-check"][i],
    created_at: new Date(2026,11,i<3?24:23,18,42-i).toISOString(),
  }));
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
    value: { writeText: async (text:string) => { document.body.dataset.copy = text; } },
  }));
  await page.routeWebSocket("**/api/v1/ws", () => {});
  await page.route("**/api/v1/**", async route => {
    const data: Record<string, unknown> = {
      "/auth/me": { role: "admin", name: "admin" }, "/network/links": { links: [] },
      "/speed-policy": { revision: 0, policy: {}, pending: [], history: [], now: 0 },
      "/audit": entries,
    };
    await route.fulfill({ json: data[new URL(route.request().url()).pathname.slice(7)] ?? [] });
  });
  await page.goto("/settings");
  await page.getByRole("tab", { name: "Логи" }).click();
  const rows = page.locator(".log-entry");
  const drawer = page.locator("dialog.log-drawer[open]");
  await expect(page.locator(".log-stream h3")).toHaveCount(2);
  await page.locator(".log-view input").fill("192.0.2.1");
  await expect(rows).toHaveCount(1);
  await page.locator(".log-view input").fill("");
  await page.locator(".log-view select").last().selectOption("4", {force:true});
  await expect(rows).toHaveCount(2);
  await rows.first().click();
  await expect(drawer).toContainText("№411");
  await page.keyboard.press("ArrowRight");
  await expect(drawer).toContainText("№409");
  await drawer.getByText("Скопировать запись").click();
  await expect(page.locator("body")).toHaveAttribute("data-copy", JSON.stringify(entries[3],null,2));
  await page.mouse.click(10,10);
  await expect(drawer).toHaveCount(0);
  await page.locator(".log-view select").first().selectOption("admin",{force:true});
  await expect(rows).toHaveCount(0);
  await page.locator(".log-view select").last().selectOption("",{force:true});
  await page.setViewportSize({width:390,height:850});
  await rows.first().click();
  await expect(drawer).toContainText("№412");
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
