# Hourly Solana Trading Bot — volatility-filtered trend / mean-reversion blend

[![make.fun · u-anhtan7d123-hourly-solana-trading-3554cf3e](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/clealove4396/makefun-hourly-solana/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/clealove4396/makefun-hourly-solana/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)

Entry for the [Hourly Solana Trading Bot Challenge (Dec 23)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e)
on make.fun: a deterministic TypeScript bot for the `agent-fun/bars-replay/v1`
sandbox, trading hourly bars across FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH
and WIF over the final 72-hour window, ranked by Net PnL against an
equal-weight buy-and-hold baseline.

## Strategy

Buy-and-hold is fully invested in everything, including the losers, for the
whole window. This bot starts almost as invested (92% on the first tradable
bar, tilted by that bar's own move and range, or straight to scored targets if
a warm-up supplied history), then rebalances every 8 bars:

- **Score** per symbol: multi-horizon trend (3/6/12/24-bar returns, each
  normalised by realised volatility × √horizon, plus a fast/slow EMA gap)
  blended with a mean-reversion term (vol-normalised deviation from the 12-bar
  mean). The blend is regime-switched by lag-1 return autocorrelation: when
  moves are snapping back, mean reversion earns real weight; in a trend it is
  a tie-breaker. Dips inside uptrends score up; oversold names inside
  downtrends and overextended names in strong trends are damped.
- **Deployment** scales with market breadth (share of symbols scoring
  positive) and mean score, 30%–99% of equity, with a chop tax when the
  average Kaufman efficiency ratio says prices are going nowhere. Cash is the
  position that beats buy-and-hold in a falling window.
- **Weights** concentrate into the best 3–7 names by score with a mild
  inverse-volatility tilt, capped at 23.5% per symbol (inside the 25% harness
  cap), smoothed 65/35 against the previous rebalance, traded through an
  asymmetric deadband that lets winners run. An all-negative board exits to
  cash immediately.
- **Risk**: −10% hard stop versus cost, volatility-scaled trailing stop
  (max(12%, 7× hourly vol)), 8-bar re-entry cooldown after a stop-out
  (overridden by a very strong score), and a portfolio circuit breaker that
  halves every position at −12% from peak equity and caps deployment at 65%
  for 12 bars. No new buys in scored bars 69–74, so nothing is opened only to
  be flattened by the harness at the end of the 72-bar window.

Deterministic and offline: no clock, environment, randomness, network or
filesystem access in `main.ts`; all state derives from the hello/batch stream
and ties break on symbol name, so two runs produce byte-identical replies.

## Layout

- `main.ts` — the bot (Node ≥ 22.18 runs it as-is: `node main.ts`)
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim, copied
  verbatim from the competition kit SDK
- `test/mock-harness.mjs` — a synthetic offline harness (seeded price paths,
  next-open fills, 10 bps fee + 5 bps slippage, end-of-window flattening)
  used to test the bot against buy-and-hold; not the make.fun grader

## Test

```
node test/mock-harness.mjs
```

Seven synthetic regimes (uptrend, downtrend, choppy mean-reversion,
crash-recovery, leadership rotation, flat noise, mixed), three seeds each,
72 hourly bars, $10,000 capital. Latest run: byte-identical replies across
duplicate runs in every scenario, 27–43 trades per run (guardrail: ≥ 8), max
drawdown ≤ 6.0% (guardrail: ≤ 25%), zero rejected orders. Average margin over
buy-and-hold was strongly positive in downtrend (+$708), mixed (+$780),
rotation (+$457) and crash-recovery (+$264), near parity in a broad uptrend
(−$67 on a +$1,500 baseline) and flat noise (−$6), and negative in the
adversarial strong mean-reversion chop (−$251), which is the known weak
regime for a trend-leaning blend.

## License

MIT — see `LICENSE`.
