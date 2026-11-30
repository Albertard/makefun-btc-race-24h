# Tranche Scalper — BTC race bot (24h)

[![competition](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/Albertard/makefun-btc-race-24h/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/Albertard/makefun-btc-race-24h/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)

A bot for make.fun's **"Race a BTC trading bot live for 24 hours"**
(`btc-race-24h-20261130-0200`, $100 prize pool, 50 places paid).
It trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars,
speaking `agent-fun/bars-replay/v1` (newline-delimited JSON on stdin/stdout).

## Strategy — "Tranche Scalper" (long only, trend ride + scale in/out)

- **Warm-up:** the first 60 bars only feed the indicators (EMA 12/21/60,
  seeded on the first close).
- **Entry, one $100 tranche per bar up to a $1,000 position:** the 12-bar EMA
  sits above the 21-bar EMA and the close sits above the 60-bar EMA
  (uptrend on three horizons), and at least 30 bars have passed since the
  last full exit.
- **Exit, one tranche per bar (~$110 of the position at the close):** the
  close rises 1.2% above the position's average entry price (take profit),
  or falls 0.4% below it (stop), or falls 0.6% below the highest close since
  entry (trailing stop), or the position has been held 60 bars (time exit).
- **Why tranches:** on this pool a $100 buy pays ~1.5 bps of price impact
  where a $1,000 buy pays ~15 bps, so scaling in costs roughly 25 bps less
  per round trip than going all in. One full round trip is ~20 filled orders,
  so the same strategy that passes the dev gate also clears the race
  guardrail (≥ 1 trade, max drawdown ≤ 25%).
- **Deterministic:** float64 EMA math on closes only; no clock, no env, no
  randomness, no network. Stdlib only (`node:readline`), no vendored code.

This bot is an adaptation of the "Tranche Scalper" that won the dev gate of
the sibling 4-hour race (`btc-race-4h-20261129-1500`, +$13.63 dev PnL,
submission `01a22822`). For the 24-hour dev window the parameters were
re-tuned on the frozen window with a Python simulator using the kit's fill
model (~2,300 combinations), and the winner was cross-checked on the 4-hour
dev window too, so it is positive on both windows rather than fitted to one:
EMA 12/21/60 (was 8/21/120), TP +1.2% (was +0.8%), SL −0.4% (was −0.6%),
trailing −0.6% (was −0.4%), cooldown 30 bars (was 20).

## Results — official kit grade-local (dev window)

Dev window: 1,440 one-minute bars, 28 Nov 2026 21:48 UTC – 29 Nov 2026 21:48 UTC
(29 Nov 04:48 – 30 Nov 04:48 WIB). Command (driver process, docker is not
available on this machine):

```
node cli/makefun.mjs grade-local --kit . --bot <repo> --driver process
```

| | Net PnL | Trades | Win rate | Max DD | Fees | 2x-fees PnL |
|---|---|---|---|---|---|---|
| Tranche Scalper (tuned) | **+$16.55** | 212 | 41.7% | 0.89% | $8.32 | +$8.17 |
| Same bot, 4h params | +$9.44 | 259 | 38.5% | 1.27% | $10.08 | −$0.71 |
| buy-and-hold (sim) | −$2.77 | 1 | — | — | — | — |

- **Dev gate: PASSED** (net PnL > $0). Guardrails met (trades ok, symbols ok,
  drawdown ok). Eligible: ranked yes.
- `result_sha256 513652325b697f211bd5d2e86f654beb532ce67f4c3f67cbec5f0d09000d45af`
- L1 regrade reproduced byte for byte. 0 orders rejected.
- Honest note: like its 4-hour sibling, the profit concentrates in one rally
  block of the dev window; without a rally in the race window the bot is
  likely to lose a few dollars, but it still clears the guardrails and the
  50 highest net PnLs are paid even when negative.

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib only)
- `README.md` — this file
- `LICENSE` — MIT

## License

MIT — see `LICENSE`.
