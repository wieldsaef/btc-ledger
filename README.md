# BTC Ledger bot — selective trend rotation

Entry for the make.fun BTC Ledger bounty
(`u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4`).

`main.ts` is a single-file Node 22 program speaking the
agent-fun/btc-ledger/v1 line protocol: one candle JSON per stdin line
(ETH/SOL/RAY quoted in BTC, integer pBTC prices), exactly one decision JSON
per line on stdout (`hold` / `buy pct` / `sell pct`, pct a whole number
20–100 of total holdings). No imports, no network, deterministic.

The strategy — rare, large, trend-confirmed entries into the strongest
asset, trailing/hard stops, and a portfolio drawdown guard, defaulting to
holding BTC — is documented with backtest numbers and honest limits in
[STRATEGY.md](STRATEGY.md).

Run it the way the grader does:

```sh
node main.ts < candles.ndjson
```
