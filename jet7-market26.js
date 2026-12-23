'use strict';
// JET7 2.6.0 — livro de ofertas e mercado spot SÓ DE LEITURA (dono apenas).
//  - order book bid/ask com profundidade (níveis, volume acumulado), melhor bid/ask, spread
//  - gráfico de preços (fetchOHLCV quando a corretora suporta) e últimas negociações (fetchTrades)
//  - painel de compra/venda SÓ EM SIMULAÇÃO: preço médio, slippage, taxa e custo para uma quantidade;
//    "simular" grava um registo SIMULADO. Este módulo NUNCA chama createOrder/cancelOrder/withdraw/transfer.
// Dados diretos das corretoras por REST, reutilizando as instâncias ccxt do servidor, o retry curto e a
// saúde/disjuntor da 2.4.0 (passados em deps). Cache curta e limites de tamanho para não aumentar memória.
const num = (v, d = null) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const r8 = x => (x == null || !Number.isFinite(Number(x)) ? null : (Math.round(Number(x) * 1e8) / 1e8) || 0);
const r4 = x => (x == null || !Number.isFinite(Number(x)) ? null : (Math.round(Number(x) * 1e4) / 1e4) || 0);
const TIMEFRAMES = ['1m', '5m', '15m', '1h', '4h', '1d'];

// ---------- cálculo puro (testável) ----------
// níveis com volume acumulado (base e cotação); levels = [[preço, quantidade], ...]
function depthLevels(levels, n = 20) {
  const out = []; let cumBase = 0, cumQuote = 0;
  for (const lv of (levels || []).slice(0, Math.max(1, n))) {
    const p = num(lv && lv[0]), q = num(lv && lv[1]);
    if (!(p > 0) || !(q > 0)) continue;
    cumBase += q; cumQuote += p * q;
    out.push({ price: p, amount: q, total: r8(p * q), cumBase: r8(cumBase), cumQuote: r8(cumQuote) });
  }
  return out;
}
function bookSummary(ob) {
  const bid = num(ob && ob.bids && ob.bids[0] && ob.bids[0][0]), ask = num(ob && ob.asks && ob.asks[0] && ob.asks[0][0]);
  const mid = bid > 0 && ask > 0 ? (bid + ask) / 2 : null;
  return { bestBid: bid, bestAsk: ask, bestBidQty: num(ob && ob.bids && ob.bids[0] && ob.bids[0][1]), bestAskQty: num(ob && ob.asks && ob.asks[0] && ob.asks[0][1]),
    mid: r8(mid), spread: bid > 0 && ask > 0 ? r8(ask - bid) : null, spreadPct: mid ? r4((ask - bid) / mid * 100) : null, crossed: bid > 0 && ask > 0 && bid >= ask };
}
// percorre o livro para `amount` (na moeda base). side 'buy' consome asks, 'sell' consome bids.
// limitPrice opcional: só consome níveis até esse preço (parte que executaria logo; o resto ficaria no livro).
function walkBook(levels, amount, limitPrice = null, side = 'buy') {
  const want = num(amount, 0); if (!(want > 0)) return null;
  let left = want, cost = 0, worst = null, used = 0;
  const best = num(levels && levels[0] && levels[0][0]);
  for (const lv of levels || []) {
    const p = num(lv[0]), q = num(lv[1]);
    if (!(p > 0) || !(q > 0)) continue;
    if (limitPrice != null && (side === 'buy' ? p > limitPrice : p < limitPrice)) break;
    const take = Math.min(left, q); cost += take * p; left -= take; worst = p; used++;
    if (left <= want * 1e-12) { left = 0; break; }
  }
  const filled = want - left;
  return { filled: r8(filled), remaining: r8(left), avgPrice: filled > 0 ? cost / filled : null, worstPrice: worst, bestPrice: best, notional: cost, levelsUsed: used, complete: left === 0 };
}
/**
 * simula uma ordem SEM a enviar.
 * p: { book:{bids,asks}, side:'buy'|'sell', type:'market'|'limit', amount (base), price (limite), feeTaker, feeMaker, feeSource, minAmount, minCost, supportsMarket }
 */
