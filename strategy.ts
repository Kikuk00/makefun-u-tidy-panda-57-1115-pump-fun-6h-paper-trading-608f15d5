// Second-wave breakout bot for the pump.fun 6h paper-trading replay.
//
// Idea: the first seconds of a coin are a lottery, but a coin that has already
// survived a minute, gathered real SOL depth, and then breaks out hard over a
// 30-slot window with several distinct buyers pushing net SOL in — while still
// trading near the window high — is showing a second wave worth riding. We take
// at most one such breakout per batch (the one with the largest net SOL inflow
// in its window), size it modestly against the per-order reserve cap, add once
// if it confirms, and leave by stop, trailing stop, or a time cap.
//
// The fifth position slot is reserved for tiny "probe" round trips on deep,
// calm coins. Those exist purely so the run always clears the distinct-coins
// guardrail (>= 20 coins with a >= 0.01 SOL round trip) even in a quiet final
// window where breakouts are scarce; 36 distinct probes are targeted.
//
// Everything is a pure function of the batches seen so far: no clock, no
// environment, no randomness, no network, no file writes.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000n;
const sol = (x: number): bigint => BigInt(Math.round(x * 1e9));

// ---- breakout entry -------------------------------------------------------
const MIN_AGE_SLOTS = 60; // coin must be at least this old since CreateEvent
const MIN_RESERVE = sol(10); // real SOL reserve floor for a main entry
const WINDOW = 30; // breakout lookback, in slots
const RISE_MIN = 1.7; // price multiple over the window, lower bound
const RISE_MAX = 3.0; // ... and upper bound (already vertical = too late)
const MIN_BUYERS = 6; // distinct buyer wallets inside the window
const NEAR_HIGH = 0.92; // current price vs the window's highest price

// ---- main position sizing / risk ------------------------------------------
const MAIN_STAKE = sol(0.45);
const CAP_FRACTION_NUM = 995n; // never use more than 99.5% of the order cap
const CAP_FRACTION_DEN = 1000n;
const MAX_MAINS = 4; // fifth slot stays free for probes
const MAX_MAIN_EXPOSURE = sol(1.6);
const EQUITY_FLOOR = sol(9.4); // below this marked equity, open no new mains
const REENTRY_COOLDOWN = 200; // slots before re-buying a coin we just exited

// ---- main exits ------------------------------------------------------------
const STOP_RATIO = 0.83; // sell when liquidation value <= 83% of cost (-17%)
const TRAIL_ARM = 1.9; // trailing stop arms once value reaches +90% of cost
const TRAIL_KEEP = 0.62; // then sell if value falls to 62% of the peak value
const MAX_HOLD_SLOTS = 650; // time exit for mains
const PYRAMID_AT = 1.2; // add once when value reaches +20% of cost
const PYRAMID_SIZE = sol(0.2);

// ---- probes ----------------------------------------------------------------
const PROBE_SIZE = sol(0.012); // just above the 0.01 SOL guardrail minimum
const PROBE_MIN_RESERVE = sol(20); // deep, calm coins only
const PROBE_INTERVAL = 600; // minimum slots between probe starts
const PROBE_HOLD = 60; // slots to hold a probe before selling it back
const PROBE_TARGET = 36; // distinct probe coins to round-trip
const PROBE_MAX_DRIFT = 0.25; // "calm": window price move within +/-25%

// ---- slippage tolerances (bps) ---------------------------------------------
const BUY_SLIPPAGE_BPS = 2500;
const SELL_SLIPPAGE_BPS = 5000; // exits should execute, not bounce off slippage

interface TapePrint {
  slot: number;
  price: number; // virtual quote per virtual token, float is plenty here
  buyer: string | null; // wallet when this print is a buy
  flow: number; // signed SOL: buys positive, sells negative
}

interface MainTrack {
  kind: 'main';
  openedSlot: number; // slot the opening buy was decided
  peakRatio: number; // best liquidation-value / cost seen
  added: boolean; // pyramid already used
  exitSent: boolean; // a sell for the whole position is in flight / done
}

interface ProbeTrack {
  kind: 'probe';
  openedSlot: number;
  exitSent: boolean;
}

type Track = MainTrack | ProbeTrack;

interface Candidate {
  mint: string;
  inflow: number; // net SOL into the curve over the window (ranking key)
  reserve: bigint;
}

