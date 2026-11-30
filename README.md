# Surge Hunter

[![make.fun](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/aint965/6-hour-solana-memecoin-paper-trading-bot-xingchi/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/aint965/6-hour-solana-memecoin-paper-trading-bot-xingchi/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

A paper-trading bot for the [$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) competition on make.fun. It trades 10 SOL of paper money on a replay of Solana pump.fun bonding-curve data, speaking the `agent-fun/replay/v2` protocol on stdin/stdout.

## Strategy

**Surge Hunter** watches every bonding curve from its `CreateEvent` and keeps a short tape of its trades. It buys only young coins whose tape shows strong, accelerating buying:

- **Momentum entries** — over a 90-slot window: net SOL flowing in (≥ 2.5 SOL), at least 4 buys from at least 6 distinct wallets, price up 8–150% and sitting at ≥ 96% of the window high, with inflow accelerating into the newer half of the window. No cap is put on a single wallet's share of the buying: the winners are whale-driven early, and capping that share excluded them. The coin must be at least 60 slots old (the first ~24 seconds of a launch are mostly bundled dumps, but waiting 300 slots misses the run), hold 5–80 SOL of real reserves, and must not have run more than 2x from its creation price. (A dip-buying signal was tried in v1 and removed in v2: it caught falling knives. Young-launch sniping was tried in v3 and removed in v4: it flooded the run with small fee-heavy round trips.)
- **Pyramiding** — winners get small adds (0.15 SOL, up to 0.45 SOL total) only while the price keeps stepping up ≥ 5% from the last buy, the position is in profit, and net flow stays positive. False starts cost little; runners get size.
- **Ride to completion** — once a curve holds 50+ SOL of real reserves, the migration leg is near: the take-profit is disabled and only wide stops (−25%, or a 30% fall from peak) apply.
- **Exits** — take-profit (+40%; winners peak near +40–50% and reverse, so +50% and +60% both gave the gains back), stop-loss (−8%), a trailing stop (arms at +15%, exits on a 15% fall from peak value), a fade exit (net flow turns negative while under water), an exit when the creator sells, a stall exit, and a hard time limit (2000 slots). A curve that completes is never bought again.
- **No guardrail probes** — the probe round trips were removed: the run already trades ~89 coins, far above the 20-mint bar, so the probes were pure fee bleed.

**Risk controls:** at most 5 open positions, 0.15–0.45 SOL per position, at most 5 SOL of exposure at once, every buy capped at 97% of the 1%-of-real-reserve limit, and every round trip sized above the 0.01 SOL minimum.

## Measured on the dev window (24 h sample, 2–3 Nov 2026)

- Net PnL **+0.416 SOL** (+4.16%), 89 distinct coins, 109 round trips, 287 fills, win rate 12.8%, max drawdown 3.5%, fees 0.417 SOL curve + 0.031 SOL transaction. Top 3 coins made 41% of the gains; without them net PnL is −0.25 SOL.
- Stress check (20 block surrogates): median −0.55 SOL, p10 −1.46, p90 +0.32, 16 of 20 copies lost money — the dev score sits above 18 of 20 copies, so it still leans on this window's coins; the final 6-hour window is fresh data and the entry is a calculated shot at it, not a proven edge. A more dev-fitted variant (+0.49 dev, inflow 3.0 SOL, take-profit +50%) was rejected because its stress median was worse (−0.66) and its top-3 concentration higher (63%).

## Determinism

The bot is fully deterministic: no clock, no randomness, no environment reads. Coins are considered in harness delivery order and held positions in sorted mint order, so the two graded executions produce byte-identical action logs.

## Files

- `main.ts` — the whole bot. Node 22.18+ with type stripping, zero dependencies, Node builtins only (`node:readline`). Run it with `node main.ts`.
- `LICENSE` — MIT.

## Local grading

From the competition kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/this/repo --driver process
node cli/makefun.mjs grade-local --kit . --bot /path/to/this/repo --driver process --stress
```
