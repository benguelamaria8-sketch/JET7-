// JET7 2.6.0 — testes unitários: livro de ofertas (profundidade, spread, simulação de compra/venda, cache, validação,
// nenhum createOrder), histórico (estados, REAL/SIMULADO, junção sem duplicados, filtros, paginação, resumos, CSV) e dashboard
// (realizado e simulado nunca misturados). Sem rede: corretoras e Express falsos.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const M = require('./jet7-market26');
const H = require('./jet7-history26');
const D = require('./jet7-dash26');

// ---------- Express e resposta falsos ----------
function fakeApp() { const routes = {}; return { routes, get: (p, h) => { routes['GET ' + p] = h; }, post: (p, h) => { routes['POST ' + p] = h; } }; }
function fakeRes() {
  const r = { code: 200, body: null, headers: {}, chunks: [], ended: false };
  r.status = c => { r.code = c; return r; }; r.json = b => { r.body = b; r.ended = true; return r; }; r.setHeader = (k, v) => { r.headers[k] = v; };
  r.write = c => { r.chunks.push(c); return true; }; r.end = () => { r.ended = true; }; r.once = () => {}; return r;
}
const wrap = fn => (req, res) => fn(req, res).catch(e => res.status(500).json({ ok: false, error: e.message }));
async function call(app, method, p, { query = {}, body = {} } = {}) { const res = fakeRes(); await app.routes[method + ' ' + p]({ query, body, headers: {}, socket: { remoteAddress: '1.2.3.4' } }, res); return res; }

const BOOK = { bids: [[0.999, 100], [0.998, 200], [0.997, 300]], asks: [[1.001, 100], [1.002, 200], [1.003, 300]], fetchedAt: Date.now() };

test('2.6.0 livro: níveis com volume acumulado, melhor bid/ask e spread', () => {
  const b = M.depthLevels(BOOK.bids, 20);
  assert.equal(b.length, 3); assert.equal(b[0].cumBase, 100); assert.equal(b[2].cumBase, 600);
  assert.equal(b[1].cumQuote, +(0.999 * 100 + 0.998 * 200).toFixed(8));
  const s = M.bookSummary(BOOK);
  assert.equal(s.bestBid, 0.999); assert.equal(s.bestAsk, 1.001); assert.equal(s.spread, 0.002); assert.equal(s.spreadPct, 0.2); assert.equal(s.crossed, false);
  assert.equal(M.depthLevels([[0, 5], [1, 0], [1.1, 2]], 5).length, 1, 'níveis inválidos ignorados');
});

test('2.6.0 simulação: compra a mercado — preço médio, slippage, taxas e custo total; nunca é ordem real', () => {
  const r = M.simulateOrder({ book: BOOK, side: 'buy', type: 'market', amount: 250, feeTaker: 0.001, feeSource: 'conta' });
  assert.equal(r.ok, true); assert.equal(r.simulated, true); assert.equal(r.realOrder, false); assert.equal(r.label, 'SIMULADO');
  const notional = 100 * 1.001 + 150 * 1.002;
  assert.ok(Math.abs(r.avgPrice - notional / 250) < 1e-8);
  assert.ok(Math.abs(r.fees - notional * 0.001) < 1e-8);
  assert.ok(Math.abs(r.total - notional * 1.001) < 1e-6, 'custo = valor + taxas');
  assert.ok(r.slippagePct > 0 && Math.abs(r.slippagePct - ((notional / 250) / 1.001 - 1) * 100) < 1e-3);
  assert.equal(r.immediate.levelsUsed, 2); assert.equal(r.complete, true); assert.equal(r.feeSource, 'conta');
});

