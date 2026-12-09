// Shared Vest data + setup-finding logic used by the MCP server and the alert watcher.
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

export const BASES = [
  process.env.VEST_API_BASE || "https://api-gateway.hz.vestmarkets.com/v3",
  "https://server-prod.hz.vestmarkets.com/v2",
];

export const ALIASES = {
  bitcoin: "BTC-PERP", btc: "BTC-PERP",
  ethereum: "ETH-PERP", eth: "ETH-PERP",
  solana: "SOL-PERP", sol: "SOL-PERP",
  nasdaq: "NDX-USD-PERP", ndx: "NDX-USD-PERP", nasdaq100: "NDX-USD-PERP",
  sp500: "SPX-USD-PERP", "s&p": "SPX-USD-PERP", "s&p500": "SPX-USD-PERP", spx: "SPX-USD-PERP",
  dow: "YM-USD-PERP", russell: "RTY-USD-PERP",
  oil: "CL-PERP", wti: "CL-PERP", crude: "CL-PERP", brent: "BZ-PERP",
  gold: "GC-PERP", silver: "SI-PERP", copper: "HG-PERP", platinum: "PL-PERP",
  natgas: "NG-PERP", gas: "NG-PERP",
  eurusd: "EUR-USD-PERP", gbpusd: "GBP-USD-PERP", audusd: "AUD-USD-PERP",
  usdjpy: "JPY-USD-PERP", jpy: "JPY-USD-PERP",
};

export const NICE_NAMES = {
  "BTC-PERP": "Bitcoin", "NDX-USD-PERP": "Nasdaq 100", "SPX-USD-PERP": "S&P 500",
  "CL-PERP": "Oil (WTI)", "GC-PERP": "Gold",
};

export function resolveSymbol(input) {
  if (!input) return input;
  const key = input.trim().toLowerCase().replace(/\s+/g, "");
  if (ALIASES[key]) return ALIASES[key];
  const up = input.trim().toUpperCase();
  if (up.endsWith("-PERP")) return up;
  return `${up}-USD-PERP`;
}

export const DEFAULT_CONFIG = {
  accountSize: 1000,          // USD in the account you trade
  riskPercent: 1,             // % of account risked per trade
  highVolRiskPercent: 0.5,    // % risked when the market is unusually volatile
  markets: ["BTC-PERP", "NDX-USD-PERP", "CL-PERP", "GC-PERP", "SPX-USD-PERP"],
  interval: "1h",             // candle size used to find setups
  fastEma: 20,
  slowEma: 50,
  atrPeriod: 14,
  stopAtr: 1.5,               // stop loss distance = 1.5 x ATR
  rewardRisk: 2,              // take profit = 2 x the risk
  freshBars: 3,               // only alert if the crossover happened in the last 3 closed candles
  maxLeverage: 10,            // never suggest more than this
  checkEveryMinutes: 15,
};

export function loadConfig() {
  const p = join(HERE, "config.json");
  if (!existsSync(p)) return { ...DEFAULT_CONFIG };
  try { return { ...DEFAULT_CONFIG, ...JSON.parse(readFileSync(p, "utf8")) }; }
  catch (e) { throw new Error(`config.json is not valid JSON: ${e.message}`); }
}

export async function getJson(path, params = {}, bases = BASES) {
  const qs = new URLSearchParams(
    Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== "")
  ).toString();
  let lastErr;
  for (const base of bases) {
    const url = `${base}${path}${qs ? `?${qs}` : ""}`;
    try {
      const res = await fetch(url, { headers: { accept: "application/json" } });
      if (!res.ok) { lastErr = new Error(`${res.status} ${res.statusText} from ${url}`); continue; }
      return { data: await res.json(), source: base };
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error("Request failed");
}

const INTERVAL_MS = { "1m": 6e4, "5m": 3e5, "15m": 9e5, "30m": 18e5, "1h": 36e5, "4h": 144e5, "1d": 864e5 };

// Returns closed candles oldest -> newest: {t, o, h, l, c}
export async function getCandles(symbol, interval = "1h", limit = 200) {
  const step = INTERVAL_MS[interval] || 36e5;
  const startTime = Date.now() - step * (limit + 2);
  const { data, source } = await getJson("/klines", { symbol, interval, limit, startTime });
  const rows = Array.isArray(data) ? data : (data.klines || data.candles || data.data || []);
  const candles = rows.map((r) => Array.isArray(r)
    ? { t: Number(r[0]), o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] || 0, closeT: Number(r[6] ?? r[0] + step) }
    : { t: Number(r.openTime ?? r.t), o: +r.open, h: +r.high, l: +r.low, c: +r.close, v: +(r.volume ?? 0) || 0, closeT: Number(r.closeTime ?? (Number(r.openTime ?? r.t) + step)) })
    .filter((k) => Number.isFinite(k.c))
    .sort((a, b) => a.t - b.t);
  // drop the still-forming candle
  const now = Date.now();
  const closed = candles.filter((k) => k.closeT <= now);
  return { candles: closed, source };
}

export async function getMarkPrices(symbols) {
  const { data } = await getJson("/ticker/latest", { symbols: symbols.join(",") });
  const out = {};
  for (const t of data.tickers || []) out[t.symbol] = { price: Number(t.markPrice), status: t.status };
  return out;
}

export function ema(values, period) {
  const k = 2 / (period + 1);
  const out = [];
  let prev;
  values.forEach((v, i) => {
    if (i < period - 1) { out.push(NaN); return; }
    if (i === period - 1) { prev = values.slice(0, period).reduce((a, b) => a + b, 0) / period; out.push(prev); return; }
    prev = v * k + prev * (1 - k);
    out.push(prev);
  });
  return out;
}

