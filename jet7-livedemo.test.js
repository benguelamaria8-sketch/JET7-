'use strict';
// 2.2.0 — correção LIVE-DEMO: depois do reequilíbrio virtual (que cobra taxa, p.ex. 0,01 USDT) o saldo fica 124,99 e não 125.
// Antes, a operação de 125 era cancelada com "saldo virtual insuficiente". Agora a operação é dimensionada a
// min(tamanho pedido, saldo virtual disponível por perna com margem para taxas) e só é cancelada abaixo do mínimo útil.
const test = require('node:test');
const assert = require('node:assert/strict');
const risk = require('./jet7-risk');

const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} ≉ ${b}`);
const books = (asks, bids) => ({ buyBook: { asks, bids: [] }, sellBook: { asks: [], bids } });
const deep = () => books([[1.0000, 10000]], [[1.0010, 10000]]);
const FEE = 0.01;                                   // taxa simulada do reequilíbrio virtual (USDT/USDC)

function seeded(exs = ['okx', 'kucoin', 'gate'], amt = 125) {
  const L = new risk.VirtualLedger();
  for (const ex of exs) { L.seed(ex, 'USDT', amt); L.seed(ex, 'USDC', amt); }
  return L;
}

test('LIVE-DEMO bug: reequilíbrio com taxa 0,01 deixa 124,99 e a operação de 125 não deve ser cancelada', async () => {
  // a corretora de compra ficou sem USDT; o reequilíbrio traz 125 de outra e cobra 0,01 → 124,99
  const L = new risk.VirtualLedger();
  L.seed('okx', 'USDT', 125); L.set('okx', 'USDT', 0);
  L.seed('kucoin', 'USDC', 125);
  L.seed('gate', 'USDT', 125);
  const r = await risk.liveDemoExecute({ symbol: 'USDC/USDT', buyExchange: 'okx', sellExchange: 'kucoin', qty: 125, buyLimit: 1, sellLimit: 1.001,
    feeBuy: 0.001, feeSell: 0.001, ledger: L, rebalanceFee: () => FEE, fetchBooks: async () => deep() });
  assert.equal(r.rebalances.length, 1, 'houve reequilíbrio');
  close(r.rebalances[0].fee, FEE); close(r.rebalances[0].received, 125 - FEE);
  assert.notEqual(r.status, 'aborted', 'não cancela por 0,01 de diferença: ' + (r.reason || ''));
  assert.equal(r.status, 'executed');
  assert.ok(r.amount < 125 && r.amount > 124, 'tamanho reajustado ao saldo virtual disponível: ' + r.amount);
  assert.ok(r.steps.some(s => s.step === 'AJUSTAR TAMANHO'));
  // o custo do reequilíbrio continua cobrado (não escondido) e sai do lucro
  close(r.rebalanceCost, FEE);
  close(r.netProfit, r.tradePnl - FEE, 1e-9);
  assert.ok(L.get('okx', 'USDT') >= 0, 'saldo virtual nunca negativo');
});

test('LIVE-DEMO bug: Autobot em ciclo (125 por operação, 3 corretoras × 125) — nenhuma tentativa cancelada por saldo virtual', async () => {
  const exs = ['okx', 'kucoin', 'gate'];
  const L = seeded(exs);
  const totalBefore = L.totals();
  let aborted = 0, ok = 0, fees = 0, n = 0;
  for (let i = 0; i < 30; i++) {
    // o Autobot repete a melhor rota (okx→kucoin) enquanto tiver lucro; de 5 em 5 muda para outra rota
    const k = Math.floor(i / 5) % 3, buy = exs[k], sell = exs[(k + 1) % 3];
    const r = await risk.liveDemoExecute({ symbol: 'USDC/USDT', buyExchange: buy, sellExchange: sell, qty: 125, buyLimit: 1, sellLimit: 1.001,
      feeBuy: 0.001, feeSell: 0.001, ledger: L, rebalanceFee: () => FEE, fetchBooks: async () => deep() });
    n++;
    fees += r.rebalances.reduce((s, x) => s + x.fee, 0);
    if (r.status === 'aborted' && /saldo virtual/.test(r.reason || '')) aborted++;
    else if (r.status === 'executed') ok++;
  }
  assert.equal(aborted, 0, `${aborted}/${n} tentativas canceladas por saldo virtual insuficiente`);
  assert.equal(ok, n);
  assert.ok(fees > 0, 'reequilíbrios foram cobrados');
  // custos visíveis: o total de USDT+USDC caiu pelas taxas de reequilíbrio e pelas taxas de negociação, subiu pelo spread
  const t = L.totals();
  for (const c of ['USDT', 'USDC']) assert.ok(t[c] >= 0);
  assert.ok(Number.isFinite(t.USDT + t.USDC - totalBefore.USDT - totalBefore.USDC));
});

test('LIVE-DEMO: só cancela quando o saldo disponível fica abaixo do mínimo útil', async () => {
  const L = new risk.VirtualLedger();
  L.seed('okx', 'USDT', 0.5); L.seed('kucoin', 'USDC', 0.5);          // sem dadores e abaixo do mínimo útil (1 unidade de cotação por omissão)
  const r = await risk.liveDemoExecute({ symbol: 'USDC/USDT', buyExchange: 'okx', sellExchange: 'kucoin', qty: 125, buyLimit: 1, sellLimit: 1.001,
    feeBuy: 0.001, feeSell: 0.001, ledger: L, rebalanceFee: () => FEE, fetchBooks: async () => deep() });
  assert.equal(r.status, 'aborted'); assert.match(r.reason, /saldo virtual insuficiente/);
  close(L.get('okx', 'USDT'), 0.5); close(L.get('kucoin', 'USDC'), 0.5);  // nada mexido

  // com mínimo explícito (p.ex. limite da corretora) acima do disponível também cancela
  const L2 = new risk.VirtualLedger(); L2.seed('okx', 'USDT', 20); L2.seed('kucoin', 'USDC', 20);
  const r2 = await risk.liveDemoExecute({ symbol: 'USDC/USDT', buyExchange: 'okx', sellExchange: 'kucoin', qty: 125, buyLimit: 1, sellLimit: 1.001,
    feeBuy: 0.001, feeSell: 0.001, ledger: L2, minQty: 50, fetchBooks: async () => deep() });
  assert.equal(r2.status, 'aborted');

  // e, acima do mínimo, executa com o que há (sem passar o saldo)
  const L3 = new risk.VirtualLedger(); L3.seed('okx', 'USDT', 20); L3.seed('kucoin', 'USDC', 20);
  const r3 = await risk.liveDemoExecute({ symbol: 'USDC/USDT', buyExchange: 'okx', sellExchange: 'kucoin', qty: 125, buyLimit: 1, sellLimit: 1.001,
    feeBuy: 0.001, feeSell: 0.001, ledger: L3, fetchBooks: async () => deep() });
  assert.equal(r3.status, 'executed'); assert.ok(r3.amount <= 20 / (1.001 * 1.002) + 1e-9);
  assert.ok(L3.get('okx', 'USDT') >= 0 && L3.get('kucoin', 'USDC') >= 0);
});
