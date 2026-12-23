// Barbell-free regime basket for agent-fun/bars-replay/v1 (hello / batch / orders).
// Idea in one line: let market breadth decide how much risk to carry, let
// volatility-normalised multi-horizon momentum decide where to carry it, and
// let a trailing stop plus an equity drawdown brake cut it when wrong.
// Long only, deterministic, Node standard library only, stdin -> stdout.
import { createInterface } from "node:readline";

type SymInfo = { symbol: string; priceScale: number; qtyScale: number };
type Bar = { symbol: string; o: string; h: string; l: string; c: string };
type Order =
  | { side: "buy"; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const P = {
  rebalanceEvery: 8,      // bars between full target-weight rebalances
  driftBand: 0.08,       // ignore weight drift smaller than this share of equity
  maxNames: 4,            // basket width when the regime allows risk
  bearNames: 2,           // relative-strength sleeve kept in a down regime
  weightCap: 0.245,       // stay under the 25% harness cap
  minOrderUsd: 12,
  stopFloor: 0.045,        // trailing stop: at least this far below the peak
  stopVolMult: 4.0,       // ... or this many hourly sigmas, whichever is wider
  ddBrake1: 0.05, ddScale1: 0.6,
  ddBrake2: 0.09, ddScale2: 0.35,
  chaseGuard: 2.6,        // penalise a 3-bar move beyond this many sigmas
};

let symbols: SymInfo[] = [];
let quoteScale = 6;
let warmupBars = 0;
let batchIndex = -1;
let orderCounter = 0;
const closes = new Map<string, number[]>();
const highs = new Map<string, number[]>();
const peakWhileHeld = new Map<string, number>();
let peakEquity = 0;

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

function ema(xs: number[], span: number): number {
  if (!xs.length) return 0;
  const k = 2 / (span + 1);
  let e = xs[0];
  for (let i = 1; i < xs.length; i++) e += k * (xs[i] - e);
  return e;
}

function retOver(xs: number[], bars: number): number {
  if (xs.length <= bars) return 0;
  const then = xs[xs.length - 1 - bars];
  return then > 0 ? xs[xs.length - 1] / then - 1 : 0;
}

// Hourly log-return volatility over the recent window, floored so quiet
// stable-ish names (JITOSOL) do not explode the momentum score.
function hourlyVol(xs: number[], window = 24): number {
  const rets: number[] = [];
  for (let i = Math.max(1, xs.length - window); i < xs.length; i++) {
    if (xs[i - 1] > 0 && xs[i] > 0) rets.push(Math.log(xs[i] / xs[i - 1]));
  }
  if (rets.length < 3) return 0.01;
  const m = mean(rets);
  const sd = Math.sqrt(mean(rets.map((r) => (r - m) * (r - m))));
  return clamp(sd, 0.0015, 0.06);
}

// Momentum in sigma units across three horizons, plus trend alignment and a
// small breakout bonus, minus a chase penalty for vertical 3-bar moves.
// Sigma units make a memecoin and WETH comparable on one ranking.
function scoreSymbol(sym: string): { score: number; vol: number; trendUp: boolean } {
  const xs = closes.get(sym) ?? [];
  const vol = hourlyVol(xs);
  if (xs.length < 8) return { score: 0, vol, trendUp: false };
  const z = (bars: number) => retOver(xs, bars) / (vol * Math.sqrt(bars) + 0.001);
  let score = 0.4 * z(4) + 0.4 * z(12) + 0.2 * z(24);
  const fast = ema(xs.slice(-40), 12);
  const slow = ema(xs.slice(-60), 36);
  const trendUp = fast > slow;
  score += trendUp ? 0.35 : -0.35;
  const priorHighs = (highs.get(sym) ?? []).slice(-25, -1);
  if (priorHighs.length >= 12 && xs[xs.length - 1] >= Math.max(...priorHighs)) score += 0.3;
  const burst = retOver(xs, 3) / (vol * Math.sqrt(3) + 0.001);
  if (burst > P.chaseGuard) score -= 0.35 * (burst - P.chaseGuard);
  return { score, vol, trendUp };
}

// Breadth: share of the universe in a slow uptrend (EMA12 over EMA36) with
// a positive 24-bar drift, using whatever history exists early on. Slow
// breadth was the single biggest dev improvement: fast breadth whipsawed.
// This is the regime dial; a single-name signal never sets total exposure.
function breadth(): number {
  if (!symbols.length) return 0;
  let up = 0;
  for (const s of symbols) {
    const xs = closes.get(s.symbol) ?? [];
    if (xs.length < 8) continue;
    if (ema(xs.slice(-40), 12) > ema(xs.slice(-60), 36) && retOver(xs, Math.min(24, xs.length - 1)) > 0) up++;
  }
  return up / symbols.length;
}

function targetExposure(b: number, medianVol: number, drawdown: number): number {
  // Stepped ladder: near-full only on broad confirmation (needed to beat a
  // fully-invested buy-and-hold in an up market), a small sleeve when the
  // tape is hostile so the bot still trades and can re-risk on a turn.
  let x: number;
  if (b >= 0.7) x = 0.97;
  else if (b >= 0.55) x = 0.8;
  else if (b >= 0.4) x = 0.5;
  else if (b >= 0.25) x = 0.32;
  else x = 0.15;
  if (medianVol > 0.016) x *= 0.82;       // disorderly tape: carry less
  else if (medianVol < 0.006) x = Math.min(0.98, x * 1.05);
  if (drawdown > P.ddBrake2) x *= P.ddScale2;
  else if (drawdown > P.ddBrake1) x *= P.ddScale1;
  return x;
}

// Cap-and-renormalise: no name above the cap, leftover goes to the rest.
function capWeights(raw: Map<string, number>, total: number): Map<string, number> {
  const out = new Map<string, number>();
  let pool = [...raw.entries()].filter(([, w]) => w > 0);
  let remaining = total;
  while (pool.length && remaining > 1e-9) {
    const sum = pool.reduce((a, [, w]) => a + w, 0);
    const capped = pool.filter(([, w]) => (remaining * w) / sum > P.weightCap);
    if (!capped.length) {
      for (const [s, w] of pool) out.set(s, (remaining * w) / sum);
      break;
    }
    for (const [s] of capped) { out.set(s, P.weightCap); remaining -= P.weightCap; }
    const cappedSet = new Set(capped.map(([s]) => s));
    pool = pool.filter(([s]) => !cappedSet.has(s));
  }
  return out;
}

function decide(msg: any): Order[] {
  const orders: Order[] = [];
  const account = msg.account ?? {};
  const equity = Number(account.equity_quote_units ?? 0) / 10 ** quoteScale;
  const cash = Number(account.cash_quote_units ?? 0) / 10 ** quoteScale;
  if (!(equity > 0)) return orders;
  peakEquity = Math.max(peakEquity, equity);
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

  const held = new Map<string, { qtyRaw: bigint; value: number; price: number }>();
  for (const pos of account.positions ?? []) {
    const info = symbols.find((s) => s.symbol === pos.symbol);
    const xs = closes.get(pos.symbol) ?? [];
    if (!info || !xs.length) continue;
    const price = xs[xs.length - 1];
    const qty = Number(pos.qty) / 10 ** info.qtyScale;
    if (qty > 0) held.set(pos.symbol, { qtyRaw: BigInt(pos.qty), value: qty * price, price });
  }
  for (const [sym, h] of held) {
    peakWhileHeld.set(sym, Math.max(peakWhileHeld.get(sym) ?? h.price, h.price));
  }
  for (const sym of [...peakWhileHeld.keys()]) if (!held.has(sym)) peakWhileHeld.delete(sym);

  if (batchIndex < warmupBars) return orders; // harness rejects warmup orders
  // Cold start: wait for a few bars so the first basket is signal, not noise.
  if ((closes.get(symbols[0]?.symbol) ?? []).length < 4 && held.size === 0) return orders;

  const scored = symbols
    .map((s) => ({ symbol: s.symbol, ...scoreSymbol(s.symbol) }))
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const vols = scored.map((s) => s.vol).sort((a, b) => a - b);
  const medianVol = vols.length ? vols[Math.floor(vols.length / 2)] : 0.01;
  const b = breadth();
  const exposure = targetExposure(b, medianVol, drawdown);

  // Basket: top names by score. In a weak regime only the strongest few,
  // and only names that are not actively falling apart.
  // Width follows exposure: a near-full book needs five names under the
  // 25% cap, a defensive book concentrates in the two strongest.
  const width = exposure > 0.7 ? 5 : exposure > 0.45 ? P.maxNames : b >= 0.4 ? 3 : P.bearNames;
  const basket = scored.filter((s) => s.score > -0.6).slice(0, width);
  const raw = new Map<string, number>();
  for (const s of basket) {
    // Softmax-ish tilt on score, damped by volatility so one wild memecoin
    // cannot swallow the whole basket on a single green bar.
    raw.set(s.symbol, Math.exp(clamp(s.score, -1, 2.5) * 0.55) / Math.sqrt(s.vol / 0.01));
  }
  const targets = capWeights(raw, exposure);

  const isRebalance = batchIndex % P.rebalanceEvery === 0 || held.size === 0;
  const sellAll = new Set<string>();

  // Trailing stop, checked every bar (not only on rebalance bars): a name
  // that falls far enough from its peak while held is exited in full.
  for (const [sym, h] of held) {
    const vol = scored.find((s) => s.symbol === sym)?.vol ?? 0.01;
    const stopDist = Math.max(P.stopFloor, P.stopVolMult * vol);
    const peak = peakWhileHeld.get(sym) ?? h.price;
    if (h.price < peak * (1 - stopDist)) sellAll.add(sym);
  }
  if (isRebalance) {
    for (const sym of held.keys()) if (!targets.has(sym)) sellAll.add(sym);
  }

  let expectedProceeds = 0;
  const pushSell = (sym: string, fraction: number) => {
    const h = held.get(sym);
    if (!h) return;
    const qtyRaw = fraction >= 0.999 ? h.qtyRaw : (h.qtyRaw * BigInt(Math.floor(fraction * 1e6))) / 1000000n;
    if (qtyRaw <= 0n) return;
    const notional = h.value * fraction;
    if (fraction < 0.999 && notional < P.minOrderUsd) return;
    orders.push({
      side: "sell", client_id: `s${batchIndex}-${orderCounter++}`, symbol: sym,
      qty: qtyRaw.toString(), max_slippage_bps: 80,
    });
    expectedProceeds += notional * 0.995;
  };

  for (const sym of [...sellAll].sort()) pushSell(sym, 1);

  if (isRebalance) {
    // Trim overweight names first so buys can reuse the freed cash.
    for (const [sym, targetW] of targets) {
      const h = held.get(sym);
      if (!h || sellAll.has(sym)) continue;
      const excess = h.value - targetW * equity;
      if (excess > P.driftBand * equity && excess > P.minOrderUsd) pushSell(sym, excess / h.value);
    }
    let spendable = cash + expectedProceeds;
    for (const [sym, targetW] of [...targets.entries()].sort((a, b2) => b2[1] - a[1])) {
      if (sellAll.has(sym)) continue;
      const current = held.get(sym)?.value ?? 0;
      const want = targetW * equity - current;
      if (want <= Math.max(P.minOrderUsd, P.driftBand * equity * 0.6)) continue;
      const spend = Math.min(want, spendable * 0.995);
      if (spend < P.minOrderUsd) continue;
      const units = BigInt(Math.floor(spend * 10 ** quoteScale));
      if (units <= 0n) continue;
      orders.push({
        side: "buy", client_id: `b${batchIndex}-${orderCounter++}`, symbol: sym,
        notional_quote_units: units.toString(), max_slippage_bps: 80,
      });
      spendable -= spend;
    }
  }
  return orders.slice(0, 16);
}

function onHello(msg: any): void {
  symbols = (msg.symbols ?? []).map((s: any) => ({
    symbol: String(s.symbol), priceScale: Number(s.price_scale), qtyScale: Number(s.qty_scale),
  }));
  quoteScale = Number(msg.capital?.quote_scale ?? 6);
  warmupBars = Number(msg.warmup_bars ?? 0);
  for (const s of symbols) { closes.set(s.symbol, []); highs.set(s.symbol, []); }
}

function onBatch(msg: any): Order[] {
  batchIndex++;
  for (const bar of (msg.bars ?? []) as Bar[]) {
    const info = symbols.find((s) => s.symbol === bar.symbol);
    if (!info) continue;
    const scale = 10 ** info.priceScale;
    const c = Number(bar.c) / scale;
    const h = Number(bar.h) / scale;
    if (c > 0) {
      closes.get(bar.symbol)?.push(c);
      highs.get(bar.symbol)?.push(h > 0 ? h : c);
    }
  }
  return decide(msg);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  let msg: any;
  try { msg = JSON.parse(text); } catch { return; }
  if (msg.type === "hello") { onHello(msg); return; }
  if (msg.type === "batch") {
    const orders = onBatch(msg);
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    return;
  }
  if (msg.type === "done") { rl.close(); process.exit(0); }
});
