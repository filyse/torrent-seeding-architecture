import { expect, test } from "@playwright/test";

if (process.env.TEST_CHROMIUM) test.use({ launchOptions: { executablePath: process.env.TEST_CHROMIUM } });

test("leaving the list cancels its request without an error toast", async ({ page }) => {
  test.skip(!process.env.PLAYWRIGHT_BASE_URL, "Set PLAYWRIGHT_BASE_URL");
  await page.routeWebSocket("**/api/v1/ws", () => {});
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/v1/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/torrents")) await pending;
    const json = path.endsWith("/auth/me") ? { username: "test", role: "admin" } :
      path.endsWith("/stats") ? {} : path.endsWith("/facets") ?
        { total: 0, states: {}, statuses: {}, labels: {}, engines: {} } : [];
    await route.fulfill({ json });
  });
  const started = page.waitForRequest(/torrents[?]/);
  await page.goto("/");
  await started;
  const cancelled = page.waitForEvent("requestfailed", r => r.url().includes("/torrents?"));
  await page.evaluate(() => {
    history.pushState(null, "", "/network/uploaded");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await cancelled;
  release();
  await expect(page.locator(".toast--error")).toHaveCount(0, { timeout: 500 });
});

test("an active list request still reports server errors", async ({ page }) => {
  test.skip(!process.env.PLAYWRIGHT_BASE_URL, "Set PLAYWRIGHT_BASE_URL");
  await page.routeWebSocket("**/api/v1/ws", () => {});
  await page.route("**/api/v1/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/torrents")) {
      await route.fulfill({ status: 500, json: { detail: "List unavailable" } });
      return;
    }
    await route.fulfill({ json: path.endsWith("/auth/me") ? { username: "test", role: "admin" } : [] });
  });
  await page.goto("/");
  await expect(page.locator(".toast--error")).toContainText("List unavailable");
});
