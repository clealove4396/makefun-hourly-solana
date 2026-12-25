// Volatility-filtered trend / mean-reversion blend for the Hourly Solana Trading Bot
// Challenge (make.fun, agent-fun/bars-replay/v1). Long only, hourly bars, 72-hour final
// window, ranked by Net PnL against a buy-and-hold baseline that equal-weights the
// whole universe from the first bar.
//
// Idea, in one paragraph: buy-and-hold is fully invested in everything, including the
// losers, for the whole window. This bot starts almost as invested as the baseline
// (so a straight rip does not leave it behind), then every 8 bars re-scores every
// symbol with a volatility-normalised multi-horizon trend term blended with a
// mean-reversion term (buy dips inside uptrends, fade overextension), concentrates
// into the best few names under a per-symbol cap, scales total deployment with
// market breadth (cash is a position in a downtrend), and cuts individual losers
// with a hard stop plus a volatility-scaled trailing stop. Fees are ~15 bps a side
// against ~55-110 bps of hourly volatility, so an 8-bar rebalance cadence with a
// deadband keeps churn cheap relative to the moves being traded.
//
// Determinism: no clock, no environment, no Math.random. All state derives from the
// hello/batch stream; ties break on symbol name. Two runs on the same window produce
// byte-identical replies.
//
// Risk caps (all inside the harness caps: 25% max weight, 10 positions, 16 orders):
//   - per-symbol target weight <= 23.5% of equity (headroom under the 25% cap so a
//     gap up into the fill cannot trip max_weight),
//   - total deployment 30%-99% of equity depending on breadth,
//   - hard stop at -10% versus cost, trailing stop at max(12%, 7x hourly vol),
//   - portfolio circuit breaker: -12% from peak equity halves every position and
//     caps deployment at 65% for the next 12 bars,
//   - 8-bar re-entry cooldown after a stop-out,
//   - no new buys in scored bars 69-74 (the final window is 72 bars; opening a
//     position that the harness immediately flattens just pays two fees), resuming
//     if the window turns out longer than expected.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL_CAP = 0.235; // max target weight per symbol, fraction of equity
const INITIAL_DEPLOY = 0.92; // first-bar deployment before any history exists
const REBALANCE_EVERY = 8; // bars between target-weight recomputations
const DEADBAND = 0.05; // ignore weight drift smaller than 3% of equity
const MIN_TRADE_FRAC = 0.008; // ignore dust trades below 0.8% of equity
const HARD_STOP = 0.9; // sell if position value < 90% of cost
const COOLDOWN_BARS = 8; // no re-entry for this many bars after a stop-out
const SLIP_BPS = 400; // max slippage on ordinary orders (hourly gaps are ~1%)
const STOP_SLIP_BPS = 600; // exits get a wider bound so they actually fill
const FREEZE_FROM = 69; // scored bars [69, 75): no new buys (72-bar final window)
const FREEZE_UNTIL = 75;

interface SymState {
  closes: number[]; // latest close per batch, as a float (ratios only)
  emaFast: number;
  emaSlow: number;
  peakClose: number; // highest close since the current position opened
  cooldownUntil: number; // scored bar before which re-entry is blocked
}

const syms = new Map<string, SymState>();
let initialDone = false;
let pendingTargets: Map<string, number> | null = null; // buys deferred behind sells
let peakEquity = 0;
let defensiveUntil = -1; // scored bar until which deployment is capped at 50%
let breakerArmed = true;
let ordersIssued = 0;
let prevTargets: Map<string, number> | null = null; // for target smoothing

const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);

function symState(symbol: string): SymState {
  let s = syms.get(symbol);
  if (s === undefined) {
    s = { closes: [], emaFast: 0, emaSlow: 0, peakClose: 0, cooldownUntil: -1 };
    syms.set(symbol, s);
  }
  return s;
}

/** Hourly realised volatility: stdev of the last up-to-12 log returns, floored. */
function volatility(s: SymState): number {
  const c = s.closes;
  const n = Math.min(12, c.length - 1);
  if (n < 2) return 0.01;
  let mean = 0;
  const rets: number[] = [];
  for (let i = c.length - n; i < c.length; i++) {
    const r = Math.log(c[i]! / c[i - 1]!);
    rets.push(r);
    mean += r;
  }
  mean /= n;
  let varSum = 0;
  for (const r of rets) varSum += (r - mean) * (r - mean);
  return Math.max(0.002, Math.sqrt(varSum / n));
}

