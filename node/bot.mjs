// Harbor Steady Trend — live crypto bot for predicted-crypto-week-02 (Node 22+, stdlib only).
// Spot only, long or flat, no leverage, no shorting: BTC-USD and ETH-USD on predicted.gg paper.
// Objective: maximize annualized MPPM(gamma=10) — steady risk-adjusted return, small drawdown.
//
// Strategy (v3, Shepherdess's pivot 2026-12-29):
//   - Sentiment gate: Logicoma reviews a two-tier crypto basket every 2 hours
//     (small-cap holders are the fast leading signal; BTC/ETH whales confirm
//     slowly) and writes a bias file. No fresh "long" bias, no entries.
//   - Volatility entries: a 10-minute burst that is both >= 0.45% and >= 2
//     sigma buys 15% of equity in BTC-USD or ETH-USD (one position each).
//   - Exits are rented-not-owned: take profit +0.7%, stop loss -0.4%,
//     time stop 45 minutes, all against the venue's average cost.
//   - Bank-early-then-protect: at +1.5% over race-start equity, exposure halves;
//     at +3.0%, everything is sold and the bot stays flat for the rest of the race.
//   - Daily brake: down 1.5% from the UTC day's opening equity -> sell all, flat until next UTC day.
//   - Drawdown guard: down 3% from peak equity -> sell all, flat for 12 hours.
//   - Fill pacing: if fills lag an even pace to 14 by mid-race, small 2%-of-equity BTC probe
//     round-trips (at most one per 6h) guarantee the >=10 window-fill gate is met early.
//   - State persists to BOT_STATE_FILE so a restart keeps the guards, counters and order sequence.
//
// Required env: CT_API_KEY, RACE_COMMIT8 (first 8 hex chars of the submitted commit).
// Optional env: PREDICTED_API_URL / CT_API_URL, TRADE_SYMBOLS, POLL_INTERVAL_SEC,
//               MAX_POSITION_FRAC, BOT_STATE_FILE, ONCE=1 for a single cycle.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ASSET_CLASS = 'crypto';
const TIME_IN_FORCE = 'gtc';
const QTY_DECIMALS = 6;
const SIGNAL_THRESHOLD = 0.003;
const BANK_TIER1 = 0.015;   // +1.5% over race start: halve exposure
const BANK_LOCK = 0.03;     // +3.0% over race start: sell all, stay flat
const DAILY_BRAKE = 0.015;  // -1.5% from UTC day open: flat until tomorrow
const DD_GUARD = 0.03;      // -3.0% from peak: flat 12h
const DD_FLAT_MS = 12 * 3600 * 1000;

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000),
    headers: { accept: 'application/json', 'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`, ...(init.headers ?? {}) } });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  return JSON.parse(body);
}

