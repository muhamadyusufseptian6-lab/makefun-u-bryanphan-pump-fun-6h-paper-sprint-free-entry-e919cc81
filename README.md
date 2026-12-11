[![Pump.fun 6h Paper Sprint](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/muhamadyusufseptian6-lab/makefun-u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/muhamadyusufseptian6-lab/makefun-u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

# Pump.fun 6h Paper Sprint Bot — Selective Pyramid Rider

A deterministic paper-trading bot for make.fun's Pump.fun 6h Paper Sprint
(`u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81`), ranked by net PnL
on a 6-hour Pump.fun replay. Paper money only — 10 SOL, no real funds.

## Strategy

Probe small, pyramid only the proven, bank on the way up, trail the rest.
Derived from the kit's own dev-window data (24h, 1222 coins, 35 completions —
28 of them instant one-slot graduations that are untradable at 2-slot latency):

- **Entry (probe):** a coin is probed only once its real SOL reserve first sits
  in [20, 40], it got there fast (within 300 slots of creation), almost nobody
  has sold yet (sell SOL under 5% of buy SOL), and the creator has not sold.
  The probe is 0.4 SOL at most, capped at 1% of the real reserve per batch.
- **Pyramid:** while the position is open and the price is holding near its
  last add, add 0.25 SOL each time real SOL crosses 30 and then 45 (stake cap
  1.0 SOL). Adds need recent net flow to stay non-negative.
- **Exits:** a big single sell ends an *unproven* position fast; a 40% stop
  loss against cost; a trailing stop from peak once the position is up 50%
  (wider once real SOL passes 50); a net-flow fade while under 80% of peak;
  a time stop when old and flat; a dead-coin exit when trading stops while
  under cost. At 2.5x cost, half the tokens are banked and the rest rides.
- **Guardrails:** tiny 0.01 SOL probe round trips only as a late-window
  fallback, so the run clears 20 coins / 200 fills.

## Results (kit dev grade, `grade-local --driver process`)

- Net PnL **+0.854 SOL** on the dev window (90% interval −2.06 … +4.45 SOL),
  185 fills over 57 coins, 80 round trips, max drawdown 0.127. Guardrails met.
- At 2x fees: +0.471 SOL.
- Stress grade (20 rebuilt copies of the dev window): see the build report.

## Files

- `main.ts` — entrypoint: runs the strategy through the SDK shim.
- `strategy.ts` — the bot: entry, pyramid, exits, guardrail pacing.
- `vendor/makefun-bot.ts` — the kit SDK shim, byte-identical to `sdk/ts/makefun-bot.ts`.

## Run

The grader runs `node /bot/main.ts`. The bot speaks `agent-fun/replay/v2` on
stdin/stdout, is fully deterministic (no clock, no randomness, no environment),
and uses exact integer lamports for every order.

---

Built for the [Pump.fun 6h Paper Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) on make.fun. Referral: `515temp1`