test('2.6.0 simulação: venda a mercado (receita líquida), profundidade insuficiente e limitada que cruza em parte', () => {
  const s = M.simulateOrder({ book: BOOK, side: 'sell', type: 'market', amount: 100, feeTaker: 0.002 });
  assert.ok(Math.abs(s.total - 99.9 * 0.998) < 1e-8, 'receita = valor − taxas'); assert.equal(s.slippagePct, 0);
  const big = M.simulateOrder({ book: BOOK, side: 'buy', type: 'market', amount: 1000, feeTaker: 0.001 });
  assert.equal(big.complete, false); assert.ok(big.warnings.some(w => /Profundidade insuficiente/.test(w)));
  const lim = M.simulateOrder({ book: BOOK, side: 'buy', type: 'limit', price: 1.0015, amount: 250, feeTaker: 0.001, feeMaker: 0.0005 });
  assert.equal(lim.immediate.qty, 100); assert.equal(lim.resting.qty, 150); assert.equal(lim.resting.role, 'maker');
  assert.ok(Math.abs(lim.fees - (100 * 1.001 * 0.001 + 150 * 1.0015 * 0.0005)) < 1e-9);
  assert.ok(lim.warnings.some(w => /ficariam no livro/.test(w)));
  assert.equal(M.simulateOrder({ book: BOOK, side: 'buy', type: 'limit', amount: 1 }).ok, false, 'limitada sem preço = inválida');
  assert.equal(M.simulateOrder({ book: { bids: [], asks: [] }, side: 'buy', type: 'market', amount: 1 }).ok, false, 'livro vazio');
  const minw = M.simulateOrder({ book: BOOK, side: 'buy', type: 'market', amount: 0.5, minCost: 5 });
  assert.ok(minw.warnings.some(w => /valor mínimo/.test(w)));
});

test('2.6.0 cache curta: limitada em tamanho, sem pedidos duplicados em simultâneo', async () => {
  const c = new M.ShortCache(5); let n = 0;
  const load = () => new Promise(r => setTimeout(() => r(++n), 20));
  const [a, b] = await Promise.all([c.get('k', 1000, load), c.get('k', 1000, load)]);
  assert.equal(a, 1); assert.equal(b, 1); assert.equal(n, 1);
  assert.equal(await c.get('k', 1000, load), 1, 'dentro do TTL não volta a pedir');
  for (let i = 0; i < 20; i++) await c.get('x' + i, 1000, async () => i);
  assert.ok(c.stats().entries <= 5, 'nunca passa do máximo');
});

function marketDeps(over = {}) {
  const calls = { fetchOrderBook: 0, fetchOHLCV: 0, fetchTrades: 0, createOrder: 0, cancelOrder: 0, withdraw: 0 };
  const ex = { id: 'okx', has: { fetchOHLCV: true, fetchTrades: true, createMarketOrder: true, fetchOrderBook: true }, timeframes: { '1m': 1, '15m': 1, '1h': 1 },
    markets: { 'USDC/USDT': { limits: { amount: { min: 1 }, cost: { min: 1 } } } },
    fetchOrderBook: async (s, l) => { calls.fetchOrderBook++; return { bids: BOOK.bids, asks: BOOK.asks, timestamp: Date.now() }; },
    fetchOHLCV: async (s, tf, since, limit) => { calls.fetchOHLCV++; return Array.from({ length: limit }, (_, i) => [1e12 + i * 60000, 1, 1.001, 0.999, 1.0005, 10]); },
    fetchTrades: async (s, since, limit) => { calls.fetchTrades++; return Array.from({ length: limit }, (_, i) => ({ timestamp: 1e12 + i, price: 1, amount: 2, side: 'buy' })); },
    createOrder: async () => { calls.createOrder++; throw new Error('proibido'); }, cancelOrder: async () => { calls.cancelOrder++; throw new Error('proibido'); }, withdraw: async () => { calls.withdraw++; throw new Error('proibido'); } };
  const saved = [];
  const deps = { wrap, ip: () => 'ip', exchanges: ['okx', 'gate'], symbols: ['USDC/USDT', 'USDT/BRL'], supports: async (id, s) => id === 'okx' && s === 'USDC/USDT', client: () => ex,
    readRetry: (id, fn) => fn(), health: id => ({ status: id === 'gate' ? 'indisponivel' : 'ok' }), fee: () => ({ taker: 0.001, maker: 0.0008, source: 'conta' }), mode: () => 'LIVE_DEMO',
    persist: { load: () => [], save: l => saved.push(l.length) }, config: { depth: 30, bookTtlMs: 5000 }, ...over };
  return { deps, calls, saved };
}

