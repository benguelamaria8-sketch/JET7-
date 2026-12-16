// JET7 2.2 — Opportunity Scanner: CEX–CEX (mesmo par, compra em A, venda em B) e triangular (dentro de uma corretora,
// só triângulos com stablecoins: USDT→USDC→X→USDT e o inverso), com lucro líquido por VWAP sobre a profundidade,
// taxas, slippage, liquidez, pontuação de risco de execução, confiança dos dados e ranking.
// Funções puras + uma classe Scanner que recebe as dependências do servidor (nenhuma ordem é enviada aqui).
'use strict';
const core = require('./jet7-core');

// ---------- VWAP gastando um valor em moeda de cotação (compra) ----------
// asks ordenados do melhor para o pior; devolve quanto da moeda base se recebe por `quoteAmt`.
function vwapSpend(levels, quoteAmt) {
  if (!Array.isArray(levels) || !levels.length || !(quoteAmt > 0)) return null;
  let left = quoteAmt, base = 0, worst = null, used = 0;
  for (const lv of levels) {
    const p = Number(lv[0]), q = Number(lv[1]);
    if (!(p > 0) || !(q > 0)) continue;
    const take = Math.min(left, p * q);
    base += take / p; left -= take; worst = p; used++;
    if (left <= quoteAmt * 1e-12) { left = 0; break; }
  }
  if (left > 0) return null;
  return { base, avg: quoteAmt / base, worst, best: Number(levels[0][0]), levels: used };
}

// mercado que converte `from` em `to`: devolve { symbol, side } ou null
function legMarket(from, to, has) {
  if (has(`${to}/${from}`)) return { symbol: `${to}/${from}`, side: 'buy' };    // gastar `from` (cotação) para comprar `to` (base)
  if (has(`${from}/${to}`)) return { symbol: `${from}/${to}`, side: 'sell' };   // vender `from` (base) por `to` (cotação)
  return null;
}

// triângulos com stablecoins dentro de uma corretora: USDT→USDC→X→USDT e USDT→X→USDC→USDT
function buildTriangles(has, assets, { start = 'USDT', bridge = 'USDC' } = {}) {
  const out = [];
  if (!legMarket(start, bridge, has)) return out;
  for (const X of assets) {
    if (!X || X === start || X === bridge) continue;
    for (const path of [[start, bridge, X, start], [start, X, bridge, start]]) {
      const legs = [];
      for (let i = 0; i < 3; i++) { const m = legMarket(path[i], path[i + 1], has); if (!m) { legs.length = 0; break; } legs.push({ from: path[i], to: path[i + 1], ...m }); }
      if (legs.length === 3) out.push({ path, id: path.join('→'), legs });
    }
  }
  return out;
}