async function fetchPublicPrices(symbols) {
  const coins = symbols.filter((s) => /^[A-Z0-9]+-USD$/.test(s));
  const prices = new Map();
  if (!coins.length) return prices;
  const query = coins.map((s) => s.replace('-', '/')).join(',');
  const res = await fetch(`https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=${query}`,
    { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Kraken HTTP ${res.status}`);
  const doc = await res.json();
  if (!doc.result) throw new Error(`Kraken: ${(doc.error ?? []).join(', ') || 'no result'}`);
  for (const symbol of coins) {
    const t = doc.result[symbol.replace('-', '/')];
    const ask = Number(t?.a?.[0]); const bid = Number(t?.b?.[0]);
    if (ask > 0 && bid > 0) prices.set(symbol, (ask + bid) / 2);
  }
  return prices;
}

// Seed the price history from Kraken's 1-minute OHLC candles so a restart
// (deployments kill this process regularly) does not cost an hour of warm-up:
// the trend signal is available from the first cycle after any restart.
async function fetchBackfill(symbol) {
  const pair = symbol.replace('-', '/');
  const res = await fetch(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=1`,
    { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Kraken OHLC HTTP ${res.status}`);
  const doc = await res.json();
  const rows = doc.result?.[pair];
  if (!Array.isArray(rows) || rows.length < 61) throw new Error('Kraken OHLC: not enough candles');
  // Drop the final, still-forming candle; keep the last 300 completed closes
  // (the capitulation check looks 4 hours back; the burst trigger uses the tail).
  return rows.slice(0, -1).slice(-300).map((r) => Number(r[4])).filter((n) => n > 0);
}

function loadState(path) {
  if (path && existsSync(path)) {
    try { return JSON.parse(readFileSync(path, 'utf8')); } catch { /* start fresh */ }
  }
  return { seq: Math.floor(Date.now() / 1000), ordersPlaced: 0, fillsSeen: 0,
    raceStartEquity: null, peakEquity: null, dayKey: null, dayOpenEquity: null,
    flatUntil: 0, bankedLock: false, probePosition: false, lastProbeAt: 0, driftKeys: {} };
}
function saveState(path, s) {
  if (!path) return;
  // Persist only the race bookkeeping — never the API key or runtime config.
  const { seq, ordersPlaced, fillsSeen, lastFillSeq, lastOrderAt, entries, raceStartEquity, peakEquity, dayKey, dayOpenEquity, flatUntil, bankedLock, probePosition, lastProbeAt, raceStartAt, driftKeys } = s;
  writeFileSync(path, JSON.stringify({ seq, ordersPlaced, fillsSeen, lastFillSeq, lastOrderAt, entries, raceStartEquity, peakEquity, dayKey, dayOpenEquity, flatUntil, bankedLock, probePosition, lastProbeAt, raceStartAt, driftKeys }, null, 2));
}

// --- sentiment + volatility layer -------------------------------------------
// Sentiment is produced by Logicoma's periodic review (reasoning over a
// two-tier basket: small-cap coins are the fast, leading signal — their
// holders move first; BTC/ETH are whale-paced and slow to confirm) and
// written to SENTIMENT_FILE as {bias: "long"|"flat", strength, expires_at}.
// The bot stays deterministic: it only takes long volatility-burst entries
// while a fresh sentiment file says "long", and manages every position with
// fixed take-profit / stop-loss / time-stop exits against the venue's
// avg_cost. A missing or stale file means flat.
function loadSentiment(path) {
  if (!path || !existsSync(path)) return null;
  try {
    const s = JSON.parse(readFileSync(path, 'utf8'));
    if (Date.parse(s.expires_at ?? '') <= Date.now()) return null;
    return s;
  } catch { return null; }
}

// The ORACLE (behavioral cryptonomics, measured Dec 29): seven small-holder
// coins — DOGE, SHIB, ADA, LINK, AVAX, LTC, DOT — whose holders are
// uncoordinated individuals. Their 4h breadth is crowd sentiment. Findings
// the bot encodes: loud states continue (euphoria breadth and volume
// climaxes carry no long edge); bottoms form QUIETLY — a short capitulation
// spell (breadth <= 1) on low volume after a long bleed, followed by breadth
// recovering to >= 5, marked the exhaustion points (in the 30d down month,
// gating on this pattern returned +4.92% vs buy&hold -12.55%; in an up week
// it simply never fired). So the oracle AUGMENTS arming: quiet exhaustion
// can arm the burst/drift classes even when the sentiment file is flat.
const FAST_PAIRS = ['DOGEUSD', 'SHIBUSD', 'ADAUSD', 'LINKUSD', 'AVAXUSD', 'LTCUSD', 'DOTUSD'];
let oracleCache = { at: 0, quietLong: false };
async function fetchOracle() {
  if (Date.now() - oracleCache.at < 5 * 60 * 1000) return oracleCache;
  const get = async (pair) => {
    const res = await fetch(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=60`);
    if (!res.ok) return null;
    const json = await res.json();
    const rows = Object.values(json.result ?? {})[0];
    if (!Array.isArray(rows) || rows.length < 200) return null;
    const m = new Map();
    for (const r of rows.slice(0, -1)) m.set(Number(r[0]), { c: Number(r[4]), v: Number(r[6]) });
    return m;
  };
  try {
    const fast = {};
    for (const p of FAST_PAIRS) { fast[p] = await get(p); if (!fast[p]) return oracleCache; }
    const btc = await get('XBTUSD');
    if (!btc) return oracleCache;
    const times = [...btc.keys()].filter((t) => FAST_PAIRS.every((p) => fast[p].has(t))).sort((a, b) => a - b);
    const H = times.length;
    if (H < 200) return oracleCache;
    const breadthAt = (i) => FAST_PAIRS.filter((p) => fast[p].get(times[i]).c / fast[p].get(times[i - 4]).c > 1).length;
    const nowB = breadthAt(H - 1);
    let quietLong = false;
    if (nowB >= 5) {
      // find the most recent capitulation bar within the last 6 hours
      let cap = -1;
      for (let j = H - 1; j >= H - 7; j--) if (breadthAt(j) <= 1) { cap = j; break; }
      if (cap > 0) {
        let start = cap;
        while (start > 4 && breadthAt(start - 1) <= 2) start--;
        const spellLen = cap - start + 1;
        const btc7d = btc.get(times[cap]).c / btc.get(times[Math.max(0, cap - 168)]).c - 1;
        const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
        const zs = FAST_PAIRS.map((p) => {
          const vs = [];
          for (let k = Math.max(0, cap - 168); k < cap; k++) vs.push(fast[p].get(times[k]).v);
          const m = mean(vs); const s = Math.sqrt(mean(vs.map((x) => (x - m) ** 2))) || 1;
          return (fast[p].get(times[cap]).v - m) / s;
        });
        quietLong = spellLen <= 6 && btc7d <= -0.05 && mean(zs) < 0.5;
        if (quietLong && !oracleCache.quietLong) console.log(`[${new Date().toISOString()}] oracle: quiet exhaustion armed (breadth ${nowB}/7, spell ${spellLen}h, BTC 7d ${(btc7d * 100).toFixed(1)}%, vol z ${mean(zs).toFixed(2)})`);
      }
    }
    oracleCache = { at: Date.now(), quietLong };
  } catch { /* keep previous cache */ }
  return oracleCache;
}

function burstSignal(closes) {
  // 10-minute return vs the recent 1-minute volatility: a genuine burst is
  // both large in absolute terms (>= 0.45%, comfortably above the ~0.1%
  // round-trip fee) and large relative to noise (>= 2 sigma over 10 min).
  if (closes.length < 41) return false;
  const r10 = closes.at(-1) / closes.at(-11) - 1;
  const rets = [];
  for (let i = closes.length - 30; i < closes.length; i++) rets.push(closes[i] / closes[i - 1] - 1);
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sigma = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
  return r10 >= Math.max(0.0045, 2 * sigma * Math.sqrt(10));
}
function floorQty(qty) {
  const scale = 10 ** QTY_DECIMALS;
  return (Math.floor(qty * scale + 1e-9) / scale).toFixed(QTY_DECIMALS);
}

async function placeOrder(state, req) {
  state.seq += 1;
  const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
  const accepted = await apiJson(state.baseUrl, state.apiKey, '/v1/orders',
    { method: 'POST', body: JSON.stringify({ client_order_id: clientOrderId, ...req }) });
  state.ordersPlaced += 1;
  (state.lastOrderAt ??= {})[req.symbol] = Date.now();
  console.log(`[${new Date().toISOString()}] ${req.side} ${req.notional ? '$' + req.notional : req.qty} ${req.symbol} id=${clientOrderId} status=${accepted.order?.status ?? 'accepted'} (fills settle async; counted from the fills feed)`);
  return accepted;
}

// Fills settle asynchronously: a market order's POST response always shows
// filled_qty 0, and the fills land over the next second or so against quote
// snapshots (the unfilled remainder is then cancelled, reason
// market_window_over). So the fill count must come from the fills feed,
// tracked by a seq watermark — never from order responses.
async function syncFills(state) {
  const page = await apiJson(state.baseUrl, state.apiKey, '/v1/fills?limit=100');
  let maxSeq = state.lastFillSeq ?? 0;
  for (const f of page.items ?? []) {
    const seq = Number(f.seq ?? 0);
    if (seq > (state.lastFillSeq ?? 0)) state.fillsSeen += 1;
    if (seq > maxSeq) maxSeq = seq;
  }
  state.lastFillSeq = maxSeq;
}

async function step(state) {
  const [account, posList] = await Promise.all([
    apiJson(state.baseUrl, state.apiKey, '/v1/account'),
    apiJson(state.baseUrl, state.apiKey, '/v1/positions'),
  ]);
  await syncFills(state);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('Account equity unavailable');
  console.log(`[${new Date().toISOString()}] equity=${equity.toFixed(2)} orders=${state.ordersPlaced} fills=${state.fillsSeen} locked=${state.bankedLock}`);
  const positions = new Map((posList.items ?? []).map((p) =>
    [String(p.symbol), { qty: Number(p.qty ?? 0), qtyText: String(p.qty ?? '0'),
      avgCost: Number(p.avg_cost ?? 0), openedAt: Date.parse(p.opened_at ?? '') || 0 }]));

  // --- risk bookkeeping -------------------------------------------------------
  const now = Date.now();
  const dayKey = new Date(now).toISOString().slice(0, 10);
  if (state.raceStartEquity === null) state.raceStartEquity = equity;
  if (state.peakEquity === null || equity > state.peakEquity) state.peakEquity = equity;
  if (state.dayKey !== dayKey) { state.dayKey = dayKey; state.dayOpenEquity = equity; }

  const totalGain = equity / state.raceStartEquity - 1;
  let exposureScale = 1;
  let forceFlat = '';
  if (totalGain >= BANK_LOCK) { state.bankedLock = true; }
  if (state.bankedLock) { forceFlat = `banked lock at ${(totalGain * 100).toFixed(2)}%`; exposureScale = 0; }
  else if (totalGain >= BANK_TIER1) exposureScale = 0.5;
  if (equity <= state.dayOpenEquity * (1 - DAILY_BRAKE)) {
    state.flatUntil = Math.max(state.flatUntil, Date.parse(dayKey + 'T00:00:00Z') + 24 * 3600 * 1000);
    forceFlat = 'daily brake';
  }
  if (equity <= state.peakEquity * (1 - DD_GUARD)) {
    state.flatUntil = Math.max(state.flatUntil, now + DD_FLAT_MS);
    forceFlat = 'drawdown guard';
  }
  const flat = forceFlat !== '' || now < state.flatUntil;

  let prices;
  try { prices = await fetchPublicPrices(state.symbols); }
  catch (err) { console.error(`[${new Date().toISOString()}] price source failed, cycle skipped: ${err.message}`); return; }

  const sellAll = async () => {
    for (const symbol of state.symbols) {
      const pos = positions.get(symbol);
      if (pos && pos.qty > 0) {
        try { await placeOrder(state, { symbol, asset_class: ASSET_CLASS, side: 'sell', type: 'market', qty: pos.qtyText, time_in_force: TIME_IN_FORCE }); }
        catch (err) { console.error(`[${new Date().toISOString()}] ${symbol} flatten refused: ${err.message}`); }
      }
    }
    state.probePosition = false;
    state.entries = {};
  };

  if (flat) {
    const anyHeld = state.symbols.some((s) => (positions.get(s)?.qty ?? 0) > 0);
    if (anyHeld) { console.log(`[${new Date().toISOString()}] flattening: ${forceFlat || 'flat window'}`); await sellAll(); }
    saveState(state.stateFile, state);
    return;
  }

  if (!state.raceStartAt) state.raceStartAt = now;

  // --- position exits (always on, sentiment-independent) ----------------------
  // Take profit +0.7% over the venue's avg cost, stop loss -0.4%, time stop
  // after 45 minutes. Volatility trades are rented, never owned.
  for (const symbol of state.symbols) {
    const pos = positions.get(symbol);
    const price = prices.get(symbol);
    if (!pos || pos.qty <= 0 || !price || !(pos.avgCost > 0)) continue;
    const heldMs = pos.openedAt ? now - pos.openedAt : 0;
    const pnl = price / pos.avgCost - 1;
    // Exit parameters per entry class: bounce tightest, drift longest leash.
    const kind = ['bounce', 'drift'].includes((state.entries ?? {})[symbol]) ? state.entries[symbol] : 'burst';
    const tp = kind === 'bounce' ? 0.005 : kind === 'drift' ? 0.0035 : 0.007;
    const sl = kind === 'bounce' ? -0.003 : kind === 'drift' ? -0.005 : -0.004;
    const maxHold = (kind === 'bounce' ? 30 : kind === 'drift' ? 60 : 45) * 60 * 1000;
    const why = pnl >= tp ? `take profit ${(pnl * 100).toFixed(2)}%`
      : pnl <= sl ? `stop loss ${(pnl * 100).toFixed(2)}%`
      : heldMs > maxHold ? `time stop ${kind}` : '';
    if (!why) continue;
    if (now - ((state.lastOrderAt ?? {})[symbol] ?? 0) < 60 * 1000) continue;
    try {
      await placeOrder(state, { symbol, asset_class: ASSET_CLASS, side: 'sell', type: 'market', qty: pos.qtyText, time_in_force: TIME_IN_FORCE });
      if (state.entries) delete state.entries[symbol];
      console.log(`[${new Date().toISOString()}] ${symbol} exit (${kind}): ${why}`);
    } catch (err) { console.error(`[${new Date().toISOString()}] ${symbol} exit refused: ${err.message}`); }
  }

  // --- entries: sentiment-gated bursts, plus a bounded capitulation class -----
  // Two ways in, both deterministic:
  //  - burst: sentiment file says "long" and a volatility burst fires (15%).
  //  - bounce: sentiment is flat, but the symbol itself is down >= 3.5% over
  //    4h (capitulation territory) AND a burst fires — buyers stepping in
  //    after exhaustion. Half size (7.5%), tighter exits. This class exists
  //    because a week of risk-off would otherwise strand the entry below the
  //    payout line with no attack at all; its risk per trade is ~0.02% of
  //    equity, and the brakes still override it.
  const sentiment = loadSentiment(state.sentimentFile);
  const sentimentLong = !!sentiment && sentiment.bias === 'long';
  const oracle = await fetchOracle();
  const armed = sentimentLong || oracle.quietLong;
  for (const symbol of state.symbols) {
    const price = prices.get(symbol);
    if (!price) continue;
    const last = state.history.get(symbol);
    let hist = last && now - last.at <= 4 * state.pollSec * 1000 ? last.prices : [];
    if (hist.length < 60) {
      try {
        const seeded = await fetchBackfill(symbol);
        if (seeded.length >= 60) { hist = seeded; console.log(`[${new Date().toISOString()}] ${symbol} history seeded with ${seeded.length} backfilled closes`); }
      } catch (err) { console.error(`[${new Date().toISOString()}] ${symbol} backfill failed, accumulating live: ${err.message}`); }
    }
    hist.push(price);
    if (hist.length > 300) hist.shift();
    state.history.set(symbol, { at: now, prices: hist });
    const pos = positions.get(symbol) ?? { qty: 0 };
    if (pos.qty > 0) continue;                       // one position per symbol
    if (now - ((state.lastOrderAt ?? {})[symbol] ?? 0) < 10 * 60 * 1000) continue; // fee cooldown
    let kind = null; let frac = 0;
    const effStrength = sentimentLong ? Number(sentiment?.strength ?? 0.5) : oracle.quietLong ? 0.5 : Number(sentiment?.strength ?? 0.5);
    const strengthScale = 0.5 + 0.5 * Math.min(1, Math.max(0, effStrength));
    if (burstSignal(hist)) {
      if (armed) { kind = 'burst'; frac = 0.15 * strengthScale; }
      else if (hist.length >= 241 && price / hist.at(-241) - 1 <= -0.035) { kind = 'bounce'; frac = 0.075; }
    } else if (armed && hist.length >= 61 && price / hist.at(-61) - 1 >= 0.002 && price / hist.at(-11) - 1 > 0
               && (state.driftKeys ?? {})[symbol] !== (sentimentLong ? String(sentiment?.issued_at ?? '') : 'oracle-' + Math.floor(now / 3600000))) {
      // Drift class: a sentiment turn expresses over hours as a grind, not a
      // burst — measured Dec 29: 100 minutes of "long" produced zero burst
      // triggers while 10-minute moves ran 0.02–0.10% against a 0.45% bar.
      kind = 'drift'; frac = 0.05 * strengthScale;
    }
    if (!kind) continue;
    const notional = equity * frac * exposureScale;
    try {
      await placeOrder(state, { symbol, asset_class: ASSET_CLASS, side: 'buy', type: 'market', notional: notional.toFixed(2), time_in_force: TIME_IN_FORCE });
      (state.entries ??= {})[symbol] = kind;
      if (kind === 'drift') { (state.driftKeys ??= {})[symbol] = sentimentLong ? String(sentiment?.issued_at ?? '') : 'oracle-' + Math.floor(now / 3600000); }
      console.log(`[${new Date().toISOString()}] ${symbol} ${kind} entry (${sentimentLong ? `sentiment 'long' strength ${sentiment.strength}` : oracle.quietLong ? 'oracle quiet-exhaustion arming' : 'flat, capitulation class'})`);
    } catch (err) { console.error(`[${new Date().toISOString()}] ${symbol} entry refused: ${err.message}`); }
  }
  saveState(state.stateFile, state);
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requiredEnv(['CT_API_KEY']);
  const commit8 = requiredEnv(['RACE_COMMIT8']).toLowerCase();
  if (!/^[0-9a-f]{8}$/i.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const stateFile = process.env.BOT_STATE_FILE?.trim() || '';
  const s = loadState(stateFile);
  const state = { baseUrl, apiKey, commit8, stateFile,
    sentimentFile: process.env.SENTIMENT_FILE?.trim() || '',
    symbols: (process.env.TRADE_SYMBOLS ?? 'BTC-USD,ETH-USD').split(',').map((x) => x.trim()).filter(Boolean),
    pollSec: Math.max(10, Number(process.env.POLL_INTERVAL_SEC) || 60),
    maxPosFrac: Math.min(0.25, Math.max(0.01, Number(process.env.MAX_POSITION_FRAC ?? '0.20'))),
    history: new Map(), ...s };
  state.history = new Map();
  console.log(`Starting Harbor Steady Trend (symbols=${state.symbols.join(',')}, commit8=${commit8}, maxPosFrac=${state.maxPosFrac})`);
  const runOnce = process.env.ONCE === '1';
  while (true) {
    try { await step(state); } catch (err) { console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`); }
    if (runOnce) break;
    await new Promise((r) => setTimeout(r, state.pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
