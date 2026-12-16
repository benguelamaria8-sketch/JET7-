// JET7 2.2 — testes da gestão de capital (dados simulados; sem rede, sem movimentos)
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const cap = require('./jet7-capital');

const real = { binance: { USDT: { free: 600, used: 100 }, USDC: { free: 100, used: 0 } }, okx: { USDT: { free: 150, used: 50 } }, bybit: { USDT: { free: 0, used: 0 }, BTC: { free: 0.001, used: 0 } } };
const virtual = { binance: { USDT: 300 }, okx: { USDT: 300 }, bybit: { USDT: 400 } };
const fees = {
  binance: { USDT: [{ network: 'TRC20', fee: 1, withdraw: true, deposit: true, min: 10 }, { network: 'ERC20', fee: 4, withdraw: true, deposit: true }, { network: 'BEP20', fee: 0.8, withdraw: false, deposit: true }] },
  okx: { USDT: [{ network: 'TRC20', fee: 1.5, withdraw: true, deposit: true }, { network: 'ERC20', fee: 3, withdraw: true, deposit: true }] },
  bybit: { USDT: [{ network: 'TRC20', fee: 1, withdraw: true, deposit: false }, { network: 'ERC20', fee: 2, withdraw: true, deposit: true }] }
};

test('Saldos reais (livre/bloqueado) e virtuais separados, nunca somados; distribuição %', () => {
  const s = cap.summarize({ real, virtual, prices: { BTC: 100000 } });
  assert.equal(s.real.totalUsd, 700 + 100 + 200 + 100); assert.equal(s.real.lockedUsd, 150); assert.equal(s.real.freeUsd, 950);
  assert.equal(s.virtual.totalUsd, 1000); assert.equal(s.virtual.lockedUsd, 0);
  assert.equal(s.real.byExchange.binance.pct, Math.round(800 / 1100 * 10000) / 100);
  assert.equal(s.real.byCoin.BTC.usd, 100);
  const d = cap.distribution(s.real); assert.equal(d[0].exchange, 'binance');
  assert.equal(Math.round(d.reduce((a, x) => a + x.pct, 0)), 100);
  // moeda sem preço não é inventada
  assert.deepEqual(cap.summarize({ real: { okx: { XYZ: 5 } } }).real.unpriced, ['okx:XYZ']);
});

test('Capital subutilizado: acima do alvo ou livre sem oportunidades', () => {
  const s = cap.summarize({ real, prices: { BTC: 100000 } });
  const u = cap.underutilized(s.real, { activity: { binance: 5, okx: 0, bybit: 2 } });
  assert.equal(u[0].exchange, 'binance'); assert.ok(u[0].reasons[0].includes('alvo'));
  assert.ok(u.find(x => x.exchange === 'okx').reasons.some(r => /sem oportunidades/.test(r)));
  assert.equal(u.find(x => x.exchange === 'bybit'), undefined);
});

test('Reequilíbrio: recomendações com rede mais barata (levantamento ativo e depósito no destino), custo estimado, nada executado', () => {
  const p = cap.rebalancePlan({ balances: real, coin: 'USDT', withdrawFees: fees, maxCostPct: 2 });
  // total USDT 900 → alvo 300 cada; binance tem 700 (600 livres), okx 200, bybit 0
  assert.equal(p.total, 900);
  const toBybit = p.recommendations.find(r => r.to === 'bybit'), toOkx = p.recommendations.find(r => r.to === 'okx');
  assert.equal(toBybit.from, 'binance'); assert.equal(toBybit.amount, 300);
  assert.equal(toBybit.network, 'ERC20', 'TRC20 tem depósito desligado na Bybit; BEP20 tem levantamento desligado'); assert.equal(toBybit.fee, 4);
  assert.equal(toOkx.network, 'TRC20'); assert.equal(toOkx.amount, 100); assert.equal(toOkx.received, 99);
  assert.ok(p.recommendations.every(r => r.executed === false && r.action === 'RECOMENDAÇÃO'));
  assert.equal(p.totalCostUsd, 5); assert.equal(p.estimated, true);
  // custo acima do máximo → não viável
  const dear = cap.rebalancePlan({ balances: real, coin: 'USDT', withdrawFees: fees, maxCostPct: 0.5 });
  assert.equal(dear.recommendations.find(r => r.to === 'bybit').feasible, false);
  // sem dados de taxa → sem rede, não viável (não inventa custo)
  const none = cap.rebalancePlan({ balances: real, coin: 'USDT', withdrawFees: {} });
  assert.ok(none.recommendations.every(r => r.feasible === false && r.fee === null));
  // o saldo bloqueado não é movido
  const locked = cap.rebalancePlan({ balances: { a: { USDT: { free: 10, used: 590 } }, b: { USDT: 0 } }, withdrawFees: { a: { USDT: [{ network: 'TRC20', fee: 1 }] } } });
  assert.ok(locked.recommendations.every(r => r.amount <= 10));
});

test('O módulo NUNCA chama levantamentos/transferências: não importa ccxt, não tem essas chamadas e não toca em objetos de corretora', () => {
  const src = fs.readFileSync(path.join(__dirname, 'jet7-capital.js'), 'utf8');
  assert.doesNotMatch(src, /\.\s*(withdraw|transfer|createOrder|sendTransaction)\s*\(/i);
  assert.doesNotMatch(src, /require\(\s*['"](ccxt|axios|node-fetch|https?|net)['"]\s*\)/);
  assert.deepEqual((src.match(/require\(\s*['"][^'"]+['"]\s*\)/g) || []), []);
  assert.ok(Object.keys(cap).every(k => !/withdraw|transfer|execute|send/i.test(k)));
  // armadilha: um objeto de corretora com withdraw/transfer que rebenta se for tocado
  const touched = [];
  const trap = new Proxy({}, { get: (t, k) => { if (/withdraw|transfer/i.test(String(k))) { touched.push(k); throw new Error('chamou ' + String(k)); } return undefined; } });
  const bal = { binance: { USDT: { free: 600, used: 0 } }, okx: { USDT: 0 } };
  Object.defineProperty(bal, 'exchange', { value: trap, enumerable: false });
  cap.summarize({ real: bal, virtual: {}, exchange: trap });
  cap.rebalancePlan({ balances: bal, withdrawFees: fees, exchange: trap, ccxt: trap });
  assert.deepEqual(touched, []);
});
