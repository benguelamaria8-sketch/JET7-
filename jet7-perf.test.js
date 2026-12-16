// JET7 2.2 — testes de desempenho/backtest (instantâneos simulados; sem rede, sem ordens)
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const perf = require('./jet7-perf');
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} ≉ ${b}`);
const B = (bid, ask, q = 1000) => ({ bids: [[bid, q]], asks: [[ask, q]] });
const snap = (t, aAsk, bBid) => ({ t, books: { binance: { 'USDC/USDT': B(aAsk - 0.0001, aAsk) }, okx: { 'USDC/USDT': B(bBid, bBid + 0.0001) } } });
// oportunidade de 0,5% só no instante 1000; desaparece em 1500
const series = [snap(0, 1.0000, 1.0000), snap(1000, 1.0000, 1.0050), snap(1500, 1.0000, 1.0001), snap(2000, 1.0000, 1.0000), snap(3000, 1.0000, 1.0060), snap(3200, 1.0000, 1.0060)];

test('Sem look-ahead: a estratégia só vê dados até t (cópia congelada)', () => {
  const seen = [];
  perf.runBacktest(series, view => {
    seen.push([view.t, view.history.length, view.history[view.history.length - 1].t]);
    assert.ok(view.history.every(s => s.t <= view.t));
    assert.ok(Object.isFrozen(view.history));
    assert.throws(() => { 'use strict'; view.history.push(series[5]); });
    return [];
  });
  assert.deepEqual(seen.map(x => x[1]), [1, 2, 3, 4, 5, 6]);
  assert.ok(seen.every(([t, , last]) => t === last));
});

test('Execução em t + latência contra o livro desse instante: a oportunidade que desapareceu dá prejuízo', () => {
  const strat = perf.thresholdStrategy({ minNetPct: 0.1, qty: 100 });
  const r = perf.runBacktest(series, strat, { latencyMs: 400 });
  const first = r.trades[0];
  assert.equal(first.decidedAt, 1000); assert.equal(first.executedAt, 1500);
  assert.ok(first.expectedPnl > 0, 'na decisão parecia lucrativa'); assert.ok(first.pnl < 0, 'executada em 1500 já não era');
  close(first.pnl, 100 * 1.0001 * 0.999 - 100 * 1.0 * 1.001, 1e-9);
  // com latência 0 executa no próprio instante
  const r0 = perf.runBacktest(series, strat, { latencyMs: 0 });
  assert.equal(r0.trades[0].executedAt, 1000); assert.ok(r0.trades[0].pnl > 0);
  // decisão no fim da série sem instantâneo futuro é ignorada, não inventada
  const tail = perf.runBacktest(series, strat, { latencyMs: 5000 });
  assert.equal(tail.trades.length, 0); assert.ok(tail.skipped.every(s => /latência/.test(s.reason)));
  assert.equal(r.label, 'SIMULADO');
});

test('Métricas: P&L líquido, custos totais, drawdown máximo, taxa de sucesso, por corretora e por moeda', () => {
  const trades = [
    { pnl: 2, fees: 0.2, slippageCost: 0.1, exchanges: ['binance', 'okx'], coin: 'USDC', executedAt: 1 },
    { pnl: -3, fees: 0.2, slippageCost: 0.1, exchanges: ['binance', 'bybit'], coin: 'USDC', executedAt: 2 },
    { pnl: 1, fees: 0.1, slippageCost: 0, exchanges: ['okx'], coin: 'BTC', executedAt: 3 },
    { pnl: -0.5, fees: 0.1, slippageCost: 0, exchanges: ['okx', 'bybit'], coin: 'FDUSD', executedAt: 4 }
  ];
  const m = perf.metrics(trades, { capital: 100 });
  assert.equal(m.netPnl, -0.5); assert.equal(m.trades, 4); assert.equal(m.winRatePct, 50);
  assert.equal(m.maxDrawdown, 3); assert.equal(m.maxDrawdownPct, 3);
  assert.equal(m.totalFees, 0.6); assert.equal(m.totalSlippage, 0.2); assert.equal(m.totalCosts, 0.8); assert.equal(m.grossPnl, 0.1);
  assert.deepEqual(m.byExchange.binance, { trades: 2, pnl: -1, winRatePct: 50 });
  assert.equal(m.byExchange.okx.trades, 3); assert.equal(m.byCoin.USDC.pnl, -1); assert.equal(m.byCoin.BTC.winRatePct, 100);
});

test('Comparação de estratégias nos mesmos dados (ordenadas por P&L líquido) e cooldown por rota', () => {
  const cmp = perf.compareStrategies(series, {
    agressiva: perf.thresholdStrategy({ minNetPct: 0.05, qty: 100 }),
    conservadora: perf.thresholdStrategy({ minNetPct: 0.35, qty: 100 }),
    parada: () => []
  }, { latencyMs: 100 });
  assert.equal(cmp.length, 3); assert.ok(cmp[0].netPnl >= cmp[1].netPnl && cmp[1].netPnl >= cmp[2].netPnl);
  assert.equal(cmp.find(x => x.name === 'parada').trades, 0);
  const cd = perf.runBacktest(series, perf.thresholdStrategy({ minNetPct: 0.1, qty: 100 }), { latencyMs: 0, cooldownMs: 1000 });
  assert.equal(cd.trades.filter(t => t.decidedAt >= 3000).length, 1, 'repetido dentro do cooldown não conta');
});

test('Parcial no instante de execução e rota triangular', () => {
  const thin = [{ t: 0, books: { a: { 'X/USDT': B(0.99, 1.0, 1000) }, b: { 'X/USDT': B(1.01, 1.02, 40) } } }, { t: 10, books: { a: { 'X/USDT': B(0.99, 1.0, 1000) }, b: { 'X/USDT': B(1.01, 1.02, 40) } } }];
  const r = perf.runBacktest(thin, () => [{ type: 'cex', symbol: 'X/USDT', buyExchange: 'a', sellExchange: 'b', qty: 100 }], { latencyMs: 5, fee: () => 0 });
  assert.equal(r.trades[0].partial, true); close(r.trades[0].filled, 40);
  const tri = [{ t: 0, books: { okx: { 'USDC/USDT': B(0.9999, 1.0, 1e6), 'BTC/USDC': B(99990, 100000, 5), 'BTC/USDT': B(100500, 100510, 5) } } }, { t: 100, books: { okx: { 'USDC/USDT': B(0.9999, 1.0, 1e6), 'BTC/USDC': B(99990, 100000, 5), 'BTC/USDT': B(100500, 100510, 5) } } }];
  const rt = perf.runBacktest(tri, v => (v.t === 0 ? [{ type: 'triangular', exchange: 'okx', amount: 1000, legs: [{ symbol: 'USDC/USDT', side: 'buy', from: 'USDT' }, { symbol: 'BTC/USDC', side: 'buy', from: 'USDC' }, { symbol: 'BTC/USDT', side: 'sell', from: 'BTC' }] }] : []), { latencyMs: 50, fee: () => 0.001 });
  assert.equal(rt.trades.length, 1); assert.equal(rt.trades[0].executedAt, 100);
  close(rt.trades[0].pnl, 1000 * 0.999 / 100000 * 0.999 * 100500 * 0.999 - 1000, 1e-6);
});