function simulateOrder(p) {
  const side = p.side === 'sell' ? 'sell' : 'buy', type = p.type === 'limit' ? 'limit' : 'market';
  const amount = num(p.amount, 0), price = num(p.price), book = p.book || {};
  const levels = side === 'buy' ? book.asks : book.bids;
  const sum = bookSummary(book), ref = side === 'buy' ? sum.bestAsk : sum.bestBid;
  const warnings = [];
  if (!(amount > 0)) return { ok: false, error: 'Quantidade inválida' };
  if (type === 'limit' && !(price > 0)) return { ok: false, error: 'Preço limite inválido' };
  if (type === 'market' && p.supportsMarket === false) warnings.push('Esta corretora não aceita ordens a mercado neste par pela API — simulado como se aceitasse');
  if (!ref) return { ok: false, error: 'Livro vazio — sem preço para simular' };
  const w = walkBook(levels, amount, type === 'limit' ? price : null, side) || { filled: 0, remaining: amount, avgPrice: null, notional: 0, levelsUsed: 0, complete: false };
  const fT = num(p.feeTaker, 0.001), fM = num(p.feeMaker, fT);
  const takerQty = num(w.filled, 0), takerNotional = num(w.notional, 0), restQty = num(w.remaining, 0);
  const restNotional = type === 'limit' ? restQty * price : 0;
  if (type === 'market' && restQty > 0) warnings.push(`Profundidade insuficiente nos níveis lidos: só ${r8(takerQty)} de ${r8(amount)} executariam`);
  if (type === 'limit' && restQty > 0) warnings.push(`${r8(restQty)} ficariam no livro como ordem limitada (maker) a ${price} — sem garantia de execução`);
  if (p.minAmount && amount < p.minAmount) warnings.push(`Abaixo da quantidade mínima da corretora (${p.minAmount})`);
  const notional = takerNotional + restNotional;
  if (p.minCost && notional < p.minCost) warnings.push(`Abaixo do valor mínimo da corretora (${p.minCost})`);
  const feeTakerAmt = takerNotional * fT, feeMakerAmt = restNotional * fM, fees = feeTakerAmt + feeMakerAmt;
  const avgTaker = takerQty > 0 ? takerNotional / takerQty : null;
  const avgAll = (takerQty + (type === 'limit' ? restQty : 0)) > 0 ? notional / (takerQty + (type === 'limit' ? restQty : 0)) : null;
  // slippage: diferença entre o preço médio executado de imediato e o melhor preço do lado consumido
  const slipPct = avgTaker != null ? (side === 'buy' ? (avgTaker / ref - 1) : (1 - avgTaker / ref)) * 100 : 0;
  const slippageCost = avgTaker != null ? Math.abs(avgTaker - ref) * takerQty : 0;
  return {
    ok: true, simulated: true, realOrder: false, label: 'SIMULADO', side, type, amount: r8(amount), price: type === 'limit' ? price : null,
    referencePrice: ref, bestBid: sum.bestBid, bestAsk: sum.bestAsk, spreadPct: sum.spreadPct,
    immediate: { qty: r8(takerQty), avgPrice: r8(avgTaker), notional: r8(takerNotional), levelsUsed: w.levelsUsed, fee: r8(feeTakerAmt), feeRate: fT, role: 'taker' },
    resting: type === 'limit' ? { qty: r8(restQty), notional: r8(restNotional), fee: r8(feeMakerAmt), feeRate: fM, role: 'maker', note: restQty > 0 ? 'só executa se alguém aceitar o preço (sem garantia)' : null } : null,
    avgPrice: r8(avgAll), slippagePct: r4(slipPct), slippageCost: r8(slippageCost), fees: r8(fees), feeSource: p.feeSource || null,
    // custo total da compra (valor + taxas) ou receita líquida da venda (valor − taxas)
    total: r8(side === 'buy' ? notional + fees : notional - fees), totalLabel: side === 'buy' ? 'custo total (valor + taxas)' : 'receita líquida (valor − taxas)',
    complete: type === 'market' ? restQty === 0 : true, warnings
  };
}
// candles → linha simplificada se for preciso (usa o fecho)
function normCandles(rows, max) {
  const out = [];
  for (const c of (rows || []).slice(-max)) {
    if (!Array.isArray(c) || c.length < 5) continue;
    const t = num(c[0]), o = num(c[1]), h = num(c[2]), l = num(c[3]), cl = num(c[4]), v = num(c[5], 0);
    if (!(t > 0) || !(cl > 0)) continue;
    out.push([t, o, h, l, cl, v]);
  }
  return out;
}
function normTrades(rows, max) {
  const out = [];
  for (const t of (rows || []).slice(-max)) {
    const ts = num(t && t.timestamp), p = num(t && t.price), a = num(t && t.amount);
    if (!(p > 0) || !(a > 0)) continue;
    out.push({ t: ts, side: t.side === 'sell' ? 'sell' : t.side === 'buy' ? 'buy' : null, price: p, amount: a });
  }
  return out.sort((x, y) => (y.t || 0) - (x.t || 0));
}