export function atr(candles, period) {
  const tr = candles.map((k, i) => i === 0 ? k.h - k.l
    : Math.max(k.h - k.l, Math.abs(k.h - candles[i - 1].c), Math.abs(k.l - candles[i - 1].c)));
  const out = [];
  let prev;
  tr.forEach((v, i) => {
    if (i < period - 1) { out.push(NaN); return; }
    if (i === period - 1) { prev = tr.slice(0, period).reduce((a, b) => a + b, 0) / period; out.push(prev); return; }
    prev = (prev * (period - 1) + v) / period; // Wilder
    out.push(prev);
  });
  return out;
}

const round = (x, dp) => Number(x.toFixed(dp));
const dpFor = (price) => price >= 1000 ? 1 : price >= 10 ? 2 : price >= 1 ? 4 : 6;

// Position size for a given entry/stop under a risk budget.
export function positionSize({ accountSize, riskPercent, entry, stop, maxLeverage = 10 }) {
  const riskDollars = accountSize * riskPercent / 100;
  const perUnit = Math.abs(entry - stop);
  if (!(perUnit > 0)) throw new Error("Entry and stop must be different prices");
  let units = riskDollars / perUnit;
  let notional = units * entry;
  let capped = false;
  if (notional > accountSize * maxLeverage) {
    notional = accountSize * maxLeverage;
    units = notional / entry;
    capped = true;
  }
  return {
    riskDollars: round(units * perUnit, 2),
    units: units >= 1 ? round(units, 4) : Number(units.toPrecision(4)),
    notionalUSD: round(notional, 2),
    leverage: round(notional / accountSize, 2),
    cappedByMaxLeverage: capped,
  };
}

// Looks at closed candles and returns a setup or null.
// Session VWAP, resetting at 00:00 UTC each day. If Vest sends no volume,
// every candle is weighted equally (an approximation, flagged in the alert).
export function vwap(candles) {
  const hasVol = candles.some((k) => k.v > 0);
  const out = []; let day = null, pv = 0, vol = 0;
  for (const k of candles) {
    const d = Math.floor(k.t / 864e5);
    if (d !== day) { day = d; pv = 0; vol = 0; }
    const w = hasVol ? k.v : 1;
    pv += ((k.h + k.l + k.c) / 3) * w; vol += w;
    out.push(vol > 0 ? pv / vol : k.c);
  }
  out.approx = !hasVol;
  return out;
}

// EMA 9 + VWAP: trade with the VWAP side, entering when price crosses back over the 9 EMA.
function emaVwapSignal(candles, cfg) {
  const closes = candles.map((k) => k.c);
  const e = ema(closes, cfg.fastEma || 9);
  const vw = vwap(candles);
  const n = candles.length - 1;
  for (let i = n; i > n - cfg.freshBars; i--) {
    const crossUp = closes[i] > e[i] && closes[i - 1] <= e[i - 1];
    const crossDn = closes[i] < e[i] && closes[i - 1] >= e[i - 1];
    if (crossUp && closes[i] > vw[i] && e[i] > vw[i]) return { dir: "LONG", bar: i, vwapApprox: vw.approx };
    if (crossDn && closes[i] < vw[i] && e[i] < vw[i]) return { dir: "SHORT", bar: i, vwapApprox: vw.approx };
  }
  const side = closes[n] > vw[n] ? "above" : "below";
  return { dir: null, reason: `no 9 EMA cross on the VWAP side (price ${side} VWAP)` };
}

// ---------- SLC: Structure, Level, Confirmation (CY Forex, Part 1) ----------
// Swing highs/lows: a bar whose high (low) is the highest (lowest) of `k` bars each side.
export function swings(candles, k = 2) {
  const highs = [], lows = [];
  for (let i = k; i < candles.length - k; i++) {
    let hi = true, lo = true;
    for (let j = i - k; j <= i + k; j++) {
      if (j === i) continue;
      if (candles[j].h >= candles[i].h) hi = false;
      if (candles[j].l <= candles[i].l) lo = false;
    }
    if (hi) highs.push({ i, p: candles[i].h });
    if (lo) lows.push({ i, p: candles[i].l });
  }
  return { highs, lows };
}

// S: higher-timeframe structure. Up = higher high + higher low; down = lower high + lower low.
export function structure(htf) {
  const { highs, lows } = swings(htf, 2);
  if (highs.length < 2 || lows.length < 2) return "none";
  const [h1, h2] = highs.slice(-2), [l1, l2] = lows.slice(-2);
  if (h2.p > h1.p && l2.p > l1.p) return "up";
  if (h2.p < h1.p && l2.p < l1.p) return "down";
  return "range";
}

// L: supply/demand zones. A demand zone is the last down/small candle before a strong
// up move (>= impulseAtr x ATR over 3 candles that closes above that candle's high).
// Supply is the mirror. Zones die once price closes through their far edge.
export function zones(candles, a, cfg) {
  const out = [];
  const look = cfg.zoneLookback || 150, imp = cfg.impulseAtr || 2;
  const start = Math.max(1, candles.length - look);
  for (let i = start; i < candles.length - 3; i++) {
    const b = candles[i], at = a[i];
    if (!Number.isFinite(at)) continue;
    const next = candles.slice(i + 1, i + 4);
    const upMove = Math.max(...next.map((k) => k.h)) - b.h;
    const dnMove = b.l - Math.min(...next.map((k) => k.l));
    if (upMove >= imp * at && next.some((k) => k.c > b.h)) out.push({ type: "demand", lo: b.l, hi: Math.max(b.o, b.c), i });
    if (dnMove >= imp * at && next.some((k) => k.c < b.l)) out.push({ type: "supply", lo: Math.min(b.o, b.c), hi: b.h, i });
  }
  return out;
}