test('2.6.0 rotas do livro: validação, disjuntor, cache, candles, negociações, simulação registada — nenhum createOrder', async () => {
  const app = fakeApp(), { deps, calls, saved } = marketDeps();
  M.register(app, deps);
  assert.equal((await call(app, 'GET', '/api/market26/book', { query: { exchange: 'binance', symbol: 'USDC/USDT' } })).code, 400, 'corretora fora da lista');
  assert.equal((await call(app, 'GET', '/api/market26/book', { query: { exchange: 'okx', symbol: 'BTC/USDT' } })).code, 400, 'par fora dos configurados');
  assert.equal((await call(app, 'GET', '/api/market26/book', { query: { exchange: 'gate', symbol: 'USDC/USDT' } })).code, 503, 'disjuntor aberto');
  assert.equal((await call(app, 'GET', '/api/market26/book', { query: { exchange: 'okx', symbol: 'USDT/BRL' } })).code, 404, 'par não existe na corretora');
  const b1 = await call(app, 'GET', '/api/market26/book', { query: { exchange: 'okx', symbol: 'USDC/USDT', depth: '25' } });
  assert.equal(b1.code, 200); assert.equal(b1.body.label, 'REAL'); assert.equal(b1.body.summary.bestAsk, 1.001); assert.equal(b1.body.bids[2].cumBase, 600);
  await call(app, 'GET', '/api/market26/book', { query: { exchange: 'okx', symbol: 'USDC/USDT', depth: '25' } });
  assert.equal(calls.fetchOrderBook, 1, 'segundo pedido servido pela cache curta');
  const o = await call(app, 'GET', '/api/market26/ohlcv', { query: { exchange: 'okx', symbol: 'USDC/USDT', timeframe: '15m', limit: '500' } });
  assert.equal(o.body.available, true); assert.equal(o.body.candles.length, 120, 'limite de tamanho dos candles');
  const o2 = await call(app, 'GET', '/api/market26/ohlcv', { query: { exchange: 'okx', symbol: 'USDC/USDT', timeframe: '4h' } });
  assert.equal(o2.body.available, false, 'intervalo não suportado → indisponível, sem inventar');
  const t = await call(app, 'GET', '/api/market26/trades', { query: { exchange: 'okx', symbol: 'USDC/USDT', limit: '999' } });
  assert.equal(t.body.trades.length, 50, 'limite de tamanho das negociações');
  const s = await call(app, 'POST', '/api/market26/simulate', { body: { exchange: 'okx', symbol: 'USDC/USDT', side: 'buy', type: 'market', amount: 50, record: true } });
  assert.equal(s.code, 200); assert.equal(s.body.simulated, true); assert.equal(s.body.realOrder, false); assert.equal(s.body.realButton.enabled, false);
  assert.ok(s.body.recorded && s.body.recorded.label === 'SIMULADO'); assert.equal(saved.length, 1);
  assert.equal((await call(app, 'POST', '/api/market26/simulate', { body: { exchange: 'okx', symbol: 'USDC/USDT', side: 'x', amount: 1 } })).code, 400);
  const l = await call(app, 'GET', '/api/market26/sims'); assert.equal(l.body.sims.length, 1);
  const meta = await call(app, 'GET', '/api/market26/meta');
  assert.equal(meta.body.realOrders, false); assert.equal(meta.body.realButton.enabled, false); assert.equal(meta.body.ws.enabled, false);
  assert.deepEqual(meta.body.exchanges.find(e => e.id === 'okx').symbols, ['USDC/USDT']);
  assert.equal(calls.createOrder + calls.cancelOrder + calls.withdraw, 0, 'nenhuma ordem/cancelamento/levantamento');
});

