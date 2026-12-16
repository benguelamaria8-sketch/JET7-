// JET7 2.2 — testes do simulador de execução (livros simulados; sem rede, sem ordens)
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const sim = require('./jet7-sim');
const core = require('./jet7-core');
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} ≉ ${b}`);

test('Mercado: VWAP, profundidade consumida, slippage; parcial quando o livro não chega', () => {
  const asks = [[1.0000, 100], [1.0010, 100], [1.0020, 100]];
  const m = sim.simulateMarket(asks, 'buy', { qty: 150 });
  close(m.avg, core.vwap(asks, 150).avg); assert.equal(m.levelsConsumed, 2); assert.equal(m.partial, false);
  close(m.slippagePct, (m.avg / 1.0 - 1) * 100); close(m.depthConsumedPct, m.filledQuote / (100 + 100.1 + 100.2) * 100);
  const big = sim.simulateMarket(asks, 'buy', { qty: 500 });
  assert.equal(big.partial, true); close(big.filledQty, 300); close(big.unfilledQty, 200); close(big.fillRatio, 0.6); close(big.depthConsumedPct, 100);
  const byQuote = sim.simulateMarket(asks, 'buy', { quoteAmount: 150.05 });
  close(byQuote.filledQty, 150, 1e-9);
  const sell = sim.simulateMarket([[0.999, 50], [0.998, 50]], 'sell', { qty: 80 });
  close(sell.avg, (50 * 0.999 + 30 * 0.998) / 80); assert.ok(sell.slippagePct > 0); assert.equal(sell.label, 'SIMULADO');
});

test('Limitada: parte marcável enche já; resto na fila — posição, fração e probabilidade segundo o modelo documentado', () => {
  const book = { bids: [[0.9995, 300], [0.9990, 1000]], asks: [[1.0000, 50], [1.0005, 500]] };
  // compra a 1.0000: 50 cruzam já; 50 ficam na fila atrás de 0 (nenhum bid ≥ 1.0000)
  const a = sim.simulateLimit(book, 'buy', 100, 1.0000, { tradeVolumePerSec: 1, horizonMs: 60000 });
  close(a.immediate.filled, 50); close(a.resting.qty, 50); close(a.resting.queueAhead, 0);
  close(a.resting.expectedFill, 50); close(a.fillFraction, 1); close(a.resting.probAnyFill, 1); close(a.resting.probFullFill, Math.exp(-50 / 60));
  // compra passiva a 0.9995: 300 à frente; V = 5/s × 100 s = 500 → enche clamp(500−300, 0, 100) = 100
  const b = sim.simulateLimit(book, 'buy', 100, 0.9995, { tradeVolumePerSec: 5, horizonMs: 100000 });
  close(b.immediate.filled, 0); close(b.resting.queueAhead, 300); close(b.resting.expectedFill, 100);
  close(b.resting.probAnyFill, Math.exp(-300 / 500)); close(b.resting.probFullFill, Math.exp(-400 / 500));
  // pouco volume: fração parcial
  const c = sim.simulateLimit(book, 'buy', 100, 0.9995, { tradeVolumePerSec: 3.5, horizonMs: 100000 });
  close(c.resting.fillFraction, 0.5);
  // sem dado de volume: a parte passiva não enche
  const d = sim.simulateLimit(book, 'buy', 100, 0.9995, {});
  assert.equal(d.resting.expectedFill, 0); assert.equal(d.resting.probAnyFill, 0);
});

test('CEX–CEX: previsto vs possível com latência por perna, deriva adversa e pernas não simultâneas', () => {
  const buyBook = { asks: [[1.0000, 1000]] }, sellBook = { bids: [[1.0040, 1000]] };
  const r = sim.simulateCex({ buyBook, sellBook, qty: 100, feeBuy: 0.001, feeSell: 0.001, latencyBuyMs: 200, latencySellMs: 1200, driftBpsPerSec: 10 });
  close(r.predicted.pnl, 100 * 1.004 * 0.999 - 100 * 1.001);
  const buyAvg = 1.0 * (1 + 10 * 0.2 / 1e4), sellAvg = 1.004 * (1 - 10 * 1.2 / 1e4);
  close(r.possible.pnl, 100 * sellAvg * 0.999 - 100 * buyAvg * 1.001);
  assert.ok(r.possible.pnl < r.predicted.pnl); close(r.difference, r.possible.pnl - r.predicted.pnl);
  assert.equal(r.possible.legGapMs, 1000); assert.equal(r.label, 'SIMULADO');
  // livro de venda curto: só 60 vendem → perna órfã de 40
  const p = sim.simulateCex({ buyBook, sellBook: { bids: [[1.004, 60]] }, qty: 100, feeBuy: 0, feeSell: 0 });
  assert.equal(p.possible.partial, true); close(p.possible.orphanQty, 40); close(p.possible.matched, 60);
});

test('Cadeia triangular: latências somam-se, a deriva cresce por etapa e o parcial deixa ativo preso', () => {
  const legs = [
    { side: 'buy', from: 'USDT', book: { asks: [[1.0, 1e6]] }, fee: 0.001, latencyMs: 100 },
    { side: 'buy', from: 'USDC', book: { asks: [[100000, 5]] }, fee: 0.001, latencyMs: 100 },
    { side: 'sell', from: 'BTC', book: { bids: [[100500, 5]] }, fee: 0.001, latencyMs: 100 }
  ];
  const r = sim.simulateChain({ amount: 1000, legs, driftBpsPerSec: 5 });
  close(r.predicted.back, 1000 * 0.999 / 100000 * 0.999 * 100500 * 0.999, 1e-6);
  assert.deepEqual(r.possible.legs.map(l => l.atMs), [100, 200, 300]);
  assert.ok(r.possible.net < r.predicted.net); assert.equal(r.possible.complete, true);
  const short = sim.simulateChain({ amount: 1000, legs: [legs[0], legs[1], { ...legs[2], book: { bids: [[100500, 0.004]] } }] });
  assert.equal(short.possible.complete, false); assert.equal(short.possible.stuck[0].etapa, 3); assert.equal(short.possible.stuck[0].asset, 'BTC');
  close(short.possible.stuck[0].amount, 1000 * 0.999 / 100000 * 0.999 - 0.004, 1e-9);
});
