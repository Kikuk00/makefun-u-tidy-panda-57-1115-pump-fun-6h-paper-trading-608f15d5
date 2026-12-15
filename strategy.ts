// Second-wave breakout strategy for the pump.fun 6h paper sprint.
//
// Idea: skip the chaotic first seconds of a coin's life. Wait until a curve is
// mature (>= 60 slots old, >= 10 SOL of real reserve) and then shows a fresh,
// broad-based second wave: price up 70%-200% over the last 30 slots (a rise
// past 3x in one window is chasing, not a second wave), at least 6
// distinct buyers in that window, net SOL inflow, and price still near the
// window high (not already rolling over). Take only the single best candidate
// per batch, size 0.45 SOL (capped at 99.5% of the per-order size cap, so on
// a 10-45 SOL reserve curve the 1% cap is what actually sizes the trade), at
// most 4 main positions and 1.6 SOL of main exposure, and stop opening new
// mains once marked equity falls under 9.4 SOL.
//
// Exits are asymmetric: -17% stop, no fixed take-profit, a trailing stop that
// arms at +90% and exits 38% below the peak mark, a 650-slot time exit, and
// one +0.20 SOL pyramid add at +20%. Winners are allowed to run; losers are
// cut quickly.
//
// Guardrail: the competition needs round trips of >= 0.01 SOL on >= 20 coins.
// Main trades alone may not reach that in 6 hours, so the fifth position slot
// runs paced 0.012 SOL "probes" on liquid, calm coins (bought, held ~60
// slots, sold) until ~36 distinct coins have round-tripped. Probes are kept
// small and on deep curves so their expected cost is roughly the fees.
//
// Deterministic: no clock, no environment, no randomness. All state derives
// from the batches the harness sends.
//
// Tuning evidence (kit dev dataset, 137 configs swept, pilot sim): this
// config averaged +4.55 SOL over 4 fail-keys (worst +4.34, 2x fees +4.04)
// at 5.39% max drawdown with 71-72 round trips; all four standalone 6h
// quarters were positive. Single-parameter micro-peaks (rise 1.68x,
// pyramid 0.22) were rejected as single-coin noise in favour of this
// flatter, tighter-drawdown point.

