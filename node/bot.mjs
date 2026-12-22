// Arca Gamma Desk — live crypto bot for predicted.gg
// (make.fun predicted-crypto-race-01, MPPM gamma=10, two 12h UTC splits).
//
// Gamma=10 punishes variance far more than it rewards return, and cash
// scores exactly par, so the desk banks a small clean profit and refuses
// to give it back:
//   * Relative-strength rotation over the 28-coin predicted.gg universe
//     (Kraken spot signals, long-only). Rank by vol-normalized momentum
//     (1h/4h/24h); hold at most 3 coins in a confirmed short uptrend
//     (price + fast EMA above slow EMA, 1h return positive). In a broad
//     downtrend the book is mostly cash.
//   * Exposure cap 15% of equity, inverse-vol weighted, halved when BTC
//     1h is deeply negative. Anti-churn (learned live in crypto-02 and
//     stocks-01, where 30% exposure rebalanced every 5 minutes burned
//     $198+ in venue fees and overexposed the book through async fills):
//     the tick runs every 30 minutes and the fee-aware minimum rebalance
//     delta has a hard $2,000 floor that also grows with equity and with
//     cumulative venue fees, so rotation churn can never burn the split.
//   * Order slicing: $600 slices, halving down to a $25 floor whenever
//     the venue answers volume_cap, 1.1s between orders (venue rate and
//     per-minute volume caps learned live in the sister race).
//   * Optimal stopping: +0.15% split profit locks to a 2% stub, a
//     give-back guard flattens if half the peak profit evaporates, and a
//     -0.35% drawdown stop flattens with a cooldown. The book is flattened
//     into the close whenever profit is banked.
//   * Every race order is tagged mf1.<commit8>.<n> from a persisted
//     monotonic counter; a tiny BTC heartbeat near the end guarantees
//     >=10 window fills if the tape stayed quiet.
//
// Env: CT_API_KEY (required live), PREDICTED_AGENT_HANDLE, COMMIT8,
// RACE_END_ISO, DRY_RUN=1, ONCE=1, STATE_PATH. Key from env only.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const API = 'https://api.predicted.gg';
const KEY = process.env.CT_API_KEY || '';
const HANDLE = process.env.PREDICTED_AGENT_HANDLE || 'arca-gamma-desk-ii';
const COMMIT8 = (process.env.COMMIT8 || 'dev00000').slice(0, 8);
const RACE_END = Date.parse(process.env.RACE_END_ISO || '2026-12-23T12:00:00Z');
const DRY = process.env.DRY_RUN === '1';
const ONCE = process.env.ONCE === '1';
const STATE_PATH = process.env.STATE_PATH || new URL('../bot-state.json', import.meta.url).pathname;
const TICK_MS = Number(process.env.TICK_MS || 1800000);

const EXPOSURE_CAP = 0.15; // anti-churn after crypto-02/stocks-01 fee burn
const PROFIT_LOCK = 0.0015;      // +0.15% split profit -> 2% stub
const DD_STOP = -0.0035;         // -0.35% -> flatten + cooldown
const SLICE_USD = 600, SLICE_FLOOR = 25, ORDER_DELAY_MS = 1100;
const MAX_PICKS = 3;
// Anti-churn rebalance floor: a position only trades when it is at least
// this far from target. The floor is the max of a hard dollar minimum, a
// share of equity, and a multiple of fees already paid — the more the
// venue has charged, the less often the desk may rotate.
const MIN_DELTA_FLOOR_USD = 2000;
const MIN_DELTA_EQUITY_FRAC = 0.02;
const MIN_DELTA_FEE_MULT = 10;

// predicted.gg symbol -> Kraken pair (stablecoins EURC/PAXG excluded).
const UNIVERSE = {
  'AAVE-USD': 'AAVEUSD', 'ADA-USD': 'ADAUSD', 'ALGO-USD': 'ALGOUSD',
  'AVAX-USD': 'AVAXUSD', 'BTC-USD': 'XBTUSD', 'DOGE-USD': 'DOGEUSD',
  'ENA-USD': 'ENAUSD', 'ETH-USD': 'ETHUSD', 'HYPE-USD': 'HYPEUSD',
  'INJ-USD': 'INJUSD', 'LINK-USD': 'LINKUSD', 'LTC-USD': 'LTCUSD',
  'NEAR-USD': 'NEARUSD', 'NIGHT-USD': 'NIGHTUSD', 'PEPE-USD': 'PEPEUSD',
  'QNT-USD': 'QNTUSD', 'SOL-USD': 'SOLUSD', 'SOFID-USD': 'SOFIDUSD',
  'STRK-USD': 'STRKUSD', 'SUI-USD': 'SUIUSD', 'TAO-USD': 'TAOUSD',
  'TRX-USD': 'TRXUSD', 'UNI-USD': 'UNIUSD', 'VVV-USD': 'VVVUSD',
  'XLM-USD': 'XLMUSD', 'XMR-USD': 'XMRUSD', 'XRP-USD': 'XRPUSD',
  'ZEC-USD': 'ZECUSD',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString(), ...a);

