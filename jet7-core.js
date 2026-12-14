// JET7 2.1 — matemática de arbitragem (funções puras, testadas em test/jet7.test.js)
// Lucro líquido = receita VWAP da venda − custo VWAP da compra − taxas taker − slippage estimado − custo de reequilíbrio.
'use strict';

const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const bool = (v, d) => (v == null || v === '' ? d : String(v).toLowerCase() !== 'false' && String(v) !== '0');

// Preço médio ponderado (VWAP) para encher `qty` no livro. Devolve null se o livro não tiver profundidade suficiente.
// levels = [[preço, quantidade], ...] já ordenados do melhor para o pior.
function vwap(levels, qty) {
  if (!Array.isArray(levels) || !levels.length || !(qty > 0)) return null;
  let left = qty, cost = 0, worst = null, used = 0;
  for (const lv of levels) {
    const p = Number(lv[0]), q = Number(lv[1]);
    if (!(p > 0) || !(q > 0)) continue;
    const take = Math.min(left, q);
    cost += take * p; left -= take; worst = p; used++;
    if (left <= qty * 1e-12) { left = 0; break; }
  }
  if (left > 0) return null;
  return { avg: cost / qty, worst, best: Number(levels[0][0]), levels: used, notional: cost };
}

// notional total disponível (quote) nos primeiros níveis do livro
function depthNotional(levels, maxLevels = 20) {
  let s = 0; for (const lv of (levels || []).slice(0, maxLevels)) { const p = Number(lv[0]), q = Number(lv[1]); if (p > 0 && q > 0) s += p * q; }
  return s;
}

// Execução IOC simulada: quanto enche uma ordem limitada contra o livro (sem passar do preço-limite).
// side 'buy' consome asks com preço <= limit; side 'sell' consome bids com preço >= limit.
function simulateIoc(levels, side, qty, limit) {
  let left = qty, filled = 0, cost = 0;
  const rest = [];
  for (const lv of levels || []) {
    const p = Number(lv[0]), q = Number(lv[1]);
    if (!(p > 0) || !(q > 0)) continue;
    const ok = side === 'buy' ? p <= limit + 1e-12 : p >= limit - 1e-12;
    if (!ok || left <= 0) { rest.push([p, q]); continue; }
    const take = Math.min(left, q);
    filled += take; cost += take * p; left -= take;
    if (q - take > 0) rest.push([p, q - take]);
  }
  return { filled, cost, avg: filled > 0 ? cost / filled : null, rest };
}

// Rota simultânea (compra em A, venda em B) para `qty` unidades da moeda base.
// opts: feeBuy/feeSell (taxa taker, fração), slippageBufferPct (% extra sobre o notional para cobrir o livro mexer
// entre a leitura e a ordem), rebalanceCost (custo de reequilíbrio amortizado por operação, na moeda de cotação).
function computeRoute(buyBook, sellBook, qty, opts = {}) {
  const feeBuy = num(opts.feeBuy, 0.001), feeSell = num(opts.feeSell, 0.001);
  const buy = vwap(buyBook && buyBook.asks, qty), sell = vwap(sellBook && sellBook.bids, qty);
  if (!buy || !sell) return null;
  const spend = qty * buy.avg, gross = qty * sell.avg;
  const feeBuyAmt = spend * feeBuy, feeSellAmt = gross * feeSell;
  const slippageCost = spend * num(opts.slippageBufferPct, 0) / 100;
  const rebalanceCost = Math.max(num(opts.rebalanceCost, 0), 0);
  const cost = spend + feeBuyAmt;
  const revenue = gross - feeSellAmt;
  const net = revenue - cost - slippageCost - rebalanceCost;
  return {
    qty, buy, sell, spend, gross,
    feeBuy: feeBuyAmt, feeSell: feeSellAmt, fees: feeBuyAmt + feeSellAmt,
    slippageCost, rebalanceCost,
    cost, revenue, net, netPct: net / cost * 100,
    // spread bruto no topo do livro (NÃO é lucro) e spread depois do VWAP
    grossSpreadPct: (sell.best / buy.best - 1) * 100,
    vwapSpreadPct: (sell.avg / buy.avg - 1) * 100,
    // slippage já embutido no VWAP face ao melhor preço (informativo, em %)
    slippagePct: ((buy.avg / buy.best - 1) + (1 - sell.avg / sell.best)) * 100,
    depthQuote: Math.min(depthNotional(buyBook.asks), depthNotional(sellBook.bids))
  };
}

// idade da cotação: tempo desde que chegou ao servidor e atraso declarado pela corretora (timestamp do livro)
function quoteAge(book, now = Date.now()) {
  const fetchedAt = num(book && book.fetchedAt, null);
  const ts = num(book && book.timestamp, null);
  const ageMs = fetchedAt == null ? Infinity : Math.max(now - fetchedAt, 0);
  const lagMs = ts != null && fetchedAt != null ? Math.max(fetchedAt - ts, 0) : 0;   // relógios adiantados contam 0
  return { ageMs, lagMs, effectiveMs: ageMs + lagMs };
}
const isStale = (book, maxAgeMs, now = Date.now()) => quoteAge(book, now).effectiveMs > maxAgeMs;

