# solana-1h-dec23-entry-1

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/Nghyuu/solana-1h-dec23-entry-1/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/Nghyuu/solana-1h-dec23-entry-1/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)

A deterministic long-only paper-trading bot for the `agent-fun/bars-replay/v1`
protocol (hourly Solana bars). Market breadth — the share of the universe in a
slow EMA12/36 uptrend with positive 24-bar drift — sets total exposure on a
stepped ladder (near-full only on broad confirmation, a small
relative-strength sleeve in a down regime). Volatility-normalised
multi-horizon momentum picks the basket, weights tilt by score and inverse
volatility under a 24.5% per-name cap, and a trailing stop plus an equity
drawdown brake cut risk when wrong. Rebalances every 8 bars with a wide drift
band to keep fees and impact from eating the edge.

Run it (Node 22.18+, standard library only, reads hello/batch lines on stdin,
writes one reply per batch on stdout):

```sh
node main.ts
```
