import { test, expect, type Page } from "@playwright/test";

if (process.env.TEST_CHROMIUM) test.use({ launchOptions: { executablePath: process.env.TEST_CHROMIUM } });
test.skip(!process.env.PLAYWRIGHT_BASE_URL, "Set PLAYWRIGHT_BASE_URL");

async function openCabinet(page: Page, source = "session") {
  const writes: string[] = [];
  const replies: Record<string, unknown> = {
    "/auth/me": { name: "admin", role: "admin", source },
    "/labels": ["Active Adel", "RuDub OLD"],
    "/engines": [{ id: "a1" }, { id: "b1" }],
    "/auth/me/sessions": [{ id: 1, current: true }, { id: 2, current: false }],
    "/auth/me/audit": [{ id: 74, summary: "Вход по паролю", status: 200, actor: "admin", role: "admin",
      ip: "192.0.2.3", method: "POST", path: "/auth/login", created_at: "2026-12-24T05:00:00Z" }],
    "/auth/me/catalog-key": { catalog_key_set: true, catalog_key_hint: "••••1234" },
  };
  await page.routeWebSocket("**/api/v1/ws", () => {});
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname.slice("/api/v1".length);
    if (route.request().method() !== "GET") writes.push(path);
    await route.fulfill({ json: replies[path] ?? [] });
  });
  await page.goto("/cabinet");
  await expect(page.locator(".cabinet-title")).toHaveText("Кабинет");
  return writes;
}

test("cabinet saves browser settings and keeps account actions separate", async ({ page }) => {
  const writes = await openCabinet(page);
  const nav = page.locator(".cabinet-nav");
  await expect(nav.locator("button")).toHaveCount(6);
  await page.getByText("Тёмная", { exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.getByText("Таблица", { exact: true }).click();
  await expect(page.locator(".cabinet-preview")).toHaveAttribute("data-preset", "table");
  await page.getByText("100", { exact: true }).click();
  await nav.getByText("Список раздач").click();
  const fields = page.locator(".cabinet-content section:visible select");
  await fields.nth(0).selectOption("Active Adel");
  await fields.nth(1).selectOption("b1");
  await page.reload();
  await expect(page.locator(".cabinet-preview")).toHaveAttribute("data-preset", "table");
  await expect(page.getByText("100", { exact: true })).toHaveAttribute("aria-pressed", "true");
  await nav.getByText("Список раздач").click();
  await expect(fields.nth(0)).toHaveValue("Active Adel");
  await expect(fields.nth(1)).toHaveValue("b1");
  await nav.getByText("Профиль").click();
  await expect(page.getByText("Сменить аватар")).toBeVisible();
  await nav.getByText("Безопасность").click();
  await expect(page.getByText("Сменить пароль")).toBeVisible();
  await expect(page.getByText("Завершить остальные сеансы")).toBeVisible();
  await nav.getByText("История действий").click();
  await expect(page.getByText("Вход по паролю")).toBeVisible();
  expect(writes).toEqual([]);
  await nav.getByText("Каталог RuDub").click();
  await page.locator(".cabinet-key input").fill("test-only");
  await page.locator(".cabinet-key").getByText("Сохранить").click();
  await expect(page.locator(".cabinet-key input")).toHaveValue("");
  expect(writes).toEqual(["/auth/me/catalog-key"]);
});

test("API key login hides session-only options", async ({ page }) => {
  await openCabinet(page, "db");
  await expect(page.locator(".cabinet-nav button")).toHaveCount(5);
  await expect(page.locator(".cabinet-key")).toHaveCount(0);
  await expect(page.getByText("Сменить аватар")).toHaveCount(0);
  await expect(page.getByText("Сменить пароль")).toHaveCount(0);
  await page.locator(".cabinet-nav").getByText("Безопасность").click();
  await expect(page.locator(".cabinet-sessions")).toBeHidden();
});

test("cabinet fits narrow and wide screens", async ({ page }) => {
  await openCabinet(page);
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await expect(page.locator(".page-mesh")).toBeVisible();
    await expect(page.locator(".page-mesh-dots")).toBeVisible();
    await expect(page.locator(".cabinet-top")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(page.locator(".cabinet-top")).toHaveCSS("box-shadow", "none");
  }
  for (const width of [320, 390, 641, 901, 1280]) {
    await page.setViewportSize({ width, height: 850 });
    for (const btn of await page.locator(".cabinet-nav button").all()) {
      await btn.click();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await expect(page.locator(".cabinet-content > section:visible")).toHaveCount(1);
    }
  }
});

test("cabinet and settings share the back button position", async ({ page }) => {
  await openCabinet(page);
  await expect(page.locator(".cabinet-top .brand__mark")).toHaveCount(0);
  const back = page.locator(".settings-header .back-link");
  const positions = async () => {
    const boxes = [];
    for (const width of [390, 1280, 1600]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(back).toBeVisible();
      boxes.push(await back.boundingBox());
    }
    return boxes;
  };
  const cabinet = await positions();
  await page.goto("/settings");
  expect(await positions()).toEqual(cabinet);
});

test("personal history uses only the account audit endpoint and opens event details", async ({ page }) => {
  const requests: string[] = [];
  page.on("request", r => {
    const url = new URL(r.url());
    if (url.pathname.endsWith("/audit")) requests.push(url.pathname + url.search);
  });
  await openCabinet(page);
  await page.locator(".cabinet-nav").getByText("История действий").click();
  await expect(page.locator(".log-view select")).toHaveCount(1);
  await page.locator(".log-view input").fill("192.0.2.3");
  await page.locator(".log-entry").click();
  await expect(page.locator(".log-drawer")).toContainText("№74");
  await expect(page.locator(".log-request")).toContainText("/auth/login");
  await page.mouse.click(10, 10);
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  expect(requests).toEqual(["/api/v1/auth/me/audit?limit=20"]);
});