// ---------- cache curta, limitada (LRU simples) e sem pedidos duplicados ----------
class ShortCache {
  constructor(max = 60) { this.max = Math.max(5, max); this.m = new Map(); this.inflight = new Map(); this.hits = 0; this.misses = 0; }
  async get(key, ttlMs, loader) {
    const c = this.m.get(key);
    if (c && Date.now() - c.at < ttlMs) { this.hits++; this.m.delete(key); this.m.set(key, c); return c.v; }
    if (this.inflight.has(key)) return this.inflight.get(key);
    this.misses++;
    const p = Promise.resolve().then(loader).then(v => { this.m.set(key, { at: Date.now(), v }); while (this.m.size > this.max) this.m.delete(this.m.keys().next().value); return v; })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }
  clear() { this.m.clear(); }
  stats() { return { entries: this.m.size, max: this.max, hits: this.hits, misses: this.misses }; }
}

function configFromEnv(env = process.env) {
  const n = (v, d, lo, hi) => { const x = Number(v); return Number.isFinite(x) ? Math.min(Math.max(x, lo), hi) : d; };
  return {
    depth: n(env.MARKET26_DEPTH, 20, 5, 50),                    // níveis do livro por lado
    bookTtlMs: n(env.MARKET26_BOOK_TTL_MS, 2500, 1000, 15000),  // cache do livro
    tradesMax: n(env.MARKET26_TRADES_MAX, 50, 10, 200),
    tradesTtlMs: n(env.MARKET26_TRADES_TTL_SEC, 5, 2, 60) * 1000,
    ohlcvMax: n(env.MARKET26_OHLCV_MAX, 120, 20, 300),
    ohlcvTtlMs: n(env.MARKET26_OHLCV_TTL_SEC, 30, 5, 600) * 1000,
    cacheMax: n(env.MARKET26_CACHE_MAX, 60, 10, 300),
    simsMax: n(env.MARKET26_SIMS_MAX, 200, 20, 1000)
  };
}

/**
 * register(app, deps)
 * deps: { wrap, limiter, ip(req), exchanges:[], symbols:[], supports(id,sym)->Promise<bool>, client(id), ensureMarkets(ex), readRetry(id, fn),
 *         health(id) -> { status:'ok'|'degradada'|'indisponivel', ... }, onSuccess(id,ms), onFailure(id,e), bookOf(id,sym) (cache 3 s do servidor, depth ≤ 20),
 *         fee(id, sym) -> { taker, maker, source }, simulated() -> bool, mode() -> string, persist: { load() -> [], save(list) }, redact(msg) }
 */
