import { test, expect, type WebSocketRoute } from "@playwright/test";

if (process.env.TEST_CHROMIUM) test.use({ launchOptions: { executablePath: process.env.TEST_CHROMIUM } });

test("migration menu follows free space and keeps only available targets", async ({ page }) => {
  test.skip(!process.env.PLAYWRIGHT_BASE_URL, "Set PLAYWRIGHT_BASE_URL");
  const gb = 1024 ** 3;
  let free = 2300;
  let ws: WebSocketRoute;
  let release: (() => void) | undefined;
  let delayNext = false;
  await page.routeWebSocket("**/api/v1/ws", (socket) => { ws = socket; });
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname.slice("/api/v1".length);
    const item = { id: 1, display_name: "Example", engine_id: "b1", status: "seeding",
      created_at: "2026-12-21T00:00:00Z", save_path: "/data", label: "" };
    const responses: Record<string, unknown> = {
      "/auth/me": { role: "admin", username: "test" },
      "/torrents": { items: [item], total: 1, limit: 50, offset: 0 },
      "/torrents/facets": { statuses: {}, states: {}, labels: {}, engines: { b1: 1 } },
      "/engines": [{ id: "a1", disk_free: free * gb, online: true }],
      "/session/stats": {},
    };
    if (path === "/engines" && delayNext) {
      delayNext = false;
      await new Promise<void>((resolve) => { release = resolve; });
    }
    await route.fulfill({ json: responses[path] ?? [] });
  });
  await page.goto("/");
  await page.locator('#torrent-list-host input[type="checkbox"]').last().check();
  const select = page.locator(".bulk-bar__migrate");
  await expect(select).toContainText("2300.0 GB");
  free = 2299;
  await select.click();
  const option = page.locator(".cselect-panel .cselect-option").filter({ hasText: "a1" });
  await expect(option).toContainText("2299.0 GB");
  const push = (stats: object) => ws.send(JSON.stringify({
    channel: "stats", data: { stats: { by_engine: { a1: stats } } },
  }));
  push({ disk_free: 2298 * gb });
  await expect(option).toContainText("2298.0 GB");
  await option.click();
  await expect(select).toHaveValue("a1");
  push({ disk_free: 2297 * gb });
  await expect(select).toContainText("2297.0 GB");
  await expect(select).toHaveValue("a1");
  delayNext = true;
  await select.press("Enter");
  await expect.poll(() => Boolean(release)).toBe(true);
  push({ disk_free: 2296 * gb });
  await expect(option).toContainText("2296.0 GB");
  const delayed = page.waitForResponse("**/api/v1/engines");
  release!();
  await (await delayed).finished();
  await page.keyboard.press("Escape");
  await expect(select).toContainText("2296.0 GB");
  push({ stale: true, disk_free: 2297 * gb });
  await expect(select).toHaveValue("");
  await expect(select.locator("option").last()).toBeDisabled();
  await expect(select.locator("..").locator("button")).toBeDisabled();
  push({ error: true });
  await expect(select).toContainText("офлайн");
  push({ disk_free: 111 * gb });
  await expect(select).toContainText("111.0 GB");
  await expect(select.locator("option").last()).toBeEnabled();
});
