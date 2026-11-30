// BTC scalp race bot — trades cbBTC (CBBTC) vs USDC on 1-minute bars.
// Protocol: agent-fun/bars-replay/v1. The harness sends a hello once, then one
// batch per minute (each batch carries the bar that just closed, the fills of
// the orders decided on the previous batch, and the account), then done. This
// bot answers every batch with exactly one reply echoing its seq, carrying at
// most one order. Orders decided on a bar fill at the next bar's open, one bar
// later, so no order reacts inside a minute.
//
// Strategy (designed from the dev window's own bars: 1,440 one-minute bars,
// 31% flat, median |1-minute move| under 1 bp, a full-size round trip costing
// roughly 26-43 bps in fees, slippage and price impact):
//
//   1. Opening scalp (first 240 bars seen). The race window is 240 bars and
//      needs at least 20 trades, so the bot scalps actively while it builds
//      its read on the market: it buys $100 (the minimum) when the last bar
//      closed down more than 1 bp AND under its 10-bar exponential average
//      AND the trailing 60-minute return is no worse than -30 bps (it does
//      not catch a falling knife in a steep slide). It sells the whole $100
//      lot when the next bar turns up more than 1 bp, or the lot is up 20 bps
//      or down 40 bps against its cost, or it has been held 10 bars. Each
//      round trip costs about 12-15 bps of fees and slippage, and the dips it
//      buys revert to the average about as often as they keep falling, so the
//      scalp is roughly breakeven on its own: it buys the trade count the
//      race requires at the lowest price the rules allow.
//   2. Trend core (always, once 120 bars of history exist). When the trailing
//      120-minute return tops +70 bps a genuine rally is under way, so the bot
//      spends all of its cash on CBBTC and rides it, exiting only when the
//      trailing 120-minute return turns below -60 bps or the price trails
//      100 bps off its peak since entry. On the dev window this catches the
//      one big rally and holds it to the end; every faster trend rule tested
//      whipsawed and lost money to round-trip costs, so the core only fires
//      on a move large enough to survive them.
//
// The bot never reads the wall clock, the environment or any randomness: every
// decision is a pure function of the bars the harness sent, so two runs on the
// same data answer every batch identically. Amounts are bigints; prices are
// compared as float ratios only to form basis-point signals.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MIN_NOTIONAL = 100_000_000n; // 100 USDC, in micro-USDC
const SCALP_NOTIONAL = 100_000_000n; // the scalp always trades the minimum lot
const MAX_SLIPPAGE_BPS = 300; // wide enough that a genuine 1-minute jump never rejects a fill
const SCALP_PHASE_BARS = 240; // scalp only while the first 240 bars are being seen
const EMA_LEN = 10; // the average the scalp measures its dip against
const CORE_ENTRY_R120_BPS = 70; // trailing 120-minute return that declares a rally
const CORE_EXIT_R120_BPS = -60; // trailing 120-minute return that declares it over
const CORE_TRAIL_BPS = -100; // give back at most 100 bps from the peak since entry
const SCALP_DOWN_BPS = -1; // the last bar must have closed down by at least this
const SCALP_UP_BPS = 1; // the exit bar must have closed up by at least this
const SCALP_MIN_R60_BPS = -30; // never buy the dip in a steep 60-minute slide
const SCALP_TP_BPS = 20; // take profit, in bps against the lot's cost
const SCALP_SL_BPS = -40; // stop loss, in bps against the lot's cost
const SCALP_MAX_HOLD_BARS = 10; // longest a scalp lot is ever held

type Mode = 'flat' | 'scalp' | 'core';

// Basis points of `cur` against `prev`, both integer prices at the same scale.
function bps(cur: bigint, prev: bigint): number {
  return (Number(cur) - Number(prev)) / Number(prev) * 10000;
}

let idCounter = 1;
function nextId(prefix: string): string {
  return `${prefix}${idCounter++}`;
}

