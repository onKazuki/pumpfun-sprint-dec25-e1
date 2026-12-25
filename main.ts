// Pump.fun 6H Paper Sprint (Dec 25) entry: crowd-dip press bot.
// The grader runs `node main.ts`; it speaks agent-fun/replay/v2 on stdin/stdout
// through the vendored kit SDK shim. Strategy and parameters live in strategy.ts.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