test('2.6.0 rotas do livro: limite de pedidos próprio devolve 429', async () => {
  const { RateLimiter } = require('./jet7-guard');
  const app = fakeApp(), { deps } = marketDeps({ limiter: new RateLimiter({ windowMs: 60000, max: 2 }) });
  M.register(app, deps);
  const q = { query: { exchange: 'okx', symbol: 'USDC/USDT' } };
  assert.equal((await call(app, 'GET', '/api/market26/book', q)).code, 200); assert.equal((await call(app, 'GET', '/api/market26/book', q)).code, 200);
  const r = await call(app, 'GET', '/api/market26/book', q); assert.equal(r.code, 429); assert.ok(r.headers['Retry-After']);
});

test('2.6.0 código: módulos novos nunca chamam createOrder/cancelOrder/withdraw/transfer', () => {
  for (const f of ['jet7-market26.js', 'jet7-history26.js', 'jet7-dash26.js', 'jet7-ui26.js']) {
    const src = fs.readFileSync(path.join(__dirname, f), 'utf8').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(src, /\.(createOrder|cancelOrder|withdraw|transfer|createMarketBuyOrder|createLimitOrder)\s*\(/, f);
    assert.doesNotMatch(src, /LIVE_ARMED|DRY_RUN\s*=\s*false/, f + ' não mexe no modo real');
  }
});

// ---------- histórico ----------
const now = Date.parse('2026-12-22T12:00:00Z');
const at = (h) => new Date(now - h * 3600000).toISOString();
const TRADES = [
  { at: at(1), type: 'taker', mode: 'LIVE_DEMO', status: 'dry_run', simFill: 'concluida', source: 'autobot', symbol: 'USDC/USDT', buyExchange: 'okx', sellExchange: 'gate', amount: 100, filledBuy: 100, netProfit: 0.2, netPct: 0.2, grossPct: 0.4, rebalanceCost: 0.01, opId25: 'op25-a' },
  { at: at(2), type: 'fiat_sim', mode: 'LIVE_DEMO', status: 'dry_run', source: 'fiat-sim', symbol: 'USDT/BRL', buyExchange: 'bybit', sellExchange: 'bitget', amount: 125, netProfit: 0.15, netPct: 0.12, grossPct: 0.34, rebalanceUsdtPerOp: 0.03 },
  { at: at(3), status: 'dry_run', mode: 'PAPER', source: 'manual', symbol: 'USDC/USDT', buyExchange: 'okx', sellExchange: 'kucoin', amount: 50, netProfit: 0.05, netPct: 0.1, preview: { invest: 50, grossProfit: 0.2, feesTotal: 0.1, slippageCost: 0.03, rebalanceCost: 0.02, netProfit: 0.05 } },
  { at: at(4), status: 'held', source: 'autobot', symbol: 'USDC/USDT', buyExchange: 'okx', sellExchange: 'gate', amount: 100, netProfit: 0 },
  { at: at(30), status: 'aborted', mode: 'LIVE_DEMO', source: 'manual', symbol: 'USDC/USDT', buyExchange: 'okx', sellExchange: 'gate', amount: 100, netProfit: 0 },
  { at: at(5), type: 'rebalance', status: 'dry_run', mode: 'LIVE_DEMO', source: 'autobot', symbol: 'USDC/USDT', buyExchange: 'okx', sellExchange: 'gate', amount: 100, netProfit: 0 }
];
const OPS = [
  { id: 'op25-a', state: 'concluida', simulated: true, source: 'autobot', createdAt: at(1), route: { symbol: 'USDC/USDT', buyExchange: 'okx', sellExchange: 'gate', amount: 100 }, result: { netProfit: 0.2, tradePnl: 0.21, fees: 0.2, rebalanceCost: 0.01, invest: 99.9, filledBuy: 100 } },
  { id: 'op25-b', state: 'falhou', simulated: true, source: 'manual', createdAt: at(6), route: { symbol: 'USDC/USDT', buyExchange: 'okx', sellExchange: 'gate', amount: 10 }, result: { netProfit: 0 } },
  { id: 'op25-c', state: 'interrompida', simulated: true, source: 'manual', createdAt: at(7), route: { symbol: 'USDC/USDT', buyExchange: 'gate', sellExchange: 'okx', amount: 10 }, result: null },
  { id: 'op25-d', state: 'em_curso', simulated: true, source: 'manual', createdAt: at(0), route: { symbol: 'USDC/USDT', buyExchange: 'gate', sellExchange: 'okx', amount: 10 } }
];

test('2.6.0 histórico: estados normalizados e REAL só com ordens reais confirmadas', () => {
  assert.equal(H.statusOf({ status: 'dry_run' }), 'concluida'); assert.equal(H.statusOf({ status: 'dry_run', simFill: 'partial' }), 'parcial');
  assert.equal(H.statusOf({ status: 'aborted' }), 'cancelada'); assert.equal(H.statusOf({ status: 'not_filled' }), 'cancelada'); assert.equal(H.statusOf({ status: 'error' }), 'falhou');
  assert.equal(H.statusOf({ status: 'waiting_deposit' }), 'interrompida'); assert.equal(H.statusOf({ status: 'held' }), 'mantida');
  assert.equal(H.isReal({ status: 'dry_run', mode: 'LIVE' }), false);
  assert.equal(H.isReal({ status: 'executed', mode: 'LIVE_DEMO', orders: [{ id: 'x' }] }), false, 'LIVE-DEMO nunca é real');
  assert.equal(H.isReal({ status: 'executed', mode: 'LIVE', orders: [{ id: 'x' }] }), true);
  assert.equal(H.isReal({ status: 'executed', mode: 'LIVE', orders: [{ error: 'x' }] }), false);
});

test('2.6.0 histórico: junta trades + jet7_exec_ops sem duplicar; bruto/taxas/líquido separados', () => {
  const rows = H.merge(TRADES, OPS);
  assert.equal(rows.filter(r => r.opId === 'op25-a').length, 1, 'op25-a só uma vez (registo em trades)');
  assert.ok(rows.some(r => r.id === 'op25-b' && r.status === 'falhou' && r.src === 'exec_ops'));
  assert.ok(rows.some(r => r.id === 'op25-c' && r.status === 'interrompida'));
  assert.ok(!rows.some(r => r.id === 'op25-d'), 'em curso não entra');
  const a = rows.find(r => r.opId === 'op25-a');
  assert.equal(a.mode, 'SIMULADO'); assert.equal(a.fees, 0.2); assert.ok(Math.abs(a.gross - 0.41) < 1e-9); assert.equal(a.net, 0.2); assert.equal(a.otherCosts, 0.01);
  assert.ok(a.gross > a.net, 'bruto ≠ líquido'); assert.equal(a.grossSource, 'execução (motor 2.5)'); assert.equal(a.invest, 99.9);
  const p = rows.find(r => r.buyExchange === 'okx' && r.sellExchange === 'kucoin');
  assert.equal(p.gross, 0.2); assert.equal(p.fees, 0.1); assert.equal(p.otherCosts, 0.05); assert.equal(p.net, 0.05);
  const f = rows.find(r => r.type === 'fiat_sim');
  assert.equal(f.fees, null, 'taxa desconhecida fica null (nunca inventada)'); assert.ok(Math.abs(f.gross - 125 * 0.34 / 100) < 1e-9); assert.equal(f.otherCosts, 0.03); assert.equal(f.invest, 125);
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i - 1].at >= rows[i].at, 'mais recente primeiro');
});

