# Reserve-boundary ladder — pump.fun 6h paper replay

[![competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/mikeytenji/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/mikeytenji/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for make.fun's `pumpfun-replay`
template (`pumpfun-forward-6h`, ranked by net PnL). Paper money
only; no real funds are traded.

## How it works

The harness opens with a hello (bankroll, caps, fees), then streams
one batch per slot with that slot's curve events, marks and fills;
the bot answers each batch with the orders decided on that slot.
Decisions use only data already delivered, and nothing reads a
clock, the environment or a random source, so two runs over the
same stream produce identical orders.

- **Seeds** go to very young curves (at most 50 slots old) that
  already hold a meaningful real SOL reserve (16-45 SOL), reached
  through a handful of distinct buyers with the creator barely
  buying and never selling — organic launches with real supply
  behind them, not bundled rugs or late tops.
- **Adds concentrate**: after a seed has confirmed for 25 slots,
  the bot adds nearly every batch at 90% of the per-batch reserve
  cap, mainly into the held curve with the deepest recorded
  reserve. Position size is keyed to current equity, so banked
  profit compounds into later ladders instead of sitting idle,
  while a small cash buffer keeps transaction fees from stranding
  an exit.
- **Cuts** trigger when a seed fails to grow its recorded reserve
  2.5x within 850 slots, collapses to half its recorded peak, goes
  stale, or outlives the maximum hold. Exits are sliced so each
  slice's proceeds stay within 85% of the real reserve it fills
  against; one oversized sell would simply be refused by the
  curve.
- **Harvest**: once the recorded reserve reaches 55 SOL (or the
  real token side is drained), the bot skims a 1.5% micro-chunk
  every batch, clamped to the reserve, banking profit while a core
  position rides toward completion.
- **Probes**: small 0.02 SOL round trips on liquid curves, paced
  across the window, keep the distinct-coin guardrail fed if the
  main ladder touches too few coins.

## Layout

- `main.ts` — the strategy (run by the grader as `node main.ts`)
- `vendor/makefun-bot.ts` — the official replay SDK shim, vendored
- `LICENSE` — MIT