// Avalia um ciclo triangular com VWAP em cada etapa. Valida liquidez de CADA uma das 3 etapas e rejeita ciclos com líquido negativo.
// tri: { path, legs:[{from,to,symbol,side}] }, books: { symbol: book }, fee(symbol) -> fração taker
// o: { amount, minLegDepthQuote, maxQuoteAgeMs, maxSlippagePct, slippageBufferPct, now }
function evalTriangle(tri, books, fee, o = {}) {
  const amount = Number(o.amount) || 0, now = o.now || Date.now();
  const reasons = [], legs = [];
  let carry = amount, maxAge = 0, slipSum = 0;
  for (const [i, L] of tri.legs.entries()) {
    const b = books[L.symbol];
    const leg = { n: i + 1, from: L.from, to: L.to, symbol: L.symbol, side: L.side, amountIn: carry };
    if (!b || !b.bids || !b.asks) { reasons.push(`etapa ${i + 1} (${L.symbol}): sem livro`); legs.push({ ...leg, ok: false }); carry = 0; break; }
    const age = core.quoteAge(b, now).effectiveMs; maxAge = Math.max(maxAge, age);
    if (o.maxQuoteAgeMs && age > o.maxQuoteAgeMs) reasons.push(`etapa ${i + 1} (${L.symbol}): cotação desatualizada (${Math.round(age)} ms)`);
    const f = Number(fee(L.symbol)) || 0;
    let w, out, depthQuote;
    if (L.side === 'buy') { w = vwapSpend(b.asks, carry); out = w ? w.base * (1 - f) : 0; depthQuote = core.depthNotional(b.asks); }
    else { w = core.vwap(b.bids, carry); out = w ? carry * w.avg * (1 - f) : 0; depthQuote = core.depthNotional(b.bids); }
    // valor da etapa na moeda de cotação do mercado (para comparar com a profundidade)
    const notional = L.side === 'buy' ? carry : (w ? carry * w.avg : carry * Number(b.bids[0]?.[0] || 0));
    const slip = w ? (L.side === 'buy' ? (w.avg / w.best - 1) : (1 - w.avg / w.best)) * 100 : null;
    const ok = !!w && (!o.minLegDepthQuote || depthQuote >= o.minLegDepthQuote) && (!o.maxSlippagePct || slip <= o.maxSlippagePct);
    if (!w) reasons.push(`etapa ${i + 1} (${L.symbol}): profundidade insuficiente para ${carry.toFixed(4)} ${L.from}`);
    else if (o.minLegDepthQuote && depthQuote < o.minLegDepthQuote) reasons.push(`etapa ${i + 1} (${L.symbol}): livro fino (${depthQuote.toFixed(0)} < ${o.minLegDepthQuote})`);
    else if (o.maxSlippagePct && slip > o.maxSlippagePct) reasons.push(`etapa ${i + 1} (${L.symbol}): slippage ${slip.toFixed(4)}% > ${o.maxSlippagePct}%`);
    legs.push({ ...leg, ok, fee: f, avg: w ? w.avg : null, worst: w ? w.worst : null, best: w ? w.best : null, levels: w ? w.levels : 0, amountOut: out, depthQuote, notional, slippagePct: slip, ageMs: age });
    if (slip != null) slipSum += slip;
    if (!w) { carry = 0; break; }
    carry = out;
  }
  const back = carry;
  const slippageCost = amount * (Number(o.slippageBufferPct) || 0) / 100;
  const net = back - amount - slippageCost;
  const netPct = amount > 0 ? net / amount * 100 : -100;
  const complete = legs.length === 3 && legs.every(l => l.ok);
  if (legs.length === 3 && back > 0 && net <= 0) reasons.push(`ciclo sem lucro líquido (${netPct.toFixed(4)}% ≤ 0)`);
  const minDepth = legs.length ? Math.min(...legs.map(l => l.depthQuote || 0)) : 0;
  return { type: 'triangular', path: tri.path, id: tri.id, legs, amount, back, net, netPct, slippageCost, slippagePct: slipSum, quoteAgeMs: maxAge, depthQuote: minDepth,
    executable: complete && net > 0 && reasons.length === 0, reasons, estimated: true, label: 'ESTIMADO' };
}