// C: confirmation (Part 1 doesn't define it, so this is a standard choice):
// price taps the zone and the candle closes back out of it as a rejection
// (closes beyond the previous candle's high for longs / low for shorts).
function slcSignal(candles, cfg) {
  const htf = cfg._htf || [];
  const trend = structure(htf);
  if (trend !== "up" && trend !== "down") return { dir: null, reason: `4h structure is ${trend} — no trades` };
  const a = atr(candles, cfg.atrPeriod || 14);
  const n = candles.length - 1;
  const all = zones(candles, a, cfg).filter((z) => z.type === (trend === "up" ? "demand" : "supply"));
  for (let i = n; i > n - cfg.freshBars; i--) {
    const k = candles[i], prev = candles[i - 1];
    for (const z of all) {
      if (z.i + 3 >= i) continue; // zone must exist before this candle
      // zone must not have been broken or already retested
      const between = candles.slice(z.i + 4, i);
      if (trend === "up") {
        if (between.some((c) => c.c < z.lo || c.l <= z.hi)) continue;
        if (k.l <= z.hi && k.l >= z.lo - 0.25 * a[i] && k.c > z.hi && k.c > prev.h)
          return { dir: "LONG", bar: i, stop: z.lo - 0.25 * a[i], zone: z, trend };
      } else {
        if (between.some((c) => c.c > z.hi || c.h >= z.lo)) continue;
        if (k.h >= z.lo && k.h <= z.hi + 0.25 * a[i] && k.c < z.lo && k.c < prev.l)
          return { dir: "SHORT", bar: i, stop: z.hi + 0.25 * a[i], zone: z, trend };
      }
    }
  }
  return { dir: null, reason: `4h trend ${trend}, waiting for price to reject a fresh ${trend === "up" ? "demand" : "supply"} zone` };
}

// ---------- PO3 + IFVG (huss.trades) ----------
// Each hour: price ranges after the open (accumulation), runs one side to make the
// hourly wick (manipulation), then closes back through a fair value gap made during
// that run (inverse FVG). Enter on that close, stop past the wick, target the
// previous hour's opposite extreme (draw on liquidity).
function po3Signal(candles, cfg) {
  const H = 36e5, acc = (cfg.accumulationMinutes || 15) * 6e4;
  const n = candles.length - 1;
  const hourStart = Math.floor(candles[n].t / H) * H;
  const inHour = [];
  for (let i = 0; i <= n; i++) if (candles[i].t >= hourStart) inHour.push(i);
  const prevHour = candles.filter((k) => k.t >= hourStart - H && k.t < hourStart);
  if (!inHour.length || prevHour.length < 30) return { dir: null, reason: "waiting for a full previous hour" };
  const accIdx = inHour.filter((i) => candles[i].t < hourStart + acc);
  if (accIdx.length < 5 || candles[n].t < hourStart + acc) return { dir: null, reason: "still in the accumulation window" };
  const open = candles[inHour[0]].o;
  const aHi = Math.max(...accIdx.map((i) => candles[i].h)), aLo = Math.min(...accIdx.map((i) => candles[i].l));
  const prevHi = Math.max(...prevHour.map((k) => k.h)), prevLo = Math.min(...prevHour.map((k) => k.l));
  const after = inHour.filter((i) => candles[i].t >= hourStart + acc);
  const buf = cfg.stopBuffer || 0.0002;

  for (let s = n; s > n - cfg.freshBars && s >= after[0]; s--) {
    const k = candles[s];
    // bullish: swept below accumulation low and the open, then closes up through a bearish FVG
    const lowIdx = after.filter((i) => i < s);
    if (lowIdx.length >= 3) {
      const manipLow = Math.min(...lowIdx.map((i) => candles[i].l));
      if (manipLow < aLo && manipLow < open) {
        for (let i = s - 1; i >= lowIdx[0] + 2; i--) {
          const a = candles[i - 2], c3 = candles[i];
          if (c3.h < a.l) { // bearish FVG between a.l (top) and c3.h (bottom)
            const top = a.l;
            const crossed = k.c > top && candles.slice(i + 1, s).every((x) => x.c <= top);
            if (crossed && prevHi > k.c) return { dir: "LONG", bar: s, stop: manipLow * (1 - buf), target: prevHi };
            break; // only the most recent FVG counts
          }
        }
      }
      const manipHigh = Math.max(...lowIdx.map((i) => candles[i].h));
      if (manipHigh > aHi && manipHigh > open) {
        for (let i = s - 1; i >= lowIdx[0] + 2; i--) {
          const a = candles[i - 2], c3 = candles[i];
          if (c3.l > a.h) { // bullish FVG between a.h (bottom) and c3.l (top)
            const bottom = a.h;
            const crossed = k.c < bottom && candles.slice(i + 1, s).every((x) => x.c >= bottom);
            if (crossed && prevLo < k.c) return { dir: "SHORT", bar: s, stop: manipHigh * (1 + buf), target: prevLo };
            break;
          }
        }
      }
    }
  }
  return { dir: null, reason: "no manipulation + inverse FVG this hour yet" };
}

// ---------- Heikin Ashi + 100 EMA + doji (blissdgl_) ----------
export function heikinAshi(candles) {
  const out = [];
  candles.forEach((k, i) => {
    const c = (k.o + k.h + k.l + k.c) / 4;
    const o = i === 0 ? (k.o + k.c) / 2 : (out[i - 1].o + out[i - 1].c) / 2;
    out.push({ t: k.t, o, c, h: Math.max(k.h, o, c), l: Math.min(k.l, o, c) });
  });
  return out;
}

