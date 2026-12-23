'use strict';
// JET7 2.4.0 — oportunidades com risco, filtros e "melhor rota agora".
// Só LÊ o que o scanner do servidor já calculou (caches de rotas simultâneas, USDT/fiat e USDT/fiat com transferência).
// Não envia ordens, não cria rotas de execução e não inventa números: campo sem dados = null.
const RL = require('./jet7-risklevel');
const num = (v, d = null) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const r6 = x => (x == null ? null : Math.round(x * 1e6) / 1e6);

// rota simultânea entre stablecoins (saída de quote() / scanOpps)
function fromCex(q, now) {
  const [base, quote] = String(q.symbol).split('/'), p = q.preview || {};
  const invest = num(p.invest, num(q.amount, 0) * num(q.buyPrice, 1));
  return { kind: 'simultanea', id: q.id || `${q.symbol}:${q.buyExchange}>${q.sellExchange}`, symbol: q.symbol, buyExchange: q.buyExchange, sellExchange: q.sellExchange,
    amount: num(q.amount), invest, quoteCcy: quote, grossPct: num(q.grossPct), netPct: num(q.netPct), netProfit: num(q.netProfit), feesTotal: num(p.feesTotal),
    depthQuote: num(q.depthQuote), slippagePct: num(q.slippagePct), quoteAgeMs: q.quoteAgeMs == null ? null : num(q.quoteAgeMs, 0) + Math.max(0, now - num(q.computedAt, now)),
    meetsMin: p.meetsMin !== false, rejected: p.rejected || [], needsTransfer: false,
    needBuy: { coin: quote, amount: invest }, needSell: { coin: base, amount: num(q.amount, 0) }, buyPrice: num(q.buyPrice), sellPrice: num(q.sellPrice) };
}
// USDT/fiat simultânea (quoteFiat): valores em USDT; a profundidade vem na moeda fiat e é convertida para USDT
function fromFiat(o, now) {
  const mid = (num(o.buyPrice, 0) + num(o.sellPrice, 0)) / 2 || null, amt = num(o.amount, 0);
  const fees = mid ? amt * (num(o.fees && o.fees.buy, 0) + num(o.fees && o.fees.sell, 0)) + num(o.rebalanceUsdtPerOp, 0) : null;
  return { kind: 'fiat', id: o.id, symbol: o.symbol, buyExchange: o.buyExchange, sellExchange: o.sellExchange, amount: amt, invest: amt, quoteCcy: 'USDT', fiat: o.fiat,
    grossPct: num(o.grossPct), netPct: num(o.netPct), netProfit: num(o.netProfit), feesTotal: fees, depthQuote: mid && o.depthQuote != null ? num(o.depthQuote, 0) / mid : null,
    slippagePct: num(o.slippagePct), quoteAgeMs: o.quoteAgeMs == null ? null : num(o.quoteAgeMs, 0) + Math.max(0, now - num(o.computedAt, now)),
    meetsMin: o.meetsMin !== false, rejected: o.rejected || [], needsTransfer: false,
    needBuy: { coin: o.fiat || String(o.symbol).split('/')[1], amount: amt * num(o.buyPrice, 0) }, needSell: { coin: 'USDT', amount: amt }, buyPrice: num(o.buyPrice), sellPrice: num(o.sellPrice) };
}
// USDT/fiat com transferência (última candidata do simulador 2.3.0): sempre só simulação
function fromFiatTransfer(t, now) {
  const at = Date.parse(t.at);
  const mid = (num(t.buyAvg, 0) + num(t.sellAvg, 0)) / 2 || null;
  return { kind: 'fiat_transfer', id: `FIATTX:${t.symbol}:${t.buyExchange}>${t.sellExchange}`, symbol: t.symbol, buyExchange: t.buyExchange, sellExchange: t.sellExchange,
    amount: num(t.usdt), invest: num(t.usdt), quoteCcy: 'USDT', network: t.network || null, grossPct: num(t.grossPct), netPct: num(t.netPct), netProfit: num(t.netUsdt),
    feesTotal: mid && t.feesFiat != null ? num(t.feesFiat, 0) / mid : null, depthQuote: null, slippagePct: null, quoteAgeMs: Number.isFinite(at) ? Math.max(0, now - at) : null,
    meetsMin: t.meetsMin !== false, rejected: [], needsTransfer: true, needBuy: null, needSell: null, buyPrice: num(t.buyAvg), sellPrice: num(t.sellAvg) };
}