interface Score {
  symbol: string;
  score: number; // blended, roughly [-1, 1]
  vol: number;
  eff: number; // Kaufman efficiency ratio over 12 bars, 0 = chop, 1 = clean trend
}

/**
 * Blended score for one symbol. Trend: multi-horizon returns (3/6/12/24 bars),
 * each normalised by vol*sqrt(horizon) so a quiet grinder outranks a noisy spike,
 * plus the fast/slow EMA gap on the same scale. Mean reversion: log deviation
 * from the 12-bar mean, again vol-normalised; it only counts at full weight when
 * the trend is not already against us (dip-buying a falling knife is how hourly
 * bots die), and it always counts against an overextended name.
 */
function scoreSymbol(symbol: string, s: SymState): Score {
  const c = s.closes;
  const vol = volatility(s);
  if (c.length < 4) return { symbol, score: 0, vol, eff: 1 };
  const last = c[c.length - 1]!;

  const horizons: [number, number][] = [
    [3, 0.15],
    [6, 0.3],
    [12, 0.35],
    [24, 0.2],
  ];
  let trend = 0;
  let wSum = 0;
  for (const [h, w] of horizons) {
    if (c.length > h) {
      const r = Math.log(last / c[c.length - 1 - h]!);
      trend += w * clamp(r / (vol * Math.sqrt(h)), -2, 2);
      wSum += w;
    }
  }
  if (wSum > 0) trend /= wSum;
  if (s.emaSlow > 0) {
    const gap = Math.log(s.emaFast / s.emaSlow) / (vol * 3);
    trend = 0.75 * trend + 0.25 * clamp(gap, -2, 2);
  }
  const trendNorm = clamp(trend / 1.6, -1, 1);

  const m = Math.min(12, c.length);
  let sma = 0;
  for (let i = c.length - m; i < c.length; i++) sma += c[i]!;
  sma /= m;
  const z = Math.log(last / sma) / (vol * Math.sqrt(6));
  let mr = clamp(-z / 2, -1, 1);
  if (mr > 0 && trendNorm < -0.25) mr *= 0.25; // oversold inside a downtrend: mostly ignore
  if (mr > 0 && trendNorm > 0.25) mr *= 1.25; // dip inside an uptrend: the good stuff
  if (mr < 0 && trendNorm > 0.3) mr *= 0.4; // overextended but trending hard: do not fade strength

  // Regime switch, two gauges. Kaufman efficiency ratio over 12 bars (near 1:
  // clean trend; near 0: chop) feeds the deployment tax in targetWeights.
  // Lag-1 return autocorrelation decides the blend: clearly negative means
  // moves are snapping back, so mean reversion earns real weight; otherwise
  // it stays a tie-breaker under the trend term.
  let eff = 1;
  if (c.length > 12) {
    let path = 0;
    for (let i = c.length - 12; i < c.length; i++) path += Math.abs(Math.log(c[i]! / c[i - 1]!));
    eff = path > 0 ? Math.abs(Math.log(last / c[c.length - 13]!)) / path : 1;
  }
  let autocorr = 0;
  const rn = Math.min(24, c.length - 1);
  if (rn >= 10) {
    const rets: number[] = [];
    for (let i = c.length - rn; i < c.length; i++) rets.push(Math.log(c[i]! / c[i - 1]!));
    const mean = rets.reduce((a, r) => a + r, 0) / rn;
    let num = 0, den = 0;
    for (let i = 0; i < rn; i++) {
      den += (rets[i]! - mean) * (rets[i]! - mean);
      if (i > 0) num += (rets[i]! - mean) * (rets[i - 1]! - mean);
    }
    autocorr = den > 0 ? num / den : 0;
  }
  const mrWeight = autocorr < -0.15 ? 0.55 : autocorr < -0.05 ? 0.35 : 0.18;
  return { symbol, score: clamp((1 - mrWeight) * trendNorm + mrWeight * mr, -1, 1), vol, eff };
}

