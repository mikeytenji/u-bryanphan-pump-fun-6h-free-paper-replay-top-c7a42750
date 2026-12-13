# Two-tier dip-reversion paper replay bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/mikeytenji/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/mikeytenji/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic pump.fun paper-replay bot with two tiers sharing a 10 SOL
bankroll and at most five open positions. Tier A buys 0.18 SOL dips of
12-32% from the 150-slot peak on liquid curves (at least 25 SOL real
reserves) when 60-slot buy flow dominates sell flow and the price is not
still knifing down; exits use a hard stop, take-profit, an armed trailing
stop, and stale/dead-curve rules. Tier B is a 0.015 SOL filler on fresh
liquid curves, held at most 90 slots, that reaches the distinct-coin
guardrail while Tier A is capped one position below the limit. No clock,
no environment, no randomness: every decision derives from the batch
stream alone.
