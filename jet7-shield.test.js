// JET7 2.2 — testes do RiskShield (puro, sem rede, sem ordens)
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const sh = require('./jet7-shield');
const NOW = Date.parse('2026-12-15T10:00:00Z');
const okOp = (o = {}) => ({ id: 'op1', type: 'cex', buyExchange: 'binance', sellExchange: 'okx', notional: 100, slippagePct: 0.02, quoteAgeMs: 800, ...o });

test('Operação dentro de todos os limites é permitida (rotas cex, triangular, maker, fiat, transferência)', () => {
  const s = sh.defaultState(NOW);
  assert.deepEqual(sh.check(okOp(), s, {}, NOW).reasons, []);
  assert.equal(sh.check(okOp({ type: 'triangular', buyExchange: null, sellExchange: null, exchange: 'okx' }), s, {}, NOW).allowed, true);
  assert.equal(sh.check(okOp({ type: 'maker' }), s, {}, NOW).allowed, true);
  assert.equal(sh.check(okOp({ type: 'fiat', symbol: 'USDT/BRL' }), s, {}, NOW).allowed, true);
  // transferência não usa livro: slippage/idade não se aplicam
  assert.equal(sh.check({ id: 't', type: 'transfer', fromExchange: 'okx', toExchange: 'bybit', notional: 150 }, s, {}, NOW).allowed, true);
  assert.equal(sh.check(okOp({ type: 'dex' }), s, {}, NOW).allowed, false);
});

test('Perda diária de 10 USDT bloqueia; o dia seguinte (UTC) volta a permitir', () => {
  let s = sh.record(sh.defaultState(NOW), { pnl: -6 }, NOW);
  s = sh.record(sh.resetLossStreak(s), { pnl: -4 }, NOW);
  const r = sh.check(okOp(), s, {}, NOW);
  assert.equal(r.allowed, false); assert.ok(r.codes.includes('daily_loss'));
  assert.equal(sh.check(okOp(), sh.resetLossStreak(s), {}, NOW + 86400000).allowed, true);
});

test('Capital por operação, exposição de 500 USDT por corretora e slippage máximo', () => {
  const s0 = sh.defaultState(NOW);
  assert.ok(sh.check(okOp({ notional: 250 }), s0, {}, NOW).codes.includes('capital_per_op'));
  let s = sh.openExposure(s0, okOp({ notional: 200 })); s = sh.openExposure(s, okOp({ notional: 200 }));
  const r = sh.check(okOp({ notional: 150 }), s, {}, NOW);
  assert.ok(r.codes.includes('exposure')); assert.ok(r.reasons.some(x => /binance/.test(x)) && r.reasons.some(x => /okx/.test(x)));
  assert.equal(sh.check(okOp({ notional: 100 }), s, {}, NOW).allowed, true);       // 400 + 100 = 500 exato
  assert.equal(sh.check(okOp({ notional: 100 }), sh.closeExposure(s, okOp({ notional: 200 })), {}, NOW).allowed, true);
  assert.ok(sh.check(okOp({ slippagePct: 0.2 }), s0, {}, NOW).codes.includes('slippage'));
  assert.ok(sh.check(okOp({ slippagePct: undefined }), s0, {}, NOW).codes.includes('slippage_unknown'));
});

test('Cotação antiga (> MAX_QUOTE_AGE_MS 5000) é bloqueada', () => {
  const s = sh.defaultState(NOW);
  assert.ok(sh.check(okOp({ quoteAgeMs: 5001 }), s, {}, NOW).codes.includes('stale_quote'));
  assert.ok(sh.check(okOp({ quoteAgeMs: undefined, quoteAt: NOW - 6000 }), s, {}, NOW).codes.includes('stale_quote'));
  assert.ok(sh.check(okOp({ quoteAgeMs: undefined }), s, {}, NOW).codes.includes('stale_quote'), 'sem hora = antiga');
  assert.equal(sh.check(okOp({ quoteAgeMs: undefined, quoteAt: NOW - 4000 }), s, {}, NOW).allowed, true);
});

