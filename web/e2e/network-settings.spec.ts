import { expect, test } from "@playwright/test";

if (process.env.TEST_CHROMIUM) test.use({ launchOptions: { executablePath: process.env.TEST_CHROMIUM } });

test("peer switches save immediately and roll back on failure", async ({ page }) => {
  test.skip(!process.env.PLAYWRIGHT_BASE_URL);
  const writes: unknown[] = [];
  await page.routeWebSocket("**/api/v1/ws", () => {});
  await page.route("**/api/v1/**", async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname.slice(7);
    const data: Record<string, unknown> = {
      "/auth/me": { role: "admin", name: "admin" }, "/network/links": { links: [] },
      "/speed-policy": { revision: 0, policy: {}, pending: [], history: [], now: 0 },
      "/settings/net": { dht: true, pex: true, lsd: false },
      "/settings/announce": { announce_url: "https://tracker.example/announce" },
      "/settings/unchoke": { unchoke_slots_limit: 32, seed_choking_algorithm: "round_robin" },
    };
    if (req.method() === "POST") {
      writes.push([path, req.postDataJSON()]);
      if (writes.length === 1) return route.fulfill({ json: { dht: false, pex: true, lsd: false } });
      return route.fulfill({ status: 400, json: { detail: "Ошибка записи" } });
    }
    await route.fulfill({ json: data[path] ?? [] });
  });
  await page.goto("/settings");
  await page.getByRole("tab", { name: "Лимиты" }).click();
  await page.locator(".limit-tabs").getByText("Сеть и соединения").click();
  const panel = page.locator(".network-settings");
  const dht = panel.getByRole("switch", { name: "DHT" });
  await expect(dht).toBeChecked();
  await expect(panel.locator(".network-row").first().getByRole("button")).toHaveCount(0);
  expect(writes).toHaveLength(0);
  await dht.click();
  await expect(dht).toBeEnabled();
  await expect(dht).not.toBeChecked();
  expect(writes).toEqual([["/settings/net", { dht: false }]]);
  const lsd = panel.getByRole("switch", { name: "LSD" });
  await lsd.click();
  await expect(lsd).not.toBeChecked();
  await expect(dht).not.toBeChecked();
  page.once("dialog", dialog => dialog.dismiss());
  await panel.locator(".network-private").click();
  expect(writes[1]).toEqual(["/settings/net", { lsd: true }]);
  expect(writes).toHaveLength(2);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => panel.evaluate(p => p.scrollWidth - p.clientWidth)).toBeLessThanOrEqual(1);
});
