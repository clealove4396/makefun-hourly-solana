// Synthetic mock harness for main.ts — NOT the make.fun grader. It speaks just
// enough agent-fun/bars-replay/v1 to exercise the bot offline: hello, hourly
// batches, fills at the next bar's open with 10 bps fee + 5 bps slippage,
// end-of-window flattening at the last close. Price paths are generated from a
// seeded PRNG per scenario, so every run of this file is reproducible; the bot
// itself must additionally produce byte-identical replies across two runs on
// the same scenario, which is checked explicitly.
//
//   node test/mock-harness.mjs
//
// Scenarios: broad uptrend, broad downtrend, choppy mean-reversion, crash then
// recovery, leadership rotation, flat noise. Each reports bot PnL vs an
// equal-weight buy-and-hold simulated on the same path with the same costs.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SYMBOLS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const START = { FARTCOIN: 0.13, JITOSOL: 133, POPCAT: 0.43, RAY: 1.8, SOL: 102, WETH: 2357, WIF: 1.84 };
const VOL = { FARTCOIN: 0.011, JITOSOL: 0.006, POPCAT: 0.01, RAY: 0.01, SOL: 0.006, WETH: 0.0055, WIF: 0.009 };
const BARS = 72;
const CAPITAL = 10_000; // USDC
const FEE = 0.001;
const SLIP = 0.0005;

// mulberry32: tiny deterministic PRNG for scenario generation only.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function gauss(rand) {
  let u = 0, v = 0;
  while (u === 0) u = rand();
  while (v === 0) v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

// drift(symbol, bar) -> hourly log drift; kappa -> mean reversion to start price.
function makePath(seed, drift, kappa = 0) {
  const rand = rng(seed);
  const prices = {}; // symbol -> [{o,h,l,c}]
  for (const s of SYMBOLS) {
    prices[s] = [];
    let p = START[s];
    for (let t = 0; t < BARS; t++) {
      const o = p;
      const shock = drift(s, t) + VOL[s] * gauss(rand) - kappa * Math.log(p / START[s]);
      const c = o * Math.exp(shock);
      const h = Math.max(o, c) * Math.exp(Math.abs(gauss(rand)) * VOL[s] * 0.4);
      const l = Math.min(o, c) * Math.exp(-Math.abs(gauss(rand)) * VOL[s] * 0.4);
      prices[s].push({ o, h, l, c });
      p = c;
    }
  }
  return prices;
}

const SCENARIOS = [
  ['uptrend', (seed) => makePath(11+seed, (s) => (s === 'WETH' || s === 'SOL' ? 0.0012 : 0.0022))],
  ['downtrend', (seed) => makePath(22+seed, (s) => (s === 'WETH' ? -0.0008 : -0.002))],
  ['choppy-mr', (seed) => makePath(33+seed, () => 0, 0.06)],
  ['crash-recover', (seed) => makePath(44+seed, (_s, t) => (t < 18 ? -0.006 : t < 30 ? 0.001 : 0.0035))],
  ['rotation', (seed) => makePath(55+seed, (s, t) => {
    const early = ['FARTCOIN', 'POPCAT', 'WIF'].includes(s);
    return (t < 36) === early ? 0.003 : -0.0025;
  })],
  ['flat-noise', (seed) => makePath(66+seed, () => 0)],
  ['mixed', (seed) => makePath(77+seed, (s) => ({ FARTCOIN: 0.004, JITOSOL: 0.0005, POPCAT: -0.003, RAY: -0.001, SOL: 0.0015, WETH: 0.0008, WIF: -0.004 }[s]))],
];

const micro = (dollars) => String(Math.round(dollars * 1e6));
const priceUnits = (p) => String(Math.max(1, Math.round(p * 1e6))); // price_scale 6
const qtyUnits = (q) => String(Math.max(0, Math.round(q * 1e6))); // qty_scale 6

