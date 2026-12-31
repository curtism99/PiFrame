import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import express from "express";
import { radarConfig, radarRegion } from "../server/radar/regions.js";
import { createRadarService, observationTimes } from "../server/radar/service.js";
import { layerTimes } from "../server/radar/sources.js";
import { radarRouter } from "../server/routes/radar.js";

const MINUTE = 60_000;
const start = Date.parse("2026-07-05T00:04:00Z");
const run = Date.parse("2026-07-04T22:00:00Z");
const iso = time => new Date(time).toISOString();

function capabilities(name, timestamps) {
  return `<Layer><Name>${name}</Name><Dimension name="time" nearestValue="1">
    ${timestamps.map(iso).join(",")}
  </Dimension></Layer>`;
}

// PNG signature, dimensions and trailer. Browser decoding is tested separately.
function image(width) {
  const bytes = Buffer.alloc(64);
  bytes.write("89504e470d0a1a0a", "hex");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(width * 9 / 16, 20);
  bytes.write("IEND", bytes.length - 8);
  return new Response(bytes);
}

function fixture(state = "KS", settings = {}) {
  const env = { now: start, calls: [], fail: () => false, init: () => run };
  const region = radarRegion(state);
  const scans = Array.from({ length: 91 }, (_, i) => start - (363 - i * 4) * MINUTE);
  const fetchImpl = async (input, options) => {
    const url = new URL(input);
    env.calls.push(url);
    if (env.fail(url)) throw new Error("offline");
    const params = url.searchParams;
    if (params.has("bbox")) return image(Number(params.get("width") || 1280));
    if (url.pathname.endsWith(".json")) {
      const lead = Number(url.pathname.match(/refd_(\d+)/)[1]);
      const init = env.init(lead);
      return Response.json({ model_init_utc: iso(init), forecast_minute: lead,
        model_forecast_utc: iso(init + lead * MINUTE), ...env.metadata?.(lead) });
    }
    const name = url.pathname.includes("satellite") ? "goes_longwave_imagery" : region.radarLayer;
    return new Response(capabilities(name, scans));
  };
  env.service = createRadarService({ slideshow: { radar: { enabled: true, state, ...settings } } }, {
    now: () => env.now, fetchImpl
  });
  return env;
}

test("selects Kansas by default, validates 50 state maps and leaves old or malformed configs off", async () => {
  assert.deepEqual(radarConfig({ enabled: true }), {
    enabled: true, state: "KS", interval_seconds: 180, duration_seconds: 40,
    history_minutes: 180, forecast_minutes: 180, history_step_minutes: 15, forecast_step_minutes: 15
  });
  const codes = "AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY".split(" ");
  for (const code of codes) {
    assert.equal(radarConfig({ enabled: true, state: code.toLowerCase() }).state, code);
    const { outline, places, bbox } = radarRegion(code);
    const [left, bottom, right, top] = bbox.split(",").map(Number);
    assert.equal((right - left) / (top - bottom), 16 / 9);
    assert.match(outline, /^M[\d ,MZ]+Z$/);
    assert.ok(places.length > 0);
  }
  assert.equal(radarConfig({ enabled: true, interval_seconds: 20, duration_seconds: 500 }).duration_seconds, 40);
  for (const radar of [undefined, { enabled: false }, { enabled: true, state: "invalid" }]) {
    let requests = 0;
    const service = createRadarService({ slideshow: { radar } }, { fetchImpl: () => requests++ });
    assert.equal(await service.getTimeline(), null);
    assert.equal(requests, 0);
  }
});

test("normalizes bad settings and bounds both time windows and frame counts", async () => {
  const bad = radarConfig({ history_minutes: -2, forecast_minutes: "all", history_step_minutes: 0, forecast_step_minutes: 1.2 });
  assert.deepEqual(bad, radarConfig());
  const dense = { history_minutes: 999, forecast_minutes: 999, history_step_minutes: 1, forecast_step_minutes: 1 };
  const settings = radarConfig(dense);
  assert.equal(settings.history_minutes, 360);
  assert.equal(settings.forecast_minutes, 360);
  assert.equal(settings.history_step_minutes, 20);
  assert.equal(settings.forecast_step_minutes, 30);
  const { frames } = await fixture("KS", dense).service.getTimeline();
  assert.ok(frames.length <= 37);
  assert.equal(radarConfig({ history_step_minutes: 7 }).history_step_minutes, 10);
  assert.equal(radarConfig({ forecast_step_minutes: 17 }).forecast_step_minutes, 30);
});

