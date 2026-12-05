// Two Dollars, One Replay entry: mature second-wave runner bot.
// hello -> batch (orders per slot) -> done, via the vendored replay shim.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

// Orders are decided per batch slot; fills land two slots later.
await runBot(createStrategy());
