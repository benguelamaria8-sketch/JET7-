// JET7 2.2 — testes do monitor de stablecoins (dados simulados)
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const st = require('./jet7-stable');
const guard = require('./jet7-guard');
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} ≉ ${b}`);

const healthy = { exchanges: { binance: { bid: 0.9999, ask: 1.0001, depthQuote: 2e6, volume24h: 5e8, deposit: true, withdraw: true }, okx: { bid: 0.9998, ask: 1.0000, depthQuote: 1e6, volume24h: 2e8, deposit: true, withdraw: true } }, history: [1.0000, 0.9999, 1.0001, 1.0000, 0.9999] };
const shaky = { exchanges: { bybit: { bid: 0.9900, ask: 0.9930, depthQuote: 8000, volume24h: 5e5, deposit: false, withdraw: true } }, history: [1.0, 0.995, 0.990, 0.985, 0.992] };

test('Lista: USDT, USDC, FDUSD, DAI, PYUSD, USDe', () => {
  assert.deepEqual(st.STABLES, ['USDT', 'USDC', 'FDUSD', 'DAI', 'PYUSD', 'USDe']);
});

test('Métricas: desvio de paridade, spread, profundidade, volume 24h, desvio-padrão histórico; reutiliza scoreStable', () => {
  const a = st.analyzeStable('USDC', healthy);
  const base = guard.scoreStable('USDC', healthy);
  assert.equal(a.qualityScore, base.score); assert.equal(a.depthQuote, 3e6);
  close(a.mid, Math.round(base.mid * 1e4) / 1e4);
  close(a.spreadPct, Math.round(((0.0002 / 1.0) + (0.0002 / 0.9999)) / 2 * 100 * 1e4) / 1e4);
  assert.equal(a.volume24h, 7e8); assert.equal(a.samples, 5);
  close(a.stdDevPct, Math.round(st.stdDev(healthy.history) * 100 * 1e4) / 1e4);
  assert.equal(a.riskLevel, 'baixo'); assert.equal(a.depeg, false);
});

test('Risco: depeg, livro fino, volume baixo, instabilidade e depósito suspenso aumentam a pontuação', () => {
  const b = st.analyzeStable('PYUSD', shaky);
  assert.equal(b.depeg, true); assert.equal(b.riskLevel, 'alto');
  assert.ok(b.riskScore > st.analyzeStable('USDC', healthy).riskScore + 40);
  assert.deepEqual(b.deposit.disabled, ['bybit']); assert.deepEqual(b.withdraw.enabled, ['bybit']);
  assert.ok(b.reasons.some(r => /depósitos suspensos/.test(r)) && b.reasons.some(r => /instável/.test(r)) && b.reasons.some(r => /menos de 2/.test(r)));
  assert.equal(b.riskParts.deviation, 34);   // mid 0,9915 → desvio 0,85% × 40
});

test('Estado de depósito/levantamento só quando fornecido; todas as moedas listadas e ordenadas por risco', () => {
  const noFlags = st.analyzeStable('DAI', { exchanges: { okx: { bid: 0.9997, ask: 1.0003, depthQuote: 5e5 } } });
  assert.equal(noFlags.deposit.known, 0); assert.equal(noFlags.riskParts.suspensions, 0);
  const all = st.analyzeAll({ USDC: healthy, usde: shaky, DAI: { exchanges: { okx: { bid: 0.9997, ask: 1.0003, depthQuote: 5e5 } } } });
  assert.equal(all.length, 6);
  assert.equal(all[0].coin, 'USDC'); assert.equal(all.find(x => x.coin === 'USDe').riskLevel, 'alto');
  const missing = all.filter(x => x.riskScore == null).map(x => x.coin).sort();
  assert.deepEqual(missing, ['FDUSD', 'PYUSD', 'USDT']); assert.ok(all.slice(-3).every(x => x.riskScore == null));
});
