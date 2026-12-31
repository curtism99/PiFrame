import { Router } from "express";
import { radarConfig } from "../radar/regions.js";

const MODES = new Set(["slideshow", "radar", "ambience", "auto"]);
const TRANSITION_STYLES = new Set(["random", "fade", "dissolve", "dip"]);

export function effectiveMode(config, state) {
  const configured = config.display?.mode ?? "slideshow";
  const selected = state.current_mode ?? configured;
  if (selected === "radar" && !radarConfig(config.slideshow?.radar).enabled) {
    return configured === "radar" ? "slideshow" : configured;
  }
  return selected;
}

export function modeRouter({ config, runtimeState }) {
  const router = Router();

  router.get("/", async (request, response) => {
    response.json(await modePayload(config, runtimeState));
  });

  router.post("/", async (request, response) => {
    const mode = request.body?.mode;
    if (!MODES.has(mode)) {
      response.status(400).json({ error: "invalid_mode", allowed: [...MODES] });
      return;
    }
    if (mode === "radar" && !radarConfig(config.slideshow?.radar).enabled) {
      response.status(409).json({ error: "radar_disabled", message: "Radar is disabled. Enable slideshow.radar and select a valid state." });
      return;
    }

    await runtimeState.write({ current_mode: mode });
    response.json(await modePayload(config, runtimeState));
  });

  router.post("/reset", async (request, response) => {
    await runtimeState.write({ current_mode: null });
    response.json(await modePayload(config, runtimeState));
  });

  return router;
}

export async function modePayload(config, runtimeState) {
  const state = await runtimeState.read();
  const configuredTransitionStyle = config.slideshow?.transition_effects?.style ?? "random";
  const transitionStyle = TRANSITION_STYLES.has(state.slideshow_effect_style)
    ? state.slideshow_effect_style
    : configuredTransitionStyle;

  return {
    configured_mode: config.display?.mode ?? "slideshow",
    runtime_mode: state.current_mode,
    effective_mode: effectiveMode(config, state),
    auto_mode_enabled: Boolean(config.auto_mode?.enabled),
    clock_enabled: Boolean(state.clock_enabled),
    slideshow_effects: {
      enabled: Boolean(state.slideshow_effects_enabled),
      style: TRANSITION_STYLES.has(transitionStyle) ? transitionStyle : "random"
    },
    state_path: runtimeState.path,
    updated_at: state.updated_at
  };
}
