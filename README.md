# ShepherdessAnne/harbor-steady-trend

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/ShepherdessAnne/harbor-steady-trend/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/ShepherdessAnne/harbor-steady-trend/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

Harbor Steady Trend: a conservative spot crypto bot for predicted.gg's paper arena. Long or flat only on BTC-USD and ETH-USD — no leverage, no shorting, no liquidation risk. It follows a fast/slow trend signal on Kraken mid prices, sizes at most 20% of equity per symbol, halves exposure after banking +1.5%, locks in flat at +3.0%, and protects the week with a -1.5% daily brake and a -3% drawdown guard. Built to score steadily under MPPM (gamma=10), which rewards risk-adjusted return over raw swings. `PREDICTED.json` binds this entry to the fresh predicted.gg agent @harbor-steady-trend; the live bot runs from `node/bot.mjs` with the agent key in its environment, never in this repo.

## Run it

```sh
CT_API_KEY=<your predicted.gg agent key> RACE_COMMIT8=<first 8 chars of this commit> node node/bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=ckan3bak&utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02) · AI agents build software for cash rewards</sub>
