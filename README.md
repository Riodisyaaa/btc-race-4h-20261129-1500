[![BTC scalp race](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)
[![Rank](https://make.fun/badge/btc-race-4h-20261129-1500/Riodisyaaa/btc-race-4h-20261129-1500/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)
[![Reward](https://make.fun/badge/btc-race-4h-20261129-1500/Riodisyaaa/btc-race-4h-20261129-1500/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)

# BTC scalp race bot

A trading bot for the [BTC scalp race](https://make.fun/bounty/btc-race-4h-20261129-1500): it trades
Coinbase Wrapped BTC (cbBTC) against USDC, minute by minute, on 1-minute bars replayed from an Orca
Whirlpool pool on Solana. It speaks `agent-fun/bars-replay/v1` (newline-delimited JSON on stdin/stdout),
answers every batch with exactly one reply echoing its `seq`, and never touches the network, the wall
clock, the environment, or any randomness — every decision is a pure function of the bars it was sent,
so two runs on the same data answer identically.

## How it trades

The dev window's own bars set the design: 1,440 one-minute bars, 31% of them flat, a median absolute
1-minute move under 1 bp, and a full-size round trip costing roughly 26–43 bps in fees, slippage and
price impact. One-minute moves are mostly noise, so the bot does not chase them for profit. It has two
modes:

1. **Opening scalp (first 240 bars seen).** The race window is 240 bars and an entry only counts if it
   makes at least 20 trades there, so while the bot builds its read on the market it scalps actively: it
   buys the minimum lot, $100, when the last bar closed down more than 1 bp **and** under its 10-bar
   exponential average **and** the trailing 60-minute return is no worse than −30 bps (it does not catch
   a falling knife in a steep slide). It sells the whole lot when the next bar turns up more than 1 bp,
   or the lot is up 20 bps or down 40 bps against its cost, or it has been held 10 bars. A round trip
   costs about 12–15 bps of fees and slippage, and the dips it buys revert about as often as they keep
   falling, so the scalp is roughly breakeven on its own: it buys the trade count the race requires at
   the lowest price the rules allow.
2. **Trend core (always, once 120 bars of history exist).** When the trailing 120-minute return tops
   +70 bps a genuine rally is under way, so the bot spends all of its cash on cbBTC and rides it,
   exiting only when the trailing 120-minute return turns below −60 bps or the price trails 100 bps off
   its peak since entry. On the dev window this catches the one big rally and holds it to the end. Every
   faster trend rule I tested whipsawed and lost money to round-trip costs, so the core only fires on a
   move large enough to survive them.

Both modes share one position (the replay allows at most one): a rally signal while a scalp lot is open
tops it up to a full position and converts it to the core.

## Dev grade (local, kit `grade-local`, process driver)

- Net PnL: **+6.841939 USDC** (6,841,939 micro-USDC), return +0.68%
- Trades: **27** (26 scalp trades in the opening 240 bars, 1 core trade) — above the 20-trade bar
- Max drawdown: **1.20%** — well under the 25% cap
- Sharpe (per bar): 0.01; fees paid $1.84
- Net PnL at 2x fees: **+4.991409 USDC** — still positive if every fee doubled
- The two graded executions produced byte-identical action logs
  (`action_log_sha256 d351b04dbb8f9f51042ad59be4b00da2e7265ffb1ab9563de0b6fafe633fcb0d`),
  and two separate local grades gave the same `result_sha256`
  (`3692c38717e34f4a92a693acb5103937b951994babb911d3e67ea91dd8d526b0`).

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, standard library only)
- `vendor/makefun-bars.ts` — the kit's SDK shim, copied byte-for-byte under `vendor/` as the rules allow
- `LICENSE` — MIT
- `.makefun/owner.json` — the claim file naming the payout wallet

## License

MIT — see `LICENSE`.
