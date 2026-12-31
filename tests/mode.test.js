import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import express from "express";
import { loadConfig } from "../server/config.js";
import { modeRouter } from "../server/routes/mode.js";
import { healthRouter } from "../server/routes/health.js";

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "piframe-mode-"));
  const env = { PIFRAME_STATE_PATH: process.env.PIFRAME_STATE_PATH, PIFRAME_CONFIG_PATH: process.env.PIFRAME_CONFIG_PATH };
  process.env.PIFRAME_STATE_PATH = path.join(dir, "state.json");
  process.env.PIFRAME_CONFIG_PATH = path.resolve("config/frame.config.example.json");
  t.after(async () => {
    for (const [name, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const { config, runtimeState } = await loadConfig(dir);
  const app = express();
  app.use(express.json());
  app.use("/api/mode", modeRouter({ config, runtimeState }));
  const manifestStore = { get: async () => ({}), getLastError: () => null };
  app.use("/api/health", healthRouter({ config, runtimeState, manifestStore }));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const port = String(server.address().port);
  const request = (endpoint, mode) => fetch(`http://127.0.0.1:${port}/api/${endpoint}`, mode === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode })
  });
  const command = (...args) => promisify(execFile)(process.execPath, ["scripts/mode.js", ...args], {
    env: { ...process.env, PORT: port }
  });
  return { config, runtimeState, request, command, dir };
}

test("SSH mode command uses the kiosk API and stores only the runtime override", async t => {
  const { config, runtimeState, request, command, dir } = await fixture(t);
  await runtimeState.write({ clock_enabled: false });
  assert.match((await command("radar")).stdout, /Current mode: radar/);
  const state = await (await loadConfig(dir)).runtimeState.read();
  assert.equal(state.current_mode, "radar");
  assert.equal(state.clock_enabled, false);
  assert.equal(config.display.mode, "slideshow");
  assert.equal((await (await request("health")).json()).mode, "radar");
  assert.match((await command("status")).stdout, /Current mode: radar/);
  assert.match((await command("slideshow")).stdout, /Current mode: slideshow/);
  config.display.mode = "radar";
  assert.match((await command("reset")).stdout, /Current mode: radar/);
  assert.equal((await runtimeState.read()).current_mode, null);
  await assert.rejects(command("invalid"), /Usage/);
  assert.equal((await request("mode", "invalid")).status, 400);
});

test("disabled radar rejects selection and a saved radar override cannot strand the display", async t => {
  const { config, runtimeState, request, command } = await fixture(t);
  config.slideshow.radar.enabled = false;
  assert.equal((await request("mode", "radar")).status, 409);
  await assert.rejects(command("radar"), /disabled/i);
  assert.equal((await runtimeState.read()).current_mode, null);
  await runtimeState.write({ current_mode: "radar" });
  config.display.mode = "ambience";
  assert.equal((await (await request("mode")).json()).effective_mode, "ambience");
  assert.equal((await (await request("health")).json()).mode, "ambience");
  config.display.mode = "radar";
  assert.equal((await (await request("mode")).json()).effective_mode, "slideshow");
});