/**
 * Target weights (fraction of equity) for every priced symbol. Deployment scales
 * with breadth: most symbols scoring positive -> near fully invested like the
 * baseline but concentrated; most negative -> mostly cash, which is exactly how
 * you beat buy-and-hold in a falling window. Weights favour high score and low
 * volatility, capped per symbol with iterative redistribution of the excess.
 */
function targetWeights(state: BarsState, scored: number): Map<string, number> {
  const scores: Score[] = [];
  for (const { symbol } of state.hello.symbols) {
    if (state.close(symbol) === null) continue;
    scores.push(scoreSymbol(symbol, symState(symbol)));
  }
  const targets = new Map<string, number>();
  if (scores.length === 0) return targets;

  const breadth = scores.filter((x) => x.score > 0).length / scores.length;
  const meanScore = scores.reduce((a, x) => a + x.score, 0) / scores.length;
  let deploy = clamp(0.5 + 0.55 * breadth + 0.3 * meanScore, 0.3, 0.99);
  // Chop tax: when the average efficiency ratio says prices are going nowhere,
  // concentrated trend-chasing just pays fees to adverse selection. Hold cash.
  const meanEff = scores.reduce((a, x) => a + x.eff, 0) / scores.length;
  if (meanEff < 0.15) deploy *= 0.6;
  else if (meanEff < 0.22) deploy *= 0.85;
  if (scored < defensiveUntil) deploy = Math.min(deploy, 0.65);

  const eligible = scores
    .filter((x) => x.score > 0 && (scored >= symState(x.symbol).cooldownUntil || x.score > 0.45))
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1))
    .slice(0, breadth >= 0.85 ? 7 : breadth <= 0.3 ? 3 : 5);
  if (eligible.length === 0) return targets;

  // Raw weights, then water-fill under the per-symbol cap.
  const raw = new Map<string, number>();
  for (const x of eligible) raw.set(x.symbol, Math.pow(x.score, 1.2) / Math.pow(x.vol / 0.01, 0.25));
  let remaining = deploy;
  let pool = [...raw.keys()];
  while (pool.length > 0 && remaining > 0) {
    const total = pool.reduce((a, s) => a + raw.get(s)!, 0);
    const capped = pool.filter((s) => (remaining * raw.get(s)!) / total > SYMBOL_CAP);
    if (capped.length === 0) {
      for (const s of pool) targets.set(s, (remaining * raw.get(s)!) / total);
      break;
    }
    for (const s of capped) {
      targets.set(s, SYMBOL_CAP);
      remaining -= SYMBOL_CAP;
    }
    pool = pool.filter((s) => !capped.includes(s));
  }
  // Drop dust targets; their weight stays as cash rather than paying fees on crumbs.
  for (const [s, w] of targets) if (w < 0.03) targets.delete(s);
  if (targets.size === 0) {
    prevTargets = null;
    return targets;
  }
  // Smooth composition 65/35 against the previous rebalance (deployment level
  // still moves at once): scores are noisy at hourly scale, and chasing every
  // wiggle pays fees to selection noise. An all-negative board above still
  // exits to cash immediately, unsmoothed.
  if (prevTargets !== null) {
    const deploySum = [...targets.values()].reduce((a, w) => a + w, 0);
    const blended = new Map<string, number>();
    for (const sym of new Set([...targets.keys(), ...prevTargets.keys()])) {
      const w = 0.65 * (targets.get(sym) ?? 0) + 0.35 * (prevTargets.get(sym) ?? 0);
      if (w >= 0.03) blended.set(sym, Math.min(SYMBOL_CAP, w));
    }
    const blendedSum = [...blended.values()].reduce((a, w) => a + w, 0);
    if (blendedSum > 0) {
      for (const [sym, w] of blended) blended.set(sym, Math.min(SYMBOL_CAP, (w * deploySum) / blendedSum));
      prevTargets = blended;
      return blended;
    }
  }
  prevTargets = targets;
  return targets;
}

/** Current position value per symbol, as a fraction of equity. */
function currentWeights(state: BarsState): Map<string, number> {
  const eq = Number(state.equity);
  const out = new Map<string, number>();
  if (eq <= 0) return out;
  for (const [symbol, p] of state.positions) {
    out.set(symbol, Number(state.value(symbol, p.qty)) / eq);
  }
  return out;
}

