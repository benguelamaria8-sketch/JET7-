'use strict';
const test = require('node:test'), assert = require('node:assert');
const { calcFiatTransfer, pickNetwork, compareMethods } = require('./jet7-fiatxfer');

test('fiat transfer: lucro igual ao exemplo do vídeo (compra 5,25 → venda 5,30, taxa 0,01)', () => {
  const r = calcFiatTransfer({ buyBook: { asks: [[5.25, 1000]] }, sellBook: { bids: [[5.30, 1000]] }, usdt: 190.5, feeBuy: 0, feeSell: 0, withdrawFee: 0.01, bankFeePct: 0 });
  assert.ok(r); assert.equal(r.received.toFixed(2), '190.49');
  assert.ok(Math.abs(r.netFiat - (190.49 * 5.30 - 190.5 * 5.25)) < 1e-6);
  assert.equal(r.label, 'SIMULADO');
});
test('fiat transfer: taxas, saque e PIX reduzem o líquido', () => {
  const base = { buyBook: { asks: [[5.25, 1000]] }, sellBook: { bids: [[5.27, 1000]] }, usdt: 125 };
  const a = calcFiatTransfer({ ...base, feeBuy: 0, feeSell: 0, withdrawFee: 0, bankFeePct: 0 });
  const b = calcFiatTransfer({ ...base, feeBuy: 0.001, feeSell: 0.001, withdrawFee: 0.5, bankFeePct: 0.1 });
  assert.ok(b.netFiat < a.netFiat); assert.ok(b.feesFiat > 0);
});
test('fiat transfer: livro sem liquidez ou saque maior que o valor → null', () => {
  assert.equal(calcFiatTransfer({ buyBook: { asks: [[5.25, 10]] }, sellBook: { bids: [[5.3, 1000]] }, usdt: 125 }), null);
  assert.equal(calcFiatTransfer({ buyBook: { asks: [[5.25, 1000]] }, sellBook: { bids: [[5.3, 1000]] }, usdt: 1, withdrawFee: 2 }), null);
});
test('fiat transfer: prefere BEP20, senão a mais barata', () => {
  assert.equal(pickNetwork([{ network: 'TRC20', fee: 0.5 }, { network: 'BEP20', fee: 0.8 }]).network, 'BEP20');
  assert.equal(pickNetwork([{ network: 'TRC20', fee: 0.5 }, { network: 'ERC20', fee: 3 }]).network, 'TRC20');
  assert.equal(pickNetwork([]), null);
});
test('fiat transfer: comparação entre métodos', () => {
  const rows = [{ at: '2026-12-20T10:00:00Z', type: 'fiat_sim', status: 'dry_run', netProfit: 0.2, netPct: 0.16 },
    { at: '2026-12-20T10:05:00Z', type: 'fiat_transfer_sim', status: 'dry_run', netProfit: -0.1, netPct: -0.08, predictedNetPct: 0.12 }];
  const c = compareMethods(rows);
  assert.equal(c.simultaneous.sims, 1); assert.equal(c.transfer.sims, 1); assert.equal(c.transfer.avgDriftPct, -0.2);
});