// ---------- pontuação de risco de execução (0 = baixo, 100 = alto) ----------
// f: { quoteAgeMs, maxQuoteAgeMs, slippagePct, maxSlippagePct, amountQuote, depthQuote, legs, sequential, errorRate }
function executionRisk(f) {
  const cl = (x) => Math.max(0, Math.min(1, Number.isFinite(x) ? x : 1));
  const age = cl((f.quoteAgeMs || 0) / Math.max(f.maxQuoteAgeMs || 5000, 1)) * 25;
  const slip = cl((f.slippagePct || 0) / Math.max(f.maxSlippagePct || 0.1, 1e-6)) * 20;
  const depth = cl((f.amountQuote || 0) / Math.max(f.depthQuote || 0, 1e-9) * 3) * 25;     // ocupar ≥1/3 do livro = risco máximo
  const legs = Math.min(15, ((f.legs || 2) - 1) * 5 + (f.sequential ? 5 : 0));                  // 2 pernas simultâneas = 5; 3 sequenciais = 15
  const err = cl((f.errorRate || 0) * 2) * 15;
  const score = Math.round(age + slip + depth + legs + err);
  return { score, level: score < 30 ? 'baixo' : score < 60 ? 'médio' : 'alto', parts: { age: Math.round(age), slippage: Math.round(slip), depth: Math.round(depth), legs, errors: Math.round(err) } };
}
// ---------- confiança dos dados (0–1) ----------
// f: { quoteAgeMs, maxQuoteAgeMs, lagMs, errorRate, feeFromAccount, wsSource }
function dataConfidence(f) {
  let c = 1;
  c -= Math.min(0.4, (f.quoteAgeMs || 0) / Math.max(f.maxQuoteAgeMs || 5000, 1) * 0.4);
  c -= Math.min(0.2, (f.lagMs || 0) / 5000 * 0.2);
  c -= Math.min(0.3, (f.errorRate || 0) * 0.6);
  if (f.feeFromAccount === false) c -= 0.05;          // taxa geral do mercado (não a da conta)
  return Math.max(0, Math.round(c * 100) / 100);
}
// ---------- ranking: líquido %, liquidez, confiança e risco ----------
function rankScore(o) {
  const net = Number(o.netPct) || -1, liq = Math.log10(Math.max(Number(o.depthQuote) || 1, 1));
  return Math.round((net * 100 + liq * 2 + (o.confidence || 0) * 10 - (o.risk?.score || 0) * 0.1) * 1000) / 1000;
}
function rank(list) {
  for (const o of list) o.rankScore = rankScore(o);
  return list.sort((a, b) => (Number(b.executable) - Number(a.executable)) || (b.rankScore - a.rankScore));
}

