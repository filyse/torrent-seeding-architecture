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
  await expect(page.locator(".upload-chart canvas")).toBeVisible();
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
    latency_ms: id === "c1" ? 35 : 37, built_at: "2026-12-07T01:34:00Z", version: "1.64.01", tls: true,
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
      "/engines": [{ id: "c1", online: true }],
      "/alerts": { alerts: [] },
      "/engines/c1/info": { registry: { url: "https://test.invalid", source: "static" },
        sysinfo: { hostname: "example-c1" }, connectivity: { bt_port: 50011 } },
      "/health/full": health,
      "/system": { available: true, host: { cpu_pct: 24, cpu_cores: 8, mem_pct: 56,
        mem_used: 4800000000, mem_total: 8600000000, load1: 1.1, filesystems: [{ mount: "/data", pct: 73 }] },
        containers: [{ name: "containerd-web-1" }] },
    };
    await route.fulfill({ json: responses[path] ?? [] });
  });
  await page.goto("/");
  await page.locator(".stats-dock .app-header__meta").first().hover();
  await page.locator('.stats-dock [aria-label="Движки"]').first().click();
  await page.locator('.tray-row[data-engine="c1"]:visible').click();
  const quick = page.locator(".overview-dialog");
  await expect(quick).toContainText("example-c1");
  await expect(quick.locator(".overview-dialog__summary")).toContainText("35 мс");
  await expect(quick.locator(".engine-detail__sec")).toHaveCount(4);
  const quickSummary = await quick.locator(".overview-dialog__intro").innerText();
  await page.keyboard.press("Escape");
  await expect(quick).toHaveCount(0);
  await page.goto("/settings");
  const cards = page.locator(".health-card");
  await expect(cards).toHaveCount(15);
  for (const name of ["API", "PostgreSQL", "Redis", "Очередь (ARQ)", "Веб-интерфейс"]) {
    await expect(cards.filter({ hasText: name })).toBeVisible();
  }
  await expect(page.locator(".health-card--down")).toContainText("Нет соединения");
  await expect(page.locator(".health-card--clickable")).toHaveCount(15);
  await expect(page.locator(".engine-target")).toHaveCount(10);
  await expect(page.locator(".load-ring")).toHaveCount(2);
  await cards.filter({ hasText: "Redis" }).click();
  const popup = page.locator(".overview-dialog");
  await expect(popup).toContainText("Нет соединения");
  await page.keyboard.press("Escape");
  await expect(popup).toHaveCount(0);
  await cards.last().press("Enter");
  await expect(popup).toContainText("example-c1");
  expect(await popup.locator(".overview-dialog__intro").innerText()).toBe(quickSummary);
  await expect(popup).toContainText("50011");
  await expect(popup).toContainText("TLS");
  await page.setViewportSize({ width: 320, height: 680 });
  expect(await popup.evaluate(el => el.scrollWidth <= el.clientWidth)).toBeTruthy();
  ws!.send(JSON.stringify({ channel: "engines", data: health }));
  await popup.locator(".modal-close").click();
  await expect(cards.last()).toBeFocused();
  await expect(popup).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(cards.last()).toContainText("TLS");
  await expect(cards.last()).toContainText("35 мс");
  await expect(cards.last()).toContainText("1.64.01");
  await page.getByText("Контейнеры", { exact: true }).click();
  await expect(page.locator(".sys-table")).toContainText("containerd-web-1");
  ws!.send(JSON.stringify({ channel: "engines", data: { ...health, status: "down",
    components: components.map(c => c.id === "b3" ? { ...c, status: "warn", detail: "Задержка" } : c) } }));
  await expect(page.locator(".health-card--warn")).toContainText("Задержка");
  const banner = page.locator(".health-banner");
  await expect(banner.locator(".engine-track__mark")).toHaveCount(10);
  await expect(banner.locator(".engine-track__mark--warn")).toHaveAttribute("title", /b3/);
  await expect(banner).toContainText("10/10");
  await expect(banner).toContainText("Обнаружен сбой");
  const healthy = components.map(c => ({ ...c, status: "ok", detail: "На связи" }));
  ws!.send(JSON.stringify({ channel: "engines", data: { ...health, status: "degraded",
    components: healthy.map(c => c.id === "b3" ? { ...c, status: "down", detail: "Недоступен" } : c) } }));
  await expect(banner).toContainText("Движок b3 недоступен");
  await expect(banner.locator(".engine-track__mark--down")).toHaveCount(1);
  await expect(banner).toContainText("9/10");
  ws!.send(JSON.stringify({ channel: "engines", data: { ...health, status: "ok", components: healthy } }));
  await expect(banner.locator(".engine-track__mark--ok")).toHaveCount(10);
  await expect(banner).toContainText("Все системы в норме");
  await expect(page.locator(".settings-tab")).toHaveCount(5);
  for (const width of [1280, 1101, 820, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    for (const tab of await page.locator(".settings-tab").all()) {
      await tab.click();
      await expect(page.locator(".settings-pane:visible")).toHaveCount(1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
  }
});
