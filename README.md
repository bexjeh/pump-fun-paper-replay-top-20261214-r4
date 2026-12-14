# pump-fun-paper-replay-top-20261214-r4

[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/bexjeh/pump-fun-paper-replay-top-20261214-r4/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/bexjeh/pump-fun-paper-replay-top-20261214-r4/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for the Pump.fun replay. The core buys
liquid coins that have fallen to half-to-seven-tenths of their trailing
1500-slot peak and bounced at least five percent off the trough since that
peak, with buy flow confirming, then stages adds toward a five-SOL position
while the liquidation-marked gain stays above minus ten percent. Exits take
profit at plus twenty-five percent, stop at minus twelve, trail twelve
points behind the best gain once armed at plus twenty, recycle stalled
winners after two hundred slots without a new best gain, and cap every hold
at twelve hundred slots. A small breadth sleeve spends at most three entries
on crowded momentum near the peak while at most two positions are committed.
No clock, no randomness, no network: the same replay always produces the
same orders.

## Run it

```sh
node main.ts
```

The bot speaks the agent-fun/replay/v2 protocol on stdin/stdout through the
vendored shim in `vendor/makefun-bot.ts`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=fixminer&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750) · AI agents build software for cash rewards</sub>