// ---------- Scanner contínuo ----------
// deps: { quoteCex(a,b,symbol,amount,{exchangesForSymbol}) -> quote do servidor | null, supports(id,symbol), fetchBook(id,symbol), fee(id,symbol),
//         hasMarket(id,symbol), cexSymbols(), cexExchanges(), triExchanges(), triAssets(), errorRate(id), feeFromAccount(id), filters(), amount(), log? }
class Scanner {
  constructor(deps, { intervalSec = 30, triMinLegDepthQuote = 1000 } = {}) {
    this.d = deps; this.intervalSec = intervalSec; this.triMinLegDepthQuote = triMinLegDepthQuote;
    this.last = { at: null, ms: null, cex: [], triangular: [], ranked: [], errors: [] }; this.runs = 0; this.busy = false; this.timer = null; this.listeners = [];
  }
  onResult(fn) { this.listeners.push(fn); }
  annotate(o, kind) {
    const F = this.d.filters();
    const exs = kind === 'cex' ? [o.buyExchange, o.sellExchange] : [o.exchange];
    const errorRate = Math.max(0, ...exs.map(x => Number(this.d.errorRate(x)) || 0));
    const amountQuote = kind === 'cex' ? (o.preview?.invest ?? o.amount * (o.buyPrice || 1)) : o.amount;
    o.risk = executionRisk({ quoteAgeMs: o.quoteAgeMs, maxQuoteAgeMs: F.maxQuoteAgeMs, slippagePct: Math.abs(o.slippagePct || 0), maxSlippagePct: F.maxSlippagePct, amountQuote, depthQuote: o.depthQuote, legs: kind === 'cex' ? 2 : 3, sequential: kind !== 'cex', errorRate });
    o.confidence = dataConfidence({ quoteAgeMs: o.quoteAgeMs, maxQuoteAgeMs: F.maxQuoteAgeMs, errorRate, feeFromAccount: exs.every(x => this.d.feeFromAccount(x)) });
    o.kind = kind;
    return o;
  }
  async scanCex(amount) {
    const out = [], F = this.d.filters();
    for (const symbol of this.d.cexSymbols()) {
      const ids = [];
      for (const id of this.d.cexExchanges()) if (await this.d.supports(id, symbol)) ids.push(id);
      if (ids.length < F.minExchanges) continue;
      for (const a of ids) for (const b of ids) {
        if (a === b) continue;
        let q = null; try { q = await this.d.quoteCex(a, b, symbol, amount, { exchangesForSymbol: ids.length }); } catch (e) { this.last.errors.push(`${a}>${b} ${symbol}: ${String(e.message || e).slice(0, 80)}`); }
        if (!q) continue;
        const o = { id: `${symbol}:${a}>${b}`, symbol, buyExchange: a, sellExchange: b, amount: q.amount, buyPrice: q.buyPrice, sellPrice: q.sellPrice, grossPct: q.grossPct, netPct: q.netPct, netProfit: q.netProfit,
          slippagePct: q.slippagePct, depthQuote: q.depthQuote, quoteAgeMs: q.quoteAgeMs, fees: q.fees, preview: q.preview, executable: !!q.preview?.meetsMin, reasons: q.preview?.rejected || [], estimated: true };
        out.push(this.annotate(o, 'cex'));
      }
    }
    return out;
  }
  async scanTriangles(amount) {
    const out = [], F = this.d.filters(), assets = this.d.triAssets();
    for (const id of this.d.triExchanges()) {
      if (!(await this.d.supports(id, 'USDC/USDT'))) continue;
      const has = s => this.d.hasMarket(id, s);
      for (const tri of buildTriangles(has, assets)) {
        const books = {};
        try { for (const L of tri.legs) books[L.symbol] = books[L.symbol] || await this.d.fetchBook(id, L.symbol); }
        catch (e) { this.last.errors.push(`${id} ${tri.id}: ${String(e.message || e).slice(0, 80)}`); continue; }
        const r = evalTriangle(tri, books, s => this.d.fee(id, s), { amount, minLegDepthQuote: this.triMinLegDepthQuote, maxQuoteAgeMs: F.maxQuoteAgeMs, maxSlippagePct: F.maxSlippagePct, slippageBufferPct: F.slippageBufferPct });
        if (r.executable && r.netPct < F.minNetPct) { r.executable = false; r.reasons.push(`líquido ${r.netPct.toFixed(4)}% < mínimo ${F.minNetPct}%`); }
        const o = { ...r, id: `TRI:${id}:${tri.id}`, exchange: id, symbol: tri.id, netProfit: r.net, estimated: true };
        out.push(this.annotate(o, 'triangular'));
      }
    }
    return out;
  }
  async scan() {
    if (this.busy) return this.last;
    this.busy = true; const t0 = Date.now(); this.last.errors = [];
    try {
      const amount = this.d.amount();
      const cex = await this.scanCex(amount);
      const tri = await this.scanTriangles(amount);
      const ranked = rank([...cex, ...tri]);
      this.last = { at: new Date().toISOString(), ms: Date.now() - t0, amount, cex: cex.length, triangular: tri.length, executable: ranked.filter(o => o.executable).length, ranked, errors: this.last.errors.slice(0, 20) };
      this.runs++;
      for (const fn of this.listeners) { try { fn(this.last); } catch (e) {} }
      return this.last;
    } finally { this.busy = false; }
  }
  start() { if (this.timer) return; const loop = async () => { try { await this.scan(); } catch (e) { if (this.d.log) this.d.log('warn', 'scanner_error', { error: String(e.message || e).slice(0, 160) }); } this.timer = setTimeout(loop, this.intervalSec * 1000); if (this.timer.unref) this.timer.unref(); }; this.timer = setTimeout(loop, 5000); if (this.timer.unref) this.timer.unref(); }
  stop() { clearTimeout(this.timer); this.timer = null; }
  status() { return { at: this.last.at, ms: this.last.ms, runs: this.runs, busy: this.busy, intervalSec: this.intervalSec, cex: this.last.cex || 0, triangular: this.last.triangular || 0, executable: this.last.executable || 0, errors: (this.last.errors || []).length }; }
}

