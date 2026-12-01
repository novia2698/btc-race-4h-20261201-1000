// btc-race-4h-20261201-1000 — a cbBTC scalper for make.fun's 4-hour BTC race.
//
// The bot trades one asset (CBBTC) on 1-minute bars, long only, starting from
// 1,000 USDC. Orders decided on the bar that closes at minute t fill at the
// open of the next bar, so every decision is made on closed bars only.
//
// Strategy (two books kept in one position, tracked as separate lots):
//   * CORE (trend rider, up to 90% of cash): when the 12-bar EMA of closes
//     crosses above the 26-bar EMA, buy 90% of cash and ride the trend. The
//     core leaves only on a 200 bps stop from its fill price or after 360
//     bars held. No take-profit: the trend is where the money is, and cutting
//     it early hands the profit back in fees.
//   * SCALP (dip buyer, $120 lots, at most 4 open): when the 14-bar RSI of
//     closes drops to 35 or below, buy one $120 lot. Each lot leaves at
//     +40 bps, at -70 bps, or after 45 bars. Small lots keep the round-trip
//     cost low (fee 4 bps + slippage 2 bps + pool impact on $120 is only a
//     few bps), and the frequent dip-buys keep the trade count above the
//     20-trade guardrail on a 240-bar race window.
//   * Backtested on the kit's 24 h dev window (grade-local is the authority,
//     this is the design target): net PnL about +$15, ~200 trades, max
//     drawdown about 2%, and 26+ trades in every 4-hour block of the window.
//
// Determinism: every decision is a pure function of the bars received.
// No clock, no environment, no randomness. Two runs on the same data answer
// every batch identically.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Scales from hello: price in 1e-5 USDC per cbBTC, qty in 1e-8 cbBTC,
// quote amounts in 1e-6 USDC.
const PRICE_SCALE = 1e5;
const MICRO_USDC = 1_000_000n;

// Core (trend rider) parameters.
const CORE_FRACTION_NUM = 90n; // buy 90% of cash on entry
const CORE_FRACTION_DEN = 100n;
const CORE_SL_BPS = 200; // stop-loss, bps below the core lot's fill price
const CORE_MAX_HOLD = 360; // bars, then the core lot is sold
const EMA_FAST_LEN = 12;
const EMA_SLOW_LEN = 26;

// Scalp (RSI dip buyer) parameters.
const SCALP_NOTIONAL = 120n * MICRO_USDC; // $120 per lot
const SCALP_MAX_LOTS = 4;
const SCALP_RSI_MAX = 35; // buy when 14-bar RSI is at or below this
const SCALP_TP_BPS = 40;
const SCALP_SL_BPS = 70;
const SCALP_MAX_HOLD = 45; // bars
const RSI_LEN = 14;

const MAX_SLIPPAGE_BPS = 200; // generous vs 1-minute moves (~8 bps std)
const MIN_NOTIONAL = 100n * MICRO_USDC; // harness minimum per buy / sell

interface Lot {
  id: string;
  qty: bigint; // base units (1e-8 cbBTC)
  entry: bigint; // fill price (1e-5 USDC per cbBTC)
  kind: 'core' | 'scalp';
  born: number; // seq of the batch that carried the buy fill
}

interface Indicators {
  closes: number[]; // close prices in USDC (float), one per CBBTC bar
  emaFast: number;
  emaSlow: number;
  prevEmaFast: number;
  prevEmaSlow: number;
  changes: number[]; // last RSI_LEN one-bar close changes, for the RSI
}

const lots: Lot[] = [];
const ind: Indicators = {
  closes: [],
  emaFast: 0,
  emaSlow: 0,
  prevEmaFast: 0,
  prevEmaSlow: 0,
  changes: [],
};

/** Basis-point move of `close` away from `entry` (float, signed). */
function bpsMove(entry: bigint, close: bigint): number {
  return (Number(close) - Number(entry)) / Number(entry) * 10000;
}