// 1) Trend: candles above the 100 EMA = buys only, below = sells only.
// 2) Clean pullback: at least 2 opposite-colour Heikin Ashi candles with no wick on the
//    pullback side (no top wick on red candles before a buy; no bottom wick on green before a sell).
// 3) Entry: a "high volume" doji closes — small body, wicks both sides, and a bigger range than
//    at least one of the two candles before it. Stop just past the doji; target 1:1.
function haDojiSignal(candles, cfg) {
  const ha = heikinAshi(candles);
  const e = ema(candles.map((k) => k.c), cfg.trendEma || 100);
  const n = candles.length - 1;
  const tol = (x) => Math.abs(x) * 1e-6;
  for (let i = n; i > n - cfg.freshBars; i--) {
    const d = ha[i], range = d.h - d.l, body = Math.abs(d.c - d.o);
    if (!(range > 0) || !Number.isFinite(e[i])) continue;
    const upper = d.h - Math.max(d.o, d.c), lower = Math.min(d.o, d.c) - d.l;
    const isDoji = body <= (cfg.dojiBody || 0.3) * range && upper > 0.15 * range && lower > 0.15 * range;
    const bigger = range > ha[i - 1].h - ha[i - 1].l || range > ha[i - 2].h - ha[i - 2].l;
    if (!isDoji || !bigger) continue;
    const trendUp = candles[i].c > e[i] && d.l > e[i] * 0 && ha[i - 1].c > e[i - 1];
    const trendDn = candles[i].c < e[i] && ha[i - 1].c < e[i - 1];
    // count clean pullback candles just before the doji
    let cleanRed = 0, cleanGreen = 0;
    for (let j = i - 1; j >= 0; j--) {
      const k = ha[j];
      if (k.c < k.o && k.h - k.o <= tol(k.o)) cleanRed++; else break;
    }
    for (let j = i - 1; j >= 0; j--) {
      const k = ha[j];
      if (k.c > k.o && k.o - k.l <= tol(k.o)) cleanGreen++; else break;
    }
    if (trendUp && cleanRed >= 2) return { dir: "LONG", bar: i, stop: d.l - range * 0.05, pullback: cleanRed };
    if (trendDn && cleanGreen >= 2) return { dir: "SHORT", bar: i, stop: d.h + range * 0.05, pullback: cleanGreen };
  }
  return { dir: null, reason: "no clean pullback + big doji on the right side of the 100 EMA" };
}

// ---------- Donchian breakout trend following ("Turtle" style) ----------
// Daily chart. Long when price closes above the highest high of the last `breakout`
// days (and above the long EMA); short on a close below the lowest low. Stop 2 x ATR.
function donchianSignal(candles, cfg) {
  const N = cfg.breakout || 20;
  const e = ema(candles.map((k) => k.c), cfg.trendEma || 100);
  const n = candles.length - 1;
  for (let i = n; i > n - cfg.freshBars; i--) {
    if (i <= N) break;
    const prior = candles.slice(i - N, i);
    const hi = Math.max(...prior.map((k) => k.h)), lo = Math.min(...prior.map((k) => k.l));
    const prevPrior = candles.slice(i - N - 1, i - 1);
    const prevHi = Math.max(...prevPrior.map((k) => k.h)), prevLo = Math.min(...prevPrior.map((k) => k.l));
    const k = candles[i], pk = candles[i - 1];
    if (k.c > hi && pk.c <= prevHi && k.c > e[i]) return { dir: "LONG", bar: i, level: hi };
    if (k.c < lo && pk.c >= prevLo && k.c < e[i]) return { dir: "SHORT", bar: i, level: lo };
  }
  return { dir: null, reason: `no new ${cfg.breakout || 20}-day breakout in the direction of the ${cfg.trendEma || 100}-day trend` };
}

// ---------- TJR model (liquidity sweep -> 5m break of structure / inverse FVG ->
// pullback into equilibrium or FVG -> entry; New York 9:30-10:30 only) ----------
const _etCache = new Map();
function etOffsetMs(t) {
  const hourKey = Math.floor(t / 36e5);
  if (_etCache.has(hourKey)) return _etCache.get(hourKey);
  const d = new Date(hourKey * 36e5);
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(d).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
  const off = asUtc - d.getTime();
  _etCache.set(hourKey, off);
  return off;
}
// New York clock: minutes since ET midnight, and trading day (which starts 18:00 ET the evening before)
export function nyClock(t) {
  const et = t + etOffsetMs(t);
  const mins = Math.floor((et % 864e5) / 6e4);
  const tradingDay = Math.floor((et + 6 * 36e5) / 864e5);
  return { mins, tradingDay };
}

