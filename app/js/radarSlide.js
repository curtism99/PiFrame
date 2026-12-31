const clock = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZoneName: "short" });
const PRELOAD_MS = 30_000;

async function prepare(signal) {
  const response = await fetch("/api/radar", { cache: "no-store", signal });
  if (!response.ok || response.status === 204) return null;
  const data = await response.json();

  async function image(file) {
    if (!file) return null;
    try {
      const result = await fetch("/api/radar/" + encodeURIComponent(file), { signal });
      if (result.ok) return await createImageBitmap(await result.blob());
    } catch {
      // A missing supplemental image should not cost us a good radar scan.
    }
    return null;
  }

  const base = await image(data.base);
  const frames = await Promise.all(data.frames.map(async frame => ({
    ...frame,
    radar: await image(frame.file),
    clouds: await image(frame.cloud)
  })));
  return {
    ...data, base, frames,
    close() {
      base?.close();
      for (const frame of frames) {
        frame.radar?.close();
        frame.clouds?.close();
      }
    }
  };
}

// Draw the outline and labels once, above the animation. Keep the largest
// cities first when nearby names would overlap at a distance.
function drawLabels(canvas, data) {
  const ctx = canvas.getContext("2d");
  ctx.scale(1.5, 1.5);
  ctx.lineJoin = "round";
  ctx.strokeStyle = "rgba(192, 231, 243, .68)";
  ctx.lineWidth = 1.6;
  ctx.stroke(new Path2D(data.outline));
  ctx.font = "600 17px system-ui";
  ctx.textAlign = "center";
  ctx.strokeStyle = "#0c1b29";
  ctx.fillStyle = "#f5fbff";
  ctx.lineWidth = 4;
  const occupied = [];
  for (const [name, x, y] of data.places) {
    const half = ctx.measureText(name).width / 2;
    if (occupied.some(box => Math.abs(x - box.x) < half + box.half + 12 && Math.abs(y - box.y) < 38)) continue;
    ctx.beginPath();
    ctx.arc(x, y, 3.2, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fill();
    ctx.strokeText(name, x, y - 10);
    ctx.fillText(name, x, y - 10);
    occupied.push({ x, y, half });
    if (occupied.length === 12) break;
  }
}

function animate(data, frames, durationSeconds) {
  const layer = document.createElement("div");
  layer.className = "layer radar-slide";
  layer.innerHTML = `
    <div class="radar-map">
      <canvas width="1280" height="720" class="radar-base"></canvas>
      <canvas width="960" height="540" class="radar-weather"></canvas>
      <canvas width="1920" height="1080" class="radar-labels"></canvas>
    </div>
    <div class="radar-caption" aria-live="off">
      <div class="radar-heading"><strong></strong><span></span><time></time></div>
      <div class="radar-track" aria-hidden="true"></div>
      <div class="radar-credit"></div>
    </div>`;
  layer.querySelector("strong").textContent = data.state + " radar";
  if (data.base) layer.querySelector(".radar-base").getContext("2d").drawImage(data.base, 0, 0, 1280, 720);
  drawLabels(layer.querySelector(".radar-labels"), data);
  const ctx = layer.querySelector(".radar-weather").getContext("2d");
  const caption = layer.querySelector(".radar-caption");
  const track = layer.querySelector(".radar-track");
  const ticks = frames.map(frame => {
    const tick = document.createElement("i");
    tick.className = frame.kind;
    track.append(tick);
    return tick;
  });
  // Keep the longer pause on the latest scan. Speed up short slots just
  // enough for a full pass, leaving some time for drawing on the Pi.
  const delays = frames.map((frame, index) =>
    frame.time === data.latest ? 2200 : index === frames.length - 1 ? 1500 : 900);
  const scale = Math.min(1, durationSeconds * 900 / delays.reduce((total, delay) => total + delay, 0));
  let timer;
  function draw(index) {
    const frame = frames[index];
    const forecast = frame.kind === "forecast";
    const latest = frame.time === data.latest;
    ctx.clearRect(0, 0, 960, 540);
    if (frame.clouds) {
      ctx.globalAlpha = 0.36;
      ctx.drawImage(frame.clouds, 0, 0, 960, 540);
      ctx.globalAlpha = 1;
    }
    ctx.drawImage(frame.radar, 0, 0, 960, 540);
    caption.dataset.kind = frame.kind;
    caption.querySelector("span").textContent = forecast ? "Forecast" : latest ? "Latest" : "Observed";
    const time = caption.querySelector("time");
    time.dateTime = new Date(frame.time).toISOString();
    time.textContent = clock.format(frame.time);
    const source = forecast ? "HRRR model via Iowa State" : frame.clouds ? "Radar + GOES infrared" : "Radar";
    caption.querySelector(".radar-credit").textContent = "NOAA " + source + (data.base ? "  ·  USGS The National Map" : "");
    ticks.forEach((tick, i) => tick.classList.toggle("active", i === index));
    if (frames.length > 1) {
      const next = (index + 1) % frames.length;
      timer = window.setTimeout(() => draw(next), delays[index] * scale);
    }
  }
  draw(0);
  return { layer, stop: () => window.clearTimeout(timer) };
}

// Only the slideshow owns this schedule. Preload independently so a slow
// provider never blocks a photo boundary or advances the media picker.
export class RadarSlides {
  constructor(settings) {
    this.settings = settings;
  }

  schedule() {
    if (!this.settings?.enabled) return;
    const interval = this.settings.interval_seconds * 1000;
    this.due = performance.now() + interval;
    const controller = new AbortController();
    this.controller = controller;
    this.timer = window.setTimeout(async () => {
      const data = await prepare(controller.signal).catch(() => null);
      if (controller.signal.aborted) data?.close();
      else this.ready = data;
    }, Math.max(0, interval - PRELOAD_MS));
  }

  take() {
    if (!this.controller || performance.now() < this.due) return null;
    const data = this.ready;
    this.ready = null;
    window.clearTimeout(this.timer);
    this.controller.abort();
    this.schedule();
    const end = Date.now() + this.settings.duration_seconds * 1000;
    if (!data) return null;
    const frames = data.frames.filter(frame => frame.radar && (frame.kind !== "forecast" || frame.time > end));
    if (data.expires <= end || !frames.some(frame => frame.time === data.latest)) {
      data.close();
      return null;
    }
    try {
      this.animation = animate(data, frames, this.settings.duration_seconds);
      this.active = data;
      return this.animation.layer;
    } catch {
      data.close();
      return null;
    }
  }

  finish() {
    this.animation?.stop();
    this.animation = null;
    this.active?.close();
    this.active = null;
  }

  stop() {
    window.clearTimeout(this.timer);
    this.controller?.abort();
    this.controller = null;
    this.ready?.close();
    this.ready = null;
    this.finish();
  }
}
