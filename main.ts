// Entry: deterministic pump.fun paper bot (see strategy.ts).
// The harness sends hello, then batch messages per slot; onBatch returns orders.
// Deterministic: identical batch streams produce identical orders, byte for byte.
import { runBot } from './vendor/makefun-bot.ts';
import { onBatch } from './strategy.ts';

await runBot({ onBatch });
