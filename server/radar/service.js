import { radarConfig, radarRegion } from "./regions.js";
import { radarSources } from "./sources.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const MAX_AGE = 20 * MINUTE;
const MAX_RUN_AGE = 4 * HOUR;

function nearest(times, target) {
  return times.reduce((best, time) => Math.abs(time - target) < Math.abs(best - target) ? time : best, Infinity);
}

export function observationTimes(times, now, settings = radarConfig()) {
  const available = times.filter(time => time <= now);
  const latest = available.at(-1);
  if (!latest || now - latest >= MAX_AGE) return [];

  // Anchor history to the clock so successive refreshes reuse identical scans.
  const selected = new Set([latest]);
  const window = settings.history_minutes * MINUTE;
  const step = settings.history_step_minutes * MINUTE;
  const tolerance = Math.min(4 * MINUTE, step / 2);
  const history = available.filter(time => time >= latest - window && time < latest);
  const mark = Math.floor((latest - tolerance) / step) * step;
  for (let i = 0; i < Math.ceil(window / step); i++) {
    const target = mark - i * step;
    const time = nearest(history, target);
    if (Math.abs(time - target) <= tolerance) selected.add(time);
  }
  return [...selected];
}

function forecastTimes(start, settings) {
  const step = settings.forecast_step_minutes * MINUTE;
  const end = start + settings.forecast_minutes * MINUTE;
  const targets = [];
  for (let time = (Math.floor(start / step) + 1) * step; time <= end; time += step) {
    targets.push(time);
  }
  return targets;
}

async function optional(load) {
  try {
    return await load();
  } catch {
    return null;
  }
}

async function runLimited(jobs, signal) {
  // Keep upstream concurrency low even for a cold load.
  async function worker() {
    while (jobs.length && !signal.aborted) await jobs.shift()();
  }
  await Promise.all([worker(), worker(), worker()]);
}

// Each lead is published independently. The 18-hour index can lag the
// short-range products, so match actual leads against plausible hourly cycles.
// Validate each distinct lead once per refresh, then choose one run for the
// whole animation. Previously verified pixels stay bound to their run and time.
async function planForecast(source, start, targets, cached, signal) {
  const runs = [];
  const leads = new Set();
  for (let run = Math.floor(start / HOUR) * HOUR; run >= start - MAX_RUN_AGE; run -= HOUR) {
    runs.push(targets.map(time => {
      const lead = (time - run) / MINUTE;
      const key = `forecast-${run}-${time}`;
      if (!cached(key)) leads.add(lead);
      return { time, run, lead, key };
    }));
  }
  const advertised = new Map();
  await runLimited([...leads].map(lead => async () => {
    advertised.set(lead, await optional(() => source.modelRun(lead)));
  }), signal);

  let best = [];
  for (const candidates of runs) {
    const available = candidates.filter(f => cached(f.key) || advertised.get(f.lead) === f.run);
    if (available.length > best.length) best = available; // Newest wins ties.
  }
  return best;
}

export function createRadarService(config, { fetchImpl = fetch, now = Date.now } = {}) {
  const settings = radarConfig(config.slideshow?.radar);
  const region = settings.enabled ? radarRegion(settings.state) : null;
  let cache = new Map();
  let timeline = null;
  let pending = null;
  let retryAt = 0;
  let forecastCheckedAt = 0;

  async function refresh() {
    const start = now();
    const signal = AbortSignal.timeout(20_000);
    const source = radarSources(region, fetchImpl, signal);
    const times = observationTimes(await source.radarTimes(), start, settings);
    if (!times.length) return;

    // Replace the cache only once a complete, usable map is ready. Paths are
    // generated here, never derived from request parameters or upstream URLs.
    const images = new Map();
    const jobs = [];
    const queued = new Set();
    const filename = key => `${settings.state}-${key}.png`;
    function queue(key, load) {
      const file = filename(key);
      if (cache.has(file)) {
        images.set(file, cache.get(file));
        return file;
      }
      if (queued.has(file)) return file;
      queued.add(file);
      jobs.push(async () => {
        const bytes = await optional(load);
        if (bytes) images.set(file, bytes);
      });
      return file;
    }

    const base = queue("base", source.base);
    const observations = times.map(time => ({
      time, kind: "observed", file: queue("radar-" + time, () => source.radar(time))
    }));
    let clouds;
    if (region.clouds) jobs.push(async () => { clouds = await optional(source.cloudTimes); });
    await runLimited(jobs, signal);
    const scans = observations.filter(frame => images.has(frame.file));
    const latest = scans[0]?.time;
    if (!latest || now() - latest >= MAX_AGE || latest < timeline?.latest) return;

    if (clouds?.length) {
      for (const frame of scans) {
        const time = nearest(clouds, frame.time);
        if (Math.abs(frame.time - time) <= 5 * MINUTE) {
          frame.cloudTime = time;
          frame.cloud = queue("cloud-" + time, () => source.cloud(time));
        }
      }
    }
    // Make cloud imagery independent of a stalled forecast provider.
    await runLimited(jobs, signal);
    const forecasts = [];
    if (region.forecast && settings.forecast_minutes) {
      const targets = forecastTimes(start, settings);
      // Once the whole window is verified, reuse it across slideshow slots.
      // Retry partial coverage on the next refresh, including during rollovers.
      const previous = timeline?.frames.filter(f => f.kind === "forecast" &&
        start - f.run <= MAX_RUN_AGE && targets.includes(f.time)) ?? [];
      if (previous.length === targets.length && start - forecastCheckedAt < 10 * MINUTE) {
        for (const frame of previous) {
          images.set(frame.file, cache.get(frame.file));
          forecasts.push(frame);
        }
      } else {
        const plan = await planForecast(source, start, targets, key => cache.has(filename(key)), signal);
        forecastCheckedAt = start;
        for (const { key, run, time } of plan) {
          const file = queue(key, () => source.forecast(run, time));
          forecasts.push({ kind: "forecast", time, run, file });
        }
        await runLimited(jobs, signal);
      }
    }

    cache = images;
    timeline = {
      state: region.name, outline: region.outline, places: region.places,
      base: images.has(base) ? base : null, latest, expires: latest + MAX_AGE,
      frames: [...scans.reverse(), ...forecasts.filter(frame => images.has(frame.file))]
        .map(frame => {
          if (!images.has(frame.cloud)) {
            delete frame.cloud;
            delete frame.cloudTime;
          }
          return frame;
        })
    };
  }

  return {
    async getTimeline() {
      if (!region) return null;
      if (!pending && now() >= retryAt) {
        retryAt = now() + 2 * MINUTE;
        pending = optional(refresh).finally(() => { pending = null; });
      }
      await pending;
      const at = now();
      if (!timeline || at >= timeline.expires || at < timeline.latest) return null;
      return {
        ...timeline,
        frames: timeline.frames.filter(frame => frame.kind !== "forecast" ||
          (frame.time > at && at - frame.run <= MAX_RUN_AGE))
      };
    },
    getImage(file) {
      return timeline && now() < timeline.expires ? cache.get(file) : null;
    }
  };
}
