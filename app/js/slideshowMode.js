import { MediaPicker } from "./mediaPicker.js";
import { RadarSlides } from "./radarSlide.js";
import { showLayer } from "./transitions.js";

export class SlideshowMode {
  constructor(stage, emptyState, config, manifest, runtimeOptions = {}) {
    this.stage = stage;
    this.emptyState = emptyState;
    this.config = config;
    this.runtimeOptions = runtimeOptions;
    this.items = manifest.slideshow?.items ?? manifest.slideshow?.photos ?? [];
    this.picker = new MediaPicker(this.items, config.slideshow?.shuffle !== false);
    this.radar = new RadarSlides(config.slideshow?.radar);
    this.generation = 0;
    this.timer = null;
  }

  start() {
    this.stop();
    if (this.items.length === 0) {
      this.stage.replaceChildren();
      this.emptyState.hidden = false;
      return;
    }

    this.emptyState.hidden = true;
    this.radar.schedule();
    this.showNext();
  }

  stop() {
    this.generation++;
    this.radar.stop();
    window.clearTimeout(this.timer);
    this.timer = null;
  }

  setRuntimeOptions(runtimeOptions = {}) {
    this.runtimeOptions = runtimeOptions;
  }

  showNext() {
    this.generation++;
    window.clearTimeout(this.timer);
    this.radar.finish();
    const radar = this.radar.take();
    if (radar) {
      showLayer(this.stage, radar, this.pickTransition());
      this.timer = window.setTimeout(() => this.showNext(), this.config.slideshow.radar.duration_seconds * 1000);
      return;
    }

    const item = this.picker.next();
    if (!item) {
      return;
    }

    if (item.type === "video") {
      this.showVideo(item);
      return;
    }

    this.showPhoto(item);
  }

  async showPhoto(item) {
    const generation = this.generation;
    const layer = document.createElement("div");
    let image;
    const fit = this.config.slideshow?.image_fit ?? "smart-frame";
    const transition = this.pickTransition();
    layer.className = `layer fit-${fit}`;

    if (fit === "smart-frame") {
      const background = document.createElement("img");
      background.className = "photo-bg";
      background.src = item.url;
      background.alt = "";

      const foreground = document.createElement("img");
      foreground.className = "photo-fg";
      foreground.src = item.url;
      foreground.alt = "";
      foreground.decoding = "async";

      layer.append(background, foreground);
      image = foreground;
    } else {
      const img = document.createElement("img");
      img.className = `single-photo fit-${fit}`;
      img.src = item.url;
      img.alt = "";
      img.decoding = "async";
      layer.append(img);
      image = img;
    }

    const loaded = await waitForImage(image);
    if (this.generation !== generation) return;
    if (!loaded) {
      this.showNext();
      return;
    }

    showLayer(this.stage, layer, transition);

    this.timer = window.setTimeout(() => this.showNext(), this.slideSeconds() * 1000);
  }

  showVideo(item) {
    const layer = document.createElement("div");
    layer.className = "layer";

    const video = document.createElement("video");
    video.className = "ambience-video";
    video.src = item.url;
    video.autoplay = true;
    video.loop = false;
    video.playsInline = true;
    video.muted = true;
    video.preload = "auto";

    const generation = this.generation;
    const advance = () => {
      if (generation === this.generation) this.showNext();
    };
    video.addEventListener("ended", advance, { once: true });
    video.addEventListener("error", advance, { once: true });
    layer.append(video);
    showLayer(this.stage, layer, this.pickTransition());
    video.play().catch(() => {});

    this.timer = window.setTimeout(() => this.showNext(), this.slideSeconds() * 1000);
  }

  slideSeconds() {
    return Number(this.config.slideshow?.photo_duration_seconds) || 20;
  }

  pickTransition() {
    const settings = {
      ...(this.config.slideshow?.transition_effects ?? {}),
      ...(this.runtimeOptions ?? {})
    };

    if (settings.enabled === false) {
      return "fade";
    }

    const style = settings.style ?? "random";
    if (style === "fade" || style === "dissolve" || style === "dip") {
      return style;
    }

    const transitionGroups = {
      random: settings.effects ?? ["fade", "dissolve", "dip"]
    };
    const transitions = transitionGroups[style] ?? transitionGroups.random;
    const transition = transitions[Math.floor(Math.random() * transitions.length)] ?? "fade";
    return ["fade", "dissolve", "dip"].includes(transition) ? transition : "fade";
  }
}

async function waitForImage(image) {
  if (image.complete && image.naturalWidth > 0) {
    return true;
  }

  try {
    if (typeof image.decode === "function") {
      await image.decode();
      return image.naturalWidth > 0;
    }
  } catch {
    return false;
  }

  return new Promise((resolve) => {
    image.addEventListener("load", () => resolve(true), { once: true });
    image.addEventListener("error", () => resolve(false), { once: true });
  });
}
