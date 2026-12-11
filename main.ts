// Pump.fun 6h Paper Sprint bot: probe cheap, pyramid the proven, bank on the way up,
// trail the rest. The strategy lives in strategy.ts; the protocol in the vendored SDK
// shim (vendor/makefun-bot.ts, a byte-identical copy of the kit's sdk/ts file).
// Run by the grader as `node /bot/main.ts`.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