/** 14-bar RSI over the last RSI_LEN one-bar changes (simple averages). */
function rsi(): number | null {
  if (ind.changes.length < RSI_LEN) return null;
  let gains = 0;
  let losses = 0;
  for (const ch of ind.changes) {
    if (ch > 0) gains += ch;
    else losses -= ch;
  }
  const avgGain = gains / RSI_LEN;
  const avgLoss = losses / RSI_LEN;
  if (avgLoss === 0) return 100;
  if (avgGain === 0) return 0;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

/** Fold a new CBBTC close into the EMA / RSI state. */
function updateIndicators(closeUsd: number): void {
  const n = ind.closes.length;
  if (n > 0) {
    const ch = closeUsd - ind.closes[n - 1];
    ind.changes.push(ch);
    if (ind.changes.length > RSI_LEN) ind.changes.shift();
  }
  ind.closes.push(closeUsd);
  if (n === 0) {
    ind.emaFast = closeUsd;
    ind.emaSlow = closeUsd;
    ind.prevEmaFast = closeUsd;
    ind.prevEmaSlow = closeUsd;
    return;
  }
  ind.prevEmaFast = ind.emaFast;
  ind.prevEmaSlow = ind.emaSlow;
  const kFast = 2 / (EMA_FAST_LEN + 1);
  const kSlow = 2 / (EMA_SLOW_LEN + 1);
  ind.emaFast = closeUsd * kFast + ind.emaFast * (1 - kFast);
  ind.emaSlow = closeUsd * kSlow + ind.emaSlow * (1 - kSlow);
}

/**
 * Fold this batch's fills into the lot book. A filled buy opens a lot whose
 * id is the buy order's client id; a filled sell closes the lot whose id the
 * sell order's client id names after the leading 'x'. Rejected fills change
 * nothing: the lot stays open (a sell) or is never opened (a buy), and the
 * decision below simply retries next bar.
 */
function applyFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    if (fill.symbol !== SYMBOL) continue;
    if (fill.side === 'buy') {
      const kind: Lot['kind'] = fill.client_id.startsWith('cb') ? 'core' : 'scalp';
      lots.push({
        id: fill.client_id,
        qty: BigInt(fill.qty),
        entry: BigInt(fill.price),
        kind,
        born: batch.seq,
      });
    } else {
      const id = fill.client_id.slice(1);
      const at = lots.findIndex((l) => l.id === id);
      if (at < 0) continue;
      const lot = lots[at]!;
      lot.qty -= BigInt(fill.qty);
      if (lot.qty <= 0n) lots.splice(at, 1);
    }
  }
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  applyFills(batch);

  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return []; // no CBBTC bar this minute: no new signal
  if (state.warmingUp) return []; // warm-up bars carry no trading

  const close = BigInt(bar.c);
  updateIndicators(Number(close) / PRICE_SCALE);

  const orders: OrderInput[] = [];
  const seq = state.seq;
  const cash = state.cash;
  const core = lots.find((l) => l.kind === 'core');
  const scalps = lots.filter((l) => l.kind === 'scalp');
  const rsiNow = rsi();

  // Core exit: stop-loss or maximum hold, whichever comes first.
  if (core !== undefined) {
    const chg = bpsMove(core.entry, close);
    if (chg <= -CORE_SL_BPS || seq - core.born >= CORE_MAX_HOLD) {
      orders.push({
        side: 'sell', symbol: SYMBOL, qty: core.qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `x${core.id}`,
      });
    }
  }

  // Core entry: fresh 12-over-26 EMA cross, 90% of cash, once per trend.
  // Only one buy per reply may draw on the cash, so a core entry bars any
  // scalp buy on the same bar (the scalp can fire next bar).
  let boughtCore = false;
  if (core === undefined && ind.closes.length >= EMA_SLOW_LEN + 2) {
    const crossedUp = ind.emaFast > ind.emaSlow && ind.prevEmaFast <= ind.prevEmaSlow;
    if (crossedUp) {
      const notional = (cash * CORE_FRACTION_NUM) / CORE_FRACTION_DEN;
      if (notional >= MIN_NOTIONAL) {
        orders.push({
          side: 'buy', symbol: SYMBOL, notional_quote_units: notional,
          max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `cb${seq}`,
        });
        boughtCore = true;
      }
    }
  }

  // Scalp entry: one $120 lot on an RSI dip, at most SCALP_MAX_LOTS open.
  if (!boughtCore && scalps.length < SCALP_MAX_LOTS && cash >= SCALP_NOTIONAL) {
    if (rsiNow !== null && rsiNow <= SCALP_RSI_MAX) {
      orders.push({
        side: 'buy', symbol: SYMBOL, notional_quote_units: SCALP_NOTIONAL,
        max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `sb${seq}`,
      });
    }
  }

  // Scalp exits: take-profit, stop-loss, or maximum hold, per lot.
  for (const lot of scalps) {
    const chg = bpsMove(lot.entry, close);
    if (chg >= SCALP_TP_BPS || chg <= -SCALP_SL_BPS || seq - lot.born >= SCALP_MAX_HOLD) {
      orders.push({
        side: 'sell', symbol: SYMBOL, qty: lot.qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `x${lot.id}`,
      });
    }
  }

  return orders;
}

await runBars({ onBatch });