test('2.6.0 histórico: filtros (data, corretora, par, stablecoin, estado, tipo, modo) e paginação', () => {
  const rows = H.merge(TRADES, OPS);
  const def = H.applyFilters(rows, H.parseFilters({}));
  assert.ok(!def.some(r => r.status === 'mantida'), 'por omissão sem as mantidas');
  assert.ok(H.applyFilters(rows, H.parseFilters({ status: 'todas' })).some(r => r.status === 'mantida'));
  assert.equal(H.applyFilters(rows, H.parseFilters({ status: 'cancelada' })).length, 1);
  assert.ok(H.applyFilters(rows, H.parseFilters({ exchange: 'bitget' })).every(r => r.buyExchange === 'bitget' || r.sellExchange === 'bitget'));
  assert.equal(H.applyFilters(rows, H.parseFilters({ symbol: 'USDT/BRL' })).length, 1);
  assert.equal(H.applyFilters(rows, H.parseFilters({ stable: 'BRL' })).length, 1);
  assert.equal(H.applyFilters(rows, H.parseFilters({ type: 'fiat_sim' })).length, 1);
  assert.equal(H.applyFilters(rows, H.parseFilters({ mode: 'REAL' })).length, 0);
  assert.equal(H.applyFilters(rows, H.parseFilters({ from: '2026-12-21T11:00:00Z' })).some(r => r.at < '2026-12-21T11:00:00Z'), false);
  const dayOnly = H.parseFilters({ to: '2026-12-21' }); assert.equal(new Date(dayOnly.to).toISOString(), '2026-12-21T23:59:59.999Z', '"até" inclui o dia todo');
  assert.equal(H.parseFilters({ exchange: 'x;drop', symbol: 'abc', status: 'zzz', mode: 'x' }).exchange, null);
  const pg = H.paginate(def, 2, 2);
  assert.equal(pg.page, 2); assert.equal(pg.limit, 2); assert.equal(pg.total, def.length); assert.equal(pg.rows.length, Math.min(2, def.length - 2));
  assert.equal(H.paginate(def, 99, 2).page, pg.pages, 'página fora do intervalo → última');
  assert.equal(H.paginate(def, 1, 1000).limit, 100, 'no máximo 100 por página');
});

