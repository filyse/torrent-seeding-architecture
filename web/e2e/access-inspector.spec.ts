import { expect, test } from "@playwright/test";

if (process.env.TEST_CHROMIUM) test.use({ launchOptions: { executablePath: process.env.TEST_CHROMIUM } });

test("admin inspects users and keys independently", async ({ page }) => {
  test.skip(!process.env.PLAYWRIGHT_BASE_URL);
  const users = ["admin", "marina", "nikita", "oleg", "vera", "roman"].map((username, id) => ({
    username, id, role: id === 0 ? "admin" : id < 3 ? "operator" : "viewer", enabled: id !== 5, protected: !id,
  }));
  const keys = [{ name: "Мониторинг", prefix: "mon", id: 1, enabled: true, role: "viewer" }];
  await page.routeWebSocket("**/api/v1/ws", () => {});
  await page.route("**/api/v1/**", async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname.slice(7);
    const data: Record<string, unknown> = {
      "/auth/me": { role: "admin", name: "admin" }, "/auth/users": users, "/auth/keys": keys,
    };
    if (path === "/auth/users/1" && req.method() === "PATCH") {
      if (req.postDataJSON().role === "admin") return route.fulfill({ status: 403, json: { detail: "Отказ" } });
      Object.assign(users[1], req.postDataJSON());
    }
    if (path === "/auth/keys" && req.method() === "POST") {
      const item = { id: 2, prefix: "demo", enabled: true, ...req.postDataJSON() };
      keys.push(item);
      return route.fulfill({ json: { item, key: "demo-once" } });
    }
    if (path === "/auth/users" && req.method() === "POST") {
      const { username, role } = req.postDataJSON();
      const item = { username, role, enabled: true, protected: false, id: 7 };
      users.push(item);
      return route.fulfill({ json: item });
    }
    await route.fulfill({ json: data[path] ?? [] });
  });
  await page.goto("/settings");
  await page.getByRole("tab", { name: "Пользователи" }).click();
  const detail = page.locator(".access-detail");
  const picks = page.locator(".access-pick");
  await expect(detail).toContainText("Основная учётная запись");
  await expect(detail.locator("select")).toHaveCount(0);
  await expect(detail.getByText("Удалить")).toHaveCount(0);
  const bounds = await page.evaluate(() => [".settings-tabs", ".access-directory", ".access-detail", ".access-tools", ".settings-title-row h1"]
    .map(selector => document.querySelector(selector)!.getBoundingClientRect().toJSON()));
  const [menu, list, card, tools, title] = bounds;
  expect(list.top).toBe(menu.top);
  expect(card.top).toBe(menu.top);
  expect(list.bottom).toBe(card.bottom);
  expect(tools.bottom).toBeLessThan(menu.top);
  expect(Math.abs(tools.y + tools.height / 2 - title.y - title.height / 2)).toBeLessThan(1);
  await page.getByRole("tab", { name: "Информация" }).click();
  await expect(page.locator(".access-tools")).toBeHidden();
  await page.getByRole("tab", { name: "Пользователи" }).click();
  await picks.nth(1).click();
  await expect(detail).toContainText("marina");
  await detail.locator("select").selectOption("viewer");
  await expect(detail).toContainText("только чтение");
  await detail.locator("select").selectOption("admin");
  await expect(detail.locator("select")).toHaveValue("viewer");
  await detail.getByText("Выключить").click();
  await expect(detail).toContainText("Выключен");
  await page.locator(".access-tabs button").last().click();
  await expect(detail).toContainText("Мониторинг");
  await page.locator(".access-tabs button").first().click();
  await expect(detail).toContainText("marina");
  await page.locator(".access-tools button").first().click();
  await detail.locator("input").first().fill("sample");
  await detail.locator("input").last().fill("demo-only");
  await detail.getByText("Добавить", { exact: true }).click();
  await expect(detail).toContainText("sample");
  await page.locator(".access-tools button").last().click();
  await detail.locator("input").fill("Тест");
  await detail.locator("button[type=submit]").click();
  await expect(page.locator(".new-key-box")).toHaveText("demo-once");
  await page.getByText("Готово", { exact: true }).first().click();
  await expect(detail).toContainText("Тест");
  await expect(detail).not.toContainText("demo-once");
  for (const width of [1280, 820, 390, 320]) {
    await page.setViewportSize({ width, height: 850 });
    await page.locator(".access-tabs button").first().click();
    await picks.nth(1).click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
});
