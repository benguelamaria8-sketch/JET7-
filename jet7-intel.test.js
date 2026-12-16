// JET7 2.2 — testes da inteligência estatística (sem LLM, sem rede)
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const ai = require('./jet7-intel');
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} ≉ ${b}`);

const opp = (o = {}) => ({ id: 'USDC/USDT:binance>okx', kind: 'cex', netPct: 0.35, executable: true, risk: { score: 20 }, confidence: 0.9, buyPrice: 0.999, sellPrice: 1.003, legs: [{ avg: 1, best: 1 }], ...o });

test('Anomalias: z-score e MAD (robusto a um valor extremo)', () => {
  const xs = [0.10, 0.11, 0.09, 0.10, 0.12, 0.10, 0.11, 2.5];
  const m = ai.detectAnomalies(xs); assert.equal(m.length, 1); assert.equal(m[0].index, 7); assert.equal(m[0].method, 'mad');
  close(ai.madScores([1, 2, 3])[2], 0.6745 * 1 / 1);
  const z = ai.zScores([1, 2, 3]); close(z[0], -1); close(z[2], 1);
  assert.equal(ai.detectAnomalies(xs, { method: 'z', threshold: 2 }).length, 1);
  assert.equal(ai.detectAnomalies([1, 1, 1, 1]).length, 0);
});

test('Volatilidade e qualidade do sinal', () => {
  const calm = ai.volatility([1, 1.0001, 0.9999, 1, 1.0001]);
  const wild = ai.volatility([1, 1.02, 0.97, 1.03, 0.98]);
  assert.equal(calm.level, 'baixa'); assert.equal(wild.level, 'alta'); assert.ok(wild.returnsStdPct > calm.returnsStdPct);
  assert.equal(ai.volatility([1, 2]).level, 'sem dados');
  const good = ai.signalQuality(Array.from({ length: 40 }, (_, i) => 0.2 + (i % 3) * 0.01));
  const bad = ai.signalQuality([0.2, -0.3, 0.1, -0.2, 0.05, -0.1]);
  assert.equal(good.level, 'alta'); assert.equal(good.persistencePct, 100); assert.ok(bad.score < good.score); assert.equal(bad.level, 'baixa');
});

test('Classificação: forte, moderada, fraca, descartar e suspeita (anomalia face ao histórico da rota)', () => {
  const hist = [0.30, 0.32, 0.31, 0.29, 0.33, 0.30];
  assert.equal(ai.classify(opp(), { history: hist }).class, 'forte');
  assert.equal(ai.classify(opp({ netPct: 0.15, risk: { score: 45 }, confidence: 0.6 })).class, 'moderada');
  assert.equal(ai.classify(opp({ netPct: 0.15, risk: { score: 80 } })).class, 'fraca');
  assert.equal(ai.classify(opp({ netPct: -0.1, executable: false })).class, 'descartar');
  assert.equal(ai.classify(opp({ netPct: 4.0 }), { history: hist }).class, 'suspeita');
});

test('Padrões por hora (com fuso) e por corretora; relatório em texto gerado por regras', () => {
  const recs = [
    { at: '2026-12-15T09:10:00Z', netPct: 0.2, success: true, buyExchange: 'binance', sellExchange: 'okx' },
    { at: '2026-12-15T09:40:00Z', netPct: 0.1, success: false, buyExchange: 'okx', sellExchange: 'bybit' },
    { at: '2026-12-15T14:00:00Z', netPct: -0.1, success: false, exchange: 'okx' }
  ];
  const p = ai.patterns(recs, { tzOffsetMin: 60 });
  assert.deepEqual(p.byHour.map(h => h.hour), [10, 15]); assert.equal(p.bestHour, 10); assert.equal(p.worstHour, 15);
  const h10 = p.byHour[0]; close(h10.avgNetPct, 0.15); assert.equal(h10.successRatePct, 50);
  assert.equal(p.byExchange[0].exchange, 'okx'); assert.equal(p.byExchange[0].count, 3);
  const rep = ai.report({ opportunities: [opp(), opp({ id: 'x', netPct: -0.2, executable: false })], records: recs, stables: [{ coin: 'USDe', riskLevel: 'alto' }], perf: { netPnl: -1, maxDrawdown: 2, winRatePct: 40 }, tzOffsetMin: 60 });
  assert.match(rep.text, /Oportunidades analisadas: 2 \(fortes 1/); assert.match(rep.text, /Melhor hora média: 10h/);
  assert.match(rep.text, /USDe/); assert.match(rep.text, /SIMULADO/); assert.match(rep.text, /não executa nem autoriza/);
  assert.equal(rep.generatedBy, 'regras');
});

test('Não executa, não autoriza e não produz cotações', () => {
  const src = fs.readFileSync(path.join(__dirname, 'jet7-intel.js'), 'utf8');
  assert.deepEqual(src.match(/require\(/g) || [], [], 'não importa nada (nem ccxt, nem risk/shield/servidor)');
  assert.doesNotMatch(src, /allowed\s*:\s*true|createOrder|withdraw\(|fetch\(|https?:\/\//);
  assert.ok(Object.keys(ai).every(k => !/exec|order|authori|allow|approve|trade|quote|price/i.test(k)));
  const outs = [ai.classify(opp(), { history: [0.3, 0.31, 0.29, 0.3, 0.32] }), ai.report({ opportunities: [opp()], records: [{ at: 0, netPct: 0.1, exchange: 'okx' }] }), ai.patterns([{ at: 0, netPct: 0.1, exchange: 'okx', price: 1.0 }]), ai.signalQuality([0.1, 0.2, 0.3])];
  const PRICE = /^(price|buyPrice|sellPrice|bid|ask|bids|asks|quote|mid|avg|best|worst|levels)$/i;
  const keys = []; const walk = x => { if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) { keys.push(k); walk(v); } };
  outs.forEach(walk);
  assert.ok(!keys.some(k => PRICE.test(k)), 'nenhuma saída tem campos de preço: ' + keys.filter(k => PRICE.test(k)));
  assert.ok(!JSON.stringify(outs).includes('0.999') && !JSON.stringify(outs).includes('1.003'), 'os preços de entrada não são reproduzidos');
  for (const o of [outs[0], outs[1]]) { assert.equal(o.advisory, true); assert.equal(o.authorizes, false); }
});
