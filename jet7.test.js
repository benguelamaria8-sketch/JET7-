// JET7 2.1 — testes unitários (node --test). Sem rede, sem chaves, sem ordens.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('./jet7-core');
const risk = require('./jet7-risk');
const guard = require('./jet7-guard');
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} ≉ ${b}`);

test('VWAP: preço médio ponderado ao longo dos níveis; null sem profundidade', () => {
  const asks = [[1.0, 10], [1.01, 10], [1.02, 100]];
  const r = core.vwap(asks, 15);
  close(r.avg, (10 * 1.0 + 5 * 1.01) / 15); assert.equal(r.worst, 1.01); assert.equal(r.best, 1.0);
  assert.equal(core.vwap(asks, 1000), null);
  assert.equal(core.vwap([], 1), null);
});

test('Lucro líquido = VWAP venda − VWAP compra − taxas − slippage − reequilíbrio (spread bruto NÃO é lucro)', () => {
  const buyBook = { asks: [[1.0000, 50], [1.0010, 500]] }, sellBook = { bids: [[1.0030, 50], [1.0015, 500]] };
  const r = core.computeRoute(buyBook, sellBook, 100, { feeBuy: 0.001, feeSell: 0.001, slippageBufferPct: 0.01, rebalanceCost: 0.0625 });
  const spend = 50 * 1.0 + 50 * 1.001, gross = 50 * 1.003 + 50 * 1.0015;
  close(r.spend, spend); close(r.gross, gross);
  close(r.fees, spend * 0.001 + gross * 0.001);
  close(r.slippageCost, spend * 0.0001);
  close(r.net, (gross - gross * 0.001) - (spend + spend * 0.001) - spend * 0.0001 - 0.0625);
  assert.ok(r.grossSpreadPct > 0.29, 'spread bruto de topo 0,30%');
  assert.ok(r.net < 0, 'mas o lucro líquido é negativo depois de taxas/slippage/reequilíbrio');
  assert.ok(r.slippagePct > 0);
});

test('IOC simulado: só enche até ao preço-limite (fill parcial) e devolve o resto do livro', () => {
  const asks = [[1.00, 30], [1.01, 30], [1.05, 1000]];
  const f = core.simulateIoc(asks, 'buy', 100, 1.01);
  close(f.filled, 60); close(f.cost, 30 + 30.3);
  assert.deepEqual(f.rest[0], [1.05, 1000]);
  const s = core.simulateIoc([[0.99, 10], [0.98, 10]], 'sell', 15, 0.985);
  close(s.filled, 10);
});

test('Cotações antigas são descartadas (idade no servidor + atraso declarado pela corretora)', () => {
  const now = 1_000_000;
  assert.equal(core.isStale({ fetchedAt: now - 1000 }, 5000, now), false);
  assert.equal(core.isStale({ fetchedAt: now - 6000 }, 5000, now), true);
  assert.equal(core.isStale({ fetchedAt: now - 1000, timestamp: now - 9000 }, 5000, now), true);   // corretora enviou livro velho
  assert.equal(core.isStale({}, 5000, now), true);                                                // sem hora = desatualizado
});

test('Deduplicação: o mesmo livro conta uma vez; volta a contar se o preço mudar ou após o cooldown', () => {
  const d = new core.SimDedupe({ cooldownMs: 300000, priceTolBps: 2 });
  const t0 = 1e9;
  assert.equal(d.check('A', { buy: 5.40, sell: 5.42 }, t0).count, true);
  for (let i = 1; i <= 4; i++) assert.equal(d.check('A', { buy: 5.40, sell: 5.42 }, t0 + i * 60000).count, false, 'mesmo livro a cada minuto não conta');
  assert.equal(d.blocked('A', { buy: 5.40, sell: 5.42 }, t0 + 60000), true);
  assert.equal(d.check('A', { buy: 5.40, sell: 5.4220 }, t0 + 5 * 60000 - 1).count, true, 'mudou > 2 bps');
  assert.equal(d.check('A', { buy: 5.40, sell: 5.4220 }, t0 + 11 * 60000).count, true, 'cooldown de 5 min passou');
  assert.equal(d.stats().skipped, 4);
});

test('Filtros: mínimo líquido, profundidade, slippage, idade e nº de corretoras', () => {
  const f = core.loadFilters({ MIN_PROFIT_PCT: '0.10', MIN_DEPTH_QUOTE: '1000', MAX_SLIPPAGE_PCT: '0.05', MAX_QUOTE_AGE_MS: '5000' });
  const r = { netPct: 0.2, depthQuote: 500, slippagePct: 0.08, cost: 100 };
  const c = core.checkFilters(r, f, { quoteAgeMs: 7000, exchangesForSymbol: 1 });
  assert.equal(c.ok, false); assert.equal(c.reasons.length, 4);
  assert.equal(core.checkFilters({ netPct: 0.2, depthQuote: 5000, slippagePct: 0.01, cost: 100 }, f, { quoteAgeMs: 100, exchangesForSymbol: 3 }).ok, true);
  assert.deepEqual(core.sanitizeFilters({ minNetPct: '99', maxQuoteAgeMs: 'x', minExchanges: 1 }), { minNetPct: 5, minExchanges: 2 });
});

test('Modos: LIVE só com DRY_RUN=false E LIVE_ARMED=true; LIVE-DEMO nunca envia ordens', () => {
  assert.equal(risk.resolveMode({ requested: 'LIVE', dryRun: true, liveArmed: true }).realOrders, false);
  assert.match(risk.resolveMode({ requested: 'LIVE', dryRun: true, liveArmed: true }).blocked, /DRY_RUN/);
  assert.equal(risk.resolveMode({ requested: 'LIVE', dryRun: false, liveArmed: false }).realOrders, false);
  assert.match(risk.resolveMode({ requested: 'LIVE', dryRun: false, liveArmed: false }).blocked, /LIVE_ARMED/);
  assert.equal(risk.resolveMode({ requested: 'LIVE', dryRun: true }).mode, 'LIVE_DEMO');
  assert.equal(risk.resolveMode({ requested: 'LIVE', dryRun: false, liveArmed: true }).realOrders, true);
  for (const m of ['DEMO', 'PAPER', 'LIVE_DEMO', 'live-demo']) assert.equal(risk.resolveMode({ requested: m, dryRun: false, liveArmed: true }).realOrders, false);
  assert.equal(risk.resolveMode({ requested: undefined }).mode, 'LIVE_DEMO');
  assert.equal(risk.normMode('xyz'), null);
});

test('Idempotência: a mesma chave não executa duas vezes', () => {
  const s = new risk.IdempotencyStore({ ttlMs: 1000 });
  assert.equal(s.begin('k1', 0).ok, true);
  const dup = s.begin('k1', 10); assert.equal(dup.ok, false); assert.equal(dup.state, 'running');
  s.finish('k1', { status: 'dry_run' });
  assert.deepEqual(s.begin('k1', 20).result, { status: 'dry_run' });
  assert.equal(s.begin('k1', 5000).ok, true, 'expira após o TTL');
  assert.equal(s.begin(null).ok, true, 'sem chave = sem bloqueio');
});

test('Limites de risco: perda diária, exposição por corretora e operações em simultâneo', () => {
  const r = new risk.RiskManager({ dailyLossLimit: 10, maxExposurePerExchange: 300, maxConcurrent: 1 });
  assert.equal(r.canOpen({ buyExchange: 'a', sellExchange: 'b', notional: 125 }).ok, true);
  r.begin('1', { buyExchange: 'a', sellExchange: 'b', notional: 125 });
  assert.equal(r.canOpen({ buyExchange: 'a', sellExchange: 'c', notional: 125 }).code, 'concurrency');
  r.setConfig({ maxConcurrent: 5 });
  assert.equal(r.canOpen({ buyExchange: 'a', sellExchange: 'c', notional: 200 }).code, 'exposure');
  r.end('1', -6); r.begin('2', { buyExchange: 'a', sellExchange: 'b', notional: 10 }); r.end('2', -4.5);
  assert.equal(r.lossLimitHit(), true);
  assert.equal(r.canOpen({ buyExchange: 'x', sellExchange: 'y', notional: 1 }).code, 'daily_loss');
  const dis = new risk.RiskManager({ dailyLossLimit: 0, maxExposurePerExchange: 0, maxConcurrent: 0 });
  dis.end('z', -1e6); assert.equal(dis.canOpen({ buyExchange: 'a', sellExchange: 'b', notional: 1e6 }).ok, true, '0 = desligado');
});

test('Disjuntor: abre após N erros seguidos, meio-aberto após o cooldown, fecha com sucesso', () => {
  const cb = new risk.CircuitBreaker({ threshold: 3, cooldownMs: 1000 });
  cb.failure('mexc', new Error('403')); cb.failure('mexc', new Error('403'));
  assert.equal(cb.isOpen('mexc'), false);
  cb.failure('mexc', new Error('403 Forbidden'));
  assert.equal(cb.isOpen('mexc'), true);
  assert.equal(cb.state('mexc', Date.now() + 2000), 'meio-aberto');
  cb.success('mexc', 120); assert.equal(cb.state('mexc'), 'fechado');
  assert.equal(cb.snapshot('mexc').errorCount, 3); assert.equal(cb.snapshot('mexc').latencyMs, 120);
});

const books = (asks, bids) => ({ buyBook: { asks, bids: [] }, sellBook: { asks: [], bids } });
test('LIVE-DEMO: fluxo completo com capital virtual — executa, reconcilia saldos e calcula P&L', async () => {
  const L = new risk.VirtualLedger();
  L.seed('okx', 'BRL', 700); L.seed('okx', 'USDT', 125); L.seed('bitget', 'BRL', 700); L.seed('bitget', 'USDT', 125);
  const r = await risk.liveDemoExecute({ symbol: 'USDT/BRL', buyExchange: 'okx', sellExchange: 'bitget', qty: 100, buyLimit: 5.40, sellLimit: 5.43, feeBuy: 0.001, feeSell: 0.001, ledger: L,
    fetchBooks: async () => books([[5.39, 60], [5.40, 100]], [[5.44, 60], [5.43, 100]]) });
  assert.equal(r.status, 'executed');
  const buyCost = 60 * 5.39 + 40 * 5.40, sellRev = 60 * 5.44 + 40 * 5.43;
  close(r.tradePnl, sellRev * 0.999 - buyCost * 1.001, 1e-6);
  close(L.get('okx', 'BRL'), 700 - buyCost * 1.001, 1e-6); close(L.get('okx', 'USDT'), 225, 1e-9);
  close(L.get('bitget', 'USDT'), 25, 1e-9); close(L.get('bitget', 'BRL'), 700 + sellRev * 0.999, 1e-6);
  assert.deepEqual(r.steps.map(s => s.step), ['VERIFICAR SALDO', 'PREPARAR ORDENS', 'EXECUTAR (SIMULADO)', 'RECONCILIAR']);
});

test('LIVE-DEMO: fill parcial pelo livro real e tentativa de completar a perna sem prejuízo', async () => {
  const L = new risk.VirtualLedger(); L.seed('a', 'USDT', 1000); L.seed('b', 'USDC', 1000);
  const r = await risk.liveDemoExecute({ symbol: 'USDC/USDT', buyExchange: 'a', sellExchange: 'b', qty: 100, buyLimit: 1.0000, sellLimit: 1.0020, feeBuy: 0, feeSell: 0, ledger: L,
    fetchBooks: async () => books([[1.0000, 100]], [[1.0030, 40], [1.0010, 500]]) });   // venda só enche 40 a >= 1,0020; o resto ≥ preço mínimo (1,0000) completa
  assert.equal(r.status, 'executed');
  assert.equal(r.extraOrders.length, 1); close(r.extraOrders[0].filled, 60);
  const r2 = await risk.liveDemoExecute({ symbol: 'USDC/USDT', buyExchange: 'a', sellExchange: 'b', qty: 100, buyLimit: 1.0000, sellLimit: 1.0020, feeBuy: 0, feeSell: 0, ledger: L,
    fetchBooks: async () => books([[1.0000, 100]], [[1.0030, 40], [0.9990, 500]]) });   // o resto ficaria com prejuízo: não vende
  assert.equal(r2.status, 'partial'); close(r2.imbalance, 60);
  assert.ok(r2.steps.some(s => s.step === 'COMPLETAR PERNA (SIMULADO)'));
});

test('LIVE-DEMO: valida saldo virtual, ajusta o tamanho e reequilibra (com custo) quando falta', async () => {
  const L = new risk.VirtualLedger(); L.seed('a', 'USDT', 125); L.seed('b', 'USDC', 125); L.seed('c', 'USDT', 125);
  const p = { symbol: 'USDC/USDT', buyExchange: 'a', sellExchange: 'b', qty: 125, buyLimit: 1, sellLimit: 1.001, feeBuy: 0.001, feeSell: 0, ledger: L, rebalanceFee: () => 0.5,
    fetchBooks: async () => books([[1, 1000]], [[1.001, 1000]]) };
  const r1 = await risk.liveDemoExecute(p);
  assert.ok(r1.steps.some(s => s.step === 'AJUSTAR TAMANHO'), 'tamanho ajustado ao saldo');
  assert.equal(r1.status, 'executed');
  const r2 = await risk.liveDemoExecute(p);                       // 'a' quase sem USDT: reequilibra a partir de 'c'
  assert.equal(r2.rebalances.length >= 1, true); assert.equal(r2.rebalances[0].from, 'c'); close(r2.rebalances[0].fee, 0.5);
  const L2 = new risk.VirtualLedger();
  const r3 = await risk.liveDemoExecute({ ...p, ledger: L2 });
  assert.equal(r3.status, 'aborted'); assert.match(r3.reason, /saldo virtual/);
});

test('Segurança: comparação em tempo constante, limite de pedidos e ocultação de segredos', () => {
  assert.equal(guard.safeEqual('abc123', 'abc123'), true);
  assert.equal(guard.safeEqual('abc12', 'abc123'), false);
  assert.equal(guard.safeEqual('', ''), false);
  const rl = new guard.RateLimiter({ windowMs: 1000, max: 3 });
  assert.equal([1, 2, 3].every(() => rl.hit('ip', 0).ok), true);
  assert.equal(rl.hit('ip', 10).ok, false);
  assert.equal(rl.hit('ip', 2000).ok, true, 'janela deslizante');
  guard.addSecret('SUPERSECRETKEY123');
  const s = guard.redact('erro GET https://api.x.com/v3/order?symbol=A&timestamp=1&signature=abcdef0123 key SUPERSECRETKEY123 postgres://u:p@h/db Bearer abcdefghijklmnop {"secret":"zzz"}');
  assert.ok(!s.includes('SUPERSECRETKEY123') && !s.includes('abcdef0123') && !s.includes('u:p@h') && !s.includes('abcdefghijklmnop') && !s.includes('zzz'), s);
});

test('Alertas: agrupa repetidos, resolve por código', () => {
  const a = new guard.AlertCenter();
  a.raise('critico', 'depeg_USDC/USDT', 'x'); a.raise('critico', 'depeg_USDC/USDT', 'y');
  assert.equal(a.active().length, 1); assert.equal(a.active()[0].count, 2);
  a.resolve('depeg_USDC/USDT'); assert.equal(a.active().length, 0);
});

test('Stablecoins: pontuação e alerta de depeg acima de 0,5%', () => {
  const ok = guard.scoreStable('USDC/USDT', { exchanges: { a: { bid: 0.9999, ask: 1.0001, depthQuote: 1e6 }, b: { bid: 0.9998, ask: 1.0000, depthQuote: 5e5 } } });
  assert.equal(ok.exchanges, 2); assert.equal(ok.depeg, false); assert.ok(ok.score > 50);
  const bad = guard.scoreStable('X/USDT', { exchanges: { a: { bid: 0.99, ask: 0.991, depthQuote: 1000 } } });
  assert.equal(bad.depeg, true);
});

test('Backtest: só dados passados (ordem cronológica), custos, fill parcial, repetidos contam uma vez, drawdown', () => {
  const base = Date.parse('2026-12-10T00:00:00Z'), iso = m => new Date(base + m * 60000).toISOString();
  const recs = [
    { at: iso(0), symbol: 'USDT/BRL', buyExchange: 'binance', sellExchange: 'bitget', amount: 125, grossPct: 0.30, netPct: 0.10 },
    { at: iso(1), symbol: 'USDT/BRL', buyExchange: 'binance', sellExchange: 'bitget', amount: 125, grossPct: 0.30, netPct: 0.10 },   // mesmo livro: ignorado
    { at: iso(2), symbol: 'USDT/BRL', buyExchange: 'okx', sellExchange: 'bitget', amount: 125, grossPct: 0.60, netPct: 0.10 },
    { at: iso(9), symbol: 'USDT/BRL', buyExchange: 'binance', sellExchange: 'bitget', amount: 125, grossPct: 0.31, netPct: 0.11 }
  ];
  const o = { minNetPct: 0.05, slippagePct: 0.02, fillRatio: 0.8, rebalancePerTrade: 0.1 };
  const r = guard.backtest(recs, o), r2 = guard.backtest([...recs].reverse(), o);
  assert.deepEqual({ ...r, curve: null }, { ...r2, curve: null }, 'ordem de entrada não muda o resultado');
  assert.equal(r.trades, 3); assert.equal(r.skippedDuplicates, 1);
  close(r.netReturn, Math.round(((100 * 0.08 / 100 - 0.1) + (100 * 0.08 / 100 - 0.1) + (100 * 0.09 / 100 - 0.1)) * 1e4) / 1e4, 1e-4);
  assert.ok(r.totalCosts > 0); assert.ok(r.maxDrawdown >= 0);
  assert.equal(r.winRatePct, 0); assert.ok(r.avgLoss < 0);
});