function register(app, deps) {
  const cfg = { ...configFromEnv(deps.env || process.env), ...(deps.config || {}) };
  const cache = new ShortCache(cfg.cacheMax);
  let sims = [];
  try { sims = (deps.persist && deps.persist.load && deps.persist.load()) || []; if (!Array.isArray(sims)) sims = []; } catch (e) { sims = []; }
  const lim = (req, res) => {
    if (!deps.limiter) return true;
    const r = deps.limiter.hit(deps.ip(req));
    if (!r.ok) { res.setHeader('Retry-After', String(r.retryAfterSec)); res.status(429).json({ ok: false, error: 'Demasiados pedidos ao livro de ofertas. Tente daqui a pouco.' }); return false; }
    return true;
  };
  const red = m => (deps.redact ? deps.redact(String(m || '')) : String(m || '')).slice(0, 200);
  const exOk = id => typeof id === 'string' && deps.exchanges.includes(id);
  const symOk = s => typeof s === 'string' && deps.symbols.includes(s);
  async function check(req, res) {
    const exchange = String(req.query.exchange || req.body?.exchange || '').toLowerCase(), symbol = String(req.query.symbol || req.body?.symbol || '').toUpperCase();
    if (!exOk(exchange)) { res.status(400).json({ ok: false, error: 'Corretora não suportada' }); return null; }
    if (!symOk(symbol)) { res.status(400).json({ ok: false, error: 'Par não suportado (só os pares configurados no JET7)' }); return null; }
    const h = deps.health(exchange) || { status: 'ok' };
    if (h.status === 'indisponivel') { res.status(503).json({ ok: false, exchange, symbol, health: h, error: `Corretora ${exchange} indisponível (disjuntor aberto) — volta sozinha` }); return null; }
    let has = false; try { has = await deps.supports(exchange, symbol); } catch (e) { has = false; }
    if (!has) { res.status(404).json({ ok: false, exchange, symbol, error: `A ${exchange} não tem o par ${symbol} (ou os mercados ainda não carregaram)` }); return null; }
    return { exchange, symbol, health: h };
  }
  async function readBook(exchange, symbol, depth) {
    if (depth <= 20 && deps.bookOf) return deps.bookOf(exchange, symbol);          // reutiliza a cache partilhada de 3 s do servidor
    return cache.get(`book|${exchange}|${symbol}|${depth}`, cfg.bookTtlMs, async () => {
      const t0 = Date.now();
      try {
        const ob = await deps.readRetry(exchange, () => deps.client(exchange).fetchOrderBook(symbol, depth));
        deps.onSuccess && deps.onSuccess(exchange, Date.now() - t0);
        return { bids: (ob.bids || []).slice(0, depth).map(x => [x[0], x[1]]), asks: (ob.asks || []).slice(0, depth).map(x => [x[0], x[1]]), timestamp: ob.timestamp || null, fetchedAt: Date.now() };
      } catch (e) { deps.onFailure && deps.onFailure(exchange, e); throw e; }
    });
  }
  const caps = id => {
    const ex = deps.client(id), has = (ex && ex.has) || {};
    const tfs = ex && ex.timeframes ? TIMEFRAMES.filter(t => Object.prototype.hasOwnProperty.call(ex.timeframes, t)) : (has.fetchOHLCV ? TIMEFRAMES : []);
    return { fetchOrderBook: has.fetchOrderBook !== false, fetchOHLCV: !!has.fetchOHLCV && has.fetchOHLCV !== 'emulated' ? true : has.fetchOHLCV === 'emulated' ? 'emulado' : false,
      fetchTrades: !!has.fetchTrades, createMarketOrder: has.createMarketOrder !== false, timeframes: tfs, ws: false };
  };

  // GET /api/market26/meta — corretoras, pares suportados (entre os configurados), capacidades e taxas
  app.get('/api/market26/meta', deps.wrap(async (req, res) => {
    if (!lim(req, res)) return;
    const out = [];
    for (const id of deps.exchanges) {                       // uma de cada vez (memória: os mercados carregam em fila)
      const h = deps.health(id) || { status: 'ok' }; let symbols = [];
      if (h.status !== 'indisponivel') for (const s of deps.symbols) { try { if (await deps.supports(id, s)) symbols.push(s); } catch (e) {} }
      let c = null; try { c = caps(id); } catch (e) {}
      out.push({ id, status: h.status, symbols, capabilities: c, fees: Object.fromEntries(symbols.map(s => { const f = deps.fee(id, s) || {}; return [s, { taker: f.taker ?? null, maker: f.maker ?? null, source: f.source || null }]; })) });
    }
    res.json({ ok: true, version: '2.6.0', readOnly: true, realOrders: false, simulatedOrdersOnly: true, mode: deps.mode(), ws: { enabled: false, note: 'WebSockets desligados por omissão; dados por REST com cache curta' },
      limits: { depthMax: cfg.depth, tradesMax: cfg.tradesMax, ohlcvMax: cfg.ohlcvMax, timeframes: TIMEFRAMES }, exchanges: out,
      realButton: { enabled: false, reason: 'Envio de ordens reais desativado no JET7 (DRY_RUN=true e modo real bloqueado). Este painel só calcula e simula.' } });
  }));
  // GET /api/market26/book?exchange=&symbol=&depth=
  app.get('/api/market26/book', deps.wrap(async (req, res) => {
    if (!lim(req, res)) return; const c = await check(req, res); if (!c) return;
    const depth = Math.min(Math.max(Number(req.query.depth) || 20, 5), cfg.depth);
    let ob; try { ob = await readBook(c.exchange, c.symbol, depth); } catch (e) { return res.status(502).json({ ok: false, exchange: c.exchange, symbol: c.symbol, error: 'Livro indisponível: ' + red(e.message) }); }
    const now = Date.now(), bids = depthLevels(ob.bids, depth), asks = depthLevels(ob.asks, depth);
    res.json({ ok: true, label: 'REAL', note: 'Livro real da corretora (só leitura)', exchange: c.exchange, symbol: c.symbol, health: c.health.status, depth,
      fetchedAt: ob.fetchedAt ? new Date(ob.fetchedAt).toISOString() : null, ageMs: ob.fetchedAt ? Math.max(0, now - ob.fetchedAt) : null, exchangeTs: ob.timestamp || null,
      summary: bookSummary(ob), bids, asks, totals: { bidBase: bids.length ? bids[bids.length - 1].cumBase : 0, bidQuote: bids.length ? bids[bids.length - 1].cumQuote : 0, askBase: asks.length ? asks[asks.length - 1].cumBase : 0, askQuote: asks.length ? asks[asks.length - 1].cumQuote : 0 } });
  }));
  // GET /api/market26/ohlcv?exchange=&symbol=&timeframe=&limit=
  app.get('/api/market26/ohlcv', deps.wrap(async (req, res) => {
    if (!lim(req, res)) return; const c = await check(req, res); if (!c) return;
    const k = caps(c.exchange), tf = TIMEFRAMES.includes(String(req.query.timeframe)) ? String(req.query.timeframe) : '15m';
    const limit = Math.min(Math.max(Number(req.query.limit) || 96, 10), cfg.ohlcvMax);
    if (!k.fetchOHLCV) return res.json({ ok: true, available: false, exchange: c.exchange, symbol: c.symbol, reason: 'A corretora não disponibiliza candles (fetchOHLCV) pela API — use a linha das últimas negociações', candles: [] });
    if (k.timeframes.length && !k.timeframes.includes(tf)) return res.json({ ok: true, available: false, exchange: c.exchange, symbol: c.symbol, timeframe: tf, timeframes: k.timeframes, reason: `Intervalo ${tf} não suportado nesta corretora`, candles: [] });
    try {
      const candles = await cache.get(`ohlcv|${c.exchange}|${c.symbol}|${tf}|${limit}`, cfg.ohlcvTtlMs, async () => {
        const t0 = Date.now();
        try { const rows = await deps.readRetry(c.exchange, () => deps.client(c.exchange).fetchOHLCV(c.symbol, tf, undefined, limit)); deps.onSuccess && deps.onSuccess(c.exchange, Date.now() - t0); return normCandles(rows, limit); }
        catch (e) { deps.onFailure && deps.onFailure(c.exchange, e); throw e; }
      });
      res.json({ ok: true, available: true, label: 'REAL', exchange: c.exchange, symbol: c.symbol, timeframe: tf, timeframes: k.timeframes, emulated: k.fetchOHLCV === 'emulado', candles, columns: ['t', 'open', 'high', 'low', 'close', 'volume'] });
    } catch (e) { res.status(502).json({ ok: false, available: false, exchange: c.exchange, symbol: c.symbol, error: 'Candles indisponíveis: ' + red(e.message), candles: [] }); }
  }));
  // GET /api/market26/trades?exchange=&symbol=&limit=
  app.get('/api/market26/trades', deps.wrap(async (req, res) => {
    if (!lim(req, res)) return; const c = await check(req, res); if (!c) return;
    const limit = Math.min(Math.max(Number(req.query.limit) || 30, 5), cfg.tradesMax);
    if (!caps(c.exchange).fetchTrades) return res.json({ ok: true, available: false, exchange: c.exchange, symbol: c.symbol, reason: 'A corretora não disponibiliza negociações públicas (fetchTrades) pela API', trades: [] });
    try {
      const trades = await cache.get(`trades|${c.exchange}|${c.symbol}|${limit}`, cfg.tradesTtlMs, async () => {
        const t0 = Date.now();
        try { const rows = await deps.readRetry(c.exchange, () => deps.client(c.exchange).fetchTrades(c.symbol, undefined, limit)); deps.onSuccess && deps.onSuccess(c.exchange, Date.now() - t0); return normTrades(rows, limit); }
        catch (e) { deps.onFailure && deps.onFailure(c.exchange, e); throw e; }
      });
      res.json({ ok: true, available: true, label: 'REAL', exchange: c.exchange, symbol: c.symbol, trades });
    } catch (e) { res.status(502).json({ ok: false, available: false, exchange: c.exchange, symbol: c.symbol, error: 'Negociações indisponíveis: ' + red(e.message), trades: [] }); }
  }));
  // POST /api/market26/simulate { exchange, symbol, side, type, amount, price, record }
  // calcula sobre o livro real atual; com record:true grava um registo SIMULADO. NUNCA envia ordens.
  app.post('/api/market26/simulate', deps.wrap(async (req, res) => {
    if (!lim(req, res)) return; const c = await check(req, res); if (!c) return;
    const b = req.body || {}, amount = Number(b.amount), price = b.price == null || b.price === '' ? null : Number(b.price);
    if (!(amount > 0) || amount > 1e9) return res.status(400).json({ ok: false, error: 'Quantidade inválida' });
    if (!['buy', 'sell'].includes(b.side)) return res.status(400).json({ ok: false, error: 'Lado inválido (buy/sell)' });
    if (!['market', 'limit'].includes(b.type || 'market')) return res.status(400).json({ ok: false, error: 'Tipo inválido (market/limit)' });
    let ob; try { ob = await readBook(c.exchange, c.symbol, cfg.depth); } catch (e) { return res.status(502).json({ ok: false, error: 'Livro indisponível: ' + red(e.message) }); }
    const f = deps.fee(c.exchange, c.symbol) || {}, k = caps(c.exchange);
    let m = null; try { m = deps.client(c.exchange).markets?.[c.symbol] || null; } catch (e) {}
    const r = simulateOrder({ book: ob, side: b.side, type: b.type || 'market', amount, price, feeTaker: f.taker, feeMaker: f.maker, feeSource: f.source,
      minAmount: num(m && m.limits && m.limits.amount && m.limits.amount.min), minCost: num(m && m.limits && m.limits.cost && m.limits.cost.min), supportsMarket: k.createMarketOrder });
    if (!r.ok) return res.status(400).json(r);
    const [base, quote] = c.symbol.split('/');
    const out = { ...r, exchange: c.exchange, symbol: c.symbol, base, quote, bookAgeMs: ob.fetchedAt ? Date.now() - ob.fetchedAt : null, mode: deps.mode(),
      realButton: { enabled: false, reason: 'Ordens reais desativadas: o JET7 está em DRY_RUN/simulação e este painel nunca envia ordens.' } };
    if (b.record === true) {
      const entry = { id: 'sim26-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8), at: new Date().toISOString(), label: 'SIMULADO', simulated: true, realOrder: false,
        exchange: c.exchange, symbol: c.symbol, side: r.side, type: r.type, amount: r.amount, price: r.price, avgPrice: r.avgPrice, slippagePct: r.slippagePct, fees: r.fees, total: r.total, complete: r.complete, mode: deps.mode() };
      sims.unshift(entry); if (sims.length > cfg.simsMax) sims.length = cfg.simsMax;
      try { deps.persist && deps.persist.save && deps.persist.save(sims); } catch (e) {}
      out.recorded = entry;
    }
    res.json(out);
  }));
  app.get('/api/market26/sims', deps.wrap(async (req, res) => {
    if (!lim(req, res)) return;
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), cfg.simsMax);
    res.json({ ok: true, label: 'SIMULADO', note: 'Simulações manuais do painel de compra/venda — nenhuma ordem real; não entram no lucro nem nas operações de arbitragem', total: sims.length, sims: sims.slice(0, limit) });
  }));
  return { cache, config: cfg, stats: () => ({ cache: cache.stats(), sims: sims.length }), setSims: list => { if (Array.isArray(list)) sims = list.slice(0, cfg.simsMax); } };
}

module.exports = { depthLevels, bookSummary, walkBook, simulateOrder, normCandles, normTrades, ShortCache, configFromEnv, register, TIMEFRAMES };
