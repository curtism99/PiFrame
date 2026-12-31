// Offline browser checks use the same Playwright setup as traffic.browser.cjs.
const assert = require("node:assert/strict");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const express = require("express");
const { chromium } = require(process.env.PIFRAME_PLAYWRIGHT_MODULE || "playwright");

(async () => {
  const { radarRegion } = await import("../server/radar/regions.js");
  const { configRouter } = await import("../server/routes/config.js");
  const { modeRouter } = await import("../server/routes/mode.js");
  const config = JSON.parse(await fs.readFile("config/frame.config.example.json", "utf8"));
  config.slideshow.shuffle = false;
  config.display.transition_seconds = 0.15;
  const app = express();
  const start = Date.parse("2026-06-01T15:00:00Z");
  let requests = 0;
  let offline = false;
  let latest = start;
  let manifestRequests = 0;
  let images = 0;
  let pending;
  const state = { current_mode: "slideshow", clock_enabled: true };
  const runtimeState = { read: async () => state, write: async patch => Object.assign(state, patch) };
  app.use(express.json());
  app.use("/admin", express.static("admin"));
  app.get("/api/health", (req, res) => res.json({ ok: true }));
  app.use("/api/config", configRouter({ config, runtimeState }));
  app.use("/api/mode", modeRouter({ config, runtimeState }));
  app.use("/api/manifest", (req, res, next) => { manifestRequests++; next(); });
  app.get("/api/widgets/weather", (req, res) => res.json({
    enabled: true, current: { temperature: 74, condition: "Cloudy" }, hourly: [], daily: [], alerts: []
  }));
  app.get("/api/manifest", (req, res) => res.json({ slideshow: {
    items: Array.from({ length: 12 }, (_, id) => ({ type: "photo", url: "/photo.svg?id=" + id }))
  } }));
  app.get("/photo.svg", (req, res) => res.type("svg").send(
    '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="36"><rect width="64" height="36" fill="teal"/></svg>'));
  app.get("/api/radar", (req, res) => {
    requests++;
    if (pending) return pending(res);
    if (offline) return res.status(204).end();
    const { name, outline, places } = radarRegion("KS");
    const frames = Array.from({ length: 25 }, (_, i) => ({
      time: latest + (i - 12) * 900000,
      kind: i <= 12 ? "observed" : "forecast",
      file: `scan-${i}-${latest}.png`, cloud: i <= 12 ? `cloud-${i}-${latest}.png` : null
    }));
    res.json({ state: name, outline, places, base: "base.png", latest, expires: latest + 1200000, frames });
  });
  app.use("/api/radar/:file", (req, res, next) => { images++; next(); });
  app.get("/api/radar/:file", (req, res) => res.type("png").send(Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64")));
  const main = await fs.readFile("app/js/main.js", "utf8");
  app.get("/js/main.js", (req, res) => res.type("js").send(main + "\nwindow.mode = activeMode;"));
  app.use(express.static("app"));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  let browser;
  try {
    browser = await chromium.launch({ headless: true,
      ...(process.env.PIFRAME_BROWSER_PATH ? { executablePath: process.env.PIFRAME_BROWSER_PATH } : {}) });
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.clock.install({ time: new Date(start - 60000) });
    await page.clock.pauseAt(new Date(start));
    await page.goto("http://127.0.0.1:" + server.address().port);
    // Image decoding runs asynchronously while the slideshow clock is paused.
    async function waitFor(check, argument) {
      for (let i = 0; i < 100; i++) {
        if (await page.evaluate(check, argument)) return;
        await page.waitForTimeout(25);
      }
      assert.fail("Timed out waiting for " + check + " " + errors.join(", "));
    }
    await waitFor(() => window.mode?.timer && document.querySelector(".photo-fg"));
    async function photoBoundary() {
      const before = await page.evaluate(() => window.mode.timer);
      await page.clock.fastForward(20000);
      await waitFor(timer => window.mode.timer !== timer && document.querySelector("#stage .layer:last-child .photo-fg"), before);
    }
    for (let i = 0; i < 7; i++) await photoBoundary();
    assert.equal(requests, 0);
    await photoBoundary();
    await waitFor(() => window.mode.radar.ready);
    assert.equal(requests, 1);
    await page.clock.fastForward(20000);
    await page.clock.runFor(250);
    const caption = page.locator("#stage .radar-slide.is-visible .radar-heading");
    const displayedTime = async () => Date.parse(await caption.locator("time").getAttribute("datetime"));
    assert.equal(await page.locator(".radar-track i").count(), 25);
    assert.equal(await displayedTime(), start - 180 * 60000);
    assert.match(await caption.textContent(), /Kansas radarObserved/);
    assert.equal(await page.locator("#widget-layer .weather-widget:visible").count(), 1);
    assert.equal(await page.locator("#widget-layer .clock-widget:visible").count(), 1);
    await page.clock.runFor(12 * 900 - 250);
    assert.match(await caption.textContent(), /Latest/);
    assert.equal(await displayedTime(), start);
    await page.clock.runFor(2199);
    assert.match(await caption.textContent(), /Latest/);
    await page.clock.runFor(1);
    assert.match(await caption.textContent(), /Forecast/);
    assert.equal(await displayedTime(), start + 15 * 60000);
    await page.clock.runFor(11 * 900);
    assert.equal(await displayedTime(), start + 180 * 60000);
    await page.clock.runFor(1500);
    assert.equal(await displayedTime(), start - 180 * 60000);
    await page.clock.fastForward(15599);
    assert.equal(await caption.count(), 1, "radar is still active at 39.999 seconds");
    await page.clock.fastForward(1);
    await waitFor(() => document.querySelector("#stage .layer:last-child .photo-fg"));
    assert.equal(await page.locator("#stage .layer:last-child .photo-fg").getAttribute("src"), "/photo.svg?id=9");
    assert.equal(await page.evaluate(() => window.mode.radar.active), null);

    offline = true;
    for (let i = 0; i < 7; i++) await photoBoundary();
    assert.equal(requests, 2, "the next slot is due 180 seconds after radar started");
    assert.equal(await page.locator(".radar-slide").count(), 0, "offline slot skipped");
    offline = false;
    await page.evaluate(() => { window.mode.radar.settings.duration_seconds = 10; });
    for (let i = 0; i < 8; i++) await photoBoundary();
    await waitFor(() => window.mode.radar.ready);
    await page.clock.fastForward(20000);
    await page.clock.runFor(250);
    assert.equal(await caption.count(), 1);
    await page.clock.runFor(8400);
    assert.equal(await displayedTime(), start + 180 * 60000, "even a ten-second slot reaches the final forecast");
    state.current_mode = "ambience";
    await page.clock.fastForward(1350);
    await waitFor(() => window.mode.radar.controller === null);
    await page.clock.fastForward(200000);
    assert.equal(await page.locator("#stage .layer").count(), 0);
    assert.equal(requests, 3, "switching modes cancels the next preload");

    const admin = await browser.newPage({ viewport: { width: 390, height: 844 } });
    admin.on("pageerror", error => errors.push(error.message));
    await admin.goto(page.url() + "admin/");
    const radarButton = admin.getByRole("button", { name: "Radar only" });
    await radarButton.click();
    await admin.waitForSelector('[data-mode="radar"][aria-pressed="true"]');
    assert.equal(await admin.evaluate(() => document.body.scrollWidth <= innerWidth), true);
    assert.equal(state.current_mode, "radar");
    latest = await page.evaluate(() => Date.now());
    await page.clock.fastForward(5000);
    await waitFor(() => document.querySelector(".radar-slide.is-visible"));
    assert.equal(requests, 4, "manual selection fetches immediately");
    assert.equal(await page.locator("#empty-state:visible").count(), 0);
    assert.equal(await page.locator("#widget-layer .weather-widget:visible").count(), 1);
    assert.equal(await page.locator("#widget-layer .clock-widget:visible").count(), 1);
    await page.clock.fastForward(45000);
    assert.equal(await caption.count(), 1, "standalone radar outlasts the slideshow slot");
    assert.equal(await page.locator("#stage img, #stage video").count(), 0);
    const before = images;
    await page.evaluate(() => { window.firstLayer = document.querySelector(".radar-slide"); });
    await page.clock.fastForward(75000);
    await waitFor(() => !window.firstLayer.isConnected && document.querySelector(".radar-slide"));
    assert.equal(requests, 5, "continuous mode refreshes after two minutes");
    assert.equal(images, before, "identical scans reuse decoded images");
    latest += 120000;
    await page.clock.fastForward(120000);
    await waitFor(expected => Date.parse(document.querySelector(".radar-heading time").dateTime) === expected, latest - 180 * 60000);

    offline = true;
    await page.clock.fastForward(120000);
    assert.equal(await caption.count(), 1, "keep an unexpired map during a brief outage");
    await page.clock.fastForward(11 * 60000);
    assert.equal(await page.locator(".radar-track .forecast").count(), 11, "expired forecasts leave the loop");
    await page.clock.fastForward(5 * 60000);
    await waitFor(() => document.querySelector("#stage [role=status]")?.textContent.includes("Retrying"));
    assert.equal(await page.locator("#stage .layer").count(), 0, "expired maps give way to a retry message, never photos");
    latest = await page.evaluate(() => Date.now());
    offline = false;
    await page.clock.fastForward(30000);
    await waitFor(() => document.querySelector(".radar-slide.is-visible"));

    await admin.close();
    const beforeReload = manifestRequests;
    await page.reload();
    await waitFor(() => document.querySelector(".radar-slide.is-visible"));
    assert.equal(manifestRequests, beforeReload, "radar starts without scanning media");
    const controls = await browser.newPage();
    controls.on("pageerror", error => errors.push(error.message));
    await controls.route("**/api/manifest", route => route.fulfill({ status: 503 }));
    await controls.route("**/api/widgets/weather", route => route.fulfill({ status: 503 }));
    await controls.goto(page.url() + "admin/");
    const outstanding = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("No refresh arrived")), 5000);
      pending = res => { clearTimeout(timeout); resolve(res); };
    });
    await page.clock.fastForward(120000);
    const lateResponse = await outstanding;
    await controls.locator('[data-mode="slideshow"]').click();
    await controls.waitForSelector('[data-mode="slideshow"][aria-pressed="true"]');
    await page.clock.fastForward(5000);
    await waitFor(() => document.querySelector(".photo-fg"));
    lateResponse.status(204).end();
    pending = null;
    const stopped = requests;
    await page.clock.fastForward(125000);
    assert.equal(requests, stopped, "leaving radar cancels the pending refresh and future retries");
    assert.equal(await page.locator(".radar-slide").count(), 0);
    config.slideshow.radar.enabled = false;
    await controls.reload();
    await controls.waitForSelector('[data-mode="slideshow"][aria-pressed="true"]');
    assert.equal(await controls.locator('[data-mode="radar"]').isDisabled(), true);
    await controls.close();
    assert.deepEqual(errors, []);
    console.log("Radar slots, admin controls, continuous playback, refresh, expiry, recovery, widgets and mode switching passed");
  } finally {
    await browser?.close();
    server.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
