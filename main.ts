// BTC Ledger bot: selective trend/momentum rotation into the strongest of ETH/SOL/RAY
// against BTC, with a trailing stop, a hard stop, and a portfolio drawdown guard.
//
// Why this shape: the score is final BTC x (1 - worst drawdown) over a future 3-day
// window, every trade pays 0.3% and must be at least 20% of total holdings. Churn is
// punished twice (fees, then drawdown), so the bot trades rarely: it waits for a
// clear multi-horizon momentum signal in an asset's BTC-quoted price, takes one
// position sized by signal strength, and leaves when the trend breaks, the trailing
// stop is hit, or the portfolio drawdown guard trips. Default state is holding BTC.
//
// Protocol (agent-fun/btc-ledger/v1): one candle JSON per stdin line
// ({"asset":"ETH","t":...,"open":"...","high":"...","low":"...","close":"...","volume":"0"},
// prices integer pBTC strings), exactly one decision JSON per line on stdout:
// {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}, N whole 20..100
// percent of total holdings, filled at that asset's next candle open with a 0.3% fee.
// The bot tracks its own estimated portfolio (BTC balance, quantities, pending order)
// with the same arithmetic the rules describe; it receives no balance from the harness.
// Deterministic: no randomness, no clock, no network. One file, no imports, erasable
// TypeScript for Node 22.

const ASSETS = ['ETH', 'SOL', 'RAY'] as const;
type Asset = (typeof ASSETS)[number];

// Strategy parameters (chosen for robustness across practice sub-windows and
// synthetic regimes, not fitted to the practice window's best outcome).
const P = {
  k1: 8, // short momentum horizon, steps (2h)
  k2: 32, // long momentum horizon, steps (8h)
  w1: 0.6,
  w2: 0.4,
  entrySig: 0.025, // weighted momentum needed to enter (scaled per asset below)
  strongSig: 0.045, // weighted momentum for the larger size
  entryScale: { ETH: 0.85, SOL: 1.0, RAY: 1.3 } as Record<Asset, number>, // noisier assets must clear a higher bar
  sizeBase: 60, // percent of total holdings
  sizeStrong: 85,
  hardStop: 0.04, // exit if price falls this far below entry fill
  trail: 0.04, // trailing stop distance from peak close since entry
  trailArm: 0.01, // trailing stop arms only after this much gain
  ddGuard: 0.05, // exit everything if portfolio drawdown exceeds this
  cooldown: 16, // steps to wait after an exit before re-entering
  warmup: 32, // steps of history before the first signal entry
  maxHold: 192, // stale-position review age, steps
  switchMargin: 0.004, // only enter the strongest asset (within this margin)
  volGate: 0.012, // skip entry when mean |log return| over 8 steps exceeds this
  probeStep: 216, // eligibility probe if nothing has traded by here
  endBuffer: 6, // no new signal entries in the last steps
  totalSteps: 288,
};

const HOLD = { action: 'hold' } as const;
type Decision = typeof HOLD | { action: 'buy' | 'sell'; pct: number };

interface AssetState {
  closes: number[]; // BTC-quoted close ratios (price / 1e12), float is fine for signals
  lastClose: number;
  qty: number; // estimated units held
}

const book = new Map<Asset, AssetState>(
  ASSETS.map((a) => [a, { closes: [], lastClose: 0, qty: 0 }]),
);
let btc = 1.0; // estimated BTC balance
let equityPeak = 1.0;
let step = -1; // current step index, from candle timestamps
let firstT = -1;
const STEP_MS = 15 * 60_000;

let pos: Asset | null = null;
let entryStep = -1;
let entryPx = 0;
let peakPx = 0;
let pending: { side: 'buy' | 'sell'; asset: Asset; step: number; spend: number } | null = null;
let cooldownUntil = -1;
let everTraded = false;
let probe = false;

function momentum(a: Asset, k: number): number | null {
  const h = book.get(a)!.closes;
  if (h.length <= k) return null;
  return h[h.length - 1] / h[h.length - 1 - k] - 1;
}

function signal(a: Asset): number | null {
  const m1 = momentum(a, P.k1);
  const m2 = momentum(a, P.k2);
  if (m1 === null || m2 === null) return null;
  return P.w1 * m1 + P.w2 * m2;
}

function equity(): number {
  let e = btc;
  for (const a of ASSETS) {
    const s = book.get(a)!;
    e += s.qty * s.lastClose;
  }
  return e;
}

