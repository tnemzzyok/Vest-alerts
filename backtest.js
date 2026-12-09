// Backtests every strategy in config.json on Vest's own price history.
// Entry: open of the candle after the crossover closes. Exit: stop or target.
// If a candle touches both, it counts as a LOSS (worst case). Fees included.
// Writes results/backtest.md and results/backtest.json.
import { mkdirSync, writeFileSync } from "node:fs";
import { getJson, loadConfig, strategiesFrom, getTakerFees, ema, atr, vwap, findSetup, nyClock } from "./lib.js";

const INTERVAL_MS = { "1m": 6e4, "5m": 3e5, "15m": 9e5, "30m": 18e5, "1h": 36e5, "4h": 144e5, "1d": 864e5 };
const DAYS = { "1d": 1825, "1m": 7, "5m": 30, "15m": 60, "1h": 365, "4h": 730 };
const RR_GRID = [0.5, 0.75, 1, 1.5, 2];

// Longer history from Yahoo Finance for the markets Vest tracks.
// Vest perps follow these prices closely; Vest itself only serves ~500 candles.
const YAHOO = { "BTC-PERP": "BTC-USD", "NDX-USD-PERP": "NQ=F", "SPX-USD-PERP": "ES=F", "CL-PERP": "CL=F", "GC-PERP": "GC=F" };
const YAHOO_RANGE = { "1m": "7d", "5m": "60d", "15m": "60d", "1h": "730d", "1d": "5y" };
async function yahooHistory(symbol, interval) {
  const y = YAHOO[symbol];
  if (!y) throw new Error("no Yahoo symbol for " + symbol);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(y)}?interval=${interval === "1h" ? "60m" : interval}&range=${YAHOO_RANGE[interval] || "60d"}`;
  let res;
  for (let tries = 0; tries < 3; tries++) {
    res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
    if (res.ok) break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  if (!res.ok) throw new Error(`Yahoo ${res.status}`);
  const j = await res.json();
  const r = j.chart?.result?.[0];
  if (!r) throw new Error("Yahoo returned no data");
  const q = r.indicators.quote[0];
  const step = INTERVAL_MS[interval];
  return r.timestamp.map((t, i) => ({ t: t * 1000, o: q.open[i], h: q.high[i], l: q.low[i], c: q.close[i], v: q.volume[i] || 0 }))
    .filter((k) => [k.o, k.h, k.l, k.c].every(Number.isFinite) && k.t + step <= Date.now());
}

async function history(symbol, interval) {
  if (loadConfig().backtestSource === "yahoo") return yahooHistory(symbol, interval);
  const step = INTERVAL_MS[interval];
  const oldest = Date.now() - (DAYS[interval] || 90) * 864e5;
  const map = new Map();
  let endTime = Date.now();
  for (let guard = 0; guard < 60 && endTime > oldest; guard++) {
    // Vest returns the newest candles up to endTime, so page backwards
    const { data } = await getJson("/klines", { symbol, interval, endTime, limit: 1000 });
    const rows = Array.isArray(data) ? data : (data.klines || data.candles || data.data || []);
    let added = 0, minT = Infinity;
    for (const r of rows) {
      const k = Array.isArray(r)
        ? { t: +r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] || 0 }
        : { t: +(r.openTime ?? r.t), o: +r.open, h: +r.high, l: +r.low, c: +r.close, v: +(r.volume ?? 0) || 0 };
      if (!Number.isFinite(k.c) || k.t + step > Date.now()) continue;
      if (!map.has(k.t)) { map.set(k.t, k); added++; }
      minT = Math.min(minT, k.t);
    }
    if (!added || !Number.isFinite(minT)) break; // no older data available
    endTime = minT - 1;
  }
  return [...map.values()].filter((k) => k.t >= oldest).sort((a, b) => a.t - b.t);
}

// Build higher-timeframe candles (e.g. 4h) out of lower-timeframe ones.
function aggregate(candles, ms) {
  const out = [];
  for (const k of candles) {
    const t = Math.floor(k.t / ms) * ms;
    const last = out[out.length - 1];
    if (last && last.t === t) { last.h = Math.max(last.h, k.h); last.l = Math.min(last.l, k.l); last.c = k.c; last.v += k.v || 0; }
    else out.push({ t, o: k.o, h: k.h, l: k.l, c: k.c, v: k.v || 0, closeT: t + ms });
  }
  return out;
}

function simulateSlc(candles, st, rr, feeRate) {
  const htfAll = aggregate(candles, INTERVAL_MS[st.htfInterval || "4h"]);
  const trades = [];
  const W = 300;
  let i = W, h = 0;
  while (i < candles.length - 1) {
    const now = candles[i].t + INTERVAL_MS[st.interval];
    while (h < htfAll.length && htfAll[h].closeT <= now) h++;
    const htf = htfAll.slice(Math.max(0, h - 120), h); // only finished 4h candles
    const r = findSetup("X", candles.slice(i - W + 1, i + 1), { ...st, freshBars: 1, rewardRisk: rr, _htf: htf });
    if (!r.setup) { i++; continue; }
    const dir = r.setup.direction === "LONG" ? 1 : -1;
    const entry = candles[i].c, stop = r.setup.stopLoss;
    const risk = Math.abs(entry - stop);
    if (!(risk > 0)) { i++; continue; }
    const target = entry + dir * risk * rr;
    let outcome = null, j = i + 1;
    for (; j < candles.length; j++) {
      const k = candles[j];
      if (dir === 1 ? k.l <= stop : k.h >= stop) { outcome = -1; break; }
      if (dir === 1 ? k.h >= target : k.l <= target) { outcome = rr; break; }
    }
    if (outcome === null) break;
    trades.push({ t: candles[i].t, dir, r: outcome - (2 * entry * feeRate) / risk, win: outcome > 0 });
    i = j + 1;
  }
  return trades;
}

// PO3: walk minute by minute, using the strategy's own stop and target.
// rr = "liq" uses the previous hour's extreme as target; a number uses a fixed R target.
function simulatePo3(candles, st, rr, feeRate) {
  const trades = [];
  const W = st.type === "asia-range" ? 200 : st.type === "orb" ? 100 : st.type === "tjr" ? 500 : st.type === "ha-doji" ? 160 : 130;
  const tradedDays = new Set();
  let i = W;
  while (i < candles.length - 1) {
    const cfg = { ...st, freshBars: 1, targetMode: rr === "liq" ? "liquidity" : "fixedR", rewardRisk: rr === "liq" ? 2 : rr, minRewardRisk: rr === "liq" ? st.minRewardRisk : 0 };
    const dayKey = Math.floor(candles[i].t / 864e5);
    const once = ["tjr", "orb", "asia-range"].includes(st.type);
    if (once && tradedDays.has(dayKey)) { i++; continue; }
    const r = findSetup("X", candles.slice(i - W + 1, i + 1), cfg);
    if (!r.setup) { i++; continue; }
    if (once) tradedDays.add(dayKey);
    const dir = r.setup.direction === "LONG" ? 1 : -1;
    let entry = candles[i].c, stop = r.setup.stopLoss, target = r.setup.takeProfit;
    if (st.type === "asia-range" && st.mode === "breakout") target = rr === "liq" ? (dir === 1 ? Infinity : -Infinity) : target;
    if (st.type === "orb") {
      if (i + 1 >= candles.length) break;
      entry = candles[i + 1].o;
      const rk = Math.abs(entry - stop);
      if (!(rk > 0) || (dir === 1 ? entry <= stop : entry >= stop)) { i++; continue; }
      target = rr === "liq" ? (dir === 1 ? Infinity : -Infinity) : entry + dir * rk * rr;
    }
    const risk = Math.abs(entry - stop);
    let outcome = null, j = i + 1;
    const startDay = nyClock(candles[i].t).tradingDay;
    for (; j < candles.length; j++) {
      const k = candles[j];
      if ((st.type === "orb" || st.type === "asia-range") && k.t - candles[i].t >= (st.holdMinutes || 390) * 6e4) {
        outcome = dir * (k.o - entry) / risk; break;
      }
      if (dir === 1 ? k.l <= stop : k.h >= stop) { outcome = -1; break; }
      if (dir === 1 ? k.h >= target : k.l <= target) { outcome = Math.abs(target - entry) / risk; break; }
    }
    if (outcome === null) break;
    trades.push({ t: candles[i].t, dir, r: outcome - (2 * entry * feeRate) / risk, win: outcome > 0 });
    i = j + 1;
  }
  return trades;
}

function simulate(candles, st, rr, feeRate) {
  if (["po3", "ha-doji", "donchian", "tjr", "orb", "asia-range"].includes(st.type)) return simulatePo3(candles, st, rr, feeRate);
  if (st.type === "slc") return simulateSlc(candles, st, rr, feeRate);
  const closes = candles.map((k) => k.c);
  const isVw = st.type === "ema-vwap";
  const fast = ema(closes, st.fastEma || 9), slow = isVw ? null : ema(closes, st.slowEma);
  const vw = isVw ? vwap(candles) : null;
  const trend = st.trendEma ? ema(closes, st.trendEma) : null;
  const a = atr(candles, st.atrPeriod || 14);
  const trades = [];
  let i = Math.max(isVw ? 30 : st.slowEma, st.trendEma || 0) + 1;
  while (i < candles.length - 1) {
    let up, dn;
    if (isVw) {
      up = closes[i] > fast[i] && closes[i - 1] <= fast[i - 1] && closes[i] > vw[i] && fast[i] > vw[i];
      dn = closes[i] < fast[i] && closes[i - 1] >= fast[i - 1] && closes[i] < vw[i] && fast[i] < vw[i];
    } else {
      up = fast[i] > slow[i] && fast[i - 1] <= slow[i - 1];
      dn = fast[i] < slow[i] && fast[i - 1] >= slow[i - 1];
    }
    let dir = up ? 1 : dn ? -1 : 0;
    if (dir && !isVw && trend && (dir === 1 ? closes[i] <= trend[i] : closes[i] >= trend[i])) dir = 0;
    if (!dir || !Number.isFinite(a[i])) { i++; continue; }
    const entry = candles[i + 1].o;
    const risk = a[i] * st.stopAtr;
    const stop = entry - dir * risk, target = entry + dir * risk * rr;
    let outcome = null, j = i + 1;
    for (; j < candles.length; j++) {
      const k = candles[j];
      const hitStop = dir === 1 ? k.l <= stop : k.h >= stop;
      const hitTgt = dir === 1 ? k.h >= target : k.l <= target;
      if (hitStop) { outcome = -1; break; }      // worst case if both
      if (hitTgt) { outcome = rr; break; }
    }
    if (outcome === null) break; // still open at end of data
    const feeR = (2 * entry * feeRate) / risk; // fees in R
    trades.push({ t: candles[i].t, dir, r: outcome - feeR, win: outcome > 0 });
    i = j + 1; // one trade at a time per market
  }
  return trades;
}

function stats(trades) {
  const n = trades.length;
  if (!n) return { trades: 0 };
  const wins = trades.filter((t) => t.win).length;
  const total = trades.reduce((s, t) => s + t.r, 0);
  const gross = trades.filter((t) => t.r > 0).reduce((s, t) => s + t.r, 0);
  const loss = -trades.filter((t) => t.r <= 0).reduce((s, t) => s + t.r, 0);
  let streak = 0, maxStreak = 0, eq = 0, peak = 0, dd = 0;
  for (const t of trades) {
    streak = t.win ? 0 : streak + 1; maxStreak = Math.max(maxStreak, streak);
    eq += t.r; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq);
  }
  return {
    trades: n, winRate: +(wins / n * 100).toFixed(1), totalR: +total.toFixed(2),
    avgR: +(total / n).toFixed(3), profitFactor: loss ? +(gross / loss).toFixed(2) : null,
    maxLosingStreak: maxStreak, maxDrawdownR: +dd.toFixed(2),
  };
}

const cfg = loadConfig();
const fees = await getTakerFees();
const out = { generated: new Date().toISOString(), note: "Fees included. Same-candle stop+target counted as a loss.", strategies: [] };
const md = [`# Backtest results`, ``, `Generated ${out.generated}. Data: ${cfg.backtestSource === "yahoo" ? "Yahoo Finance (BTC-USD, NQ, ES, CL, GC futures), which Vest's prices follow" : "Vest"}. Fees are included, and a candle that touches both the stop and the target counts as a loss.`, ``,
  `R = the amount risked on a trade. +1R means you made what you risked, and -1R means you lost it.`, ``];

