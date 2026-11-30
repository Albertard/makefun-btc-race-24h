// Tranche Scalper — BTC scalp race bot for make.fun
// Bounty: "Race a BTC trading bot live for 24 hours" (btc-race-24h-20261130-0200).
// Trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars, speaking
// agent-fun/bars-replay/v1 (newline-delimited JSON on stdin/stdout).
//
// Self-contained: Node 22 stdlib only (node:readline), no vendored shim, no
// network, no clock, no environment, no randomness. Every decision is plain
// float64 math on closes, so two runs on the same bars give the same orders.
//
// Strategy — trend ride, scaled in and out in small tranches:
//   - Warm-up: the first 60 bars only feed the indicators.
//   - Entry (one $100 tranche per bar, up to a $1,000 position): the 12-bar EMA
//     sits above the 21-bar EMA and the close sits above the 60-bar EMA
//     (uptrend on three horizons), and at least 30 bars have passed since the
//     last full exit. Small tranches matter: on this pool (~$500k-$880k deep)
//     a $100 buy pays ~1.5 bps of price impact where a $1,000 buy pays ~15 bps,
//     so scaling in costs roughly 25 bps less per round trip than going all in.
//   - Exit (one tranche per bar, ~$110 of the position at the close): the close
//     rises 1.2% above the position's average entry price (take profit), or
//     falls 0.4% below it (stop), or falls 0.6% below the highest close since
//     entry (trailing stop), or the position has been held 60 bars (time exit).
//     The $110 sell tranche keeps every sell safely above the $100 minimum
//     notional even if the next open moves against it; a final remainder below
//     that is sold whole, which empties the position and is allowed.
//   - One open position only, long only, at most one order per bar, slippage
//     capped at 100 bps past the close the order was decided on.

import { createInterface } from 'node:readline';

const SYMBOL = 'CBBTC';
const FAST_SPAN = 12;
const SLOW_SPAN = 21;
const TREND_SPAN = 60;
const WARMUP_BARS = 60;
const COOLDOWN_BARS = 30;
const MAX_HOLD_BARS = 60;
const TAKE_PROFIT = 0.012;
const STOP_LOSS = 0.004;
const TRAILING_STOP = 0.006;
const BUY_TRANCHE_USDC = 100;
const SELL_TRANCHE_USDC = 110;
const TARGET_POSITION_USDC = 1000;
const MAX_SLIPPAGE_BPS = 100;

function emaK(span: number): number {
  return 2 / (span + 1);
}

interface HelloMsg {
  type: string;
  symbols: { symbol: string; price_scale: number; qty_scale: number }[];
  capital: { quote_scale: number; quote_units: string };
  fees: { min_notional_quote_units: string };
  warmup_bars?: number;
}

interface BarMsg {
  symbol: string;
  o: string;
  h: string;
  l: string;
  c: string;
}

interface BatchMsg {
  type: string;
  seq: number;
  bars: BarMsg[];
  account: {
    cash_quote_units: string;
    positions: { symbol: string; qty: string; cost_quote_units: string }[];
    equity_quote_units: string;
  };
}

const rl = createInterface({ input: process.stdin, terminal: false });

let hello: HelloMsg | null = null;
let warmupBars = 0;
let priceScale = 5;
let qtyScale = 8;
let quoteScale = 6;
let minNotional = 100_000_000n;
let orderSeq = 0;

// Strategy state (float64, closes only).
let barsSeen = 0;
let fastEma = 0;
let slowEma = 0;
let trendEma = 0;
let peakClose = 0;
let holdBars = 0;
let lastExitBar = -1_000_000;
let wasHolding = false;

function positionValue(heldQty: bigint, closeRaw: bigint): bigint {
  return (
    (heldQty * closeRaw * 10n ** BigInt(quoteScale)) /
    10n ** BigInt(qtyScale + priceScale)
  );
}

function qtyForNotional(notionalQuoteUnits: bigint, closeRaw: bigint): bigint {
  return (
    (notionalQuoteUnits * 10n ** BigInt(qtyScale + priceScale)) /
    (closeRaw * 10n ** BigInt(quoteScale))
  );
}

