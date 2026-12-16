// JET7 2.2 — Desempenho e backtest sobre instantâneos de livros (SIMULADO).
// Sem look-ahead: no instante t a estratégia só recebe os instantâneos com tempo ≤ t (cópia congelada);
// a execução acontece no primeiro instantâneo com tempo ≥ t + latência, contra o livro desse momento (VWAP, parciais).
// snapshots: [{ t: ms, books: { ex: { symbol: { bids, asks } } } }]
// estratégia: (view, ctx) => [decisão]; view = { t, latest, history } ; decisão:
//   { type: 'cex', symbol, buyExchange, sellExchange, qty }
//   { type: 'triangular', exchange, amount, legs: [{ symbol, side, from }] }
'use strict';
const core = require('./jet7-core');
const sim = require('./jet7-sim');

const r6 = x => Math.round(x * 1e6) / 1e6;
const baseOf = s => String(s || '').split(/[/:→]/)[0];

function execCex(d, book, fee, decidedBook) {
  const bb = book[d.buyExchange] && book[d.buyExchange][d.symbol], sb = book[d.sellExchange] && book[d.sellExchange][d.symbol];
  if (!bb || !sb) return { skipped: 'livro em falta no instante de execução' };
  const fb = fee(d.buyExchange, d.symbol), fs = fee(d.sellExchange, d.symbol);
  const b = sim.simulateMarket(bb.asks, 'buy', { qty: d.qty });
  const s = sim.simulateMarket(sb.bids, 'sell', { qty: b.filledQty });
  const m = Math.min(b.filledQty, s.filledQty);
  if (!(m > 0)) return { skipped: 'sem enchimento' };
  const buyCost = b.avg * m, sellRev = s.avg * m, fees = buyCost * fb + sellRev * fs;
  const slippageCost = (b.avg - b.best) * m + (s.best - s.avg) * m;
  const pnl = sellRev - buyCost - fees;
  let expectedPnl = null;
  if (decidedBook) { const db = decidedBook[d.buyExchange] && decidedBook[d.buyExchange][d.symbol], ds = decidedBook[d.sellExchange] && decidedBook[d.sellExchange][d.symbol]; const r = db && ds ? core.computeRoute(db, ds, d.qty, { feeBuy: fb, feeSell: fs }) : null; expectedPnl = r ? r.net : null; }
  return { qty: d.qty, filled: m, partial: m < d.qty * (1 - 1e-9), notional: buyCost, pnl, fees, slippageCost, expectedPnl, exchanges: [d.buyExchange, d.sellExchange], coin: baseOf(d.symbol) };
}

function execTri(d, book, fee) {
  const bk = book[d.exchange]; if (!bk) return { skipped: 'livro em falta no instante de execução' };
  const legs = d.legs.map(L => ({ side: L.side, from: L.from, book: bk[L.symbol], fee: fee(d.exchange, L.symbol) }));
  if (legs.some(l => !l.book)) return { skipped: 'livro em falta no instante de execução' };
  const r = sim.simulateChain({ amount: d.amount, legs });
  const p = r.possible;
  // custos: taxas de cada etapa (aprox. pelo valor que entra × taxa, em moeda de partida) + slippage face ao topo
  const fees = d.amount * legs.reduce((a, l) => a + l.fee, 0);
  return { qty: d.amount, filled: p.complete ? d.amount : null, partial: !p.complete, notional: d.amount, pnl: p.net, fees, slippageCost: d.amount * p.legs.reduce((a, l) => a + Math.max(l.slippagePct || 0, 0), 0) / 100, expectedPnl: null, exchanges: [d.exchange], coin: d.legs.map(l => l.from).filter(c => c && c !== 'USDT')[0] || 'USDT', stuck: p.stuck };
}

