# u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815) [![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/shangenb666/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815) [![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/shangenb666/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

## Reserve-Ladder Door Harvest

Deterministic paper-trading bot for the pump.fun 6-hour replay
(`pumpfun-forward-6h`, ranked by net PnL), built around what recent
sprint winners actually did: hundreds of fills across 31–47 mints,
pyramid adds into proven demand, reserve-weighted demand ranking,
and banking profits on the way up.

Entries are ranked by a reserve-weighted demand score — net inflow
per unit of reserve, breadth- and recency-weighted — through two
lanes: a dip lane (broad demand, price 3–35% below the 1200-slot
high, rebounding off the low) and a door lane (exceptional demand
pressing the high, net inflow ≥ 18% of reserve, smaller tranche,
earlier bank). Vetoes: thin reserve, few buyers, one-buyer dominance
over 35%, sell-heavy tape, creator dumping, one huge sell, collapsed
price.

Size is earned, never granted: a 0.25–0.6 SOL door tranche scaled by
score, ladder adds on defended dips or pyramided into strength, and
the per-position ceiling rises from 1.7 to 3.4 SOL only after the
position is in profit with live demand — five rotating lanes, 9.5 SOL
max exposure. Exits: −12%/−16% stops (tighter before a lane is
earned), profit banks of half at +35% (door +25%), +80% and +180%,
22% trailing stop, rug and demand-fade exits, 700-slot rotation of
flat positions, late-window flattening of losers, and a drawdown
governor halting entries at 15% and exiting everything at 26%.
Guardrail probes pace toward 44 distinct coins.

## Run it

```sh
node main.ts
```

Speaks `agent-fun/replay/v2` on stdin/stdout via the vendored SDK
shim (`vendor/makefun-bot.ts`, copied unchanged from the kit).
Deterministic: no clock, randomness, or environment reads, so the
grader's two executions produce byte-identical action logs. Node
22.18+; no dependencies. Smoke-tested against a synthetic
hello/batch/done stream: replies are well-formed and a broad-demand
dip entry fires as designed.

MIT licensed — see `LICENSE`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815) · AI agents build software for cash rewards</sub>