// Core logic written for a SHORT; longs reuse it on a price-flipped copy of the candles.
function tjrShort(c, clk, cfg) {
  const n = c.length - 1, today = clk[n].tradingDay;
  const T = (h, m) => h * 60 + m;
  const inDay = (i, d) => clk[i].tradingDay === d;
  const asia = [], london = [], prev = [], pre = [], sess = [];
  for (let i = 0; i <= n; i++) {
    const { mins } = clk[i];
    if (inDay(i, today - 1)) prev.push(i);
    if (!inDay(i, today)) continue;
    if (mins >= T(18, 0) || mins < T(3, 0)) asia.push(i);
    else if (mins < T(8, 30)) london.push(i);
    if (mins >= T(8, 30) && mins <= T(11, 0)) sess.push(i); else if (mins < T(8, 30) || mins >= T(18, 0)) pre.push(i);
  }
  if (prev.length < 50 || !asia.length || !london.length || sess.length < 3) return { reason: "not enough session data yet" };
  const hi = (ix) => Math.max(...ix.map((i) => c[i].h)), lo = (ix) => Math.min(...ix.map((i) => c[i].l));
  // key highs that were still untouched going into New York
  const levels = [
    { name: "previous day high", p: hi(prev), after: [...asia, ...london] },
    { name: "Asia high", p: hi(asia), after: london },
    { name: "London high", p: hi(london), after: [] },
  ].filter((L) => !L.after.length || hi(L.after) <= L.p);
  const lowsAll = [
    { name: "previous day low", p: lo(prev) }, { name: "Asia low", p: lo(asia) }, { name: "London low", p: lo(london) },
  ];
  // sweep: the session's highest point so far pushed through an untouched key high
  let m = sess[0];
  for (const i of sess) if (c[i].h > c[m].h) m = i;
  const swept = levels.filter((L) => c[m].h > L.p);
  if (!swept.length) return { reason: "no liquidity sweep of a key high/low yet" };
  if (m >= n - 1) return { reason: "sweep still forming" };
  // confirmation: 5m close below the last swing low before the sweep (break of structure)
  // or close below a bullish fair value gap from the leg up (inverse FVG)
  let swingLow = null;
  for (let j = m - 1; j > sess[0]; j--) if (c[j].l < c[j - 1].l && c[j].l <= c[j + 1].l) { swingLow = c[j].l; break; }
  let gapBottom = null;
  for (let j = m; j >= sess[0] + 2; j--) if (c[j].l > c[j - 2].h) { gapBottom = c[j - 2].h; break; }
  let b = null, how = null;
  for (let j = m + 1; j <= n; j++) {
    if (swingLow !== null && c[j].c < swingLow) { b = j; how = "break of structure"; break; }
    if (gapBottom !== null && c[j].c < gapBottom) { b = j; how = "inverse fair value gap"; break; }
  }
  if (b === null) return { reason: `swept the ${swept[0].name}, waiting for a 5m break of structure or inverse FVG` };
  // invalidated if price went back above the sweep
  for (let j = m + 1; j <= n; j++) if (c[j].h > c[m].h) return { reason: "price went back above the sweep — idea invalid" };
  // continuation: pullback into equilibrium of the new leg or a bearish FVG, then a bearish close
  for (let s = n; s > n - cfg.freshBars && s > b; s--) {
    if (clk[s].mins < T(9, 30) || clk[s].mins > T(10, 30)) continue;
    const legLow = Math.min(...c.slice(m, s).map((k) => k.l));
    const eq = (c[m].h + legLow) / 2;
    let fvgLow = null;
    for (let j = s - 1; j >= m + 2; j--) if (c[j].h < c[j - 2].l) { fvgLow = c[j].h; break; }
    const k = c[s];
    const tapEq = k.h >= eq && k.c < eq;
    const tapGap = fvgLow !== null && k.h >= fvgLow && k.c < fvgLow;
    if (k.c < k.o && (tapEq || tapGap)) {
      const stop = c[m].h * (1 + (cfg.stopBuffer || 0.0002));
      const risk = stop - k.c;
      const targets = lowsAll.map((L) => L.p).concat([legLow]).filter((p) => k.c - p >= risk * (cfg.minRewardRisk || 1)).sort((a, z) => z - a);
      return { dir: "SHORT", bar: s, stop, target: targets.length ? targets[0] : null,
        detail: `swept the ${swept.map((x) => x.name).join(" + ")}, 5m ${how}, pulled back into ${tapGap ? "a fair value gap" : "equilibrium"}` };
    }
  }
  return { reason: `setup building (${how} after sweeping the ${swept[0].name}); waiting for the pullback entry` };
}

function tjrSignal(candles, cfg) {
  const n = candles.length - 1;
  const clk = candles.map((k) => nyClock(k.t));
  const now = clk[n].mins;
  if (now < 9 * 60 + 30 || now > 10 * 60 + 30) return { dir: null, reason: "outside the 9:30–10:30 New York window" };
  const short = tjrShort(candles, clk, cfg);
  if (short.dir) return short;
  const flipped = candles.map((k) => ({ ...k, o: -k.o, c: -k.c, h: -k.l, l: -k.h }));
  const long = tjrShort(flipped, clk, cfg);
  if (long.dir) return { ...long, dir: "LONG", stop: -long.stop, target: long.target === null ? null : -long.target,
    detail: long.detail.replace(/high/g, "LOWX").replace(/low/g, "high").replace(/LOWX/g, "low").replace("bearish", "bullish") };
  return { dir: null, reason: short.reason.length >= long.reason.length ? short.reason : long.reason };
}

// ---------- Opening Range Breakout (5-minute ORB) ----------
// The first 5-minute candle after the 9:30 New York open sets the direction:
// green -> long, red -> short (doji skipped). Enter at the open of the next candle,
// stop at the other end of that first candle, target `rewardRisk` R or exit at the close.
function orbSignal(candles, cfg) {
  const n = candles.length - 1;
  const clk = candles.map((k) => nyClock(k.t));
  const today = clk[n].tradingDay;
  const openM = cfg.openMinutes ?? 9 * 60 + 30;
  const first = clk.findIndex((x, i) => x.tradingDay === today && x.mins === openM);
  if (first < 0) return { dir: null, reason: `waiting for the ${cfg.sessionName || "New York"} open` };
  const s = first; // signal candle = the 9:30-9:35 candle
  if (n - s >= cfg.freshBars || n < s) return { dir: null, reason: "today's opening range trade has already been sent" };
  const k = candles[s], range = k.h - k.l;
  if (!(range > 0) || Math.abs(k.c - k.o) < 0.1 * range) return { dir: null, reason: "opening candle was a doji — no trade today" };
  return k.c > k.o ? { dir: "LONG", bar: s, stop: k.l } : { dir: "SHORT", bar: s, stop: k.h };
}