function hello() {
  return {
    type: 'hello', protocol: 'agent-fun/bars-replay/v1', seed: '12345',
    symbols: SYMBOLS.map((symbol) => ({ symbol, mint: '11111111111111111111111111111111', price_scale: 6, qty_scale: 6 })),
    capital: { quote: 'USDC', quote_scale: 6, quote_units: micro(CAPITAL) },
    bar_interval: '1h', first_close_ms: 1767225600000,
    caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 2500, shorts: false, leverage: false },
    fees: { fee_bps: 10, slippage_bps: 5, min_notional_quote_units: micro(1) },
    latency_bars: 1,
  };
}

/** Run the bot once over a price path; return {stdout, pnl, trades, maxDD, rejected}. */
function runBot(prices) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [join(ROOT, 'main.ts')], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', buf = '';
    child.stdout.on('data', (d) => { stdout += d; buf += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);

    let cash = CAPITAL;
    const pos = new Map(); // symbol -> {qty, cost}
    let pending = []; // orders decided last bar, fill at this bar's open
    let trades = 0, rejected = 0;
    let peak = CAPITAL, maxDD = 0;
    const waiters = [];
    const nextReply = () => new Promise((res) => {
      const check = () => {
        const i = buf.indexOf('\n');
        if (i >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); res(JSON.parse(line)); }
        else waiters.push(check);
      };
      check();
    });
    child.stdout.on('data', () => { while (waiters.length) waiters.shift()(); });

    const account = (t) => {
      let equity = cash;
      const positions = [];
      for (const [symbol, p] of pos) {
        if (p.qty <= 0) continue;
        equity += p.qty * prices[symbol][t].c;
        positions.push({ symbol, qty: qtyUnits(p.qty), cost_quote_units: micro(p.cost) });
      }
      return { cash_quote_units: micro(cash), positions, equity_quote_units: micro(equity) };
    };

    (async () => {
      child.stdin.write(JSON.stringify(hello()) + '\n');
      for (let t = 0; t < BARS; t++) {
        // Fill pending orders at this bar's open.
        const fills = [];
        for (const o of pending) {
          const open = prices[o.symbol][t].o;
          const lastClose = t > 0 ? prices[o.symbol][t - 1].c : open;
          if (o.side === 'buy') {
            const notional = Number(o.notional_quote_units) / 1e6;
            const px = open * (1 + SLIP);
            if (notional > cash || Math.abs(px / lastClose - 1) * 1e4 > o.max_slippage_bps) {
              rejected++; fills.push({ client_id: o.client_id, symbol: o.symbol, side: 'buy', status: 'rejected', reason: 'insufficient_cash', decided_bar: t - 1, fill_bar: t, price: '0', qty: '0', notional_quote_units: '0', fee_quote_units: '0' });
              continue;
            }
            const fee = notional * FEE;
            const qty = (notional - fee) / px;
            cash -= notional;
            const p = pos.get(o.symbol) ?? { qty: 0, cost: 0 };
            p.qty += qty; p.cost += notional; pos.set(o.symbol, p);
            trades++;
            fills.push({ client_id: o.client_id, symbol: o.symbol, side: 'buy', status: 'filled', reason: null, decided_bar: t - 1, fill_bar: t, price: priceUnits(px), qty: qtyUnits(qty), notional_quote_units: micro(notional), fee_quote_units: micro(fee) });
          } else {
            const p = pos.get(o.symbol) ?? { qty: 0, cost: 0 };
            const qty = Math.min(Number(o.qty) / 1e6, p.qty);
            const px = open * (1 - SLIP);
            if (qty <= 0 || Math.abs(px / lastClose - 1) * 1e4 > o.max_slippage_bps) {
              rejected++; fills.push({ client_id: o.client_id, symbol: o.symbol, side: 'sell', status: 'rejected', reason: 'insufficient_position', decided_bar: t - 1, fill_bar: t, price: '0', qty: '0', notional_quote_units: '0', fee_quote_units: '0' });
              continue;
            }
            const gross = qty * px, fee = gross * FEE;
            cash += gross - fee;
            p.cost *= p.qty > 0 ? (p.qty - qty) / p.qty : 0;
            p.qty -= qty; pos.set(o.symbol, p);
            trades++;
            fills.push({ client_id: o.client_id, symbol: o.symbol, side: 'sell', status: 'filled', reason: null, decided_bar: t - 1, fill_bar: t, price: priceUnits(px), qty: qtyUnits(qty), notional_quote_units: micro(gross), fee_quote_units: micro(fee) });
          }
        }
        pending = [];
        const acct = account(t);
        const equity = Number(acct.equity_quote_units) / 1e6;
        peak = Math.max(peak, equity);
        maxDD = Math.max(maxDD, 1 - equity / peak);
        const bars = SYMBOLS.map((symbol) => {
          const b = prices[symbol][t];
          return { symbol, t: 1767225600000 + t * 3600000, o: priceUnits(b.o), h: priceUnits(b.h), l: priceUnits(b.l), c: priceUnits(b.c), v: null, o_depth: ['1000000000000000'], c_depth: ['1000000000000000'] };
        });
        child.stdin.write(JSON.stringify({ type: 'batch', seq: t, t: 1767225600000 + t * 3600000, bars, fills, account: acct }) + '\n');
        const reply = await nextReply();
        if (reply.seq !== t) throw new Error(`reply seq ${reply.seq} != ${t}`);
        pending = t === BARS - 1 ? [] : reply.orders; // last bar's orders never fill
      }
      // Flatten at last close, less fee+slippage.
      for (const [symbol, p] of pos) {
        if (p.qty <= 0) continue;
        const gross = p.qty * prices[symbol][BARS - 1].c * (1 - SLIP);
        cash += gross * (1 - FEE);
      }
      child.stdin.write(JSON.stringify({ type: 'done', seq: BARS, reason: 'end_of_data', account: { cash_quote_units: micro(cash), positions: [], equity_quote_units: micro(cash) } }) + '\n');
      child.stdin.end();
      await new Promise((res) => child.on('close', res));
      if (stderr) console.error('bot stderr:', stderr);
      resolve({ stdout, pnl: cash - CAPITAL, trades, maxDD, rejected });
    })().catch(reject);
  });
}

