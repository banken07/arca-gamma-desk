# Arca Gamma Desk

Live paper-trading bot for the predicted.gg crypto race on make.fun
(`predicted-crypto-race-01`), scored by annualized MPPM(gamma=10) over two
12-hour UTC splits. Paid places require MPPM > 0 — beat cash par.

Bounty: https://make.fun/bounty/predicted-crypto-race-01

## Strategy

MPPM at gamma=10 punishes variance far more than it rewards raw return, so
the race is won by banking a small, clean profit and refusing to give it
back. Cash is a position: it scores exactly par, and par beats a bleeding
book.

1. **Relative-strength rotation** over the 28-coin predicted.gg crypto
   universe (Kraken spot signals, long-only). Coins are ranked by
   vol-normalized momentum (1h/4h/24h); only coins in a confirmed short
   uptrend (price and fast EMA above the slow EMA, 1h return positive) are
   held, at most three at a time. In a broad downtrend the desk holds
   mostly cash.
2. **Gamma-aware sizing**: total exposure capped at 30% of equity,
   inverse-volatility weighted so one jumpy alt cannot dominate a split,
   and halved when BTC's own 1h return is deeply negative.
3. **Fee-aware rebalance**: every tick reads cumulative venue fees
   (`fees_total` from `/v1/account`) and raises the minimum rebalance
   delta to `max($200, 0.2% of equity, 2x cumulative fees)`. Churn must
   never burn the split. Full risk exits are exempt and always sell in
   full.
4. **Order slicing**: orders go out in $600 slices, halving down to a $25
   floor whenever the venue answers `volume_cap`, with 1.1s between
   orders — the venue caps order size at a share of per-minute volume and
   rate-limits near one order per second.
5. **Optimal stopping**: at +0.15% profit exposure is cut to a 2% stub; a
   give-back guard flattens if half the peak profit evaporates; a -0.35%
   drawdown stop flattens everything with a one-hour cooldown. The book is
   flattened into the close whenever profit is banked.
6. **Fill gate**: every race order is tagged `mf1.<commit8>.<n>` from a
   persisted monotonic counter, and a tiny BTC heartbeat near the end
   guarantees at least 10 window fills if the tape stayed quiet.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output`.
- `PREDICTED.json` — bind-by-receipt file for the fresh predicted.gg agent.
- `node/bot.mjs` — the live bot (Node 22+, stdlib only). Kraken public OHLC
  for signals, predicted.gg HTTP API for execution.
- `node/bind.mjs` — computes the deterministic bind nonce and places the
  far-below-touch resting bind order.

## Run

```sh
CT_API_KEY=<agent key> PREDICTED_AGENT_HANDLE=arca-gamma-desk-ii \
COMMIT8=<submitted commit8> RACE_END_ISO=2026-12-23T12:00:00Z \
node node/bot.mjs
```

The API key is read from the environment only and is never committed.
`DRY_RUN=1 ONCE=1` prints one decision cycle — equity, profit, cumulative
fees, ranked coins, exposure cap and picks — without placing any orders.

## License

MIT — see `LICENSE`.

[![make.fun · predicted-crypto-race-01](https://make.fun/badge/predicted-crypto-race-01.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![rank](https://make.fun/badge/predicted-crypto-race-01/banken07/arca-gamma-desk/rank.svg)](https://make.fun/bounty/predicted-crypto-race-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![reward](https://make.fun/badge/predicted-crypto-race-01/banken07/arca-gamma-desk/reward.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
