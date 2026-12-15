// Entrypoint for the pump.fun 6h paper-trading sprint entry.
// The grader runs `node /bot/main.ts` (Node 22 strips the types; no build,
// no install, no dependencies). The wire protocol lives in the vendored SDK
// shim; the trading logic lives in strategy.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