// opts: { latencyMs = 500, fee(ex, symbol) = 0.001, cooldownMs = 0 (por rota), capital = 1000 }
function runBacktest(snapshots, strategy, opts = {}) {
  const snaps = (snapshots || []).filter(s => s && Number.isFinite(Number(s.t))).slice().sort((a, b) => a.t - b.t);
  const latency = opts.latencyMs != null ? Number(opts.latencyMs) : 500, fee = opts.fee || (() => 0.001), cooldown = Number(opts.cooldownMs) || 0;
  const trades = [], skipped = []; const lastAt = new Map();
  for (let i = 0; i < snaps.length; i++) {
    const t = snaps[i].t;
    const view = Object.freeze({ t, latest: snaps[i], history: Object.freeze(snaps.slice(0, i + 1)) });
    let decisions = [];
    try { decisions = strategy(view, { latencyMs: latency }) || []; } catch (e) { skipped.push({ at: t, reason: 'erro na estratégia: ' + String(e.message || e).slice(0, 80) }); continue; }
    for (const d of decisions) {
      const key = d.type === 'triangular' ? `TRI:${d.exchange}:${d.legs.map(l => l.symbol).join('>')}` : `${d.symbol}:${d.buyExchange}>${d.sellExchange}`;
      if (cooldown && lastAt.has(key) && t - lastAt.get(key) < cooldown) { skipped.push({ at: t, key, reason: 'cooldown' }); continue; }
      const execAt = t + latency;
      const j = snaps.findIndex(s => s.t >= execAt);
      if (j < 0) { skipped.push({ at: t, key, reason: 'sem instantâneo em t + latência' }); continue; }
      const r = d.type === 'triangular' ? execTri(d, snaps[j].books, fee) : execCex(d, snaps[j].books, fee, snaps[i].books);
      if (r.skipped) { skipped.push({ at: t, key, reason: r.skipped }); continue; }
      lastAt.set(key, t);
      trades.push({ key, type: d.type || 'cex', decidedAt: t, executedAt: snaps[j].t, ...r, costs: r.fees + r.slippageCost, label: 'SIMULADO' });
    }
  }
  return { label: 'SIMULADO', latencyMs: latency, trades, skipped, metrics: metrics(trades, { capital: opts.capital }) };
}

// métricas: P&L líquido, custos, drawdown máximo, taxa de sucesso, por corretora (operações em que participou) e por moeda
function metrics(trades, o = {}) {
  const capital = Number(o.capital) || 1000;
  let eq = 0, peak = 0, mdd = 0, wins = 0, fees = 0, slip = 0; const byExchange = {}, byCoin = {}, curve = [];
  for (const t of trades || []) {
    eq += t.pnl; peak = Math.max(peak, eq); mdd = Math.max(mdd, peak - eq);
    if (t.pnl > 0) wins++; fees += t.fees || 0; slip += t.slippageCost || 0;
    for (const ex of t.exchanges || []) { const e = byExchange[ex] = byExchange[ex] || { trades: 0, pnl: 0, wins: 0 }; e.trades++; e.pnl += t.pnl; if (t.pnl > 0) e.wins++; }
    const c = byCoin[t.coin || '?'] = byCoin[t.coin || '?'] || { trades: 0, pnl: 0, wins: 0 }; c.trades++; c.pnl += t.pnl; if (t.pnl > 0) c.wins++;
    curve.push({ t: t.executedAt, equity: r6(eq) });
  }
  const fin = m => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, { trades: v.trades, pnl: r6(v.pnl), winRatePct: r6(v.wins / v.trades * 100) }]));
  const n = (trades || []).length;
  return { label: 'SIMULADO', trades: n, wins, losses: n - wins, winRatePct: n ? r6(wins / n * 100) : 0, netPnl: r6(eq), netReturnPct: r6(eq / capital * 100),
    grossPnl: r6(eq + fees), totalFees: r6(fees), totalSlippage: r6(slip), totalCosts: r6(fees + slip), maxDrawdown: r6(mdd), maxDrawdownPct: r6(mdd / capital * 100),
    avgPnl: n ? r6(eq / n) : 0, byExchange: fin(byExchange), byCoin: fin(byCoin), curve: curve.slice(-500) };
}

// compara estratégias sobre os mesmos instantâneos; ordena por P&L líquido
function compareStrategies(snapshots, strategies, opts = {}) {
  return Object.entries(strategies || {}).map(([name, fn]) => { const r = runBacktest(snapshots, fn, opts); return { name, ...r.metrics, skipped: r.skipped.length }; })
    .sort((a, b) => b.netPnl - a.netPnl);
}

// estratégia de referência: melhor rota CEX–CEX (computeRoute no ÚLTIMO instantâneo visível) com líquido ≥ minNetPct
function thresholdStrategy({ minNetPct = 0.1, qty = 100, symbols = null, exchanges = null, fee = () => 0.001, slippageBufferPct = 0 } = {}) {
  return view => {
    const books = view.latest.books || {}; const exs = exchanges || Object.keys(books); let best = null;
    const syms = symbols || [...new Set(exs.flatMap(x => Object.keys(books[x] || {})))];
    for (const s of syms) for (const a of exs) for (const b of exs) {
      if (a === b || !books[a] || !books[b] || !books[a][s] || !books[b][s]) continue;
      const r = core.computeRoute(books[a][s], books[b][s], qty, { feeBuy: fee(a, s), feeSell: fee(b, s), slippageBufferPct });
      if (r && r.netPct >= minNetPct && (!best || r.netPct > best.netPct)) best = { netPct: r.netPct, d: { type: 'cex', symbol: s, buyExchange: a, sellExchange: b, qty } };
    }
    return best ? [best.d] : [];
  };
}

module.exports = { runBacktest, metrics, compareStrategies, thresholdStrategy };
