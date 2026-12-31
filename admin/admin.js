const elements = {
  deviceName: document.querySelector("#device-name"),
  statusList: document.querySelector("#status-list"),
  mediaList: document.querySelector("#media-list"),
  weatherList: document.querySelector("#weather-list"),
  weatherAlertList: document.querySelector("#weather-alert-list"),
  warningList: document.querySelector("#warning-list"),
  refresh: document.querySelector("#refresh"),
  manifestRefresh: document.querySelector("#manifest-refresh"),
  syncTrigger: document.querySelector("#sync-trigger"),
  clockToggle: document.querySelector("#clock-toggle"),
  weatherTestAlertsToggle: document.querySelector("#weather-test-alerts-toggle"),
  effectsToggle: document.querySelector("#effects-toggle"),
  effectsStyle: document.querySelector("#effects-style"),
  radarNote: document.querySelector("#radar-note"),
  modeError: document.querySelector("#mode-error"),
  modeButtons: [...document.querySelectorAll("[data-mode]")]
};

let lastPayload = null;

elements.refresh.addEventListener("click", refresh);
elements.manifestRefresh.addEventListener("click", async () => {
  await fetch("/api/manifest/refresh", { method: "POST" });
  await refresh();
});
elements.syncTrigger.addEventListener("click", async () => {
  const response = await fetch("/api/sync", { method: "POST" });
  const payload = await response.json().catch(() => ({}));
  alert(payload.message ?? payload.output ?? "Sync request finished.");
  await refresh();
});
elements.clockToggle.addEventListener("change", async () => {
  await fetch("/api/clock", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: elements.clockToggle.checked })
  });
  await refresh();
});
elements.weatherTestAlertsToggle.addEventListener("change", async () => {
  await fetch("/api/widgets/weather/test-alerts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: elements.weatherTestAlertsToggle.checked })
  });
  await refresh();
});
elements.effectsToggle.addEventListener("change", updateEffects);
elements.effectsStyle.addEventListener("change", updateEffects);
elements.modeButtons.forEach((button) => {
  button.addEventListener("click", async () => {
    elements.modeError.hidden = true;
    try {
      const response = await fetch("/api/mode", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: button.dataset.mode })
      });
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.message ?? "Could not switch display mode.");
      }
      await refresh();
    } catch (error) {
      elements.modeError.textContent = error.message;
      elements.modeError.hidden = false;
    }
  });
});

await refresh();
window.setInterval(refresh, 15000);

async function refresh() {
  const [health, config, manifest, mode, weather] = await Promise.all([
    getJson("/api/health"),
    getJson("/api/config"),
    getJson("/api/manifest").catch(() => ({ warnings: [{ message: "Media manifest unavailable." }] })),
    getJson("/api/mode"),
    getJson("/api/widgets/weather").catch(() => ({ error: "Weather unavailable." }))
  ]);

  lastPayload = { health, config, manifest, mode, weather };
  render(lastPayload);
}

async function getJson(url) {
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`${url} failed with ${response.status}`);
  }
  return response.json();
}

function render({ health, config, manifest, mode, weather }) {
  elements.deviceName.textContent = `${config.device_name} (${config.location})`;
  elements.clockToggle.checked = Boolean(mode.clock_enabled);
  elements.weatherTestAlertsToggle.checked = Boolean(weather.test_alerts_enabled);
  elements.effectsToggle.checked = Boolean(mode.slideshow_effects?.enabled);
  elements.effectsStyle.value = mode.slideshow_effects?.style ?? "random";
  const radar = config.slideshow?.radar;
  elements.radarNote.textContent = !radar?.enabled
    ? "Radar is disabled. Enable slideshow.radar and select a valid state to use Radar only."
    : mode.effective_mode === "radar"
      ? `${radar.state} radar only. Select Slideshow to bring photos back.`
      : `Radar only pauses photos and keeps your widgets on the ${radar.state} map.`;
  elements.modeButtons.forEach((button) => {
    const selected = button.dataset.mode === mode.effective_mode;
    button.classList.toggle("is-active", selected);
    button.setAttribute("aria-pressed", String(selected));
    if (button.dataset.mode === "radar") button.disabled = !radar?.enabled;
  });

  setDefinitionList(elements.statusList, {
    "Backend health": health.ok ? "ok" : "not ok",
    "Current mode": mode.effective_mode,
    "Configured mode": mode.configured_mode,
    "Auto enabled": yesNo(mode.auto_mode_enabled),
    "Clock": yesNo(mode.clock_enabled),
    "Weather": yesNo(weather.enabled),
    "Weather test alerts": yesNo(weather.test_alerts_enabled),
    "Slideshow transitions": `${yesNo(mode.slideshow_effects?.enabled)} (${mode.slideshow_effects?.style ?? "random"})`,
    "Media root": config.media.root,
    "NAS source": config.nas_sync?.source ?? "not configured",
    "Last sync": config.runtime?.last_sync ?? "unknown",
    "State file": mode.state_path
  });

  setDefinitionList(elements.mediaList, {
    "Photos": manifest.counts?.photos ?? 0,
    "Videos": manifest.counts?.videos ?? 0,
    "Slideshow items": manifest.counts?.slideshow_items ?? 0,
    "Ambience videos": manifest.counts?.ambience_videos ?? 0,
    "Slideshow roots": (manifest.playlists?.slideshow ?? []).join(", ") || "none",
    "Ambience roots": (manifest.playlists?.ambience ?? []).join(", ") || "none",
    "Manifest": manifest.generated_at,
    "Local cache": manifest.media_root,
    "Static media root": manifest.media_asset_root ?? config.media.root
  });

  setDefinitionList(elements.weatherList, {
    "Enabled": yesNo(weather.enabled),
    "Status": weather.ok ? "ok" : "not ok",
    "Location": weather.location ?? "unknown",
    "Current": weather.current?.temperature != null
      ? `${weather.current.temperature} deg ${weather.current.temperature_unit ?? "F"}`
      : "unavailable",
    "Condition": weather.current?.condition ?? "unknown",
    "Source": weather.current?.source ?? weather.provider ?? "unknown",
    "Stale": yesNo(weather.stale),
    "Updated": weather.updated_at ?? "unknown",
    "Error": weather.error ?? "none"
  });

  elements.weatherAlertList.replaceChildren(...(weather.alerts ?? []).map((alert) => {
    const item = document.createElement("li");
    item.textContent = `${alert.test ? "TEST " : ""}${alert.event}: ${alert.display_range ?? "Time period unavailable"}`;
    item.classList.toggle("is-test", Boolean(alert.test));
    return item;
  }));
  if (!(weather.alerts ?? []).length) {
    const item = document.createElement("li");
    item.textContent = "No active alerts";
    elements.weatherAlertList.replaceChildren(item);
  }

  const warnings = [
    ...(config.warnings ?? []),
    ...(manifest.warnings ?? []).map((warning) => warning.message)
  ];
  elements.warningList.replaceChildren(...warnings.map((message) => {
    const item = document.createElement("li");
    item.textContent = message;
    return item;
  }));
}

function setDefinitionList(list, values) {
  list.replaceChildren(...Object.entries(values).flatMap(([term, value]) => {
    const dt = document.createElement("dt");
    dt.textContent = term;
    const dd = document.createElement("dd");
    dd.textContent = String(value);
    return [dt, dd];
  }));
}

function yesNo(value) {
  return value ? "yes" : "no";
}

async function updateEffects() {
  await fetch("/api/slideshow/effects", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      enabled: elements.effectsToggle.checked,
      style: elements.effectsStyle.value
    })
  });
  await refresh();
}