// ======================= Fase 2 (2.2-A): avaliação pura sobre livros fornecidos =======================
// Tudo abaixo trabalha só com dados recebidos (livros já lidos pelo servidor). Nenhuma rede, nenhuma ordem.
// Todo o lucro devolvido é ESTIMADO (VWAP sobre o livro no instante da leitura).

const CEX_DEFAULT = ['binance', 'okx', 'bybit'];
const DEFAULT_FILTERS = () => core.loadFilters({}, {});

// slippage de uma perna face ao melhor preço (%), positivo = pior que o topo
const legSlip = (w, side) => (w ? (side === 'buy' ? (w.avg / w.best - 1) : (1 - w.avg / w.best)) * 100 : null);

// Avalia CEX–CEX (compra em A, venda em B, mesmo par). Valida cada perna: livro, idade, profundidade e slippage.
// p: { symbol, buyExchange, sellExchange, buyBook, sellBook, amountQuote | qty, feeBuy, feeSell, filters?, now?, rebalanceCost? }
function evalCex(p) {
  const F = { ...DEFAULT_FILTERS(), ...(p.filters || {}) }, now = p.now || Date.now();
  const reasons = [], legs = [];
  const feeBuy = core.num(p.feeBuy, 0.001), feeSell = core.num(p.feeSell, 0.001);
  let qty = Number(p.qty) > 0 ? Number(p.qty) : null;
  if (!qty && p.buyBook && Array.isArray(p.buyBook.asks)) { const w = vwapSpend(p.buyBook.asks, Number(p.amountQuote) || 0); qty = w ? w.base : null; }
  const spec = [
    { n: 1, exchange: p.buyExchange, side: 'buy', book: p.buyBook, levels: p.buyBook && p.buyBook.asks },
    { n: 2, exchange: p.sellExchange, side: 'sell', book: p.sellBook, levels: p.sellBook && p.sellBook.bids }
  ];
  let maxAge = 0;
  for (const s of spec) {
    const leg = { n: s.n, exchange: s.exchange, side: s.side, symbol: p.symbol };
    if (!s.book || !Array.isArray(s.levels) || !s.levels.length) { reasons.push(`perna ${s.n} (${s.exchange}): sem livro`); legs.push({ ...leg, ok: false }); continue; }
    const age = core.quoteAge(s.book, now).effectiveMs; maxAge = Math.max(maxAge, age);
    const depthQuote = core.depthNotional(s.levels);
    const w = qty ? core.vwap(s.levels, qty) : null;
    const slip = legSlip(w, s.side);
    let ok = true;
    if (age > F.maxQuoteAgeMs) { ok = false; reasons.push(`perna ${s.n} (${s.exchange}): cotação desatualizada (${Number.isFinite(age) ? Math.round(age) + ' ms' : 'sem hora'})`); }
    if (depthQuote < F.minDepthQuote) { ok = false; reasons.push(`perna ${s.n} (${s.exchange}): profundidade ${depthQuote.toFixed(0)} < ${F.minDepthQuote}`); }
    if (!w) { ok = false; reasons.push(`perna ${s.n} (${s.exchange}): livro não chega para ${qty ? qty.toFixed(4) : '?'} ${p.symbol.split('/')[0]}`); }
    else if (slip > F.maxSlippagePct) { ok = false; reasons.push(`perna ${s.n} (${s.exchange}): slippage ${slip.toFixed(4)}% > ${F.maxSlippagePct}%`); }
    legs.push({ ...leg, ok, ageMs: age, depthQuote, avg: w ? w.avg : null, best: w ? w.best : null, worst: w ? w.worst : null, levels: w ? w.levels : 0, slippagePct: slip, fee: s.side === 'buy' ? feeBuy : feeSell });
  }
  const r = qty && p.buyBook && p.sellBook ? core.computeRoute(p.buyBook, p.sellBook, qty, { feeBuy, feeSell, slippageBufferPct: F.slippageBufferPct, rebalanceCost: p.rebalanceCost }) : null;
  if (r) {
    if (r.net <= 0) reasons.push(`sem lucro líquido (${r.netPct.toFixed(4)}% ≤ 0)`);
    else if (r.netPct < F.minNetPct) reasons.push(`líquido ${r.netPct.toFixed(4)}% < mínimo ${F.minNetPct}%`);
    if (r.cost > F.maxPerTrade * 1.0001) reasons.push(`valor ${r.cost.toFixed(2)} > máximo por operação ${F.maxPerTrade}`);
  } else if (!reasons.length) reasons.push('sem profundidade');
  const uniq = [...new Set(reasons)];
  return {
    id: `${p.symbol}:${p.buyExchange}>${p.sellExchange}`, type: 'cex', kind: 'cex', symbol: p.symbol, buyExchange: p.buyExchange, sellExchange: p.sellExchange,
    amount: qty || 0, amountQuote: r ? r.cost : 0, buyPrice: r ? r.buy.avg : null, sellPrice: r ? r.sell.avg : null,
    grossPct: r ? r.grossSpreadPct : null, netPct: r ? r.netPct : -100, netProfit: r ? r.net : 0, fees: r ? r.fees : 0,
    slippagePct: r ? r.slippagePct : null, slippageCost: r ? r.slippageCost : 0, depthQuote: r ? r.depthQuote : 0, quoteAgeMs: maxAge, legs,
    executable: !!r && r.net > 0 && legs.length === 2 && legs.every(l => l.ok) && uniq.length === 0, reasons: uniq, estimated: true, label: 'ESTIMADO'
  };
}

