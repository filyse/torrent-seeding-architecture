import { expect, test, type WebSocketRoute } from "@playwright/test";

if (process.env.TEST_CHROMIUM) test.use({ launchOptions: { executablePath: process.env.TEST_CHROMIUM } });

test("stats dock shuffles in fixed slots and settles on live totals", async ({ page }) => {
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
  const before = ["11057", "113.6 TB", "—", "88.1 MB/s", "3952.7 TB", "10/10"];
  await expect(values).toHaveText(before);
  // A wider UI font can push the strip past the former 46rem limit.
  await page.addStyleTag({ content: ".stats-dock .app-header__meta { min-width: 180px }" });
  await dock.locator(".app-header__meta").hover();
  const samples = await values.evaluateAll(async (nodes) => {
    const widths = nodes.map((n) => n.clientWidth);
    const texts = new Set<string>();
    const start = performance.now();
    do {
      await new Promise(requestAnimationFrame);
      nodes.forEach((n, i) => {
        if (n.scrollWidth > n.clientWidth + 1 || n.clientWidth !== widths[i]) {
          throw Error(`Unstable label: ${n.textContent} (${n.scrollWidth}/${n.clientWidth})`);
        }
      });
      texts.add(nodes[4].textContent ?? "");
    } while (performance.now() - start < 1450);
    return texts.size;
  });
  expect(samples).toBeGreaterThan(2);
  await expect(values).toHaveText(before);
  await expect(dock).toHaveClass(/is-expanded/);
  ws!.send(JSON.stringify({ channel: "stats", data: { stats: { ...stats,
    download_rate: 101.2 * 1024 ** 2, engines_ok: 9, total_uploaded: 3953.8 * 1024 ** 4 } } }));
  await expect(values.last()).toHaveText("9/10");
  await expect(values.nth(4)).toHaveText("3953.8 TB");
  await expect(values.nth(2)).toHaveText("101.2 MB/s");
  expect(await dock.evaluate((el) => [el, ...el.querySelectorAll(".stats-dock__trays, .tray-toggle__val")]
    .every((n) => n.scrollWidth <= n.clientWidth + 1))).toBe(true);
  const geometry = await dock.evaluate((el) => {
    const outer = el.getBoundingClientRect();
    const first = el.querySelector(".tray-toggle .icon")!.getBoundingClientRect();
    const last = el.querySelector(".app-header__meta")!.getBoundingClientRect();
    return { left: first.left - outer.left, right: outer.right - last.right };
  });
  expect(geometry.left).toBeGreaterThanOrEqual(5);
  expect(geometry.right).toBeGreaterThanOrEqual(5);
  await page.mouse.move(0, 0);
  await expect(dock).not.toHaveClass(/is-expanded/);
});

test("settings receives live stats and recovers from a silent stream", async ({ page }) => {
  test.skip(!process.env.PLAYWRIGHT_BASE_URL, "Set PLAYWRIGHT_BASE_URL");
  const stats = { engines_ok: 10, engines_total: 10, torrents_active: 11058, torrents: 11057,
    total_uploaded: 3952.7 * 1024 ** 4, download_rate: 0, upload_rate: 88.1 * 1024 ** 2 };
  let ws: WebSocketRoute;
  await page.routeWebSocket("**/api/v1/ws", (socket) => { ws = socket; });
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname.slice("/api/v1".length);
    const responses: Record<string, unknown> = {
      "/auth/me": { role: "admin", username: "test" },
      "/torrents": { items: [], total: 11057, limit: 50, offset: 0 },
      "/torrents/facets": { total: 11057, total_size: 113.6 * 1024 ** 4, statuses: {}, states: {}, labels: {}, engines: {} },
      "/session/stats": stats,
    };
    await route.fulfill({ json: responses[path] ?? [] });
  });
  await page.goto("/settings");
  const host = page.locator("#settings-session-host");
  const up = host.locator(".stat-chip--ul");
  await expect(up).toContainText("88.1 MB/s");
  await expect(host).toContainText("113.6 TB");
  await up.focus();
  ws!.send(JSON.stringify({ channel: "stats", data: { stats: { ...stats,
    upload_rate: 129.8 * 1024 ** 2, download_rate: 12.3 * 1024 ** 2 } } }));
  await expect(up).toContainText("129.8 MB/s");
  await expect(host).toContainText("12.3 MB/s");
  await expect(host).toContainText("113.6 TB");
  await expect(up).toBeFocused();
  stats.upload_rate = 17.5 * 1024 ** 2;
  await expect(up).toContainText("17.5 MB/s", { timeout: 10000 });
});

