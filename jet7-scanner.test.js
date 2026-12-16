// JET7 2.2 — testes do Opportunity Scanner (livros simulados; Binance 451 / Bybit 403 bloqueados no sandbox). Sem rede, sem ordens.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const sc = require('./jet7-scanner');
const core = require('./jet7-core');
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} ≉ ${b}`);
const NOW = 1_700_000_000_000;
const bk = (bids, asks, ageMs = 200) => ({ bids, asks, fetchedAt: NOW - ageMs, timestamp: NOW - ageMs });
const F = { minNetPct: 0.05, minDepthQuote: 1000, maxSlippagePct: 0.10, maxPerTrade: 1000, minExchanges: 2, maxQuoteAgeMs: 5000, slippageBufferPct: 0.01 };
const books = () => ({
  binance: { 'USDC/USDT': bk([[0.9989, 50000]], [[0.9990, 50000]]) },
  okx: { 'USDC/USDT': bk([[1.0030, 50000]], [[1.0031, 50000]]) },
  bybit: { 'USDC/USDT': bk([[0.9999, 50000]], [[1.0000, 50000]]) }
});

test('CEX–CEX: lucro líquido = computeRoute (VWAP, taxas, buffer), etiquetado ESTIMADO', () => {
  const b = books();
  const o = sc.evalCex({ symbol: 'USDC/USDT', buyExchange: 'binance', sellExchange: 'okx', buyBook: b.binance['USDC/USDT'], sellBook: b.okx['USDC/USDT'], amountQuote: 500, feeBuy: 0.001, feeSell: 0.001, filters: F, now: NOW });
  const r = core.computeRoute(b.binance['USDC/USDT'], b.okx['USDC/USDT'], o.amount, { feeBuy: 0.001, feeSell: 0.001, slippageBufferPct: 0.01 });
  close(o.netProfit, r.net); close(o.amount, 500 / 0.999);
  assert.ok(o.netProfit > 0); assert.equal(o.executable, true, o.reasons.join('; '));
  assert.equal(o.estimated, true); assert.equal(o.label, 'ESTIMADO');
  assert.equal(o.legs.length, 2); assert.ok(o.legs.every(l => l.ok));
});

test('CEX–CEX: cada perna é validada (idade, profundidade, slippage) e líquido ≤ 0 é rejeitado', () => {
  const b = books();
  const stale = sc.evalCex({ symbol: 'USDC/USDT', buyExchange: 'binance', sellExchange: 'okx', buyBook: b.binance['USDC/USDT'], sellBook: bk([[1.003, 50000]], [[1.0031, 50000]], 9000), amountQuote: 500, filters: F, now: NOW });
  assert.equal(stale.executable, false); assert.ok(stale.reasons.some(x => /perna 2 .*desatualizada/.test(x)));
  const thin = sc.evalCex({ symbol: 'USDC/USDT', buyExchange: 'binance', sellExchange: 'okx', buyBook: bk([[0.9989, 10]], [[0.9990, 300]]), sellBook: b.okx['USDC/USDT'], amountQuote: 500, filters: F, now: NOW });
  assert.equal(thin.executable, false); assert.ok(thin.reasons.some(x => /perna 1 .*profundidade/.test(x)));
  const slip = sc.evalCex({ symbol: 'USDC/USDT', buyExchange: 'binance', sellExchange: 'okx', buyBook: bk([[0.99, 5000]], [[0.9990, 100], [1.0010, 5000]]), sellBook: b.okx['USDC/USDT'], amountQuote: 500, filters: F, now: NOW });
  assert.equal(slip.executable, false); assert.ok(slip.reasons.some(x => /perna 1 .*slippage/.test(x)));
  const flat = sc.evalCex({ symbol: 'USDC/USDT', buyExchange: 'bybit', sellExchange: 'binance', buyBook: b.bybit['USDC/USDT'], sellBook: bk([[1.0000, 50000]], [[1.0001, 50000]]), amountQuote: 500, filters: F, now: NOW });
  assert.ok(flat.netProfit <= 0); assert.equal(flat.executable, false); assert.ok(flat.reasons.some(x => /sem lucro líquido/.test(x)));
});

test('CEX–CEX: Binance/OKX/Bybit — todos os pares a≠b, ranking põe executáveis primeiro, filtros mínimo % e risco máximo', () => {
  const list = sc.scanCexBooks({ books: books(), amountQuote: 500, fee: () => 0.001, filters: F, now: NOW });
  assert.equal(list.length, 6);
  const ranked = sc.rank(list);
  assert.equal(ranked[0].id, 'USDC/USDT:binance>okx'); assert.equal(ranked[0].executable, true);
  assert.ok(ranked.every(o => o.risk && typeof o.risk.score === 'number' && o.confidence >= 0 && o.label === 'ESTIMADO'));
  const exIdx = ranked.findIndex(o => !o.executable); assert.ok(ranked.slice(exIdx).every(o => !o.executable));
  assert.equal(sc.filterOpportunities(ranked, { minNetPct: 0.1 }).length, ranked.filter(o => o.netPct >= 0.1).length);
  assert.equal(sc.filterOpportunities(ranked, { maxRiskScore: -1 }).length, 0);
  assert.ok(sc.filterOpportunities(ranked, { executableOnly: true }).every(o => o.executable));
});

// triangular na mesma corretora: USDT→USDC→BTC→USDT
const triBooks = (o = {}) => ({
  'USDC/USDT': o.u || bk([[0.9999, 1e6]], [[1.0000, 1e6]]),
  'BTC/USDC': o.bu || bk([[99990, 5]], [[100000, 5]]),
  'BTC/USDT': o.bt || bk([[100500, 5]], [[100510, 5]])
});
const fees = { 'USDC/USDT': 0.0005, 'BTC/USDC': 0.001, 'BTC/USDT': 0.0015 };

test('Triangular: taxa própria em cada conversão, VWAP por etapa, líquido > 0 executável; ciclo inverso com líquido ≤ 0 rejeitado', () => {
  const list = sc.scanTriangularBooks({ exchange: 'okx', books: triBooks(), assets: ['BTC'], fee: s => fees[s], amount: 1000, filters: F, now: NOW });
  assert.equal(list.length, 2);
  const fwd = list.find(o => o.id === 'TRI:okx:USDT→USDC→BTC→USDT'), rev = list.find(o => o.id === 'TRI:okx:USDT→BTC→USDC→USDT');
  const back = 1000 / 1.0 * (1 - 0.0005) / 100000 * (1 - 0.001) * 100500 * (1 - 0.0015);
  close(fwd.back, back, 1e-6); close(fwd.net, back - 1000 - 1000 * 0.0001, 1e-6);
  assert.deepEqual(fwd.legs.map(l => l.fee), [0.0005, 0.001, 0.0015]);
  assert.equal(fwd.executable, true, fwd.reasons.join('; ')); assert.equal(fwd.label, 'ESTIMADO');
  assert.ok(rev.net <= 0); assert.equal(rev.executable, false); assert.ok(rev.reasons.some(x => /sem lucro líquido/.test(x)));
});

test('Triangular: liquidez, idade e slippage validadas em CADA uma das 3 etapas', () => {
  const thin3 = sc.scanTriangularBooks({ exchange: 'okx', books: triBooks({ bt: bk([[100500, 0.005]], [[100510, 5]]) }), assets: ['BTC'], fee: s => fees[s], amount: 1000, filters: F, now: NOW })
    .find(o => o.path[1] === 'USDC');
  assert.equal(thin3.executable, false); assert.ok(thin3.reasons.some(x => /etapa 3/.test(x)), thin3.reasons.join('; '));
  const stale2 = sc.scanTriangularBooks({ exchange: 'okx', books: triBooks({ bu: bk([[99990, 5]], [[100000, 5]], 7000) }), assets: ['BTC'], fee: s => fees[s], amount: 1000, filters: F, now: NOW })
    .find(o => o.path[1] === 'USDC');
  assert.equal(stale2.executable, false); assert.ok(stale2.reasons.some(x => /etapa 2 .*desatualizada/.test(x)));
  const slip1 = sc.scanTriangularBooks({ exchange: 'okx', books: triBooks({ u: bk([[0.9999, 1e6]], [[1.0000, 100], [1.0050, 1e6]]) }), assets: ['BTC'], fee: s => fees[s], amount: 1000, filters: F, now: NOW })
    .find(o => o.path[1] === 'USDC');
  assert.equal(slip1.executable, false); assert.ok(slip1.reasons.some(x => /etapa 1 .*(slippage|livro fino)/.test(x)), slip1.reasons.join('; '));
});

test('Instantâneo: CEX–CEX + triangular, ranking e vista filtrada por rentabilidade mínima e risco máximo', () => {
  const b = books(); Object.assign(b.okx, triBooks());
  const snap = sc.scanSnapshot({ books: b, amountQuote: 500, fee: () => 0.001, filters: F, triAssets: ['BTC'], now: NOW, view: { minNetPct: 0.05, maxRiskScore: 60 } });
  assert.equal(snap.label, 'ESTIMADO'); assert.equal(snap.cex, 6); assert.equal(snap.triangular, 2);
  assert.ok(snap.ranked.length >= 1 && snap.ranked.every(o => o.netPct >= 0.05 && o.risk.score <= 60));
  assert.equal(snap.ranked.length + snap.hidden, snap.total);
});

test('Classe Scanner (dependências simuladas): corre CEX + triangular, ordena e não envia ordens', async () => {
  const tb = triBooks(); for (const k of Object.keys(tb)) tb[k] = { ...tb[k], fetchedAt: Date.now(), timestamp: Date.now() };
  let orders = 0;
  const deps = {
    cexSymbols: () => ['USDC/USDT'], cexExchanges: () => ['binance', 'okx', 'bybit'], supports: async () => true,
    quoteCex: async (a, b, symbol, amount) => ({ amount, buyPrice: 1, sellPrice: 1.001, grossPct: 0.1, netPct: a === 'binance' && b === 'okx' ? 0.2 : -0.1, netProfit: 0, slippagePct: 0, depthQuote: 1e5, quoteAgeMs: 100, fees: 0, preview: { meetsMin: a === 'binance' && b === 'okx', invest: amount, rejected: [] } }),
    triExchanges: () => ['okx'], triAssets: () => ['BTC'], hasMarket: (id, s) => !!tb[s], fetchBook: async (id, s) => tb[s], fee: (id, s) => fees[s],
    errorRate: () => 0, feeFromAccount: () => true, filters: () => F, amount: () => 1000, createOrder: () => { orders++; }
  };
  const s = new sc.Scanner(deps);
  const r = await s.scan();
  assert.equal(r.cex, 6); assert.equal(r.triangular, 2); assert.equal(orders, 0);
  assert.ok(r.ranked[0].executable); assert.equal(s.status().runs, 1);
});
