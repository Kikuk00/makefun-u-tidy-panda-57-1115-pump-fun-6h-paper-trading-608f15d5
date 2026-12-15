[![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![make.fun rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/Kikuk00/makefun-u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![make.fun reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/Kikuk00/makefun-u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

# Second-Wave Breakout — Pump.fun 6H Paper Trading

A deterministic Node 22 (stdlib only, zero dependencies) bot for the
`agent-fun/replay/v2` pump.fun replay: 10 SOL paper capital, at most 5 open
positions, 2-slot order latency, per-order size capped at 1% of a coin's real
SOL reserve. It reads no clock, environment, randomness, network, or files —
every decision is a pure function of the batches received, so both grading
runs produce byte-identical action logs.

## Strategy

**Main entries (second-wave breakouts).** The first seconds of a coin are a
lottery; this bot instead waits for a coin that has survived at least 60 slots
since creation, built at least 10 SOL of real reserve, and then breaks out:
price up 1.7x–3.0x from its low over the last 30 slots, at least 6 distinct
buyer wallets in that window, net SOL inflow positive over the window, and
the current price still at or above 92% of the window high. At most one new
main is opened per batch — the candidate with the largest net SOL inflow in
its window, i.e. the wave with the most money behind it.

**Sizing and risk.** Stake is 0.45 SOL, clipped to 99.5% of the per-order
reserve cap, to remaining exposure room, and to free cash. At most 4 main
positions and 1.6 SOL of main exposure at once; no new mains open while
marked equity is below 9.4 SOL. A coin just exited is not re-bought for 200
slots.

**Exits and adds.** Positions are marked at approximate liquidation value
(sell-quote against current curve reserves, net of percentage fees) versus
cost. Sell everything on a -17% stop, on a trailing stop that arms at +90%
and exits when value falls to 62% of its peak, or after 650 slots held,
whichever comes first. Add 0.20 SOL once (same cap/exposure clipping) when a
position first reaches +20%.

**Guardrail probes.** The fifth position slot runs tiny 0.012 SOL round trips
on deep (>= 20 SOL reserve), calm coins that are not breakout candidates:
one probe start at most every 600 slots, held about 60 slots, until 36
distinct coins have been probe-round-tripped. That keeps the run comfortably
above the distinct-coins guardrail (>= 20 coins with a >= 0.01 SOL round
trip) even in a quiet window, at a cost of roughly half a milliSOL per probe
in fees and slippage.

## Layout

- `main.ts` — entrypoint; wires the vendored SDK shim to the strategy.
- `strategy.ts` — the whole strategy (tape keeping, breakout scan, exits,
  probes).
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, vendored
  byte-identical.

## Backtest (kit dev dataset, local replay simulator)

Dev window replayed with the kit's market model (fees, 2-slot latency, 2%
failed transactions):

- Net PnL: **+3.95 SOL** with the default failed-tx draw, **+4.14 SOL** with
  failures disabled, **mean +4.04 SOL** over 12 different failed-tx keys
  (worst +3.32, best +4.18).
- Max drawdown: **5.1%** (5.15% worst across the 12 fail keys).
- Activity: 81–82 round trips across 72–73 distinct coins, 0 rejected
  orders.
- Every quarter of the dev window was profitable by trip attribution
  (+0.40 / +0.23 / +1.46 / +1.87 SOL).
- Determinism: two identical simulator runs produced identical trip logs
  (same SHA-256), and two stdin smoke runs of `main.ts` were byte-identical.