function decide(line: string): Decision {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !(ASSETS as readonly string[]).includes(asset) ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const a = asset as Asset;
  const openPx = Number(BigInt(open)) / 1e12;
  const closePx = Number(BigInt(close)) / 1e12;
  if (!(openPx > 0) || !(closePx > 0)) return HOLD;

  if (firstT < 0) firstT = t as number;
  const thisStep = Math.round(((t as number) - firstT) / STEP_MS);
  const newStep = thisStep !== step;
  step = thisStep;

  const st = book.get(a)!;
  st.closes.push(closePx);
  st.lastClose = closePx;

  // Resolve a pending order: it filled at this step's open if this line is the
  // asset's next-step candle; the harness rejects it otherwise (gap), which the
  // timestamp check below mirrors.
  if (pending !== null && step > pending.step) {
    if (pending.asset === a && step === pending.step + 1) {
      if (pending.side === 'buy') {
        const q = (pending.spend * 0.997) / openPx;
        st.qty += q;
        btc -= pending.spend;
        pos = a;
        entryStep = step;
        entryPx = openPx;
        peakPx = Math.max(openPx, closePx);
        everTraded = true;
      } else {
        const proceeds = st.qty * openPx * 0.997;
        btc += proceeds;
        st.qty = 0;
        pos = null;
        probe = false;
        cooldownUntil = step + P.cooldown;
      }
      pending = null;
    } else if (step > pending.step + 1) {
      // No candle at the next step: the order was rejected, nothing changed.
      if (pending.side === 'sell') cooldownUntil = step + P.cooldown;
      pending = null;
    }
  }

  const E = equity();
  if (E > equityPeak) equityPeak = E;
  const dd = equityPeak > 0 ? 1 - E / equityPeak : 0;

  if (pending !== null) return HOLD;

  if (pos !== null) {
    const posState = book.get(pos)!;
    const px = posState.lastClose;
    if (px > peakPx) peakPx = px;
    if (a === pos) {
      const s = signal(pos);
      const hard = px <= entryPx * (1 - P.hardStop);
      const trail =
        px <= peakPx * (1 - P.trail) && peakPx > entryPx * (1 + P.trailArm);
      const guard = dd > P.ddGuard;
      const aged =
        step - entryStep > P.maxHold && (s === null || s < P.entrySig);
      const probeDone = probe && step - entryStep >= 2;
      if (hard || trail || guard || aged || probeDone) {
        pending = { side: 'sell', asset: pos, step, spend: 0 };
        return { action: 'sell', pct: 100 };
      }
    }
    return HOLD;
  }

  // Flat. Eligibility probe: a filled trade is required to place, so if the
  // signal never fired, take one small round trip late in the window.
  if (step < P.warmup || step <= cooldownUntil || step > P.totalSteps - P.endBuffer) {
    if (!everTraded && step >= P.probeStep && a === 'ETH' && step <= P.totalSteps - 3) {
      const spend = (E * 20) / 100;
      if (spend <= btc) {
        pending = { side: 'buy', asset: a, step, spend };
        probe = true;
        return { action: 'buy', pct: 20 };
      }
    }
    return HOLD;
  }

  const s = signal(a);
  const thr = P.entrySig * P.entryScale[a];
  if (s === null || s < thr) return HOLD;
  // Both horizons must agree: short momentum positive, long momentum clearly so.
  const m1 = momentum(a, P.k1);
  const m2 = momentum(a, P.k2);
  if (m1 === null || m2 === null || m1 <= 0 || m2 <= thr * 0.6) return HOLD;
  for (const other of ASSETS) {
    if (other === a) continue;
    const o = signal(other);
    if (o !== null && o > s + P.switchMargin) return HOLD;
  }
  const h = st.closes;
  if (h.length > 8) {
    let acc = 0;
    for (let i = h.length - 8; i < h.length; i++) {
      acc += Math.abs(Math.log(h[i] / h[i - 1]));
    }
    if (acc / 8 > P.volGate) return HOLD;
  }
  let pct = s >= P.strongSig ? P.sizeStrong : P.sizeBase;
  const btcShare = E > 0 ? btc / E : 0;
  pct = Math.min(pct, Math.floor(btcShare * 100));
  if (pct < 20) return HOLD;
  const spend = (E * pct) / 100;
  if (spend > btc) return HOLD;
  pending = { side: 'buy', asset: a, step, spend };
  return { action: 'buy', pct };
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