test("custom history and forecast sampling are independent and respect boundaries", async () => {
  const env = fixture("KS", {
    history_minutes: 120, history_step_minutes: 10, forecast_minutes: 90, forecast_step_minutes: 30
  });
  const { frames, latest } = await env.service.getTimeline();
  const history = frames.filter(f => f.kind === "observed");
  assert.equal(history.length, 13);
  assert.equal(history.at(-1).time, latest);
  assert.ok(history.every(f => latest - f.time <= 120 * MINUTE));
  assert.deepEqual(frames.filter(f => f.kind === "forecast").map(f => f.time),
    [150, 180, 210].map(lead => run + lead * MINUTE));
});

test("zero windows leave the latest scan and avoid all forecast requests", async () => {
  const env = fixture("KS", { history_minutes: 0, forecast_minutes: 0 });
  const { frames, latest } = await env.service.getTimeline();
  assert.deepEqual(frames.map(f => f.time), [latest]);
  assert.ok(!env.calls.some(url => url.hostname.includes("iem.")));
});

test("a lagging 18-hour index cannot suppress or shift forecasts from a newer run", async () => {
  const env = fixture();
  env.init = lead => lead === 1080 ? run - 60 * MINUTE : run;
  const { frames } = await env.service.getTimeline();
  const forecasts = frames.filter(f => f.kind === "forecast");
  assert.ok(forecasts.length >= 4);
  assert.ok(forecasts.every(f => f.run === run && f.time > start));
  assert.equal(forecasts[0].time, run + 135 * MINUTE);
  assert.ok(env.calls.some(url => url.searchParams.get("layers") === "refd_0135"));
});

test("keeps the best-covered single run when individual forecast leads disagree", async () => {
  const env = fixture();
  env.init = lead => lead === 135 || lead === 1080 ? run - 60 * MINUTE : run;
  const { frames } = await env.service.getTimeline();
  const forecasts = frames.filter(f => f.kind === "forecast");
  assert.ok(forecasts.length >= 3);
  assert.ok(forecasts.every(f => f.run === run && f.time !== run + 135 * MINUTE));
  assert.ok(!env.calls.some(url => url.searchParams.get("layers") === "refd_0135"));
});

test("chooses the newest equally complete run and revalidates after the cache interval", async () => {
  const env = fixture("KS", { forecast_minutes: 60 });
  const newer = run + 60 * MINUTE;
  env.init = lead => lead <= 120 ? newer : run;
  const first = await env.service.getTimeline();
  assert.equal(first.frames.filter(f => f.run === newer).length, 4);
  assert.equal(first.frames.filter(f => f.run === run).length, 0);
  const metadataCount = () => env.calls.filter(url => url.pathname.endsWith(".json")).length;
  const count = metadataCount();
  env.now += 3 * MINUTE;
  await env.service.getTimeline();
  assert.equal(metadataCount(), count);
  env.now += 7 * MINUTE;
  await env.service.getTimeline();
  assert.ok(metadataCount() > count);
});

test("inconsistent valid times are never displayed and a partial run can recover", async () => {
  const env = fixture();
  env.metadata = lead => lead === 135 ? { model_forecast_utc: iso(run + 195 * MINUTE) } : {};
  const first = await env.service.getTimeline();
  assert.equal(first.frames.filter(f => f.kind === "forecast").length, 11);
  assert.ok(!first.frames.some(f => f.time === run + 135 * MINUTE));
  env.metadata = null;
  env.now += 3 * MINUTE;
  const retry = await env.service.getTimeline();
  assert.equal(retry.frames.filter(f => f.kind === "forecast").length, 12);
});

test("rejects old and future runs, with no dependency on the 18-hour index", async () => {
  for (const init of [run - 3 * 60 * MINUTE, start + 56 * MINUTE, run]) {
    const env = fixture();
    env.init = () => init;
    env.fail = url => url.pathname.endsWith("refd_1080.json");
    const { frames } = await env.service.getTimeline();
    assert.equal(frames.some(frame => frame.kind === "forecast"), init === run);
  }
});