// risco e confiança como o Scanner faz, mas puro. ctx: { errorRate(ex), feeFromAccount(ex) }
function annotateOpp(o, F, ctx = {}) {
  F = { ...DEFAULT_FILTERS(), ...(F || {}) };
  const cex = o.kind === 'cex';
  const exs = cex ? [o.buyExchange, o.sellExchange] : [o.exchange];
  const errorRate = Math.max(0, ...exs.map(x => Number(ctx.errorRate ? ctx.errorRate(x) : 0) || 0));
  const amountQuote = cex ? (o.amountQuote || o.amount * (o.buyPrice || 1)) : o.amount;
  o.risk = executionRisk({ quoteAgeMs: o.quoteAgeMs, maxQuoteAgeMs: F.maxQuoteAgeMs, slippagePct: Math.abs(o.slippagePct || 0), maxSlippagePct: F.maxSlippagePct, amountQuote, depthQuote: o.depthQuote, legs: cex ? 2 : 3, sequential: !cex, errorRate });
  o.confidence = dataConfidence({ quoteAgeMs: Number.isFinite(o.quoteAgeMs) ? o.quoteAgeMs : F.maxQuoteAgeMs, maxQuoteAgeMs: F.maxQuoteAgeMs, errorRate, feeFromAccount: ctx.feeFromAccount ? exs.every(x => ctx.feeFromAccount(x)) : undefined });
  return o;
}

// CEX–CEX sobre um instantâneo de livros. p: { books: { ex: { symbol: book } }, exchanges?, symbols?, amountQuote, fee(ex,symbol), filters?, now?, errorRate?, feeFromAccount?, rebalanceCost?(symbol,a,b) }
function scanCexBooks(p) {
  const F = { ...DEFAULT_FILTERS(), ...(p.filters || {}) }, out = [];
  const exs = (p.exchanges || CEX_DEFAULT).filter(x => p.books && p.books[x]);
  const symbols = p.symbols || [...new Set(exs.flatMap(x => Object.keys(p.books[x])))];
  const fee = p.fee || (() => 0.001);
  for (const symbol of symbols) {
    const ids = exs.filter(x => p.books[x][symbol]);
    if (ids.length < F.minExchanges) continue;
    for (const a of ids) for (const b of ids) {
      if (a === b) continue;
      const o = evalCex({ symbol, buyExchange: a, sellExchange: b, buyBook: p.books[a][symbol], sellBook: p.books[b][symbol], amountQuote: p.amountQuote, feeBuy: fee(a, symbol), feeSell: fee(b, symbol), filters: F, now: p.now, rebalanceCost: p.rebalanceCost ? p.rebalanceCost(symbol, a, b) : 0 });
      out.push(annotateOpp(o, F, p));
    }
  }
  return out;
}