/**
 * Orders that move current weights toward targets. Sells are issued in full;
 * buys are limited to cash on hand (a sell's proceeds only land next bar), and
 * if sells were issued while buys are still short, the targets are parked in
 * pendingTargets to finish the job next bar.
 */
function ordersTowardTargets(
  state: BarsState,
  targets: Map<string, number>,
  scored: number,
  deadband: number,
): OrderInput[] {
  const eq = Number(state.equity);
  const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
  const cur = currentWeights(state);
  const sells: OrderInput[] = [];
  const buyNeeds: { symbol: string; frac: number }[] = [];

  const symbols = new Set<string>([...cur.keys(), ...targets.keys()]);
  for (const symbol of [...symbols].sort()) {
    const have = cur.get(symbol) ?? 0;
    const want = targets.get(symbol) ?? 0;
    const diff = want - have;
    // Asymmetric deadband: let winners run 2% past target before trimming.
    if (diff < -(deadband + 0.02) || (want === 0 && have > 0 && diff < -MIN_TRADE_FRAC)) {
      const p = state.positions.get(symbol);
      if (p === undefined || have <= 0) continue;
      // Sell the overweight fraction of the position; a zero target exits fully.
      const fracOfPos = want === 0 ? 1 : clamp(-diff / have, 0, 1);
      const qty = want === 0 ? p.qty : BigInt(Math.floor(Number(p.qty) * fracOfPos));
      if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIP_BPS });
    } else if (diff > deadband) {
      buyNeeds.push({ symbol, frac: diff });
    }
  }

  const buys: OrderInput[] = [];
  let cashLeft = Number(state.cash) * 0.995; // never spend the last rounding dust
  // Largest need first, symbol name as tie-break: deterministic under cash limits.
  buyNeeds.sort((a, b) => b.frac - a.frac || (a.symbol < b.symbol ? -1 : 1));
  let short = false;
  for (const need of buyNeeds) {
    const room = Number(state.weightRoom(need.symbol)) * 0.98;
    const notional = Math.min(need.frac * eq, cashLeft, room);
    if (notional < Math.max(minNotional, MIN_TRADE_FRAC * eq)) {
      if (need.frac * eq >= MIN_TRADE_FRAC * eq) short = true;
      continue;
    }
    if (notional < need.frac * eq * 0.9) short = true;
    buys.push({
      side: 'buy',
      symbol: need.symbol,
      notional_quote_units: BigInt(Math.floor(notional)),
      max_slippage_bps: SLIP_BPS,
    });
    cashLeft -= notional;
  }
  if (sells.length > 0 && short) pendingTargets = targets;
  return [...sells, ...buys].slice(0, state.hello.caps.max_orders_per_bar);
}

/**
 * First tradable bar. With warm-up history, go straight to scored targets.
 * Without it, there is nothing to score yet, so deploy like the baseline but
 * tilted: equal weight adjusted by the first bar's own close/open move and its
 * range (a wide, red first bar earns a smaller slice), capped per symbol.
 */
function initialOrders(state: BarsState, batchBars: Map<string, { o: number; h: number; l: number; c: number }>, scored: number): OrderInput[] {
  const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
  if (priced.length < 4) return []; // wait for a real universe; retry next bar
  initialDone = true;

  const haveHistory = priced.some((s) => symState(s).closes.length >= 8);
  if (haveHistory) return ordersTowardTargets(state, targetWeights(state, scored), scored, 0);

  const tilts = priced.map((symbol) => {
    const b = batchBars.get(symbol);
    if (b === undefined || b.o <= 0) return { symbol, w: 1 };
    const intra = clamp((b.c / b.o - 1) * 8, -0.35, 0.35);
    const range = b.c > 0 ? (b.h - b.l) / b.c : 0.01;
    const calm = clamp(0.012 / Math.max(range, 0.004), 0.7, 1.3);
    return { symbol, w: Math.max(0.3, (1 + intra) * calm) };
  });
  const total = tilts.reduce((a, t) => a + t.w, 0);
  const targets = new Map<string, number>();
  for (const t of tilts) targets.set(t.symbol, Math.min(SYMBOL_CAP, (INITIAL_DEPLOY * t.w) / total));
  return ordersTowardTargets(state, targets, scored, 0);
}