// 2.7.0: ciclo triangular (motor jet7-tri27.js) — 3 pernas na MESMA corretora; NUNCA executável a partir da tabela
const TRI_BLOCK = 'triangular: só monitorização/simulação — nunca executável a partir da tabela';
function fromTri(o, now) {
  const path = Array.isArray(o.path) ? o.path : String(o.route || '').split('→');
  return { kind: 'triangular', id: 'TRI27:' + o.exchange + ':' + o.id, symbol: path.slice(0, 3).join('/'), route: o.route || path.join('→'), legs: o.symbols || null,
    buyExchange: o.exchange, sellExchange: o.exchange, amount: num(o.amount), invest: num(o.amount), quoteCcy: o.start || path[0] || 'USDT',
    grossPct: num(o.grossPct), netPct: num(o.netPct), netProfit: num(o.net), feesTotal: o.feesTotal == null ? null : num(o.feesTotal, 0) + num(o.bufferTotal, 0),
    depthQuote: num(o.depthStart), slippagePct: num(o.slippagePct), quoteAgeMs: o.quoteAgeMs == null ? null : num(o.quoteAgeMs, 0) + Math.max(0, now - num(o.scannedAt, now)),
    meetsMin: !!o.meetsMin, rejected: o.rejected || [], needsTransfer: false, needBuy: null, needSell: null, buyPrice: null, sellPrice: null };
}
// moedas de uma rota (para o filtro fiat/stablecoin): partes do símbolo e do caminho
const FIATS = ['BRL', 'EUR', 'USD', 'TRY'];
const ccysOf = o => [...new Set(String(o.symbol || '').toUpperCase().split('/').concat(o.route ? String(o.route).toUpperCase().split('→') : []).filter(Boolean))];

// ctx: { cex:[], fiat:[], fiatTx:{symbol: last}, tri:[], now, assessCtx, latency(id), transferSec, simulated }
function buildRoutes(ctx) {
  const now = ctx.now || Date.now(), out = [];
  for (const q of ctx.cex || []) if (q && q.symbol) out.push(fromCex(q, now));
  for (const o of ctx.fiat || []) if (o && o.symbol) out.push(fromFiat(o, now));
  for (const t of Object.values(ctx.fiatTx || {})) if (t && t.symbol) out.push(fromFiatTransfer(t, now));
  for (const o of ctx.tri || []) if (o && o.ok && o.exchange) out.push(fromTri(o, now));
  for (const o of out) {
    o.risk = RL.assessRoute(o, ctx.assessCtx || {});
    if (o.kind === 'triangular') { o.risk.executable = false; o.risk.reason = TRI_BLOCK; o.executableFromTable = false; }
    o.estTimeSec = RL.estTimeSec({ latBuyMs: ctx.latency ? ctx.latency(o.buyExchange) : null, latSellMs: ctx.latency ? ctx.latency(o.sellExchange) : null, transferSec: o.needsTransfer ? ctx.transferSec : 0 });
    o.label = ctx.simulated === false ? 'REAL' : 'SIMULADO';
    for (const k of ['grossPct', 'netPct', 'netProfit', 'feesTotal', 'depthQuote', 'slippagePct', 'invest']) o[k] = r6(o[k]);
    delete o.needBuy; delete o.needSell;
  }
  return RL.rankRoutes(out);
}
function bestRoute(routes) {
  if (!routes.length) return null;
  const exec = routes.find(o => o.risk.executable);
  const top = exec || routes.slice().sort((a, b) => (num(b.netProfit, -1e9) - num(a.netProfit, -1e9)))[0];
  return { symbol: top.symbol, kind: top.kind, buyExchange: top.buyExchange, sellExchange: top.sellExchange, grossPct: top.grossPct, netPct: top.netPct, netProfit: top.netProfit,
    invest: top.invest, executable: top.risk.executable, reason: top.risk.reason, risk: top.risk.level, label: top.label, quoteAgeMs: top.quoteAgeMs };
}
// lê os filtros da query string (validados)
function parseQuery(q = {}) {
  const s = v => (v == null ? '' : String(v).slice(0, 40));
  const f = { exchange: s(q.exchange).toLowerCase() || null, symbol: s(q.symbol).toUpperCase() || null, stable: s(q.stable).toUpperCase() || null,
    minNetPct: q.minNetPct === undefined || q.minNetPct === '' ? null : num(q.minNetPct), minDepth: q.minDepth === undefined || q.minDepth === '' ? null : num(q.minDepth),
    risk: RL.normLevel(q.risk), onlyExecutable: q.onlyExecutable === '1' || q.onlyExecutable === 'true', kind: ['simultanea', 'fiat', 'fiat_transfer', 'triangular'].includes(q.kind) ? q.kind : null,
    ccy: s(q.ccy).toUpperCase() || null };   // 2.7.0: moeda fiat (BRL/EUR/USD) ou stablecoin (USDT/USDC/USDS/EURC...) presente na rota
  if (f.ccy && !/^[A-Z0-9]{2,12}$/.test(f.ccy)) f.ccy = null;
  if (f.exchange && !/^[a-z0-9]+$/.test(f.exchange)) f.exchange = null;
  if (f.symbol && !/^[A-Z0-9]+\/[A-Z0-9]+$/.test(f.symbol)) f.symbol = null;
  if (f.stable && !/^[A-Z0-9]+$/.test(f.stable)) f.stable = null;
  return f;
}

