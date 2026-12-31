import { radarConfig, radarRegion } from "./regions.js";
import { radarSources } from "./sources.js";

const MINUTE = 60_000;
const MAX_AGE = 20 * MINUTE;

function nearest(times, target) {
  return times.reduce((best, time) => Math.abs(time - target) < Math.abs(best - target) ? time : best, Infinity);
}

export function observationTimes(times, now) {
  const available = times.filter(time => time <= now);
  const latest = available.at(-1);
  if (!latest || now - latest >= MAX_AGE) return [];

  // Anchor history to the clock so successive refreshes reuse identical scans.
  const selected = new Set([latest]);
  const mark = Math.floor((latest - 4 * MINUTE) / (10 * MINUTE)) * 10 * MINUTE;
  for (let i = 0; i <= 6 && selected.size < 7; i++) {
    const target = mark - i * 10 * MINUTE;
    const time = nearest(available, target);
    if (Math.abs(time - target) <= 4 * MINUTE && latest - time <= 65 * MINUTE) selected.add(time);
  }
  return [...selected];
}

async function optional(load) {
  try {
    return await load();
  } catch {
    return null;
  }
}

async function runLimited(jobs, signal) {
  // One cold load can contain a dozen maps. Keep upstream concurrency low.
  async function worker() {
    while (jobs.length && !signal.aborted) await jobs.shift()();
  }
  await Promise.all([worker(), worker(), worker()]);
}

export function createRadarService(config, { fetchImpl = fetch, now = Date.now } = {}) {
  const settings = radarConfig(config.slideshow?.radar);
  const region = settings.enabled ? radarRegion(settings.state) : null;
  let cache = new Map();
  let timeline = null;
  let pending = null;
  let retryAt = 0;

  async function refresh() {
    const start = now();
    const signal = AbortSignal.timeout(20_000);
    const source = radarSources(region, fetchImpl, signal);
    const times = observationTimes(await source.radarTimes(), start);
    if (!times.length) return;

    // Replace the cache only once a complete, usable map is ready. Paths are
    // generated here, never derived from request parameters or upstream URLs.
    const images = new Map();
    const jobs = [];
    function queue(key, load) {
      const file = `${settings.state}-${key}.png`;
      jobs.push(async () => {
        const bytes = cache.get(file) ?? await optional(load);
        if (bytes) images.set(file, bytes);
      });
      return file;
    }

    const base = queue("base", source.base);
    const observations = times.map(time => ({
      time, kind: "observed", file: queue("radar-" + time, () => source.radar(time))
    }));
    const [clouds, run] = await Promise.all([
      region.clouds ? optional(source.cloudTimes) : null,
      region.forecast ? optional(source.latestRun) : null
    ]);
    if (clouds?.length) {
      for (const frame of observations) {
        const time = nearest(clouds, frame.time);
        if (Math.abs(frame.time - time) <= 5 * MINUTE) {
          frame.cloudTime = time;
          frame.cloud = queue("cloud-" + time, () => source.cloud(time));
        }
      }
    }
    const forecasts = [];
    if (run && run <= start && start - run <= 4 * 60 * MINUTE) {
      const step = 15 * MINUTE;
      const first = Math.ceil((start + MINUTE) / step) * step;
      for (let time = first; time < first + 4 * step; time += step) {
        const file = queue(`forecast-${run}-${time}`, () => source.forecast(run, time));
        forecasts.push({ kind: "forecast", time, run, file });
      }
    }
    await runLimited(jobs, signal);
    const scans = observations.filter(frame => images.has(frame.file));
    const latest = scans[0]?.time;
    if (!latest || now() - latest >= MAX_AGE || latest < timeline?.latest) return;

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
      if (!timeline || now() >= timeline.expires || now() < timeline.latest) return null;
      return {
        ...timeline,
        frames: timeline.frames.filter(frame => frame.kind !== "forecast" || frame.time > now())
      };
    },
    getImage(file) {
      return timeline && now() < timeline.expires ? cache.get(file) : null;
    }
  };
}
