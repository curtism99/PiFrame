import { fetchConfig } from "./configClient.js";
import { fetchManifest } from "./manifestClient.js";
import { SlideshowMode } from "./slideshowMode.js";
import { RadarMode } from "./radarSlide.js";
import { AmbienceMode } from "./ambienceMode.js";
import { AutoMode } from "./autoMode.js";
import { ClockOverlay } from "./clockOverlay.js";
import { fetchRuntimeMode } from "./adminClient.js";
import { setTransitionSeconds } from "./transitions.js";
import { WidgetLayer } from "./widgetLayer.js";
import { WeatherWidget } from "./weatherWidget.js";
import { configureCursorIdle } from "./cursorIdle.js";

const stage = document.querySelector("#stage");
const emptyState = document.querySelector("#empty-state");
const widgetLayerElement = document.querySelector("#widget-layer");
const CLIENT_BUILD = "widgets-acc-traffic-v1";

let config;
let manifest;
let activeModeName = null;
let targetModeName = null;
let activeMode = null;
let autoMode = null;
let widgetLayer = null;
let clockOverlay = null;
let weatherWidget = null;
let trafficWidget = null;
let runtimeState = null;

try {
  window.PI_FRAME_CLIENT_BUILD = CLIENT_BUILD;
  config = await fetchConfig();
  setTransitionSeconds(config.display?.transition_seconds);

  configureCursorIdle(config.display);

  widgetLayer = new WidgetLayer(widgetLayerElement);
  clockOverlay = new ClockOverlay(
    widgetLayer.getWidgetElement("clock", config.clock?.position),
    config.clock
  );
  clockOverlay.start();
  if (config.widgets?.weather?.enabled) {
    weatherWidget = new WeatherWidget(
      widgetLayer.getWidgetElement("weather", config.widgets.weather.position),
      config.widgets.weather
    );
    weatherWidget.start();
  }

  runtimeState = await fetchRuntimeMode().catch(() => null);
  const initialMode = runtimeState?.effective_mode ?? config.display?.mode ?? "slideshow";
  await startDisplayMode(initialMode);
  pollRuntimeState();
  // Load independently: optional graph failures must not abort the slideshow.
  if (config.widgets?.acc_traffic?.enabled) {
    void startTrafficWidget();
  }
} catch (error) {
  emptyState.hidden = false;
  emptyState.querySelector("h1").textContent = "Kiosk startup failed";
  emptyState.querySelector("p").textContent = error.message;
}

async function startTrafficWidget() {
  const element = widgetLayer.getWidgetElement("acc-traffic", "bottom");
  try {
    const { TrafficWidget } = await import("./trafficWidget.js");
    trafficWidget = new TrafficWidget(element, config.widgets.acc_traffic);
    trafficWidget.start();
  } catch {
    trafficWidget?.stop();
    element.hidden = true;
    widgetLayerElement.classList.remove("has-traffic-rail");
  }
}

window.addEventListener("pagehide", () => trafficWidget?.stop());

async function startDisplayMode(mode, options = {}) {
  const normalizedMode = normalizeMode(mode);
  if (!options.fromAuto) {
    targetModeName = normalizedMode;
  }

  if (activeModeName === normalizedMode && normalizedMode !== "auto") {
    return;
  }

  autoMode?.stop();
  activeMode?.stop();
  activeMode = null;
  stage.replaceChildren();
  emptyState.hidden = true;
  activeModeName = normalizedMode;

  if (normalizedMode === "auto") {
    if (!config.auto_mode?.enabled) {
      return startDisplayMode("slideshow");
    }
    autoMode = new AutoMode(config, (chosenMode) => startDisplayMode(chosenMode, { fromAuto: true }));
    autoMode.start();
    return;
  }

  if (normalizedMode === "radar") {
    activeMode = new RadarMode(stage);
    activeMode.start();
    return;
  }

  // A standalone radar display does not require a working media library.
  if (!manifest) {
    try {
      manifest = await fetchManifest();
    } catch (error) {
      if (activeModeName === normalizedMode) {
        const message = document.createElement("div");
        message.className = "empty-state";
        message.textContent = error.message;
        stage.replaceChildren(message);
      }
      return;
    }
    if (activeModeName !== normalizedMode || activeMode) return;
  }
  if (normalizedMode === "ambience") {
    activeMode = new AmbienceMode(stage, emptyState, config, manifest);
  } else {
    activeMode = new SlideshowMode(stage, emptyState, config, manifest, runtimeState?.slideshow_effects);
  }

  activeMode.start();
}

function normalizeMode(mode) {
  if (mode === "radar" && config.slideshow?.radar?.enabled) return mode;
  if (mode === "ambience" || mode === "auto") {
    return mode;
  }
  return "slideshow";
}

function pollRuntimeState() {
  window.setInterval(async () => {
    const state = await fetchRuntimeMode().catch(() => null);
    if (!state) {
      return;
    }

    clockOverlay?.setEnabled(Boolean(state.clock_enabled));
    runtimeState = state;
    activeMode?.setRuntimeOptions?.(state.slideshow_effects);
    if (state.effective_mode && state.effective_mode !== targetModeName) {
      startDisplayMode(state.effective_mode);
    }
  }, 5000);
}