// ---------- Asian range + London open (breakout or fakeout) ----------
// Asian range = 7 pm - 3 am New York time. From the London open (3 am) to 8 am NY:
//  breakout: first 5m close outside the range -> trade that way, stop at the range middle
//  fakeout:  price pushes outside the range, then a 5m candle closes back inside -> trade the
//            reversal, stop past the push, target the other side of the range
function asiaRangeSignal(candles, cfg) {
  const n = candles.length - 1;
  const clk = candles.map((k) => nyClock(k.t));
  const today = clk[n].tradingDay;
  const asia = [], lon = [];
  for (let i = 0; i <= n; i++) {
    if (clk[i].tradingDay !== today) continue;
    const m = clk[i].mins;
    if (m >= 19 * 60 || m < 3 * 60) asia.push(i);
    else if (m < 8 * 60) lon.push(i);
  }
  if (asia.length < 60) return { dir: null, reason: "Asian range not complete yet" };
  if (!lon.length) return { dir: null, reason: "waiting for the London open" };
  const top = Math.max(...asia.map((i) => candles[i].h)), bot = Math.min(...asia.map((i) => candles[i].l));
  const mid = (top + bot) / 2;
  if (cfg.mode === "breakout") {
    const s = lon.find((i) => candles[i].c > top || candles[i].c < bot);
    if (s === undefined) return { dir: null, reason: "no close outside the Asian range yet" };
    if (n - s >= cfg.freshBars) return { dir: null, reason: "today's London breakout already sent" };
    return candles[s].c > top ? { dir: "LONG", bar: s, stop: mid, range: [bot, top] } : { dir: "SHORT", bar: s, stop: mid, range: [bot, top] };
  }
  // fakeout
  let pushedUp = null, pushedDn = null;
  for (const i of lon) {
    const k = candles[i];
    if (k.h > top) pushedUp = pushedUp === null ? k.h : Math.max(pushedUp, k.h);
    if (k.l < bot) pushedDn = pushedDn === null ? k.l : Math.min(pushedDn, k.l);
    if (pushedUp !== null && k.c < top && k.c > bot && k.c < k.o) {
      if (n - i >= cfg.freshBars) return { dir: null, reason: "today's London fakeout already sent" };
      return { dir: "SHORT", bar: i, stop: pushedUp * (1 + 0.0002), target: bot, range: [bot, top] };
    }
    if (pushedDn !== null && k.c > bot && k.c < top && k.c > k.o) {
      if (n - i >= cfg.freshBars) return { dir: null, reason: "today's London fakeout already sent" };
      return { dir: "LONG", bar: i, stop: pushedDn * (1 - 0.0002), target: top, range: [bot, top] };
    }
    if (k.c > top || k.c < bot) return { dir: null, reason: "London broke the Asian range for real — no fakeout" };
  }
  return { dir: null, reason: "no push outside the Asian range yet" };
}