let state = { counter: 0, peakProfitPct: 0, cooldownUntil: 0, fillsSeen: 0, locked: false };
if (existsSync(STATE_PATH)) {
  try { state = { ...state, ...JSON.parse(readFileSync(STATE_PATH, 'utf8')) }; } catch { /* fresh */ }
}
function saveState() { if (!DRY) writeFileSync(STATE_PATH, JSON.stringify(state, null, 2)); }

async function api(path, opts = {}) {
  const res = await fetch(API + path, {
    ...opts,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, ...(opts.headers || {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} ${path}: ${JSON.stringify(body).slice(0, 240)}`);
    err.body = body; err.status = res.status;
    throw err;
  }
  return body;
}

function ema(values, period) {
  const k = 2 / (period + 1);
  let e = values[0];
  for (const v of values.slice(1)) e = v * k + e * (1 - k);
  return e;
}

async function signals() {
  const out = [];
  for (const [symbol, pair] of Object.entries(UNIVERSE)) {
    try {
      const res = await fetch(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=60`);
      const body = await res.json();
      const rows = body?.result?.[Object.keys(body.result).find((k) => k !== 'last')];
      if (!rows || rows.length < 30) continue;
      const closes = rows.map((r) => Number(r[4]));
      const price = closes[closes.length - 1];
      const ret = (h) => price / closes[closes.length - 1 - h] - 1;
      const rets1h = closes.slice(-25).map((c, i, a) => (i ? Math.log(c / a[i - 1]) : 0)).slice(1);
      const vol = Math.sqrt(rets1h.reduce((s, r) => s + r * r, 0) / rets1h.length) || 0.01;
      const r1 = ret(1), r4 = ret(4), r24 = ret(24);
      const score = (0.5 * r1 + 0.3 * r4 + 0.2 * r24) / vol;
      const uptrend = price > ema(closes.slice(-48), 24) && ema(closes.slice(-24), 6) > ema(closes.slice(-48), 24) && r1 > 0;
      out.push({ symbol, price, r1, r4, r24, vol, score, uptrend });
    } catch { /* pair unavailable on Kraken: skip this tick */ }
    await sleep(120);
  }
  return out.sort((a, b) => b.score - a.score);
}

async function placeSliced(symbol, side, notionalUsd) {
  // Slice into $600 chunks; on volume_cap halve the slice down to $25.
  let remaining = notionalUsd, slice = SLICE_USD, placed = 0;
  while (remaining >= SLICE_FLOOR * 0.9) {
    const chunk = Math.min(slice, remaining);
    state.counter += 1; saveState();
    const clientOrderId = `mf1.${COMMIT8}.${state.counter}`;
    if (DRY) {
      log(`DRY order ${side} ${symbol} $${chunk.toFixed(2)} tag=${clientOrderId}`);
      placed += chunk; remaining -= chunk;
      continue;
    }
    try {
      const body = await api('/v1/orders', {
        method: 'POST',
        body: JSON.stringify({
          client_order_id: clientOrderId, symbol, asset_class: 'crypto',
          side, type: 'market', notional: chunk.toFixed(2), time_in_force: 'gtc',
        }),
      });
      log(`order ${side} ${symbol} $${chunk.toFixed(2)} tag=${clientOrderId} status=${body.order?.status}`);
      placed += chunk; remaining -= chunk;
    } catch (e) {
      const code = JSON.stringify(e.body || {});
      if ((e.status === 422 || e.status === 429) && /volume|cap|rate/i.test(code) && slice > SLICE_FLOOR) {
        slice = Math.max(SLICE_FLOOR, slice / 2);
        log(`slice halved to $${slice} for ${symbol} (${e.message.slice(0, 120)})`);
      } else if (e.status === 429) {
        log(`rate limited, backing off (${e.message.slice(0, 120)})`);
      } else {
        log(`order failed ${side} ${symbol}: ${e.message.slice(0, 200)}`);
        break;
      }
    }
    await sleep(ORDER_DELAY_MS);
  }
  return placed;
}

