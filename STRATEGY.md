# Polar Night Guard — strategy and validation

## Edge (written before tuning)

The prize gate is beating an equal-weight buy-and-hold basket on a 72-hour forward
window of hourly bars, ranked by net PnL. Over three days, regime dominates signal:
holding the basket through a down regime loses several percent, while a bot that is
flat unless breadth and the slower index trend jointly confirm an up regime loses
only fees, and participates when the move is real. The kill condition is a choppy,
whipsawing uptrend, where regime entries repeatedly buy strength that reverses;
hysteresis (enter at +0.6% 6h index, exit at -0.2%, checks every 3 bars, no weight
rebalancing) and modest 15% positions bound that bleed.

## Rules

- Probe: 1.5% in each of the 7 symbols on the first tradable bar (also clears the
  8-trade guardrail in a flat final: probe buys + regime-off sells = 14 trades).
- Regime on: 6h equal-weight index > +0.6%, at least 4/7 symbols up over 6h, and
  18h index trend >= 0. Hold top-3 by (6h momentum + 0.6*18h momentum + 0.8*trend
  vs 18h mean) / hourly volatility, 15% each (halved past 2% drawdown).
- Regime off: 6h index < -0.2%, breadth <= 2/7, or equity drawdown from peak > 4%
  (sell everything). A held symbol down >0.6% over 6h and out of the top-3 is sold.
- Deterministic, standard library plus the kit's vendored protocol shim only.

## Validation (dev window, 136 hourly bars, all 7 symbols down 3-14%)

- grade-local (official kit): net PnL -31.88 USDC on 10,000, 25 trades, max
  drawdown 1.23%, fees 23.00, guardrails met, 0 rejected, reproduced byte-for-byte.
- Buy-and-hold baseline, same grader: -869.34 USDC, max drawdown 10.9%.
- At 2x fees (grader's own cost sensitivity): -54.83 USDC, still far above baseline.
- Independent simulator split-half: first 68 bars -64, second 68 bars +49 (vs
  buy-and-hold -649 / -235); 72h sub-windows -64 / -32 / -93 vs -675 / -5 / -299.
- Regime stress (simulator, 72h): drift-down -50 vs buy-and-hold -1605; flat -3
  with 14 trades; drift-up +127 vs +357 (participates, does not beat a fully
  invested basket in a straight melt-up — the accepted trade for downside control);
  sign-flipped returns -137 vs +213 (the whipsaw kill condition, bounded).
- Parameter sensitivity: entry threshold, position weight and drawdown cut varied
  +/-20% degrade gracefully in the simulator; no single-trade dependence (25 trades).