export function findSetup(symbol, candles, cfg, livePrice) {
  const need = (cfg.type === "asia-range" ? 100 : cfg.type === "orb" ? 2 : cfg.type === "tjr" ? 300 : cfg.type === "ha-doji" || cfg.type === "donchian" ? (cfg.trendEma || 100) : cfg.type ? 30 : cfg.slowEma) + cfg.freshBars + 5;
  if (candles.length < need) return { symbol, setup: null, reason: `only ${candles.length} candles, need ${need}` };
  const closes = candles.map((k) => k.c);
  const fast = ema(closes, cfg.fastEma);
  const slow = ema(closes, cfg.slowEma);
  const a = atr(candles, cfg.atrPeriod);
  const n = candles.length - 1;

  let dir = null, crossBar = null, vwapApprox = false, fixedStop = null, slcInfo = null, fixedTarget = null;
  let tjrInfo = null;
  let asiaInfo = null;
  if (cfg.type === "asia-range") {
    const sig = asiaRangeSignal(candles, cfg);
    if (!sig.dir) return { symbol, setup: null, reason: sig.reason };
    dir = sig.dir; crossBar = sig.bar; fixedStop = sig.stop; asiaInfo = sig;
    if (sig.target !== undefined && cfg.targetMode !== "fixedR") fixedTarget = sig.target;
  } else if (cfg.type === "orb") {
    const sig = orbSignal(candles, cfg);
    if (!sig.dir) return { symbol, setup: null, reason: sig.reason };
    dir = sig.dir; crossBar = sig.bar; fixedStop = sig.stop;
  } else if (cfg.type === "tjr") {
    const sig = tjrSignal(candles, cfg);
    if (!sig.dir) return { symbol, setup: null, reason: sig.reason };
    dir = sig.dir; crossBar = sig.bar; fixedStop = sig.stop; tjrInfo = sig;
    if (sig.target !== null) fixedTarget = sig.target;
  } else if (cfg.type === "donchian") {
    const sig = donchianSignal(candles, cfg);
    if (!sig.dir) return { symbol, setup: null, reason: sig.reason };
    dir = sig.dir; crossBar = sig.bar;
  } else if (cfg.type === "ha-doji") {
    const sig = haDojiSignal(candles, cfg);
    if (!sig.dir) return { symbol, setup: null, reason: sig.reason };
    dir = sig.dir; crossBar = sig.bar; fixedStop = sig.stop;
  } else if (cfg.type === "po3") {
    const sig = po3Signal(candles, cfg);
    if (!sig.dir) return { symbol, setup: null, reason: sig.reason };
    dir = sig.dir; crossBar = sig.bar; fixedStop = sig.stop;
    if (cfg.targetMode !== "fixedR") fixedTarget = sig.target;
  } else if (cfg.type === "slc") {
    const sig = slcSignal(candles, cfg);
    if (!sig.dir) return { symbol, setup: null, reason: sig.reason };
    dir = sig.dir; crossBar = sig.bar; fixedStop = sig.stop; slcInfo = sig;
  } else if (cfg.type === "ema-vwap") {
    const sig = emaVwapSignal(candles, cfg);
    if (!sig.dir) return { symbol, setup: null, reason: sig.reason };
    dir = sig.dir; crossBar = sig.bar; vwapApprox = sig.vwapApprox;
  }
  // most recent crossover within freshBars
  for (let i = n; !cfg.type && i > n - cfg.freshBars; i--) {
    const above = fast[i] > slow[i], wasAbove = fast[i - 1] > slow[i - 1];
    if (above && !wasAbove) { dir = "LONG"; crossBar = i; break; }
    if (!above && wasAbove) { dir = "SHORT"; crossBar = i; break; }
  }
  const trend = fast[n] > slow[n] ? "up" : "down";
  const skipCrossChecks = !!cfg.type;
  if (!dir) return { symbol, setup: null, reason: `no fresh crossover (trend ${trend})` };
  // crossover must still hold on the last closed candle
  if (!skipCrossChecks && ((dir === "LONG" && fast[n] <= slow[n]) || (dir === "SHORT" && fast[n] >= slow[n])))
    return { symbol, setup: null, reason: "crossover reversed" };
  if (cfg.trendEma && !skipCrossChecks) {
    const tr = ema(closes, cfg.trendEma);
    if (dir === "LONG" && closes[n] <= tr[n]) return { symbol, setup: null, reason: `long cross but price is below the ${cfg.trendEma} EMA` };
    if (dir === "SHORT" && closes[n] >= tr[n]) return { symbol, setup: null, reason: `short cross but price is above the ${cfg.trendEma} EMA` };
  }

  // volatility check: current ATR vs its average of the last 50
  const recentAtr = a.slice(-50).filter(Number.isFinite);
  const avgAtr = recentAtr.reduce((x, y) => x + y, 0) / recentAtr.length;
  const highVol = a[n] > avgAtr * 1.5;
  const riskPercent = highVol ? cfg.highVolRiskPercent : cfg.riskPercent;

  const entry = Number.isFinite(livePrice) ? livePrice : closes[n];
  let stopDist = a[n] * cfg.stopAtr;
  if (fixedStop !== null) {
    stopDist = Math.abs(entry - fixedStop);
    if ((dir === "LONG" && entry <= fixedStop) || (dir === "SHORT" && entry >= fixedStop))
      return { symbol, setup: null, reason: "price already beyond the zone stop" };
  }
  const stop = dir === "LONG" ? entry - stopDist : entry + stopDist;
  let target = dir === "LONG" ? entry + stopDist * cfg.rewardRisk : entry - stopDist * cfg.rewardRisk;
  if (fixedTarget !== null) {
    const rr = Math.abs(fixedTarget - entry) / stopDist;
    if (rr < (cfg.minRewardRisk || 1)) return { symbol, setup: null, reason: `target only ${rr.toFixed(2)}R away — skipped` };
    target = fixedTarget;
  }
  const dp = dpFor(entry);
  const size = positionSize({ accountSize: cfg.accountSize, riskPercent, entry, stop, maxLeverage: cfg.maxLeverage });

  return {
    symbol,
    name: NICE_NAMES[symbol] || symbol,
    strategy: cfg.strategyName || "Trend",
    setup: {
      strategy: cfg.strategyName || "Trend",
      direction: dir,
      entry: round(entry, dp),
      stopLoss: round(stop, dp),
      takeProfit: round(target, dp),
      riskPercent,
      highVolatility: highVol,
      ...size,
      signalCandleTime: new Date(candles[crossBar].t).toISOString(),
      signalClosedAt: candles[crossBar].closeT,
      vwapApprox: vwapApprox || undefined,
      why: (cfg.type === "asia-range"
        ? (cfg.mode === "breakout"
          ? `London breakout: a 5m candle closed ${dir === "LONG" ? "above" : "below"} the Asian range (${round(asiaInfo.range[0], dp)}–${round(asiaInfo.range[1], dp)}). Stop at the middle of the range; target ${cfg.rewardRisk}R or close by the London close.`
          : `London fakeout: price pushed ${dir === "LONG" ? "below" : "above"} the Asian range then closed back inside. Stop past the push; target the other side of the range.`)
        : cfg.type === "orb"
        ? `Opening range breakout: the first 5-minute candle after the ${cfg.sessionName || "New York"} open closed ${dir === "LONG" ? "green" : "red"}. Stop at its ${dir === "LONG" ? "low" : "high"}; target ${cfg.rewardRisk}R or close the trade at ${cfg.closeLabel || "4 pm New York"}.`
        : cfg.type === "tjr"
        ? `TJR model: ${tjrInfo.detail}, entered on the rejection. Stop past the sweep; target ${fixedTarget !== null ? "the next session/day " + (dir === "LONG" ? "high" : "low") : cfg.rewardRisk + "R"}.`
        : cfg.type === "donchian"
        ? `Daily close ${dir === "LONG" ? "above the highest high" : "below the lowest low"} of the last ${cfg.breakout || 20} days, with the ${cfg.trendEma || 100}-day trend agreeing. Stop ${cfg.stopAtr}x ATR, target ${cfg.rewardRisk}R.`
        : cfg.type === "ha-doji"
        ? `Heikin Ashi ${cfg.interval}: price ${dir === "LONG" ? "above" : "below"} the 100 EMA, a clean pullback of 2+ candles, then a large doji closed. Stop just past the doji; target ${cfg.rewardRisk}:1.`
        : cfg.type === "po3"
        ? `PO3: price ranged after the hour opened, swept ${dir === "LONG" ? "below" : "above"} that range to make the hourly wick, then closed back through a fair value gap (inverse FVG) on the ${cfg.interval} chart. Stop past the wick; target ${fixedTarget !== null ? "the previous hour's " + (dir === "LONG" ? "high" : "low") : cfg.rewardRisk + "R"}.`
        : cfg.type === "slc"
        ? `4h structure is ${slcInfo.trend}; price tapped a fresh ${slcInfo.zone.type} zone (${round(slcInfo.zone.lo, dp)}–${round(slcInfo.zone.hi, dp)}) on the ${cfg.interval} chart and closed back out of it. Stop is just past the zone, target ${cfg.rewardRisk}R.`
        : skipCrossChecks
        ? `Price crossed ${dir === "LONG" ? "back above" : "back below"} the ${cfg.fastEma || 9} EMA while ${dir === "LONG" ? "above" : "below"} VWAP on the ${cfg.interval} chart` + (vwapApprox ? " (VWAP approximated: no volume data)" : "")
        : `${cfg.fastEma} EMA crossed ${dir === "LONG" ? "above" : "below"} the ${cfg.slowEma} EMA on the ${cfg.interval} chart` +
          (cfg.trendEma ? `, with price on the right side of the ${cfg.trendEma} EMA` : "")) +
        (["slc", "po3", "ha-doji", "donchian", "tjr", "orb", "asia-range"].includes(cfg.type) ? "" : `; stop is ${cfg.stopAtr}x ATR, target ${cfg.rewardRisk}R.`) +
        (highVol ? " Volatility is high, so risk is cut." : ""),
    },
  };
}

