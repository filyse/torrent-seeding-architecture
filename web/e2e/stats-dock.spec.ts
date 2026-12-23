import { expect, test, type WebSocketRoute } from "@playwright/test";

if (process.env.TEST_CHROMIUM) test.use({ launchOptions: { executablePath: process.env.TEST_CHROMIUM } });

test("stats dock keeps full labels and real totals on reveal", async ({ page }) => {
  test.skip(!process.env.PLAYWRIGHT_BASE_URL, "Set PLAYWRIGHT_BASE_URL");
  const stats = { engines_ok: 10, engines_total: 10, torrents: 11057, total_size: 113.6 * 1024 ** 4,
    total_uploaded: 3952.7 * 1024 ** 4, download_rate: 0, upload_rate: 88.1 * 1024 ** 2 };
  let ws: WebSocketRoute;
  await page.routeWebSocket("**/api/v1/ws", (socket) => { ws = socket; });
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname.slice("/api/v1".length);
    const responses: Record<string, unknown> = {
      "/auth/me": { role: "admin", username: "test" },
      "/torrents": { items: [], total: 11057, limit: 50, offset: 0 },
      "/torrents/facets": { total: 11057, total_size: stats.total_size, statuses: {}, states: {}, labels: {}, engines: {} },
      "/session/stats": stats,
    };
    await route.fulfill({ json: responses[path] ?? [] });
  });
  await page.goto("/");
  const dock = page.locator(".stats-dock").first();
  const values = dock.locator(".tray-toggle__val");
  await expect(values.last()).toHaveText("10/10");
  const before = await values.allTextContents();
  await dock.locator(".app-header__meta").hover();
  const frames = await values.evaluateAll(async (nodes) => {
    const result = [];
    const reel = nodes[4].querySelector<HTMLElement>(".dock-digit > span")!;
    const bounds = () => {
      const range = document.createRange();
      range.selectNodeContents(nodes[4].lastChild!);
      return range.getBoundingClientRect().left - nodes[4].getBoundingClientRect().left;
    };
    const unitLeft = bounds();
    const transforms = new Set<string>();
    const start = performance.now();
    do {
      await new Promise(requestAnimationFrame);
      transforms.add(getComputedStyle(reel).transform);
      if (Math.abs(bounds() - unitLeft) > 0.1) throw Error("TB moved");
      result.push(nodes.map((node) => node.scrollWidth > node.clientWidth + 1 ? "clipped" : node.textContent));
    } while (performance.now() - start < 900);
    if (transforms.size < 3 || getComputedStyle(reel).transform !== "none") throw Error("Digit roll failed");
    return result;
  });
  for (const frame of frames) expect(frame).toEqual(before);
  await expect(dock).toHaveClass(/is-expanded/);
  ws!.send(JSON.stringify({ channel: "stats", data: { stats: { ...stats,
    download_rate: 101.2 * 1024 ** 2, engines_ok: 9, total_uploaded: 3953.8 * 1024 ** 4 } } }));
  await expect(values.last()).toHaveText("9/10");
  await expect(values.nth(4)).toHaveText("3953.8 TB");
  await expect(values.nth(2)).toHaveText("101.2 MB/s");
  expect(await dock.evaluate((el) => [el, ...el.querySelectorAll(".stats-dock__trays, .tray-toggle__val")]
    .every((n) => n.scrollWidth <= n.clientWidth + 1))).toBe(true);
  await page.mouse.move(0, 0);
  await expect(dock).not.toHaveClass(/is-expanded/);
});