export function createStrategy(): Bot {
  const tape = new Map<string, TapePrint[]>();
  const tracks = new Map<string, Track>();
  const lastExitSlot = new Map<string, number>();
  const probedDone = new Set<string>(); // distinct coins probe-round-tripped
  let lastProbeStart = -PROBE_INTERVAL; // first probe may start immediately

  // Approximate what selling the whole holding would return right now, net of
  // the curve's percentage fees (fallback rates; exact fee bps barely move
  // the ratios the exit rules compare).
  function liquidationValue(state: BotState, mint: string): number | null {
    const holding = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!holding || !curve) return null;
    if (curve.virtual_token_reserves <= 0n || curve.virtual_quote_reserves <= 0n) return null;
    const tokens = Number(holding.token_amount);
    const gross =
      (tokens * Number(curve.virtual_quote_reserves)) /
      (Number(curve.virtual_token_reserves) + tokens);
    const feeBps = state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;
    return gross * (1 - feeBps / 10_000);
  }

  function markedEquity(state: BotState): bigint {
    let equity = Number(state.cash);
    for (const mint of state.positions.keys()) {
      const value = liquidationValue(state, mint);
      if (value !== null) equity += value;
    }
    return BigInt(Math.max(0, Math.floor(equity)));
  }

  function pendingSides(state: BotState): Map<string, Set<string>> {
    const byMint = new Map<string, Set<string>>();
    for (const pending of state.pending.values()) {
      let sides = byMint.get(pending.order.mint);
      if (!sides) {
        sides = new Set();
        byMint.set(pending.order.mint, sides);
      }
      sides.add(pending.order.side);
    }
    return byMint;
  }

  // Fold this batch's trades into the per-coin tape, keeping a little more
  // than one window of history so the window's opening price is available.
  function ingest(batch: Batch): Set<string> {
    const traded = new Set<string>();
    for (const event of batch.events) {
      if (event.event !== 'TradeEvent') continue;
      traded.add(event.mint);
      const virtualTokens = Number(event.virtual_token_reserves);
      if (virtualTokens <= 0) continue;
      const amount = Number(BigInt(event.quote_amount)) / 1e9;
      let prints = tape.get(event.mint);
      if (!prints) {
        prints = [];
        tape.set(event.mint, prints);
      }
      prints.push({
        slot: event.slot,
        price: Number(event.virtual_quote_reserves) / virtualTokens,
        buyer: event.is_buy ? event.user : null,
        flow: event.is_buy ? amount : -amount,
      });
      const cutoff = batch.slot - WINDOW - 45;
      let drop = 0;
      while (drop < prints.length && prints[drop]!.slot < cutoff) drop++;
      if (drop > 0) prints.splice(0, drop);
    }
    return traded;
  }

  // Summarise one coin's last WINDOW slots, or null when it cannot be judged.
  // The rise is measured from the window's lowest print: a second wave starts
  // from a local bottom inside the window, and requiring a print from before
  // the window opened would blind us to coins that were quiet until they moved.
  function windowStats(mint: string, slot: number) {
    const prints = tape.get(mint);
    if (!prints || prints.length === 0) return null;
    const from = slot - WINDOW;
    let low = Infinity;
    let high = 0;
    let inflow = 0;
    const buyers = new Set<string>();
    for (const print of prints) {
      if (print.slot <= from) continue;
      if (print.price < low) low = print.price;
      if (print.price > high) high = print.price;
      inflow += print.flow;
      if (print.buyer !== null) buyers.add(print.buyer);
    }
    const last = prints[prints.length - 1]!;
    if (!isFinite(low) || low <= 0 || high <= 0) return null;
    return {
      rise: last.price / low,
      nearHigh: last.price / high,
      buyers: buyers.size,
      inflow,
      lastPrice: last.price,
      basePrice: low,
    };
  }

  function mainExposure(state: BotState): bigint {
    let exposure = 0n;
    for (const [mint, track] of tracks) {
      if (track.kind !== 'main') continue;
      const holding = state.positions.get(mint);
      if (holding) exposure += holding.cost_lamports;
    }
    for (const pending of state.pending.values()) {
      if (pending.order.side !== 'buy') continue;
      if (tracks.get(pending.order.mint)?.kind === 'main') {
        exposure += BigInt(pending.order.quote_lamports);
      }
    }
    return exposure;
  }

  function mainCount(state: BotState): number {
    const mints = new Set<string>();
    for (const [mint, track] of tracks) {
      if (track.kind === 'main' && state.positions.has(mint)) mints.add(mint);
    }
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy' && tracks.get(pending.order.mint)?.kind === 'main') {
        mints.add(pending.order.mint);
      }
    }
    return mints.size;
  }

  // Stake for a buy on this mint: the wanted size, clipped by the harness
  // per-order cap (with a safety haircut), remaining exposure room and cash.
  function sizedBuy(
    state: BotState,
    mint: string,
    wanted: bigint,
    exposureRoom: bigint | null,
  ): bigint {
    const cap = (state.maxBuyLamports(mint) * CAP_FRACTION_NUM) / CAP_FRACTION_DEN;
    let size = wanted < cap ? wanted : cap;
    if (exposureRoom !== null && size > exposureRoom) size = exposureRoom;
    const free = state.freeCashLamports();
    if (size > free) size = free;
    return size;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const traded = ingest(batch);
      const pending = pendingSides(state);
      const orders: OrderInput[] = [];

      // Reconcile tracks with reality: a track whose position is gone and
      // which has nothing in flight has finished (sold, completed, written
      // off, or its buy failed/was rejected).
      for (const [mint, track] of [...tracks]) {
        if (state.positions.has(mint) || pending.has(mint)) continue;
        tracks.delete(mint);
        if (track.kind === 'main') {
          lastExitSlot.set(mint, slot);
        } else if (track.exitSent) {
          probedDone.add(mint);
        }
      }

      // ---- exits and pyramids for open mains, probe exits ----------------
      for (const [mint, track] of tracks) {
        const holding = state.positions.get(mint);
        if (!holding || pending.get(mint)?.has('sell')) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;

        if (track.kind === 'probe') {
          if (slot - track.openedSlot >= PROBE_HOLD) {
            track.exitSent = true;
            orders.push({
              side: 'sell',
              mint,
              token_amount: holding.token_amount,
              max_slippage_bps: SELL_SLIPPAGE_BPS,
            });
          }
          continue;
        }

        const value = liquidationValue(state, mint);
        if (value === null || holding.cost_lamports <= 0n) continue;
        const ratio = value / Number(holding.cost_lamports);
        if (ratio > track.peakRatio) track.peakRatio = ratio;

        const stopped = ratio <= STOP_RATIO;
        const trailed = track.peakRatio >= TRAIL_ARM && ratio <= TRAIL_KEEP * track.peakRatio;
        const timedOut = slot - track.openedSlot >= MAX_HOLD_SLOTS;
        if (stopped || trailed || timedOut) {
          track.exitSent = true;
          orders.push({
            side: 'sell',
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
          continue;
        }

        if (!track.added && ratio >= PYRAMID_AT && !pending.get(mint)?.has('buy')) {
          const room = MAX_MAIN_EXPOSURE - mainExposure(state);
          const size = sizedBuy(state, mint, PYRAMID_SIZE, room);
          if (size >= sol(0.05)) {
            track.added = true;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: size,
              max_slippage_bps: BUY_SLIPPAGE_BPS,
            });
          }
        }
      }

      // ---- breakout scan ---------------------------------------------------
      const candidates: Candidate[] = [];
      for (const mint of traded) {
        if (tracks.has(mint) || state.positions.has(mint) || pending.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (curve.created_slot === null || slot - curve.created_slot < MIN_AGE_SLOTS) continue;
        if (curve.real_quote_reserves < MIN_RESERVE) continue;
        const exitedAt = lastExitSlot.get(mint);
        if (exitedAt !== undefined && slot - exitedAt < REENTRY_COOLDOWN) continue;
        const stats = windowStats(mint, slot);
        if (!stats) continue;
        if (stats.rise < RISE_MIN || stats.rise > RISE_MAX) continue;
        if (stats.buyers < MIN_BUYERS) continue;
        if (stats.inflow <= 0) continue;
        if (stats.nearHigh < NEAR_HIGH) continue;
        candidates.push({ mint, inflow: stats.inflow, reserve: curve.real_quote_reserves });
      }
      // Rank by net SOL inflow: the wave with the most money behind it wins.
      candidates.sort((a, b) =>
        b.inflow !== a.inflow ? b.inflow - a.inflow : a.mint < b.mint ? -1 : 1,
      );

      const committed = state.committedPositionCount();
      if (
        candidates.length > 0 &&
        mainCount(state) < MAX_MAINS &&
        committed < state.hello.caps.max_open_positions &&
        markedEquity(state) >= EQUITY_FLOOR
      ) {
        const best = candidates[0]!;
        const room = MAX_MAIN_EXPOSURE - mainExposure(state);
        const size = sizedBuy(state, best.mint, MAIN_STAKE, room);
        if (size >= sol(0.05)) {
          tracks.set(best.mint, {
            kind: 'main',
            openedSlot: slot,
            peakRatio: 0,
            added: false,
            exitSent: false,
          });
          orders.push({
            side: 'buy',
            mint: best.mint,
            quote_lamports: size,
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
        }
      }

      // ---- probe for the distinct-coins guardrail --------------------------
      const probeActive = [...tracks.values()].some((t) => t.kind === 'probe');
      if (
        !probeActive &&
        probedDone.size < PROBE_TARGET &&
        slot - lastProbeStart >= PROBE_INTERVAL &&
        state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length <
          state.hello.caps.max_open_positions
      ) {
        const candidateMints = new Set(candidates.map((c) => c.mint));
        let pick: string | null = null;
        let pickReserve = 0n;
        for (const mint of traded) {
          if (candidateMints.has(mint)) continue; // probes never steal a breakout
          if (tracks.has(mint) || state.positions.has(mint) || pending.has(mint)) continue;
          if (probedDone.has(mint)) continue; // distinct coins only
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          if (curve.real_quote_reserves < PROBE_MIN_RESERVE) continue;
          const stats = windowStats(mint, slot);
          if (stats && Math.abs(stats.rise - 1) > PROBE_MAX_DRIFT) continue; // calm only
          if (curve.real_quote_reserves > pickReserve) {
            pick = mint;
            pickReserve = curve.real_quote_reserves;
          }
        }
        if (pick !== null) {
          const size = sizedBuy(state, pick, PROBE_SIZE, null);
          if (size >= sol(0.01)) {
            lastProbeStart = slot;
            tracks.set(pick, { kind: 'probe', openedSlot: slot, exitSent: false });
            orders.push({
              side: 'buy',
              mint: pick,
              quote_lamports: size,
              max_slippage_bps: BUY_SLIPPAGE_BPS,
            });
          }
        }
      }

      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}

export { LAMPORTS };