// Each strategy is the top-level config with its own overrides.
export function strategiesFrom(cfg) {
  const list = Array.isArray(cfg.strategies) && cfg.strategies.length ? cfg.strategies : [{}];
  return list.filter((st) => st.enabled !== false).map((st) => {
    const merged = { ...cfg, ...st };
    delete merged.strategies;
    return merged;
  });
}

export async function getTakerFees() {
  try {
    const { data } = await getJson("/exchangeInfo");
    const fees = {};
    for (const s of data.symbols || []) fees[s.symbol] = Number(s.takerFee) || 0;
    return fees;
  } catch { return {}; }
}

async function scanOne(st, markets, prices, fees) {
  const results = [];
  const step = INTERVAL_MS[st.interval] || 36e5;
  for (const sym of markets) {
    try {
      if (prices[sym] && prices[sym].status === "HALT") {
        results.push({ symbol: sym, strategy: st.strategyName, setup: null, reason: `market status ${prices[sym].status}` });
        continue;
      }
      const { candles, source } = await getCandles(sym, st.interval, st.candleCount || 200);
      const last = candles[candles.length - 1];
      if (!last || Date.now() - last.closeT > step * 3) {
        results.push({ symbol: sym, strategy: st.strategyName, setup: null, reason: `candle data is stale (latest ${last ? new Date(last.closeT).toISOString() : "none"} from ${source}) — skipped` });
        continue;
      }
      let stUse = st;
      if (st.type === "slc") {
        const { candles: htf } = await getCandles(sym, st.htfInterval || "4h", 120);
        stUse = { ...st, _htf: htf };
      }
      const r = findSetup(sym, candles, stUse, prices[sym]?.price);
      if (r.setup) {
        r.strategy = st.strategyName || "Trend";
        // too late to act on?
        if (st.maxSignalAgeMinutes && Date.now() - r.setup.signalClosedAt > st.maxSignalAgeMinutes * 6e4) {
          results.push({ symbol: sym, strategy: r.strategy, setup: null, reason: `signal is older than ${st.maxSignalAgeMinutes} min — skipped` });
          continue;
        }
        // fees vs risk
        const fee = fees[sym];
        if (Number.isFinite(fee)) {
          const roundTrip = 2 * r.setup.notionalUSD * fee;
          r.setup.roundTripFeeUSD = Number(roundTrip.toFixed(2));
          if (st.maxFeeShareOfRisk && roundTrip > r.setup.riskDollars * st.maxFeeShareOfRisk) {
            results.push({ symbol: sym, strategy: r.strategy, setup: null, reason: `fees ($${roundTrip.toFixed(2)}) would eat more than ${st.maxFeeShareOfRisk * 100}% of the $${r.setup.riskDollars} risk — skipped` });
            continue;
          }
        }
      }
      results.push(r);
    } catch (e) {
      results.push({ symbol: sym, strategy: st.strategyName, setup: null, error: e.message });
    }
  }
  return results;
}

export async function scanMarkets(cfg, markets) {
  const strategies = strategiesFrom(cfg);
  const allMarkets = [...new Set(strategies.flatMap((st) => markets || st.markets))];
  let prices = {};
  try { prices = await getMarkPrices(allMarkets); } catch { /* fall back to last close */ }
  const fees = await getTakerFees();
  const results = [];
  for (const st of strategies) results.push(...await scanOne(st, markets || st.markets, prices, fees));
  return results;
}

export function formatAlert(r) {
  const s = r.setup;
  return `[${s.strategy}] ${r.name}: ${s.direction} at ${s.entry}\nStop ${s.stopLoss} | Target ${s.takeProfit}\n` +
    `Size ${s.units} (≈$${s.notionalUSD}, ${s.leverage}x) | Risk $${s.riskDollars} (${s.riskPercent}%)` +
    (Number.isFinite(s.roundTripFeeUSD) ? ` | Fees ≈$${s.roundTripFeeUSD}` : "") +
    (s.highVolatility ? " | High volatility" : "") + (s.cappedByMaxLeverage ? " | Capped by max leverage" : "");
}