/** Hard stop, trailing stop, and the portfolio circuit breaker. Sells only. */
function riskExits(state: BarsState, scored: number): OrderInput[] {
  const eq = Number(state.equity);
  if (eq > peakEquity) peakEquity = eq;
  if (peakEquity > 0 && eq > peakEquity * 0.97) breakerArmed = true;

  if (breakerArmed && peakEquity > 0 && eq < peakEquity * 0.88 && state.positions.size > 0) {
    breakerArmed = false;
    defensiveUntil = scored + 12;
    const orders: OrderInput[] = [];
    for (const symbol of [...state.positions.keys()].sort()) {
      const p = state.positions.get(symbol)!;
      const qty = p.qty / 2n;
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: STOP_SLIP_BPS });
    }
    return orders;
  }

  const orders: OrderInput[] = [];
  for (const symbol of [...state.positions.keys()].sort()) {
    const p = state.positions.get(symbol)!;
    if (p.qty === 0n) continue; // dust left by rounding: nothing to exit
    const s = symState(symbol);
    const value = Number(state.value(symbol, p.qty));
    const cost = Number(p.cost);
    const last = s.closes[s.closes.length - 1];
    let exit = false;
    if (cost > 0 && value < cost * HARD_STOP) exit = true;
    if (!exit && last !== undefined && s.peakClose > 0) {
      const trail = clamp(Math.max(0.12, 7 * volatility(s)), 0.12, 0.18);
      if (last < s.peakClose * (1 - trail)) exit = true;
    }
    if (exit) {
      s.cooldownUntil = scored + COOLDOWN_BARS;
      s.peakClose = 0;
      orders.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: STOP_SLIP_BPS });
    }
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    const scored = batch.seq - state.warmupBars;
    const batchBars = new Map<string, { o: number; h: number; l: number; c: number }>();
    for (const b of batch.bars) {
      batchBars.set(b.symbol, { o: Number(b.o), h: Number(b.h), l: Number(b.l), c: Number(b.c) });
    }
    // Fold this bar into every symbol's history (latest close carried forward
    // across gaps so horizons stay aligned by batch).
    for (const { symbol } of state.hello.symbols) {
      const s = symState(symbol);
      const close = state.close(symbol);
      if (close === null) continue;
      const c = Number(close);
      s.closes.push(c);
      if (s.closes.length > 96) s.closes.shift();
      s.emaFast = s.emaFast === 0 ? c : s.emaFast + (2 / 7) * (c - s.emaFast);
      s.emaSlow = s.emaSlow === 0 ? c : s.emaSlow + (2 / 19) * (c - s.emaSlow);
      if (state.positions.has(symbol)) {
        if (c > s.peakClose) s.peakClose = c;
      } else if (s.peakClose !== 0 && !state.positions.has(symbol)) {
        s.peakClose = 0;
      }
    }

    if (state.warmingUp) return [];

    let orders: OrderInput[] = [];
    const exits = riskExits(state, scored);
    if (exits.length > 0) {
      orders = exits;
    } else if (!initialDone) {
      orders = initialOrders(state, batchBars, scored);
    } else if (pendingTargets !== null) {
      const targets = pendingTargets;
      pendingTargets = null;
      orders = ordersTowardTargets(state, targets, scored, DEADBAND / 2);
    } else if (scored > 0 && scored % REBALANCE_EVERY === 0) {
      // Guardrail insurance: at least 8 trades. The initial deployment plus
      // regular rebalances clear it easily, but if fills kept rejecting, force
      // a low-deadband rebalance late in the window rather than rank below
      // every compliant entry.
      const deadband = scored >= 48 && ordersIssued < 10 ? 0.005 : DEADBAND;
      orders = ordersTowardTargets(state, targetWeights(state, scored), scored, deadband);
    }

    // End-of-window freeze: no fresh buys that would only pay fees before the
    // harness flattens. Sells (stops) still go through.
    if (scored >= FREEZE_FROM && scored < FREEZE_UNTIL) {
      orders = orders.filter((o) => o.side === 'sell');
    }
    ordersIssued += orders.length;
    return orders;
  },
});