import type { Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const sol = (x: number): bigint => BigInt(Math.round(x * 1e9));

// ---- main (second-wave) parameters
const MIN_AGE_SLOTS = 60;
const MIN_RESERVE = sol(10);
const LOOKBACK = 30; // slots for the breakout window
const MIN_RISE = 1.7; // price now / price LOOKBACK slots ago
const MAX_RISE = 3.0; // past this the move is already gone; do not chase
const MIN_BUYERS = 6; // distinct buyers inside the window
const NEAR_HIGH = 0.92; // price >= this fraction of the window high
const STAKE = sol(0.45);
const MIN_STAKE = sol(0.09);
const MAX_MAIN = 4;
const MAX_EXPOSURE = sol(1.6);
const EQUITY_FLOOR = sol(9.4);
const STOP_RATIO = 0.83;
const TRAIL_ARM = 1.9;
const TRAIL_GIVEBACK = 0.62; // exit at 62% of peak ratio once armed
const TIME_EXIT_SLOTS = 650;
const PYRAMID_AT = 1.2;
const PYRAMID_SIZE = sol(0.2);
const ENTRY_COOLDOWN = 5; // slots between main entries

// ---- probe (guardrail) parameters
const PROBE_SIZE = sol(0.012);
const PROBE_TARGET_TRIPS = 36;
const PROBE_HOLD_SLOTS = 60;
const PROBE_MIN_RESERVE = sol(1.5);
const PROBE_FIRST_AT = 100; // elapsed slots before the first probe
const PROBE_INTERVAL = 600; // paced spacing between probe starts
const PROBE_LAST_START = 50_000; // elapsed slots; final window is ~6h

interface Sample {
  slot: number;
  price: number;
}
interface TradeMark {
  slot: number;
  user: string;
  isBuy: boolean;
  solAmount: number; // SOL units, float is fine for flow sums
}
interface CoinWatch {
  firstSeen: number;
  samples: Sample[];
  trades: TradeMark[];
  lastTradeSlot: number;
}
interface Held {
  kind: 'main' | 'probe';
  entrySlot: number;
  peakRatio: number;
  pyramided: boolean;
  sellSent: boolean;
  sellAttempts: number;
}

export function createStrategy(): Bot {
  const watch = new Map<string, CoinWatch>();
  const held = new Map<string, Held>();
  const mainTraded = new Set<string>();
  const boughtBig = new Set<string>(); // filled buys >= 0.01 SOL
  const soldAfter = new Set<string>(); // filled sells on those mints
  let firstSlot = -1;
  let lastMainEntrySlot = -1_000_000;
  let nextProbeAt = PROBE_FIRST_AT;
  let probeInFlight = false;

  const priceOf = (state: BotState, mint: string): number => {
    const c = state.curves.get(mint);
    if (c === undefined || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  };

  // Mark value / cost for a held position, using curve spot price.
  const ratioOf = (state: BotState, mint: string): number => {
    const pos = state.positions.get(mint);
    const c = state.curves.get(mint);
    if (pos === undefined || c === undefined || pos.cost_lamports === 0n) return 1;
    if (c.virtual_token_reserves === 0n) return 1;
    const value =
      (Number(pos.token_amount) * Number(c.virtual_quote_reserves)) /
      Number(c.virtual_token_reserves);
    return value / Number(pos.cost_lamports);
  };

  const equity = (state: BotState): bigint => {
    let total = state.cash;
    for (const [mint, pos] of state.positions) {
      const c = state.curves.get(mint);
      if (c === undefined || c.virtual_token_reserves === 0n) continue;
      const value =
        (Number(pos.token_amount) * Number(c.virtual_quote_reserves)) /
        Number(c.virtual_token_reserves);
      total += BigInt(Math.max(0, Math.floor(value)));
    }
    return total;
  };

  const pendingMints = (state: BotState): Set<string> => {
    const s = new Set<string>();
    for (const p of state.pending.values()) s.add(p.order.mint);
    return s;
  };

  const roundTrips = (): number => {
    let n = 0;
    for (const m of boughtBig) if (soldAfter.has(m)) n += 1;
    return n;
  };

  return {
    onBatch(state, batch) {
      const slot = batch.slot;
      if (firstSlot < 0) firstSlot = slot;
      const elapsed = slot - firstSlot;
      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      let free = state.freeCashLamports();
      const pending = pendingMints(state);

      // ---- learn from fills: guardrail accounting + probe bookkeeping
      for (const f of batch.fills) {
        if (f.status !== 'filled') {
          const h = held.get(f.mint);
          if (f.side === 'sell' && h !== undefined) {
            // A refused/failed exit must not jam the position: allow a retry
            // next batch, at wider slippage (see sellAttempts below).
            h.sellSent = false;
            h.sellAttempts += 1;
          }
          if (f.side === 'buy' && h !== undefined && !state.positions.has(f.mint)) {
            // Entry never landed (slippage/failed tx): free the slot. A main
            // mint stays in mainTraded so we do not chase the same spike.
            if (h.kind === 'probe') probeInFlight = false;
            held.delete(f.mint);
          }
          continue;
        }
        if (f.side === 'buy' && BigInt(f.quote_lamports) >= sol(0.01)) boughtBig.add(f.mint);
        if (f.side === 'sell' && boughtBig.has(f.mint)) soldAfter.add(f.mint);
      }

      // ---- ingest events into per-coin watch state
      const touched = new Set<string>();
      for (const e of batch.events) {
        let w = watch.get(e.mint);
        if (w === undefined) {
          w = { firstSeen: e.slot, samples: [], trades: [], lastTradeSlot: e.slot };
          watch.set(e.mint, w);
        }
        if (e.event === 'TradeEvent') {
          w.lastTradeSlot = e.slot;
          w.trades.push({
            slot: e.slot,
            user: e.user,
            isBuy: e.is_buy,
            solAmount: Number(BigInt(e.sol_amount)) / 1e9,
          });
          touched.add(e.mint);
        }
      }
      for (const mint of touched) {
        const w = watch.get(mint)!;
        const p = priceOf(state, mint);
        if (p > 0) {
          const last = w.samples[w.samples.length - 1];
          if (last !== undefined && last.slot === slot) last.price = p;
          else w.samples.push({ slot, price: p });
        }
        // prune history beyond what the signals need
        while (w.samples.length > 0 && w.samples[0]!.slot < slot - 90) w.samples.shift();
        while (w.trades.length > 0 && w.trades[0]!.slot < slot - 45) w.trades.shift();
      }
      // forget long-dead coins we do not hold, to bound memory
      if (watch.size > 4000) {
        for (const [mint, w] of watch) {
          if (slot - w.lastTradeSlot > 3000 && !held.has(mint)) watch.delete(mint);
        }
      }

      // ---- reconcile held records with the account
      for (const [mint, h] of held) {
        if (!state.positions.has(mint) && !pending.has(mint)) {
          if (h.kind === 'probe') probeInFlight = false;
          held.delete(mint);
        }
      }

      // ---- exits and pyramid adds for held positions
      let mainCount = 0;
      let mainExposure = 0n;
      for (const [mint, h] of held) {
        if (h.kind !== 'main') continue;
        if (state.positions.has(mint) || pending.has(mint)) mainCount += 1;
        const pos = state.positions.get(mint);
        if (pos !== undefined) mainExposure += pos.cost_lamports;
      }
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy' && held.get(p.order.mint)?.kind === 'main') {
          mainExposure += BigInt(p.order.quote_lamports);
        }
      }

      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined || pending.has(mint) || h.sellSent) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const ratio = ratioOf(state, mint);
        if (ratio > h.peakRatio) h.peakRatio = ratio;
        const age = slot - h.entrySlot;
        let exit = false;
        if (h.kind === 'probe') {
          exit = age >= PROBE_HOLD_SLOTS || ratio <= 0.93 || ratio >= 1.15;
        } else {
          exit =
            ratio <= STOP_RATIO ||
            age >= TIME_EXIT_SLOTS ||
            (h.peakRatio >= TRAIL_ARM && ratio <= h.peakRatio * TRAIL_GIVEBACK);
        }
        if (exit && orders.length < orderCap && free >= txFee) {
          // Escalate slippage on each refused exit so a stop/probe sell
          // eventually lands instead of riding a dead coin to flattening.
          const base = h.kind === 'main' ? 3000 : 800;
          const slippage = Math.min(10_000, base + h.sellAttempts * 2500);
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: slippage,
          });
          h.sellSent = true;
          free -= txFee;
          continue;
        }
        // one pyramid add on a main that is working
        if (
          h.kind === 'main' &&
          !h.pyramided &&
          ratio >= PYRAMID_AT &&
          age >= 10 &&
          orders.length < orderCap
        ) {
          const cap = state.maxBuyLamports(mint);
          let size = PYRAMID_SIZE;
          const capSize = (cap * 995n) / 1000n;
          if (size > capSize) size = capSize;
          if (
            size >= sol(0.02) &&
            mainExposure + size <= MAX_EXPOSURE + PYRAMID_SIZE &&
            free >= size + txFee
          ) {
            orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: 1200 });
            h.pyramided = true;
            mainExposure += size;
            free -= size + txFee;
          }
        }
      }

      const committed = state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length;
      const positionCap = state.hello.caps.max_open_positions;

      // ---- main entry: best second-wave candidate touched this batch
      if (
        mainCount < MAX_MAIN &&
        committed < positionCap &&
        slot - lastMainEntrySlot >= ENTRY_COOLDOWN &&
        equity(state) >= EQUITY_FLOOR &&
        orders.length < orderCap
      ) {
        let bestMint: string | null = null;
        let bestScore = -Infinity;
        for (const mint of touched) {
          if (held.has(mint) || mainTraded.has(mint) || pending.has(mint)) continue;
          const curve = state.curves.get(mint);
          const w = watch.get(mint);
          if (curve === undefined || w === undefined || curve.complete) continue;
          const born = curve.created_slot ?? w.firstSeen;
          if (slot - born < MIN_AGE_SLOTS) continue;
          if (curve.real_quote_reserves < MIN_RESERVE) continue;
          const price = priceOf(state, mint);
          if (price <= 0) continue;
          // price ~LOOKBACK slots ago: latest sample at or before slot-LOOKBACK
          let base = 0;
          let high = 0;
          for (const s of w.samples) {
            if (s.slot <= slot - LOOKBACK) base = s.price;
            if (s.slot >= slot - LOOKBACK && s.price > high) high = s.price;
          }
          if (base <= 0 || high <= 0) continue;
          const rise = price / base;
          if (rise < MIN_RISE || rise > MAX_RISE) continue;
          if (price < high * NEAR_HIGH) continue;
          const buyers = new Set<string>();
          let netFlow = 0;
          for (const t of w.trades) {
            if (t.slot < slot - LOOKBACK) continue;
            if (t.isBuy) {
              buyers.add(t.user);
              netFlow += t.solAmount;
            } else {
              netFlow -= t.solAmount;
            }
          }
          if (buyers.size < MIN_BUYERS || netFlow <= 0) continue;
          const cap = state.maxBuyLamports(mint);
          if ((cap * 995n) / 1000n < MIN_STAKE) continue;
          // score: breakout strength, breadth, and flow, mildly preferring depth
          const score =
            Math.log(rise) * 2 +
            Math.min(buyers.size, 40) / 40 +
            Math.min(netFlow, 20) / 20 +
            Math.min(Number(curve.real_quote_reserves) / 1e9, 80) / 400;
          if (score > bestScore) {
            bestScore = score;
            bestMint = mint;
          }
        }
        if (bestMint !== null) {
          const cap = state.maxBuyLamports(bestMint);
          let size = STAKE;
          const capSize = (cap * 995n) / 1000n;
          if (size > capSize) size = capSize;
          if (mainExposure + size <= MAX_EXPOSURE && free >= size + txFee) {
            orders.push({ side: 'buy', mint: bestMint, quote_lamports: size, max_slippage_bps: 1200 });
            held.set(bestMint, {
              kind: 'main',
              entrySlot: slot,
              peakRatio: 1,
              pyramided: false,
              sellSent: false,
              sellAttempts: 0,
            });
            mainTraded.add(bestMint);
            lastMainEntrySlot = slot;
            free -= size + txFee;
          }
        }
      }

      // ---- probe entry: paced, one at a time, until the guardrail is covered
      const trips = roundTrips();
      const probeDue =
        trips < PROBE_TARGET_TRIPS &&
        elapsed >= nextProbeAt &&
        elapsed <= PROBE_LAST_START &&
        !probeInFlight;
      if (
        probeDue &&
        state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length < positionCap &&
        orders.length < orderCap &&
        free >= PROBE_SIZE + txFee
      ) {
        let bestMint: string | null = null;
        let bestScore = -Infinity;
        // Search every recently-active coin, not just this batch's: in a
        // quiet batch the touched set may hold no calm liquid candidate and
        // the guardrail pacing would slip.
        for (const [mint, w0] of watch) {
          if (slot - w0.lastTradeSlot > 150) continue;
          if (held.has(mint) || pending.has(mint)) continue;
          if (boughtBig.has(mint) && soldAfter.has(mint)) continue; // already counts
          const curve = state.curves.get(mint);
          const w = watch.get(mint);
          if (curve === undefined || w === undefined || curve.complete) continue;
          if (curve.real_quote_reserves < PROBE_MIN_RESERVE) continue;
          const born = curve.created_slot ?? w.firstSeen;
          if (slot - born < 30) continue;
          if (state.maxBuyLamports(mint) < PROBE_SIZE) continue;
          const price = priceOf(state, mint);
          if (price <= 0) continue;
          let base = 0;
          for (const s of w.samples) if (s.slot <= slot - LOOKBACK) base = s.price;
          const drift = base > 0 ? price / base : 1;
          if (drift < 0.7 || drift > 1.8) continue; // avoid collapsing/exploding coins
          let recent = 0;
          for (const t of w.trades) if (t.slot >= slot - LOOKBACK) recent += 1;
          if (recent < 1) continue;
          const score = Math.min(Number(curve.real_quote_reserves) / 1e9, 100) - Math.abs(drift - 1.05) * 50;
          if (score > bestScore) {
            bestScore = score;
            bestMint = mint;
          }
        }
        if (bestMint !== null) {
          orders.push({ side: 'buy', mint: bestMint, quote_lamports: PROBE_SIZE, max_slippage_bps: 500 });
          held.set(bestMint, {
            kind: 'probe',
            entrySlot: slot,
            peakRatio: 1,
            pyramided: true,
            sellSent: false,
            sellAttempts: 0,
          });
          probeInFlight = true;
          nextProbeAt = elapsed + PROBE_INTERVAL;
          free -= PROBE_SIZE + txFee;
        } else {
          nextProbeAt = elapsed + 60; // retry soon; no calm liquid coin this batch
        }
      }

      return orders;
    },
  };
}
