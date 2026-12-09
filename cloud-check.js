// Runs once per hour on GitHub. Sends a phone alert (ntfy) when a setup appears
// on the candle that just closed. Never places trades.
import { loadConfig, scanMarkets, formatAlert } from "./lib.js";

const topic = process.env.NTFY_TOPIC;
if (!topic) { console.error("NTFY_TOPIC secret is missing"); process.exit(1); }

const cfg = loadConfig();
cfg.freshBars = 1; // only the candle that just closed, so each signal alerts once

async function send(title, body) {
  const res = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
    method: "POST", body,
    headers: { Title: title, Priority: "high", Tags: "chart_with_upwards_trend" },
  });
  if (!res.ok) throw new Error(`ntfy ${res.status}`);
}

if (process.argv.includes("--test")) {
  await send("Vest cloud alerts are working", "Checks now run on GitHub every hour, even when your Mac is off.");
  console.log("Test sent");
  process.exit(0);
}

const results = await scanMarkets(cfg);
for (const r of results) {
  if (r.setup) {
    const text = formatAlert(r);
    console.log("ALERT", text.replace(/\n/g, " | "));
    await send(`Vest: ${r.name} ${r.setup.direction}`, text);
  } else {
    console.log(r.symbol, "-", r.reason || r.error);
  }
}
const errors = results.filter((r) => r.error);
if (errors.length === results.length) { console.error("Every market failed"); process.exit(1); }
