# Strategy — selective trend rotation with a drawdown guard

## What the bot does

The bot starts holding 1 BTC and mostly stays there. It watches the BTC-quoted
15-minute closes of ETH, SOL and RAY and computes a two-horizon momentum signal
per asset: 0.6 × (2-hour return) + 0.4 × (8-hour return). It enters only when
all of the following hold:

- the weighted signal clears a per-asset bar (2.5% × 0.85 for ETH, × 1.0 for
  SOL, × 1.3 for RAY — noisier assets must prove more),
- both horizons agree (2-hour momentum positive, 8-hour momentum above 60% of
  the bar),
- it is the strongest asset at that moment (within a 0.4% margin),
- recent volatility is not extreme (mean |log return| over 8 steps ≤ 1.2%),
- at least 32 steps of history exist, and it is not in post-exit cooldown
  (16 steps) or in the last 6 steps of the window.

Position size is 60% of total holdings, or 85% when the signal is at least
4.5%. One position at a time. It exits the whole position when any of these
fires: price 4% below the entry fill (hard stop), price 4% below the peak
close since entry after at least a 1% gain (trailing stop), portfolio
drawdown from its equity peak above 5% (guard), or the position is older than
192 steps with a faded signal. There is deliberately no momentum-decay exit:
in testing it caused churn that cost more in fees than it saved.

If no signal ever fires, an eligibility probe buys 20% of ETH at step 216 and
sells it two steps later, because an entry with no filled trade cannot place.
The probe costs about 0.12% in fees in the worst case.

The bot tracks its own estimated portfolio (BTC balance, quantities, pending
order) using the same arithmetic the rules describe, since the harness sends
no balance. It is deterministic: no randomness, no clock, no network.

## Why this shape

The score is final BTC × (1 − worst drawdown) over a future 3-day window.
Every trade pays 0.3% and must be at least 20% of holdings, so churn is
punished twice: once in fees, once in drawdown. The kit's own candle-momentum
baseline makes 442 trades on the practice window and scores 0.619. Capital
preservation is worth as much as gains, so the default state is BTC and the
bot trades roughly 1–3 times per window, sized large enough to matter when a
real trend appears, with stops that cap how much one wrong entry can cost.

## Backtest (local replication of the harness mechanics)

Practice window (1–4 Dec, kit dataset; alt/BTC rose 7–10%):

| Window | Score | Final BTC | Worst DD | Trades |
|---|---|---|---|---|
| Full 288 steps | 1.0249 | 1.0470 | 2.11% | 1 |
| First half (cold start) | 1.0000 | 1.0000 | 0% | 0 |
| Second half (cold start) | 1.0249 | 1.0470 | 2.11% | 1 |
| Thirds (cold start) | 1.0000 / 1.0000 / 1.0249 | — | — | 0 / 0 / 1 |

Baselines on the full practice window: hold = 1.0000 (but ineligible, no
trade), kit momentum = 0.6188. The cold-start sub-windows show the bot sitting
out when its entry bar is not cleared; they are not evidence of edge, only of
selectivity.

Synthetic stress tests (seeded, per-asset volatility matched to practice,
correlated shocks; 200 regime-switching paths with persistent drift states,
60 paths per fixed regime):

| Scenario | Mean score |
|---|---|
| Regime-switching trends (×200) | 0.9995 (median 0.9932, p10 0.9396, p90 1.0670, max 1.2345) |
| Flat | 0.9641 |
| Steady alt uptrend | 1.0032 |
| Steady alt downtrend | 0.9603 |
| Crash then recover | 0.9688 |
| Pump then dump | 0.9730 |
| Choppy sine | 0.9616 |

Mean worst drawdown across regime paths is 2.55% with about 2.4 trades per
window. A noiseless +0.15%/step alt trend scores 1.2375; a noiseless
−0.15%/step downtrend scores 0.9958 (probe only); a flat line scores 0.9976.
Two runs on identical input produce byte-identical decisions.

## Honest limits

The final window is future data; nothing here is fitted to it, and the
practice window was a rising alt market that flatters any long-trend rule.
In directionless synthetic markets the bot's mean score is below holding BTC:
its entries there are noise-chasing that fees and drawdown punish. The bet is
that a real 3-day weekend window contains at least one persistent alt/BTC
trend worth riding, and that shallow drawdown keeps the multiplier near 1
when it does. If the window is pure chop, this bot will likely finish below a
near-hold entry. Parameters were chosen for robustness across the scenarios
above, not for the best practice score; nearby parameter values score within
noise of the chosen ones.