test("settings shows individual service checks, live engine changes and resources", async ({ page }) => {
  test.skip(!process.env.PLAYWRIGHT_BASE_URL, "Set PLAYWRIGHT_BASE_URL");
  const stats = { engines_ok: 10, engines_total: 10, torrents_active: 11050, torrents: 11057,
    total_uploaded: 3952.7 * 1024 ** 4, download_rate: 0, upload_rate: 88.1 * 1024 ** 2 };
  const components = ["API", "PostgreSQL", "Redis", "Очередь (ARQ)"].map(name => ({
    name, id: name, kind: "core", status: name === "Redis" ? "down" : "ok",
    detail: name === "Redis" ? "Нет соединения" : "Доступен", latency_ms: 12, version: "1.64.01",
  })).concat(Array.from("a1 a2 a3 b1 b2 b3 b4 b5 b6 c1".split(" "), id => ({
    id, name: "Движок " + id, kind: "engine", status: "ok", detail: "На связи",
    latency_ms: 35, version: "1.64.01", tls: true,
  })));
  const health = { status: "down", summary: { engines_ok: 10, engines_total: 10 }, components };
  let ws: WebSocketRoute;
  await page.routeWebSocket("**/api/v1/ws", (socket) => { ws = socket; });
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname.slice("/api/v1".length);
    const responses: Record<string, unknown> = {
      "/auth/me": { role: "admin", name: "test" },
      "/torrents": { items: [], total: 11057, limit: 50, offset: 0 },
      "/torrents/facets": { total: 11057, total_size: 113.6 * 1024 ** 4, statuses: {}, states: {}, labels: {}, engines: {} },
      "/session/stats": stats,
      "/alerts": { alerts: [] },
      "/health/full": health,
      "/system": { available: true, host: { cpu_pct: 24, cpu_cores: 8, mem_pct: 56,
        mem_used: 4800000000, mem_total: 8600000000, load1: 1.1, filesystems: [{ mount: "/data", pct: 73 }] },
        containers: [{ name: "containerd-web-1" }] },
    };
    await route.fulfill({ json: responses[path] ?? [] });
  });
  await page.goto("/settings");
  const cards = page.locator(".health-card");
  await expect(cards).toHaveCount(15);
  for (const name of ["API", "PostgreSQL", "Redis", "Очередь (ARQ)", "Веб-интерфейс"]) {
    await expect(cards.filter({ hasText: name })).toBeVisible();
  }
  await expect(page.locator(".health-card--down")).toContainText("Нет соединения");
  await expect(page.locator(".health-card--clickable")).toHaveCount(10);
  await expect(cards.last()).toContainText("TLS");
  await expect(cards.last()).toContainText("35 мс");
  await expect(cards.last()).toContainText("1.64.01");
  await page.getByText("Контейнеры", { exact: true }).click();
  await expect(page.locator(".sys-table")).toContainText("containerd-web-1");
  ws!.send(JSON.stringify({ channel: "engines", data: { ...health, status: "down",
    components: components.map(c => c.id === "b3" ? { ...c, status: "warn", detail: "Задержка" } : c) } }));
  await expect(page.locator(".health-card--warn")).toContainText("Задержка");
  await expect(page.locator(".settings-tab")).toHaveCount(5);
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    const colors = await page.locator(".health-card__status").evaluateAll(
      nodes => nodes.map(node => getComputedStyle(node).color),
    );
    expect(new Set(colors).size).toBe(3);
    await expect(page.locator("#settings-session-host .stat-chip--ul .stat-chip__value"))
      .toHaveCSS("color", "rgb(119, 239, 214)");
  }
  for (const width of [1280, 1101, 820, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    for (const tab of await page.locator(".settings-tab").all()) {
      await tab.click();
      await expect(page.locator(".settings-pane:visible")).toHaveCount(1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
  }
});