// regista GET /api/opps24 e GET /api/best-route (só dono; o middleware /api já exige o token)
// deps: { wrap, collect: async () => ({ cex, fiat, fiatTx, at }), context: () => ({ assessCtx, latency, transferSec, simulated, mode }) }
function register(app, deps) {
  const snapshot = async () => {
    const data = await deps.collect(); const c = deps.context();
    const routes = buildRoutes({ ...data, ...c, now: Date.now() });
    return { data, c, routes };
  };
  app.get('/api/opps24', deps.wrap(async (req, res) => {
    const { data, c, routes } = await snapshot(), f = parseQuery(req.query);
    const shown = filterCcy(RL.filterRoutes(routes, f), f.ccy), limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const facets = { exchanges: [...new Set(routes.flatMap(o => [o.buyExchange, o.sellExchange]))].sort(), symbols: [...new Set(routes.map(o => o.symbol))].sort(),
      stables: [...new Set(routes.flatMap(o => String(o.symbol).split('/')))].filter(x => !FIATS.includes(x)).sort(),
      fiats: [...new Set(routes.flatMap(ccysOf))].filter(x => FIATS.includes(x)).sort(), ccys: [...new Set(routes.flatMap(ccysOf))].sort(),
      kinds: [...new Set(routes.map(o => o.kind))].sort() };
    res.json({ ok: true, version: '2.7.0', label: c.simulated === false ? 'REAL' : 'SIMULADO', mode: c.mode, at: new Date().toISOString(), scannedAt: data.at || null,
      minNetPct: c.assessCtx.minNetPct, filters: f, total: routes.length, shownCount: shown.length, executableCount: routes.filter(o => o.risk.executable).length,
      facets, best: bestRoute(routes), routes: shown.slice(0, limit) });
  }));
  app.get('/api/best-route', deps.wrap(async (req, res) => {
    const { data, c, routes } = await snapshot();
    res.json({ ok: true, label: c.simulated === false ? 'REAL' : 'SIMULADO', mode: c.mode, at: new Date().toISOString(), scannedAt: data.at || null, total: routes.length, best: bestRoute(routes) });
  }));
}
// filtro por moeda (fiat ou stablecoin): a moeda tem de aparecer no par ou no caminho do ciclo
function filterCcy(list, ccy) { if (!ccy) return list; const c = String(ccy).toUpperCase(); return list.filter(o => ccysOf(o).includes(c)); }
module.exports = { TRI_BLOCK, FIATS, fromTri, filterCcy, ccysOf, buildRoutes, bestRoute, parseQuery, register, fromCex, fromFiat, fromFiatTransfer };
