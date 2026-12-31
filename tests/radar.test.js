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

function fixture(state = "KS") {
  const env = { now: start, calls: [], fail: () => false, init: () => run };
  const region = radarRegion(state);
  const scans = Array.from({ length: 18 }, (_, i) => start - (71 - i * 4) * MINUTE);
  const fetchImpl = async (input, options) => {
    const url = new URL(input);
    env.calls.push(url);
    if (env.fail(url)) throw new Error("offline");
    const params = url.searchParams;
    if (params.has("bbox")) return image(Number(params.get("width") || 1280));
    if (url.pathname.endsWith(".json")) {
      const lead = Number(url.pathname.match(/refd_(\d+)/)[1]);
      const init = env.init(lead);
      return Response.json({ model_init_utc: iso(init), forecast_minute: lead, model_forecast_utc: iso(init + lead * MINUTE) });
    }
    const name = url.pathname.includes("satellite") ? "goes_longwave_imagery" : region.radarLayer;
    return new Response(capabilities(name, scans));
  };
  env.service = createRadarService({ slideshow: { radar: { enabled: true, state } } }, {
    now: () => env.now, fetchImpl
  });
  return env;
}

test("selects Kansas by default, validates 50 state maps and leaves old or malformed configs off", async () => {
  assert.deepEqual(radarConfig({ enabled: true }), {
    enabled: true, state: "KS", interval_seconds: 180, duration_seconds: 40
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
  assert.equal(first.frames.length, 11);
  assert.ok(first.frames.slice(0, 7).every(f => f.cloud && f.kind === "observed" && f.time <= first.latest));
  assert.ok(first.frames.slice(7).every(f => f.kind === "forecast" && f.run === run && f.time > start));
  assert.equal(first.frames[7].time, run + 135 * MINUTE);
  assert.ok(first.frames.every((f, i) => service.getImage(f.file) && (!i || f.time > first.frames[i - 1].time)));
  assert.equal(calls.filter(url => url.searchParams.get("layers") === "conus_base_reflectivity_mosaic").length, 7);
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
  assert.equal(data.frames.length, 7);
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