test("uses only advertised scan times from the selected layer, never future or stale scans", () => {
  const scans = [start - 60 * MINUTE, start, start + MINUTE];
  const xml = capabilities("other", [start - 1]) + capabilities("target", scans);
  assert.deepEqual(layerTimes(xml, "target"), scans);
  assert.deepEqual(layerTimes(xml, "missing"), []);
  assert.deepEqual(observationTimes(scans, start), [start, scans[0]]);
  assert.deepEqual(observationTimes(scans, start + 21 * MINUTE), []);
});

test("coalesces clients, matches image extents, handles midnight, reuses scans and expires the cache", async () => {
  const env = fixture();
  const { service, calls } = env;
  const [first, second] = await Promise.all([service.getTimeline(), service.getTimeline()]);
  assert.deepEqual(first, second);
  assert.equal(first.state, "Kansas");
  assert.equal(first.latest, start - 3 * MINUTE);
  assert.equal(first.frames.length, 25);
  assert.equal(first.frames[0].time, first.latest - 180 * MINUTE);
  assert.ok(first.frames.slice(0, 13).every(f => f.cloud && f.kind === "observed" && f.time <= first.latest));
  assert.ok(first.frames.slice(13).every(f => f.kind === "forecast" && f.run === run && f.time > start));
  assert.deepEqual(first.frames.slice(13).map(f => f.time),
    Array.from({ length: 12 }, (_, i) => run + (135 + 15 * i) * MINUTE));
  assert.ok(first.frames.every((f, i) => service.getImage(f.file) && (!i || f.time > first.frames[i - 1].time)));
  assert.equal(calls.filter(url => url.searchParams.get("layers") === "conus_base_reflectivity_mosaic").length, 13);
  const images = () => calls.filter(url => url.searchParams.has("bbox"));
  assert.ok(images().every(url => url.searchParams.get("bbox") === radarRegion("KS").bbox));
  assert.ok(images().some(url => url.searchParams.get("layers") === "refd_0135"));
  const count = images().length;
  env.now += 3 * MINUTE;
  await service.getTimeline();
  assert.equal(images().length, count);
  env.fail = () => true;
  env.now += 10 * MINUTE;
  const fallback = await service.getTimeline();
  assert.equal(fallback.latest, first.latest);
  assert.ok(fallback.frames.every(f => f.kind !== "forecast" || f.time > env.now));
  env.now = first.expires;
  assert.equal(await service.getTimeline(), null);
  assert.equal(service.getImage(first.base), null);
});

test("drops forecasts during model rollover and retains the local map if clouds or USGS fail", async () => {
  const env = fixture();
  env.fail = url => url.pathname.includes("satellite") || url.hostname.includes("nationalmap");
  const seen = new Set();
  env.init = lead => {
    if (seen.has(lead)) return run + 60 * MINUTE;
    seen.add(lead);
    return run;
  };
  const data = await env.service.getTimeline();
  assert.equal(data.base, null);
  assert.ok(data.outline && data.places.length);
  assert.equal(data.frames.length, 13);
  assert.ok(data.frames.every(f => f.kind === "observed" && !f.cloud));
});

test("Alaska and Hawaii never request continental forecasts and use regional radar", async () => {
  for (const state of ["AK", "HI"]) {
    const env = fixture(state);
    const data = await env.service.getTimeline();
    assert.ok(data.frames.every(f => f.kind === "observed" && Boolean(f.cloud) === (state === "HI")));
    assert.ok(!env.calls.some(url => url.hostname.includes("iem.")));
    assert.ok(env.calls.some(url => url.searchParams.get("layers") === radarRegion(state).radarLayer));
  }
});

test("HTTP serves only cached files and returns 204 for an unavailable radar slot", async t => {
  const env = fixture();
  env.fail = () => true;
  const app = express();
  app.use("/api/radar", radarRouter(env.service));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/api/radar`;
  assert.equal((await fetch(url)).status, 204);
  env.now += 3 * MINUTE;
  env.fail = () => false;
  const data = await (await fetch(url)).json();
  const count = env.calls.length;
  assert.equal((await fetch(url + "/" + data.base)).headers.get("content-type"), "image/png");
  assert.equal((await fetch(url + "/other.png?state=NY")).status, 404);
  assert.equal(env.calls.length, count);
});