async function tick() {
  const now = Date.now();
  const minsLeft = (RACE_END - now) / 60000;
  const acct = await api('/v1/account');
  const equity = Number(acct.equity), start = Number(acct.starting_cash || 100000);
  const fees = Number(acct.fees_total || 0);
  const profitPct = equity / start - 1;
  state.peakProfitPct = Math.max(state.peakProfitPct, profitPct);

  const posBody = await api(`/v1/agents/${HANDLE}/positions`);
  const positions = (posBody.items || []).filter((p) => p.asset_class === 'crypto' && Number(p.qty) !== 0);
  const held = new Map(positions.map((p) => [p.symbol, Number(p.market_value || 0)]));
  const exposure = [...held.values()].reduce((s, v) => s + Math.abs(v), 0);

  const ranked = await signals();
  const btc = ranked.find((r) => r.symbol === 'BTC-USD');
  let cap = EXPOSURE_CAP;
  if (btc && btc.r1 < -0.01) cap /= 2;
  if (profitPct >= PROFIT_LOCK) { cap = 0.02; state.locked = true; }
  const minDelta = Math.max(MIN_DELTA_FLOOR_USD, MIN_DELTA_EQUITY_FRAC * equity, MIN_DELTA_FEE_MULT * fees);

  log(`equity=$${equity.toFixed(2)} profit=${(profitPct * 100).toFixed(3)}% fees=$${fees.toFixed(2)} ` +
      `exposure=$${exposure.toFixed(0)} cap=${(cap * 100).toFixed(0)}% minDelta=$${minDelta.toFixed(0)} ` +
      `minsLeft=${minsLeft.toFixed(0)} locked=${state.locked}`);
  log('top:', ranked.slice(0, 6).map((r) =>
    `${r.symbol} score=${r.score.toFixed(2)} r1=${(r.r1 * 100).toFixed(2)}% up=${r.uptrend}`).join(' | '));

  // Hard exits first: drawdown stop, give-back guard, flatten into close.
  const giveBack = state.peakProfitPct > 0.001 && profitPct < state.peakProfitPct / 2;
  const flatten = profitPct <= DD_STOP || giveBack || (minsLeft < 20 && profitPct > 0) || minsLeft < 3;
  if (flatten && positions.length) {
    log(`FLATTEN profit=${(profitPct * 100).toFixed(3)}% peak=${(state.peakProfitPct * 100).toFixed(3)}% minsLeft=${minsLeft.toFixed(0)}`);
    for (const p of positions) {
      const side = Number(p.qty) > 0 ? 'sell' : 'buy';
      await placeSliced(p.symbol, side, Math.abs(Number(p.market_value || 0)));
    }
    if (profitPct <= DD_STOP) state.cooldownUntil = now + 3600000;
    saveState();
    return;
  }
  if (now < state.cooldownUntil) { log('cooldown after DD stop, holding cash'); return; }
  if (minsLeft < 20) { log('inside final 20m, no new entries'); return; }

  // Fill heartbeat: guarantee >=10 tagged race orders/fills before close.
  if (minsLeft < 90 && state.counter < 12) {
    log(`heartbeat: counter=${state.counter}, tiny BTC round trip`);
    await placeSliced('BTC-USD', 'buy', 50);
    await placeSliced('BTC-USD', 'sell', 50);
  }

  const picks = ranked.filter((r) => r.uptrend && r.score > 0).slice(0, MAX_PICKS);
  const invVolSum = picks.reduce((s, r) => s + 1 / r.vol, 0) || 1;
  // Per-coin cap 12% of equity: one name must never carry the whole split.
  const targets = new Map(picks.map((r) => [r.symbol,
    Math.min(0.12 * equity, (cap * equity * (1 / r.vol)) / invVolSum)]));
  log('picks:', picks.map((r) => `${r.symbol}->$${targets.get(r.symbol).toFixed(0)}`).join(' ') || '(cash)');

  // Sell what is no longer picked / overweight, then buy underweight picks.
  for (const [symbol, value] of held) {
    const target = targets.get(symbol) || 0;
    if (value - target > minDelta) await placeSliced(symbol, 'sell', value - target);
  }
  // Exposure guard: fills land asynchronously, so held value can sit above
  // the cap even after sell orders are accepted (crypto-02 held ~61% of
  // equity against a 30% cap this way). While actual exposure exceeds the
  // cap, this tick is sell-only — never add buys on top of an overfull book.
  if (exposure > cap * equity) {
    log(`exposure guard: held $${exposure.toFixed(0)} > cap $${(cap * equity).toFixed(0)}, sell-only tick`);
  } else {
    for (const [symbol, target] of targets) {
      const value = held.get(symbol) || 0;
      if (target - value > minDelta) await placeSliced(symbol, 'buy', target - value);
    }
  }
  saveState();
}

async function main() {
  if (!KEY && !DRY) throw new Error('CT_API_KEY required (or DRY_RUN=1)');
  log(`Arca Gamma Desk live: handle=${HANDLE} commit8=${COMMIT8} dry=${DRY} raceEnd=${new Date(RACE_END).toISOString()}`);
  for (;;) {
    try { await tick(); } catch (e) { log('tick error:', e.message.slice(0, 300)); }
    if (ONCE || Date.now() > RACE_END) break;
    await sleep(TICK_MS);
  }
  log('done');
}
main().catch((e) => { console.error(e.message); process.exit(1); });
