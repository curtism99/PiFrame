// Run on the kiosk, including over SSH. The service owns the runtime state file.
const [action = "status", ...extra] = process.argv.slice(2);
const actions = ["radar", "slideshow", "ambience", "auto", "status", "reset"];
if (!actions.includes(action) || extra.length) {
  console.error(`Usage: node scripts/mode.js [${actions.join("|")}]`);
  process.exit(2);
}

const port = Number(process.env.PORT || 8080);
const url = `http://127.0.0.1:${port}/api/mode`;
try {
  const response = await fetch(action === "reset" ? url + "/reset" : url, {
    method: action === "status" ? "GET" : "POST",
    ...(!["status", "reset"].includes(action) && {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: action })
    }),
    signal: AbortSignal.timeout(5000)
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.message ?? result.error ?? `HTTP ${response.status}`);
  console.log(`Current mode: ${result.effective_mode} (configured: ${result.configured_mode})`);
} catch (error) {
  console.error(`Kiosk mode request failed on port ${port}: ${error.message}`);
  process.exitCode = 1;
}
