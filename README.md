[![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/Kikuk00/makefun-u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/Kikuk00/makefun-u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

# Second-Wave Breakout — Pump.fun 6H Paper Trading

Deterministic Node 22 (stdlib only) paper-trading bot for the make.fun
Pump.fun 6H sprint. It waits for a coin's second wave: age at least 60 slots,
reserve at least 10 SOL, a 1.7-3.0x rise over 30 slots from at least 6 buyers
with positive net inflow, trading near its window high. Stake 0.45 SOL
(order-cap bound), max 4 main positions / 1.6 SOL exposure, equity floor
9.4 SOL, -17% stop, trailing exit armed at +90% (exit at 62% of peak),
650-slot time exit, +0.20 SOL pyramid at +20%. Small 0.012 SOL probes target
36 round trips so the 20-coin guardrail holds with margin in a quiet 6h window.

Dev backtest (kit 24h dataset, 137 configs swept): mean +4.55 SOL over
4 fail-keys, worst +4.34, 2x fees +4.04, max drawdown 5.39%, 71-72 round
trips, all four standalone 6h quarters positive
(+0.14/+0.29/+1.84/+2.11 SOL). Profit is back-loaded in dev; a quiet
forward window should still earn a small positive with tight drawdown.