test('2.6.0 resumos: REAL e SIMULADO separados; realizado = 0 sem operações reais; períodos, corretoras, stablecoins, curva', () => {
  const rows = H.applyFilters(H.merge(TRADES, OPS), H.parseFilters({}));
  const s = H.summarize(rows, { tzMin: 60, startCapital: { sim: 1000 } });
  assert.equal(s.realized.net, 0); assert.equal(s.realized.n, 0); assert.equal(s.totals.real.n, 0); assert.equal(s.totals.real.net, 0);
  assert.equal(s.totals.simulated.n, 3, 'conta só concluídas/parciais, sem reequilíbrios');
  assert.ok(Math.abs(s.totals.simulated.net - 0.4) < 1e-9);
  assert.equal(s.totals.simulated.feesKnownN, 2); assert.equal(s.totals.simulated.feesUnknownN, 1);
  assert.ok(s.daily.length >= 1 && s.weekly.length >= 1 && s.monthly.length >= 1);
  assert.equal(s.monthly[0].period, '2026-12'); assert.equal(s.weekly[0].period, '2026-12-21', 'semana começa à segunda');
  const okx = s.byExchange.find(x => x.exchange === 'okx'); assert.equal(okx.simulated.n, 2);
  const brl = s.byStable.find(x => x.stable === 'USDT'); assert.equal(brl.simulated.n, 1, 'USDT/BRL conta na stablecoin USDT');
  assert.equal(s.curve.simulated.length, 3); assert.ok(Math.abs(s.curve.simulated[2].cumNet - 0.4) < 1e-9); assert.ok(Math.abs(s.curve.simulated[2].capital - 1000.4) < 1e-9);
  assert.equal(s.curve.real.length, 0);
  // uma operação REAL confirmada: entra no realizado e NUNCA no simulado
  const real = H.merge([{ at: at(0.5), type: 'taker', mode: 'LIVE', status: 'executed', netProfitLabel: 'REALIZADO', realizedProfit: 0.7, netProfit: 0.9, symbol: 'USDC/USDT', buyExchange: 'okx', sellExchange: 'gate', amount: 10, orders: [{ id: 'o1', side: 'buy', feeCost: 0.01 }, { id: 'o2', side: 'sell', feeCost: 0.01 }] }], []);
  const s2 = H.summarize(rows.concat(real));
  assert.equal(s2.realized.net, 0.7, 'realizado = valor confirmado pelas ordens'); assert.equal(s2.totals.real.fees, 0.02);
  assert.ok(Math.abs(s2.totals.simulated.net - 0.4) < 1e-9, 'simulado não muda');
});