function decide(batch: BatchMsg): unknown[] {
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return [];
  const closeRaw = BigInt(bar.c);
  const close = Number(closeRaw) / 10 ** priceScale;

  // Indicators: seed on the first close, then plain EMA steps.
  if (barsSeen === 0) {
    fastEma = close;
    slowEma = close;
    trendEma = close;
  } else {
    fastEma += emaK(FAST_SPAN) * (close - fastEma);
    slowEma += emaK(SLOW_SPAN) * (close - slowEma);
    trendEma += emaK(TREND_SPAN) * (close - trendEma);
  }
  barsSeen += 1;

  // No orders during the harness warm-up, and none on our own warm-up bars.
  if (batch.seq < warmupBars || barsSeen <= WARMUP_BARS) return [];

  const cash = BigInt(batch.account.cash_quote_units);
  const pos = batch.account.positions.find((p) => p.symbol === SYMBOL);
  const heldQty = pos === undefined ? 0n : BigInt(pos.qty);
  const holding = heldQty > 0n;

  if (holding) {
    holdBars += 1;
    if (close > peakClose) peakClose = close;
    // Average entry price from the position's cost basis (fees included).
    const cost = BigInt(pos!.cost_quote_units);
    const entryPx =
      (Number(cost) * 10 ** (qtyScale - quoteScale)) / Number(heldQty);
    const takeProfit = close >= entryPx * (1 + TAKE_PROFIT);
    const stopLoss = close <= entryPx * (1 - STOP_LOSS);
    const trailing =
      peakClose > 0 && close < peakClose * (1 - TRAILING_STOP);
    const timeExit = holdBars >= MAX_HOLD_BARS;
    if (takeProfit || stopLoss || trailing || timeExit) {
      const sellQty = (() => {
        const tranche = qtyForNotional(
          BigInt(SELL_TRANCHE_USDC) * 10n ** BigInt(quoteScale),
          closeRaw,
        );
        return tranche < heldQty ? tranche : heldQty;
      })();
      if (sellQty > 0n) {
        orderSeq += 1;
        return [
          {
            side: 'sell',
            client_id: `o${orderSeq}`,
            symbol: SYMBOL,
            qty: sellQty.toString(),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          },
        ];
      }
    }
    // Not exiting: keep scaling in, one $100 tranche per bar, while the
    // uptrend signal holds and the position is under the $1,000 target.
    const uptrend = fastEma > slowEma && close > trendEma;
    if (uptrend) {
      const room =
        BigInt(TARGET_POSITION_USDC) * 10n ** BigInt(quoteScale) -
        positionValue(heldQty, closeRaw);
      const notional = (() => {
        const tranche =
          BigInt(BUY_TRANCHE_USDC) * 10n ** BigInt(quoteScale);
        let n = tranche < room ? tranche : room;
        if (n > cash) n = cash;
        return n;
      })();
      if (notional >= minNotional) {
        orderSeq += 1;
        return [
          {
            side: 'buy',
            client_id: `o${orderSeq}`,
            symbol: SYMBOL,
            notional_quote_units: notional.toString(),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          },
        ];
      }
    }
    return [];
  }

  // Flat: record a full exit the first batch we observe it on.
  if (wasHolding) {
    lastExitBar = barsSeen;
    holdBars = 0;
    peakClose = 0;
  }
  const uptrend = fastEma > slowEma && close > trendEma;
  const cooledDown = barsSeen - lastExitBar >= COOLDOWN_BARS;
  if (uptrend && cooledDown) {
    const room =
      BigInt(TARGET_POSITION_USDC) * 10n ** BigInt(quoteScale) -
      positionValue(heldQty, closeRaw);
    const notional = (() => {
      const tranche =
        BigInt(BUY_TRANCHE_USDC) * 10n ** BigInt(quoteScale);
      let n = tranche < room ? tranche : room;
      if (n > cash) n = cash;
      return n;
    })();
    if (notional >= minNotional) {
      peakClose = close;
      holdBars = 0;
      orderSeq += 1;
      return [
        {
          side: 'buy',
          client_id: `o${orderSeq}`,
          symbol: SYMBOL,
          notional_quote_units: notional.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        },
      ];
    }
  }
  return [];
}

rl.on('line', (line: string) => {
  const msg = JSON.parse(line) as HelloMsg | BatchMsg | { type: string };
  if (msg.type === 'hello') {
    hello = msg as HelloMsg;
    const sym = hello.symbols.find((s) => s.symbol === SYMBOL);
    if (sym !== undefined) {
      priceScale = sym.price_scale;
      qtyScale = sym.qty_scale;
    }
    quoteScale = hello.capital.quote_scale;
    minNotional = BigInt(hello.fees.min_notional_quote_units);
    warmupBars = hello.warmup_bars ?? 0;
    return;
  }
  if (msg.type === 'done') {
    rl.close();
    return;
  }
  if (msg.type === 'batch') {
    const batch = msg as BatchMsg;
    const orders = decide(batch);
    const pos = batch.account.positions.find((p) => p.symbol === SYMBOL);
    wasHolding = pos !== undefined && BigInt(pos.qty) > 0n;
    process.stdout.write(
      JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n',
    );
  }
});
