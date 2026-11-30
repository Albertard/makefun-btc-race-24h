// Tranche Scalper — cbBTC 24h race bot.
//
// The idea is deliberately small: ride a short uptrend by buying in $100
// slices, and peel the position back off in $110 slices as soon as the move
// pays, turns against us, or the trade gets old. Nothing here predicts the
// market; it just scalps the wiggle while the trend filter says up.
//
// Trend filter (all three read off one-minute closes, float64 EMAs):
//   fast EMA(12) above mid EMA(21), and the close above trend EMA(60).
// While the filter holds, the bot adds $100 a bar until the position is
// worth $1,000. While it holds a position it watches four exits, and on
// the first bar any one of them is true it sells one $110 slice:
//   - take profit: close at least 1.2% above the average entry price
//   - stop loss:   close at least 0.4% below the average entry price
//   - trailing:    close at least 0.6% below the best close since entry
//   - stale:       the position has been open for 60 bars
// After the last slice empties the position, the bot sits out 30 bars
// before it may enter again. Every order caps slippage at 100 bps.
//
// The bot speaks agent-fun/bars-replay/v1 straight over stdin/stdout
// (newline-delimited JSON, one reply per batch echoing its seq). It reads
// no clock, no environment and no randomness, so two runs on the same bars
// answer byte for byte the same.

import { createInterface } from 'node:readline';

// --- strategy constants -----------------------------------------------
// Quote amounts are micro-USDC: 1_000_000 units = $1.
const FAST_SPAN = 12;
const MID_SPAN = 21;
const TREND_SPAN = 60;
const BUY_SLICE = 100_000_000n; // $100 added per bar while building
const TARGET_VALUE = 1_000_000_000n; // stop adding once the position is worth $1,000
const SELL_SLICE = 110_000_000n; // about $110 sold per bar while exiting
const TAKE_PROFIT = 0.012; // +1.2% over the average entry price
const STOP_LOSS = 0.004; // -0.4% under the average entry price
const TRAILING_DROP = 0.006; // -0.6% under the best close since entry
const MAX_HOLD_BARS = 60; // exit a position that has been open this long
const COOLDOWN_BARS = 30; // bars to wait after a full exit before re-entering
const MAX_SLIPPAGE_BPS = 100;

// --- wire types (agent-fun/bars-replay/v1) ----------------------------

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}

interface Hello {
  type: 'hello';
  protocol: string;
  seed: string;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string;
  first_close_ms: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number;
  warmup_bars?: number;
}

interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}

interface WirePosition {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}

interface Account {
  cash_quote_units: string;
  positions: WirePosition[];
  equity_quote_units: string;
}

interface Batch {
  type: 'batch';
  seq: number;
  t: number;
  bars: Bar[];
  fills: unknown[];
  account: Account;
}

// --- one EMA: seeded with the first close it sees ---------------------

interface Ema {
  span: number;
  value: number | null;
}

function emaNext(e: Ema, close: number): void {
  if (e.value === null) {
    e.value = close;
    return;
  }
  e.value += (2 / (e.span + 1)) * (close - e.value);
}

// --- bot state ----------------------------------------------------------

const fast: Ema = { span: FAST_SPAN, value: null };
const mid: Ema = { span: MID_SPAN, value: null };
const trend: Ema = { span: TREND_SPAN, value: null };

let hello: Hello | null = null;
let warmupBars = 0;
let minNotional = 1_000_000n;
let quoteScale = 6;

// Position memory, kept across batches. entrySeq is the seq of the batch
// where the position was first seen (its fill had landed by then); peak is
// the best close since that bar; lastFlatSeq is the seq of the batch where
// a position that used to be held was first seen gone.
let entrySeq: number | null = null;
let peakClose: number | null = null;
let lastFlatSeq: number | null = null;
let wasHolding = false;

let nextClient = 1;

function clientId(): string {
  return `o${nextClient++}`;
}

/** What `qty` of the symbol is worth at `closeRaw`, in quote units. */
function valueAt(
  qty: bigint,
  closeRaw: bigint,
  qtyScale: number,
  priceScale: number,
): bigint {
  return (qty * closeRaw * 10n ** BigInt(quoteScale)) / 10n ** BigInt(qtyScale + priceScale);
}

/** The average entry price of a held position, in the bar's raw price units. */
function averageEntryRaw(qty: bigint, cost: bigint, qtyScale: number, priceScale: number): number {
  return (Number(cost) * 10 ** (qtyScale + priceScale - quoteScale)) / Number(qty);
}

