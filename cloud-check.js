// Runs every 5 minutes on GitHub. Sends a phone alert (ntfy) for each new setup.
// Remembers what it already sent (state.json, kept in the Actions cache) so each
// signal alerts once. Never places trades.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { loadConfig, scanMarkets, formatAlert } from "./lib.js";

const topic = process.env.NTFY_TOPIC;
if (!topic) { console.error("NTFY_TOPIC secret is missing"); process.exit(1); }
const STATE = "state.json";

async function send(title, body) {
  const res = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
    method: "POST", body,
    headers: { Title: title, Priority: "high", Tags: "chart_with_upwards_trend" },
  });
  if (!res.ok) throw new Error(`ntfy ${res.status}`);
}

if (process.argv.includes("--test")) {
  await send("Vest cloud alerts are working", "Trend (1h) and scalp (5m) checks run on GitHub every 5 minutes.");
  console.log("Test sent");
  process.exit(0);
}

const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {};
const results = await scanMarkets(loadConfig());
for (const r of results) {
  if (!r.setup) { console.log(`[${r.strategy}] ${r.symbol} - ${r.reason || r.error}`); continue; }
  const key = `${r.strategy}|${r.symbol}`;
  const sig = `${r.setup.direction}@${r.setup.signalCandleTime}`;
  if (state[key] === sig) { console.log(`[${r.strategy}] ${r.symbol} - already alerted`); continue; }
  const text = formatAlert(r);
  console.log("ALERT", text.replace(/\n/g, " | "));
  await send(`Vest ${r.strategy}: ${r.name} ${r.setup.direction}`, text);
  state[key] = sig;
}
writeFileSync(STATE, JSON.stringify(state, null, 2));
if (results.every((r) => r.error)) { console.error("Every market failed"); process.exit(1); }