/** Equal-weight buy-and-hold on the same path, same costs, bought at bar 1 open. */
function buyAndHold(prices) {
  const slice = CAPITAL / SYMBOLS.length;
  let cash = CAPITAL;
  const pos = new Map();
  for (const s of SYMBOLS) {
    const px = prices[s][1].o * (1 + SLIP);
    pos.set(s, ((slice * (1 - FEE)) / px));
    cash -= slice;
  }
  for (const s of SYMBOLS) {
    const gross = pos.get(s) * prices[s][BARS - 1].c * (1 - SLIP);
    cash += gross * (1 - FEE);
  }
  return cash - CAPITAL;
}

let failures = 0;
for (const [name, make] of SCENARIOS) {
  let pnlSum = 0, bhSum = 0, tradesMin = Infinity, ddMax = 0, rejSum = 0, identical = true, hashA = '';
  for (const seed of [0, 1000, 2000]) {
    const prices = make(seed);
    const a = await runBot(prices);
    if (seed === 0) {
      const b = await runBot(prices);
      identical = a.stdout === b.stdout;
      hashA = createHash('sha256').update(a.stdout).digest('hex').slice(0, 12);
    }
    pnlSum += a.pnl; bhSum += buyAndHold(prices);
    tradesMin = Math.min(tradesMin, a.trades); ddMax = Math.max(ddMax, a.maxDD); rejSum += a.rejected;
    if (a.trades < 8 || a.maxDD > 0.25) failures++;
  }
  if (!identical) failures++;
  const pnl = pnlSum / 3, bh = bhSum / 3;
  console.log(
    `${name.padEnd(14)} avg bot PnL ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2).padStart(8)}  ` +
    `avg B&H ${bh >= 0 ? '+' : ''}${bh.toFixed(2).padStart(8)}  avg margin ${(pnl - bh >= 0 ? '+' : '') + (pnl - bh).toFixed(2)}  ` +
    `minTrades ${tradesMin}  maxDD ${(ddMax * 100).toFixed(1)}%  rejected ${rejSum}  ` +
    `deterministic ${identical ? 'yes' : 'NO'} (${hashA})`,
  );
}
console.log(failures === 0 ? '\nAll scenarios: deterministic, >=8 trades, maxDD <= 25%.' : `\n${failures} scenario(s) FAILED guardrails/determinism.`);
process.exit(failures === 0 ? 0 : 1);