/**
 * Whether a held position exits on this close: take profit, stop loss,
 * trailing drop from the best close since entry, or the stale-trade limit.
 * The checks are pure comparisons, so their order cannot change the answer.
 */
function exitNow(close: number, avgEntry: number, peak: number | null, heldBars: number): boolean {
  if (close >= avgEntry * (1 + TAKE_PROFIT)) return true;
  if (close <= avgEntry * (1 - STOP_LOSS)) return true;
  if (peak !== null && close <= peak * (1 - TRAILING_DROP)) return true;
  return heldBars >= MAX_HOLD_BARS;
}

// --- one batch: decide the orders --------------------------------------

interface OrderOut {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

function decide(batch: Batch): OrderOut[] {
  const sym = hello!.symbols[0];
  const symbol = sym.symbol;
  const bar = batch.bars.find((b) => b.symbol === symbol);
  if (bar === undefined) return []; // no fresh price for our symbol: decide nothing
  const closeRaw = BigInt(bar.c);
  const close = Number(bar.c);

  // Indicators read every batch, warm-up batches included.
  emaNext(fast, close);
  emaNext(mid, close);
  emaNext(trend, close);

  // The harness rejects every order decided on a warm-up batch.
  if (warmupBars > 0 && batch.seq < warmupBars) return [];

  const cash = BigInt(batch.account.cash_quote_units);
  const held = batch.account.positions.find((p) => p.symbol === symbol);
  const holding = held !== undefined && BigInt(held.qty) > 0n;

  if (!holding && wasHolding) {
    // The position is gone: the last slice's fill has landed. Cooldown starts here.
    lastFlatSeq = batch.seq;
    entrySeq = null;
    peakClose = null;
  }
  wasHolding = holding;

  const uptrend =
    fast.value !== null &&
    mid.value !== null &&
    trend.value !== null &&
    fast.value > mid.value &&
    close > trend.value;

  if (holding && held !== undefined) {
    const qty = BigInt(held.qty);
    const cost = BigInt(held.cost_quote_units);
    if (entrySeq === null) {
      entrySeq = batch.seq;
      peakClose = close;
    }
    if (peakClose !== null && close > peakClose) peakClose = close;
    const worth = valueAt(qty, closeRaw, sym.qty_scale, sym.price_scale);
    const avgEntry = averageEntryRaw(qty, cost, sym.qty_scale, sym.price_scale);
    const heldBars = batch.seq - entrySeq;
    const shouldExit = exitNow(close, avgEntry, peakClose, heldBars);
    if (shouldExit) {
      // One slice out: about $110 worth, or everything when less is left.
      if (worth <= SELL_SLICE) {
        return [{ side: 'sell', client_id: clientId(), symbol, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      const sliceQty = (SELL_SLICE * qty) / worth;
      if (sliceQty <= 0n) return [];
      return [{ side: 'sell', client_id: clientId(), symbol, qty: sliceQty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    // No exit: keep building while the trend holds and room is left.
    if (uptrend && worth < TARGET_VALUE) {
      let notional = BUY_SLICE;
      const room = TARGET_VALUE - worth;
      if (notional > room) notional = room;
      if (notional > cash) notional = cash;
      if (notional < minNotional) return [];
      return [{ side: 'buy', client_id: clientId(), symbol, notional_quote_units: notional.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  }

  // Flat: enter only on the trend, and only once the cooldown has passed.
  const cooledDown = lastFlatSeq === null || batch.seq - lastFlatSeq > COOLDOWN_BARS;
  if (uptrend && cooledDown) {
    let notional = BUY_SLICE;
    if (notional > cash) notional = cash;
    if (notional < minNotional) return [];
    return [{ side: 'buy', client_id: clientId(), symbol, notional_quote_units: notional.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
  }
  return [];
}

// --- the line loop -------------------------------------------------------

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as { type: string };
    if (msg.type === 'hello') {
      hello = msg as unknown as Hello;
      warmupBars = hello.warmup_bars ?? 0;
      quoteScale = hello.capital.quote_scale;
      minNotional = BigInt(hello.fees.min_notional_quote_units);
    } else if (msg.type === 'batch') {
      const batch = msg as unknown as Batch;
      const orders = decide(batch);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      break;
    }
  }
  lines.close();
  process.stdin.destroy();
}

await main();