test('Execução parcial: perna órfã bloqueia e sinaliza compensação, até ser resolvida', () => {
  const exec = okOp({ id: 'op9', symbol: 'USDC/USDT', legs: [{ exchange: 'binance', side: 'buy', qty: 100, filled: 100 }, { exchange: 'okx', side: 'sell', qty: 100, filled: 40 }] });
  const direct = sh.check(exec, sh.defaultState(NOW), {}, NOW);
  assert.equal(direct.allowed, false); assert.ok(direct.codes.includes('partial_execution'));
  assert.equal(direct.compensation[0].side, 'sell'); assert.equal(direct.compensation[0].exchange, 'okx'); assert.equal(direct.compensation[0].qty, 60);
  const reg = sh.registerLegs(sh.defaultState(NOW), exec);
  assert.equal(reg.orphan, true);
  const next = sh.check(okOp({ id: 'op10', buyExchange: 'bybit', sellExchange: 'okx' }), reg.state, {}, NOW);
  assert.equal(next.allowed, false); assert.ok(next.codes.includes('orphan_leg')); assert.equal(next.compensationRequired, true);
  assert.equal(sh.check(okOp({ id: 'op10' }), sh.resolveOrphan(reg.state, 'op9'), {}, NOW).allowed, true);
  // triangular: etapa 2 incompleta deixa o ativo intermédio preso
  const tri = sh.detectOrphan({ type: 'triangular', legs: [{ exchange: 'okx', symbol: 'USDC/USDT', side: 'buy', qty: 100, filled: 100 }, { exchange: 'okx', symbol: 'BTC/USDC', side: 'buy', qty: 100, filled: 30 }, { exchange: 'okx', symbol: 'BTC/USDT', side: 'sell', qty: 1, filled: 0 }] });
  assert.equal(tri.length, 1); assert.match(tri[0].note, /etapa 2/);
  // pernas equilibradas: nada a compensar
  assert.equal(sh.detectOrphan({ type: 'cex', legs: [{ side: 'buy', filled: 100 }, { side: 'sell', filled: 99.5 }] }).length, 0);
});

test('Disjuntor por corretora: abre após N erros, meio-aberto após o cooldown, fecha com sucesso', () => {
  let s = sh.defaultState(NOW);
  for (let i = 0; i < 5; i++) s = sh.exchangeError(s, 'okx', NOW);
  assert.ok(sh.check(okOp(), s, {}, NOW + 1000).codes.includes('circuit_breaker'));
  assert.equal(sh.check(okOp({ sellExchange: 'bybit' }), s, {}, NOW + 1000).allowed, true, 'outras corretoras não são afetadas');
  assert.equal(sh.check(okOp(), s, {}, NOW + 5 * 60000).allowed, true, 'meio-aberto deixa tentar');
  assert.equal(sh.breakerState(sh.exchangeOk(s, 'okx').breakers.okx, NOW, sh.DEFAULTS), 'fechado');
});

test('Perdas seguidas pausam; um ganho repõe a contagem', () => {
  let s = sh.defaultState(NOW);
  for (let i = 0; i < 3; i++) s = sh.record(s, { pnl: -0.1 }, NOW);
  assert.ok(sh.check(okOp(), s, {}, NOW).codes.includes('loss_streak'));
  assert.equal(sh.check(okOp(), sh.record(s, { pnl: 0.5 }, NOW), {}, NOW).allowed, true);
});

test('Emergência global (kill switch) bloqueia todas as rotas; o estado original nunca é alterado', () => {
  const s0 = sh.defaultState(NOW);
  const s = sh.engageKillSwitch(s0, 'teste', NOW);
  for (const type of sh.ROUTE_TYPES) {
    const r = sh.check({ ...okOp({ type }), fromExchange: 'okx', toExchange: 'bybit' }, s, {}, NOW);
    assert.equal(r.allowed, false); assert.ok(r.codes.includes('kill_switch'));
  }
  assert.equal(s0.killSwitch.active, false, 'funções puras: não mutam o estado recebido');
  assert.equal(sh.check(okOp(), sh.releaseKillSwitch(s), {}, NOW).allowed, true);
});