test('2.6.0 CSV: coluna modo REAL/SIMULADO, bruto/taxas/líquido em colunas separadas, proteção contra fórmulas', () => {
  const rows = H.merge(TRADES, OPS), csv = H.toCSV(rows), lines = csv.trim().split('\n');
  const head = lines[0].replace(/^\ufeff/, '').split(',');
  for (const c of ['modo', 'bruto', 'taxas', 'outros_custos', 'liquido', 'realizado', 'estado', 'tipo']) assert.ok(head.includes(c), c);
  assert.equal(lines.length, rows.length + 1);
  const iM = head.indexOf('modo'), iB = head.indexOf('bruto'), iT = head.indexOf('taxas'), iL = head.indexOf('liquido');
  const r = lines.find(l => l.includes('op25-a')).split(',');
  assert.equal(r[iM], 'SIMULADO'); assert.equal(Number(r[iT]), 0.2); assert.equal(Number(r[iL]), 0.2); assert.ok(Number(r[iB]) > Number(r[iL]));
  const fiat = lines.find(l => l.includes('fiat_sim')).split(','); assert.equal(fiat[iT], '', 'taxa desconhecida = vazio');
  const evil = H.toCSV(H.merge([{ at: at(1), status: 'dry_run', symbol: '=HYPERLINK("x")', source: 'manual', amount: 1, netProfit: 0 }], []));
  assert.ok(evil.includes("'=HYPERLINK"), 'célula começada por = é neutralizada');
});

// ---------- dashboard ----------
test('2.6.0 dashboard: realizado (REAL) e simulado nunca misturados; saldo 0 mostrado como 0 depois de lido', async () => {
  const app = fakeApp();
  D.register(app, { wrap, ip: () => 'ip', loadTrades: async () => TRADES, loadOps: async () => OPS, tzMin: 60,
    dashData: async () => ({ version: '2.6.0', mode: { current: 'LIVE_DEMO', realOrders: false, label: 'SIMULADO' }, readAt: '2026-12-22T11:00:00Z', hasReal: true,
      real: { totalUsd: 0, freeUsd: 0, lockedUsd: 0, byExchange: { okx: { totalUsd: 0, freeUsd: 0, lockedUsd: 0 } } }, realErrors: { gate: 'timeout' },
      virtual: { totalUsd: 1000.4, freeUsd: 1000.4, lockedUsd: 0, startUsd: 1000 }, inFlightUsd: 50, unrealizedReal: 0,
      exchanges: [{ id: 'okx', keys: true, status: 'ok' }, { id: 'gate', keys: true, status: 'degradada' }, { id: 'mexc', keys: false, status: 'ok' }], opportunities: { total: { value: 3, label: 'SIMULADO' } }, estimatedNow: null }) });
  const r = await call(app, 'GET', '/api/dash26', { query: { days: '3650' } });
  assert.equal(r.code, 200); const j = r.body;
  assert.equal(j.profit.realized.value, 0); assert.equal(j.profit.realized.label, 'REAL');
  assert.ok(j.profit.simulated.value > 0); assert.equal(j.profit.simulated.label, 'SIMULADO');
  assert.equal(j.profit.unrealized.value, 0);
  assert.equal(j.operations.real.value, 0); assert.equal(j.operations.simulated.value, 3);
  const okx = j.balances.list.find(b => b.exchange === 'okx'), gate = j.balances.list.find(b => b.exchange === 'gate'), mexc = j.balances.list.find(b => b.exchange === 'mexc');
  assert.equal(okx.totalUsd, 0); assert.equal(okx.label, 'REAL'); assert.equal(gate.totalUsd, null); assert.equal(gate.label, 'INDISPONÍVEL'); assert.equal(mexc.label, 'SEM CHAVE');
  assert.equal(j.capital.virtual.tag, 'LIVE-DEMO'); assert.equal(j.capital.virtual.committed.value, 50); assert.ok(Math.abs(j.capital.virtual.available.value - 950.4) < 1e-6);
  assert.equal(j.returnPct.real.value, 0); assert.ok(j.returnPct.simulated.value > 0);
  assert.equal(j.connections.list.length, 3); assert.ok(Array.isArray(j.perExchange)); assert.ok(j.capitalCurve.simulated.length >= 1); assert.equal(j.capitalCurve.real.length, 0);
  // CSV pela rota, com filtros
  const c = await call(app, 'GET', '/api/history26.csv', { query: { mode: 'SIMULADO', type: 'fiat_sim' } });
  const out = c.chunks.join(''); assert.match(out, /^\ufeffdata_hora_utc,modo,/); assert.equal(out.trim().split('\n').length, 2); assert.equal(c.headers['X-JET7-Rows'], '1');
  const h = await call(app, 'GET', '/api/history26', { query: { limit: '2', page: '1' } });
  assert.equal(h.body.limit, 2); assert.equal(h.body.rows.length, 2); assert.equal(h.body.counts.real, 0); assert.ok(h.body.facets.exchanges.includes('okx'));
});