// test every strategy, including ones switched off for alerts
for (const st of strategiesFrom({ ...cfg, strategies: (cfg.strategies || [{}]).map((x) => ({ ...x, enabled: true })) })) {
  const block = { strategy: st.strategyName, interval: st.interval, days: DAYS[st.interval], markets: {} };
  md.push(`## ${st.strategyName} (${st.interval})`, ``);
  md.push(`| Market | Target (R) | Trades | Win rate | Avg R | Total R | Profit factor | Worst losing streak | Max drawdown (R) |`, `|---|---|---|---|---|---|---|---|---|`);
  for (const sym of st.markets) {
    let candles;
    try { candles = await history(sym, st.interval); }
    catch (e) { md.push(`| ${sym} | error: ${e.message} | | | | | | | |`); continue; }
    block.markets[sym] = { candles: candles.length, from: candles[0] && new Date(candles[0].t).toISOString(), byTarget: {} };
    md.push(`| ${sym} | data: ${candles.length} candles from ${candles[0] ? new Date(candles[0].t).toISOString().slice(0, 10) : "-"} | | | | | | | |`);
    for (const rr of (st.type === "orb" || (st.type === "asia-range" && st.mode === "breakout") ? ["liq", 1, 2, 3, 5, 10] : st.type === "asia-range" ? ["liq", 1, 1.5, 2] : st.type === "po3" || st.type === "tjr" ? ["liq", ...RR_GRID] : st.type === "donchian" ? [1, 2, 3, 4] : RR_GRID)) {
      const s = stats(simulate(candles, st, rr, fees[sym] || 0));
      block.markets[sym].byTarget[rr] = s;
      md.push(`| ${sym} | ${rr} | ${s.trades} | ${s.winRate ?? "-"}% | ${s.avgR ?? "-"} | ${s.totalR ?? "-"} | ${s.profitFactor ?? "-"} | ${s.maxLosingStreak ?? "-"} | ${s.maxDrawdownR ?? "-"} |`);
    }
  }
  md.push(``);
  out.strategies.push(block);
}

mkdirSync("results", { recursive: true });
writeFileSync("results/backtest.json", JSON.stringify(out, null, 2));
writeFileSync("results/backtest.md", md.join("\n") + "\n");
console.log(md.join("\n"));
