// Offline browser checks use the same Playwright setup as traffic.browser.cjs.
const assert = require("node:assert/strict");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const express = require("express");
const { chromium } = require(process.env.PIFRAME_PLAYWRIGHT_MODULE || "playwright");

(async () => {
  const { radarRegion } = await import("../server/radar/regions.js");
  const { configRouter } = await import("../server/routes/config.js");
  const config = JSON.parse(await fs.readFile("config/frame.config.example.json", "utf8"));
  config.slideshow.shuffle = false;
  config.display.transition_seconds = 0.15;
  const app = express();
  const start = Date.parse("2026-06-01T15:00:00Z");
  let requests = 0;
  let offline = false;
  const state = { effective_mode: "slideshow", clock_enabled: true };
  app.use("/api/config", configRouter({ config, runtimeState: { read: async () => state } }));
  app.get("/api/mode", (req, res) => res.json(state));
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
    if (offline) return res.status(204).end();
    const { name, outline, places } = radarRegion("KS");
    const frames = Array.from({ length: 25 }, (_, i) => ({
      time: start + (i - 12) * 900000,
      kind: i <= 12 ? "observed" : "forecast",
      file: `scan-${i}.png`, cloud: i <= 12 ? `cloud-${i}.png` : null
    }));
    res.json({ state: name, outline, places, base: "base.png", latest: start, expires: start + 1200000, frames });
  });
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
    state.effective_mode = "ambience";
    await page.clock.fastForward(1350);
    await waitFor(() => window.mode.radar.controller === null);
    await page.clock.fastForward(200000);
    assert.equal(await page.locator("#stage .layer").count(), 0);
    assert.equal(requests, 3, "switching modes cancels the next preload");
    assert.deepEqual(errors, []);
    console.log("Six-hour radar loop, latest pause, 40s and 10s slots, widgets, photo order, offline recovery and mode switch passed");
  } finally {
    await browser?.close();
    server.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