// --- per-bar indicator state (plain values, no I/O, no clock, no randomness) ---
// Declared before runBars: the batch callbacks below close over it, and the
// first batch can arrive before any line after the awaited runBars runs.
const S: {
  barsSeen: number;
  closes: bigint[];
  ema10: number | null;
  prevClose: bigint | null;
  mode: Mode;
  scalpEntryBar: number;
  corePeak: bigint;
  onBar(close: bigint): void;
  ret(n: number): number | null;
} = {
  barsSeen: 0,
  closes: [],
  ema10: null,
  prevClose: null,
  mode: 'flat',
  scalpEntryBar: 0,
  corePeak: 0n,
  onBar(close: bigint): void {
    this.barsSeen++;
    this.closes.push(close);
    const price = Number(close);
    const k = 2 / (EMA_LEN + 1);
    this.ema10 = this.ema10 === null ? price : price * k + this.ema10 * (1 - k);
  },
  ret(n: number): number | null {
    if (this.closes.length <= n) return null;
    const now = this.closes[this.closes.length - 1];
    const then = this.closes[this.closes.length - 1 - n];
    return bps(now, then);
  },
};

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Find this batch's bar for our symbol. A minute the recorder missed
    // simply has no bar: hold what we hold and answer with no orders.
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);

    // --- state kept across batches (all derived from the bars themselves) ---
    // (kept in the closure below via the `S` object)
    S.onBar(close);
    if (state.warmingUp) return []; // warm-up bars build history; no trading on them

    const pos = state.positions.get(SYMBOL);
    const qty = pos?.qty ?? 0n;
    const cost = pos?.cost ?? 0n;

    // Reconcile our mode with the account the harness reports: a buy that
    // was rejected leaves no position, so a mode with no position is flat.
    if (qty === 0n && S.mode !== 'flat') S.mode = 'flat';
    if (qty > 0n && S.mode === 'flat') {
      // A position we do not recognise (a fill that landed after a rejected
      // reply was retried, say): hold it as a core position and exit on the
      // core rules rather than guessing at its entry.
      S.mode = 'core';
      S.corePeak = close;
    }

    const r1 = S.prevClose === null ? 0 : bps(close, S.prevClose);
    const dip = S.ema10 === null ? 0 : (Number(close) - S.ema10) / S.ema10 * 10000;
    const r60 = S.ret(60);
    const r120 = S.ret(120);
    const posRetBps =
      qty > 0n && cost > 0n
        ? (Number(state.value(SYMBOL, qty)) - Number(cost)) / Number(cost) * 10000
        : 0;

    let order: OrderInput | null = null;

    // --- exits first: a position is only ever sold whole ---
    if (S.mode === 'core' && qty > 0n) {
      if (close > S.corePeak) S.corePeak = close;
      const trail = bps(close, S.corePeak);
      if ((r120 !== null && r120 < CORE_EXIT_R120_BPS) || trail < CORE_TRAIL_BPS) {
        order = { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('x') };
        S.mode = 'flat';
      }
    } else if (S.mode === 'scalp' && qty > 0n) {
      if (
        r1 > SCALP_UP_BPS ||
        posRetBps >= SCALP_TP_BPS ||
        posRetBps <= SCALP_SL_BPS ||
        S.barsSeen - S.scalpEntryBar >= SCALP_MAX_HOLD_BARS
      ) {
        order = { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('x') };
        S.mode = 'flat';
      }
    }

    // --- entries ---
    if (order === null) {
      if (r120 !== null && r120 > CORE_ENTRY_R120_BPS && state.cash >= MIN_NOTIONAL) {
        // A rally is under way: spend all the cash on it. If a scalp lot is
        // open, this tops it up to a full position and converts it to core.
        const spend = state.cash;
        order = { side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('c') };
        if (S.mode !== 'core') S.corePeak = close; // entering core: start the peak here; never reset it while already core
        S.mode = 'core';
      } else if (
        S.mode === 'flat' &&
        S.barsSeen < SCALP_PHASE_BARS &&
        r1 < SCALP_DOWN_BPS &&
        dip < 0 &&
        (r60 === null || r60 > SCALP_MIN_R60_BPS) &&
        state.cash >= MIN_NOTIONAL
      ) {
        // Opening scalp: buy the minimum lot on a small dip under the average.
        order = { side: 'buy', symbol: SYMBOL, notional_quote_units: SCALP_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('s') };
        S.mode = 'scalp';
        S.scalpEntryBar = S.barsSeen;
      }
    }

    S.prevClose = close;
    return order === null ? [] : [order];
  },
});
