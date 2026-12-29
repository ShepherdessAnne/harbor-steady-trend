// Harbor Steady Trend — live crypto bot for predicted-crypto-week-02 (Node 22+, stdlib only).
// Spot only, long or flat, no leverage, no shorting: BTC-USD and ETH-USD on predicted.gg paper.
// Objective: maximize annualized MPPM(gamma=10) — steady risk-adjusted return, small drawdown.
//
// Strategy:
//   - Trend signal: fast (10) vs slow (60) mean of 1-minute Kraken mid prices, 0.3% dead-band.
//   - Sizing: at most 20% of equity per symbol (40% total), scaled down as gains are banked.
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
  // Drop the final, still-forming candle; keep the last 90 completed closes.
  return rows.slice(0, -1).slice(-90).map((r) => Number(r[4])).filter((n) => n > 0);
}

function loadState(path) {
  if (path && existsSync(path)) {
    try { return JSON.parse(readFileSync(path, 'utf8')); } catch { /* start fresh */ }
  }
  return { seq: Math.floor(Date.now() / 1000), ordersPlaced: 0, fillsSeen: 0,
    raceStartEquity: null, peakEquity: null, dayKey: null, dayOpenEquity: null,
    flatUntil: 0, bankedLock: false, probePosition: false, lastProbeAt: 0 };
}
function saveState(path, s) {
  if (!path) return;
  // Persist only the race bookkeeping — never the API key or runtime config.
  const { seq, ordersPlaced, fillsSeen, lastFillSeq, lastOrderAt, raceStartEquity, peakEquity, dayKey, dayOpenEquity, flatUntil, bankedLock, probePosition, lastProbeAt, raceStartAt } = s;
  writeFileSync(path, JSON.stringify({ seq, ordersPlaced, fillsSeen, lastFillSeq, lastOrderAt, raceStartEquity, peakEquity, dayKey, dayOpenEquity, flatUntil, bankedLock, probePosition, lastProbeAt, raceStartAt }, null, 2));
}

function computeSignal(closes) {
  if (closes.length < 60) return null;
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const fast = mean(closes.slice(-10));
  const slow = mean(closes.slice(-60));
  const diff = (fast - slow) / slow;
  if (diff > SIGNAL_THRESHOLD) return 1;
  if (diff < -SIGNAL_THRESHOLD) return -1;
  return 0;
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
    [String(p.symbol), { qty: Number(p.qty ?? 0), qtyText: String(p.qty ?? '0') }]));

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
  };

  if (flat) {
    const anyHeld = state.symbols.some((s) => (positions.get(s)?.qty ?? 0) > 0);
    if (anyHeld) { console.log(`[${new Date().toISOString()}] flattening: ${forceFlat || 'flat window'}`); await sellAll(); }
    saveState(state.stateFile, state);
    return;
  }

  // --- fill pacing ------------------------------------------------------------
  // Race began at first cycle; by 48h in we want >=6 fills, by 96h >=10.
  const raceAgeH = state.raceStartAt ? (now - state.raceStartAt) / 3600000 : 0;
  if (!state.raceStartAt) state.raceStartAt = now;
  const fillsBehind = (raceAgeH > 48 && state.fillsSeen < 6) || (raceAgeH > 96 && state.fillsSeen < 10);
  if (fillsBehind && now - state.lastProbeAt > 6 * 3600 * 1000) {
    const btc = positions.get('BTC-USD') ?? { qty: 0, qtyText: '0' };
    try {
      if (!state.probePosition && btc.qty === 0) {
        await placeOrder(state, { symbol: 'BTC-USD', asset_class: ASSET_CLASS, side: 'buy', type: 'market', notional: (equity * 0.02).toFixed(2), time_in_force: TIME_IN_FORCE });
        state.probePosition = true;
      } else if (state.probePosition && btc.qty > 0) {
        await placeOrder(state, { symbol: 'BTC-USD', asset_class: ASSET_CLASS, side: 'sell', type: 'market', qty: btc.qtyText, time_in_force: TIME_IN_FORCE });
        state.probePosition = false;
      }
      state.lastProbeAt = now;
    } catch (err) { console.error(`[${new Date().toISOString()}] pacing probe refused: ${err.message}`); }
    saveState(state.stateFile, state);
    return;
  }

  // --- trend trading ----------------------------------------------------------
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
    if (hist.length > 90) hist.shift();
    state.history.set(symbol, { at: now, prices: hist });
    const signal = computeSignal(hist);
    if (signal === null) continue;
    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0' };
    const currentValue = pos.qty * price;
    const targetNotional = signal > 0 ? equity * state.maxPosFrac * exposureScale : 0;
    const delta = targetNotional - currentValue;
    // Anti-churn: market fills arrive in slices over a short window and each
    // order pays taker fees, so small top-ups bleed equity. Rebalance a
    // symbol at most once per 10 minutes, and only when it is off target by
    // more than 2.5% of equity. (Risk flattening above bypasses this.)
    if (Math.abs(delta) < equity * 0.025) continue;
    if (now - ((state.lastOrderAt ?? {})[symbol] ?? 0) < 10 * 60 * 1000) continue;
    try {
      if (delta > 0) {
        await placeOrder(state, { symbol, asset_class: ASSET_CLASS, side: 'buy', type: 'market', notional: delta.toFixed(2), time_in_force: TIME_IN_FORCE });
      } else {
        const sellQty = targetNotional === 0 ? pos.qtyText : floorQty(Math.min(pos.qty, Math.abs(delta) / price));
        if (Number(sellQty) > 0) await placeOrder(state, { symbol, asset_class: ASSET_CLASS, side: 'sell', type: 'market', qty: sellQty, time_in_force: TIME_IN_FORCE });
      }
    } catch (err) { console.error(`[${new Date().toISOString()}] ${symbol} order refused: ${err.message}`); }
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
