// Polar Night Guard — regime-gated relative-strength bot for hourly Solana bars.
//
// Named edge: in a 72-hour forward replay the prize gate is beating an equal-weight
// buy-and-hold basket, not maximising raw return. Most hourly crypto moves over three
// days are regime, not signal: a basket held through a down regime loses several
// percent, while a bot that is flat unless breadth AND the 18h index trend confirm an
// up regime loses only fees. So this bot (1) probes with a tiny equal basket (also
// satisfying the minimum-trades guardrail in a flat final), (2) deploys into the
// top-3 volatility-adjusted relative-strength symbols only when the equal-weight
// index is up >0.6% over 6h, at least 4 of 7 symbols are up over 6h, and the 18h
// index trend is non-negative, (3) exits everything when the 6h index falls below
// -0.2%, breadth collapses to <=2/7, or equity drawdown from peak exceeds 4%.
// Position hysteresis (no weight rebalancing, checks every 3 bars) keeps turnover —
// and therefore the 10bps fee + 5bps slippage drag — low. Deterministic: no clock,
// no randomness, no network, no files.
import { runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST = 6;          // hours for the fast momentum / breadth read
const SLOW = 18;         // hours for the regime trend read
const TOPK = 3;          // symbols held while the regime is on
const POS_W = 0.15;      // target weight per held symbol (cap is 0.25)
const PROBE_W = 0.015;   // per-symbol probe weight at the start
const ENTER_MF = 0.006;  // 6h index gain needed to switch the regime on
const EXIT_MF = -0.002;  // 6h index loss that switches it off
const BREAK_MF = -0.006; // per-symbol 6h loss that drops a held symbol
const DD_CUT = 0.04;     // equity drawdown from peak that forces flat
const CHECK_EVERY = 3;   // bars between regime evaluations
const SLIP_BPS = 250;    // max adverse move from latest close we accept at fill

const history = new Map<string, number[]>();
let regimeOn = false;
let probed = false;
let peakEquity = 0;
let barCount = 0;

interface Read { mf: number; ms: number; trend: number; vol: number; score: number }

function readSymbol(closes: number[]): Read {
  const n = closes.length;
  const last = closes[n - 1];
  const mf = last / closes[n - 1 - FAST] - 1;
  const slowSpan = Math.min(SLOW, n - 1);
  const ms = last / closes[n - 1 - slowSpan] - 1;
  const w = Math.min(SLOW, n);
  let ma = 0;
  for (let i = n - w; i < n; i++) ma += closes[i];
  ma /= w;
  const trend = last / ma - 1;
  const rets: number[] = [];
  for (let i = Math.max(1, n - SLOW); i < n; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const vol = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length) || 0.005;
  const score = (mf + 0.6 * ms + 0.8 * trend) / Math.max(vol, 0.0025);
  return { mf, ms, trend, vol, score };
}

await runBars({
  onBatch(state, batch) {
    const symbols = state.hello.symbols.map((s) => s.symbol);
    for (const bar of batch.bars) {
      const arr = history.get(bar.symbol) ?? [];
      arr.push(Number(bar.c));
      if (arr.length > 64) arr.splice(0, arr.length - 64); // reads need at most SLOW+1
      history.set(bar.symbol, arr);
    }
    if (state.warmingUp) return [];
    barCount += 1;
    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    const orders: (BuyInput | SellInput)[] = [];
    const minNotional = Number(state.hello.fees.min_notional_quote_units);

    const buyToWeight = (symbol: string, targetW: number) => {
      const held = state.positions.get(symbol);
      const heldValue = held ? Number(state.value(symbol, held.qty)) : 0;
      const want = targetW * equity - heldValue;
      const room = Number(state.weightRoom(symbol));
      const spend = Math.min(want, room, Number(state.cash) * 0.99);
      if (spend > Math.max(minNotional, 0.01 * equity)) {
        orders.push({
          side: 'buy', symbol,
          notional_quote_units: BigInt(Math.floor(spend)),
          max_slippage_bps: SLIP_BPS,
        });
      }
    };
    const sellAll = (symbol: string) => {
      const held = state.positions.get(symbol);
      if (held && held.qty > 0n && Number(state.value(symbol, held.qty)) > 0.005 * equity) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SLIP_BPS });
      }
    };

    if (!probed) {
      probed = true;
      for (const s of symbols) if (state.close(s) !== null) buyToWeight(s, PROBE_W);
      return orders;
    }
    if (barCount < FAST + 2 || barCount % CHECK_EVERY !== 0) return [];
    const reads = new Map<string, Read>();
    for (const s of symbols) {
      const h = history.get(s);
      if (h && h.length > FAST) reads.set(s, readSymbol(h));
    }
    if (reads.size < 4) return [];
    const list = [...reads.entries()];
    const breadth = list.filter(([, r]) => r.mf > 0).length / list.length;
    const idxMf = list.reduce((a, [, r]) => a + r.mf, 0) / list.length;
    const idxMs = list.reduce((a, [, r]) => a + r.ms, 0) / list.length;
    const drawdown = peakEquity > 0 ? (peakEquity - equity) / peakEquity : 0;

    if (!regimeOn && idxMf > ENTER_MF && breadth >= 4 / 7 && idxMs >= 0) regimeOn = true;
    else if (regimeOn && (idxMf < EXIT_MF || breadth <= 2 / 7 || drawdown > DD_CUT)) regimeOn = false;

    if (regimeOn) {
      const ranked = list.sort((a, b) => b[1].score - a[1].score).map(([s]) => s);
      const want = ranked.slice(0, TOPK).filter((s) => (reads.get(s)?.mf ?? -1) > -0.002);
      for (const s of symbols) {
        if (!want.includes(s) && (reads.get(s)?.mf ?? 0) < BREAK_MF) sellAll(s);
      }
      // De-risk smoothly before the hard drawdown cut: past 2% drawdown, new
      // deployment is halved so a whipsaw regime cannot re-lever into weakness.
      const posW = drawdown > DD_CUT / 2 ? POS_W / 2 : POS_W;
      for (const s of want) buyToWeight(s, posW);
    } else {
      for (const s of symbols) sellAll(s);
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