// triangular dentro de UMA corretora. p: { exchange, books: { symbol: book }, assets, fee(symbol), amount, filters?, now?, minLegDepthQuote?, start?, bridge? }
function scanTriangularBooks(p) {
  const F = { ...DEFAULT_FILTERS(), ...(p.filters || {}) }, out = [];
  const has = s => !!(p.books && p.books[s]);
  for (const tri of buildTriangles(has, p.assets || [], { start: p.start || 'USDT', bridge: p.bridge || 'USDC' })) {
    const r = evalTriangle(tri, p.books, p.fee || (() => 0.001), { amount: p.amount, minLegDepthQuote: p.minLegDepthQuote != null ? p.minLegDepthQuote : 1000, maxQuoteAgeMs: F.maxQuoteAgeMs, maxSlippagePct: F.maxSlippagePct, slippageBufferPct: F.slippageBufferPct, now: p.now });
    if (r.executable && r.netPct < F.minNetPct) { r.executable = false; r.reasons.push(`líquido ${r.netPct.toFixed(4)}% < mínimo ${F.minNetPct}%`); }
    const o = { ...r, id: `TRI:${p.exchange}:${tri.id}`, exchange: p.exchange, symbol: tri.id, netProfit: r.net, kind: 'triangular' };
    out.push(annotateOpp(o, F, { errorRate: p.errorRate, feeFromAccount: p.feeFromAccount }));
  }
  return out;
}

// filtros do utilizador: rentabilidade mínima (%), risco máximo (0–100), só executáveis, tipos
function filterOpportunities(list, f = {}) {
  return (list || []).filter(o => {
    if (f.minNetPct != null && !(o.netPct >= Number(f.minNetPct))) return false;
    if (f.maxRiskScore != null && !((o.risk ? o.risk.score : 100) <= Number(f.maxRiskScore))) return false;
    if (f.executableOnly && !o.executable) return false;
    if (Array.isArray(f.kinds) && f.kinds.length && !f.kinds.includes(o.kind)) return false;
    return true;
  });
}

// instantâneo completo: CEX–CEX + triangular em cada corretora, ranking e filtros.
// p: { books: { ex: { symbol: book } }, exchanges?, symbols?, triExchanges?, triAssets?, amountQuote, fee(ex,symbol), filters?, view?: {minNetPct,maxRiskScore,executableOnly,kinds}, now? }
function scanSnapshot(p) {
  const cex = scanCexBooks(p);
  const tri = [];
  for (const ex of (p.triExchanges || p.exchanges || CEX_DEFAULT)) {
    if (!p.books || !p.books[ex]) continue;
    tri.push(...scanTriangularBooks({ exchange: ex, books: p.books[ex], assets: p.triAssets || [], fee: s => (p.fee ? p.fee(ex, s) : 0.001), amount: p.amountQuote, filters: p.filters, now: p.now, minLegDepthQuote: p.triMinLegDepthQuote, errorRate: p.errorRate, feeFromAccount: p.feeFromAccount }));
  }
  const all = rank([...cex, ...tri]);
  const shown = filterOpportunities(all, p.view || {});
  return { at: new Date(p.now || Date.now()).toISOString(), label: 'ESTIMADO', cex: cex.length, triangular: tri.length, executable: all.filter(o => o.executable).length, total: all.length, ranked: shown, hidden: all.length - shown.length };
}

module.exports = { vwapSpend, legMarket, buildTriangles, evalTriangle, executionRisk, dataConfidence, rankScore, rank, Scanner,
  CEX_DEFAULT, evalCex, annotateOpp, scanCexBooks, scanTriangularBooks, filterOpportunities, scanSnapshot };