test('2.6.0 página: UI em ficheiros à parte, só dono, ganchos no index.html, botão real desativado, versão 2.6.0', () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  assert.match(html, /<script src="\/jet7-ui26\.js" defer><\/script>/); assert.match(html, /href="\/jet7-ui26\.css"/);
  for (const id of ['j26Dash', 'j26Spot', 'j26Hist', 'j26Perf']) assert.match(html, new RegExp('id="' + id + '"'), id);
  assert.match(html, /\{ id: "livro", t: "Livro de ofertas"/); assert.match(html, /\{ id: "painel26", t: "Dashboard"/);
  const js = fs.readFileSync(path.join(__dirname, 'jet7-ui26.js'), 'utf8');
  for (const r of ['/api/market26/book', '/api/market26/ohlcv', '/api/market26/trades', '/api/market26/simulate', '/api/history26', '/api/history26.csv', '/api/history26/summary', '/api/dash26']) assert.ok(js.includes(r), r);
  assert.match(js, /function owner\(\)/); assert.match(js, /data-j26real disabled aria-disabled="true"/);
  const sw = fs.readFileSync(path.join(__dirname, 'sw.js'), 'utf8'); assert.match(sw, /jet7-static-2\.[67]\.0/); assert.match(sw, /\/jet7-ui26\.js/);
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')); assert.match(pkg.version, /^2\.[67]\.0$/);
  assert.match(pkg.scripts.test, /jet7-v26\.test\.js/); assert.match(pkg.scripts.test, /jet7-v26srv\.test\.js/);
  const lock = JSON.parse(fs.readFileSync(path.join(__dirname, 'package-lock.json'), 'utf8')); assert.equal(lock.version, pkg.version); assert.equal(lock.packages[''].version, pkg.version);
  const srv = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  assert.match(srv, /const VERSION = '2\.[67]\.0'/); assert.match(srv, /market26Mod\.register\(app/); assert.match(srv, /dash26Mod\.register\(app/);
  assert.match(srv, /'\/jet7-ui26\.js': 'jet7-ui26\.js'/);
  assert.match(srv, /const DRY_RUN = String\(process\.env\.DRY_RUN \?\? 'true'\)/, 'DRY_RUN por omissão true');
});