// filtros configuráveis (env + definições guardadas); valores por omissão conservadores
function loadFilters(env = process.env, overrides = {}) {
  const o = overrides || {};
  const pick = (k, envK, d) => num(o[k] != null ? o[k] : env[envK], d);
  return {
    minNetPct: pick('minNetPct', 'MIN_NET_PCT', num(env.MIN_PROFIT_PCT, 0.10)),
    minDepthQuote: pick('minDepthQuote', 'MIN_DEPTH_QUOTE', 250),
    maxSlippagePct: pick('maxSlippagePct', 'MAX_SLIPPAGE_PCT', 0.10),
    maxPerTrade: pick('maxPerTrade', 'MAX_ORDER_QUOTE', 200),
    minExchanges: Math.max(2, Math.round(pick('minExchanges', 'MIN_EXCHANGES', 2))),
    maxQuoteAgeMs: pick('maxQuoteAgeMs', 'MAX_QUOTE_AGE_MS', 5000),
    slippageBufferPct: pick('slippageBufferPct', 'SLIPPAGE_BUFFER_PCT', 0.01)
  };
}
const FILTER_BOUNDS = { minNetPct: [0, 5], minDepthQuote: [0, 1e7], maxSlippagePct: [0, 5], maxPerTrade: [1, 1e6], minExchanges: [2, 10], maxQuoteAgeMs: [500, 120000], slippageBufferPct: [0, 2] };
function sanitizeFilters(input = {}) {
  const out = {};
  for (const [k, [lo, hi]] of Object.entries(FILTER_BOUNDS)) {
    if (input[k] == null || input[k] === '') continue;
    const v = Number(input[k]); if (!Number.isFinite(v)) continue;
    out[k] = Math.min(Math.max(v, lo), hi);
  }
  return out;
}

// verifica uma rota calculada contra os filtros. ctx: { quoteAgeMs, exchangesForSymbol }
function checkFilters(r, f, ctx = {}) {
  const reasons = [];
  if (!r) return { ok: false, reasons: ['sem profundidade'] };
  if (r.netPct < f.minNetPct) reasons.push(`líquido ${r.netPct.toFixed(4)}% < mínimo ${f.minNetPct}%`);
  if (r.depthQuote < f.minDepthQuote) reasons.push(`profundidade ${r.depthQuote.toFixed(0)} < ${f.minDepthQuote}`);
  if (r.slippagePct > f.maxSlippagePct) reasons.push(`slippage ${r.slippagePct.toFixed(4)}% > ${f.maxSlippagePct}%`);
  if (r.cost > f.maxPerTrade * 1.0001 && !ctx.fiat) reasons.push(`valor ${r.cost.toFixed(2)} > máximo por trade ${f.maxPerTrade}`);
  if (ctx.quoteAgeMs != null && ctx.quoteAgeMs > f.maxQuoteAgeMs) reasons.push(`cotação desatualizada (${Math.round(ctx.quoteAgeMs)} ms)`);
  if (ctx.exchangesForSymbol != null && ctx.exchangesForSymbol < f.minExchanges) reasons.push(`só ${ctx.exchangesForSymbol} corretoras com o par`);
  return { ok: reasons.length === 0, reasons };
}

// Deduplicação de simulações: a mesma oportunidade (rota + preços do livro) só conta uma vez,
// até o preço efetivo mudar mais do que `priceTolBps` ou passar `cooldownMs`.
class SimDedupe {
  constructor({ cooldownMs = 300000, priceTolBps = 2, max = 2000 } = {}) { this.cooldownMs = cooldownMs; this.tol = priceTolBps / 10000; this.max = max; this.map = new Map(); this.counted = 0; this.skipped = 0; }
  // snap = { buy, sell } (preços VWAP); devolve { count: bool, reason }
  check(id, snap, now = Date.now()) {
    const prev = this.map.get(id);
    let reason = 'nova';
    if (prev) {
      const changed = Math.abs(snap.buy / prev.buy - 1) > this.tol || Math.abs(snap.sell / prev.sell - 1) > this.tol;
      const cooled = now - prev.at >= this.cooldownMs;
      if (!changed && !cooled) { this.skipped++; return { count: false, reason: 'mesmo livro (já contada)' }; }
      reason = changed ? 'livro mudou' : 'cooldown passou';
    }
    this.map.set(id, { buy: snap.buy, sell: snap.sell, at: now });
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
    this.counted++;
    return { count: true, reason };
  }
  // sem marcar: esta oportunidade seria contada agora?
  blocked(id, snap, now = Date.now()) {
    const prev = this.map.get(id); if (!prev) return false;
    const changed = Math.abs(snap.buy / prev.buy - 1) > this.tol || Math.abs(snap.sell / prev.sell - 1) > this.tol;
    return !changed && now - prev.at < this.cooldownMs;
  }
  stats() { return { tracked: this.map.size, counted: this.counted, skipped: this.skipped, cooldownSec: this.cooldownMs / 1000, priceTolBps: this.tol * 10000 }; }
}

// assinatura curta de um livro (para chaves de idempotência)
function bookSignature(buyBook, sellBook, n = 3) {
  const s = b => (b || []).slice(0, n).map(l => Number(l[0]).toPrecision(8) + 'x' + Number(l[1]).toPrecision(6)).join(',');
  return s(buyBook && buyBook.asks) + '|' + s(sellBook && sellBook.bids);
}

module.exports = { num, bool, vwap, depthNotional, simulateIoc, computeRoute, quoteAge, isStale, loadFilters, sanitizeFilters, checkFilters, SimDedupe, bookSignature, FILTER_BOUNDS };
