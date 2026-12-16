// Testes da fila (armazenamento em memória + corretora simulada)
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createSimQueue, createMemoryQueueStore, clientOrderIdFor } = require('./jet7-queue');

const quiet = { warn() {} };
// corretora simulada para reconciliação
function mockExchange(orders = {}, open = []) {
  return {
    calls: { fetchOrder: 0, fetchOpenOrders: 0, createOrder: 0 },
    async fetchOrder(id) { this.calls.fetchOrder++; if (!orders[id]) { const e = new Error('order not found'); e.name = 'OrderNotFound'; throw e; } return orders[id]; },
    async fetchOpenOrders() { this.calls.fetchOpenOrders++; return open; },
    async createOrder() { this.calls.createOrder++; throw new Error('a reconciliação nunca deve criar ordens'); }
  };
}

test('enqueue: chave duplicada rejeitada em memória e no armazenamento', async () => {
  const store = createMemoryQueueStore();
  const q = createSimQueue({ store, log: quiet }); await q.init();
  const a = await q.enqueue({ idemKey: 'k1', payload: { amount: 10 } });
  assert.ok(a.ok);
  const b = await q.enqueue({ idemKey: 'k1', payload: { amount: 10 } });
  assert.strictEqual(b.ok, false); assert.strictEqual(b.duplicate, true); assert.strictEqual(b.layer, 'memory'); assert.strictEqual(b.op.id, a.op.id);
  // outro processo (sem a chave em memória) a tentar a mesma chave: barrado pelo armazenamento
  const q2 = createSimQueue({ store, log: quiet });
  const c = await q2.enqueue({ idemKey: 'k1' });
  assert.strictEqual(c.duplicate, true); assert.strictEqual(c.layer, 'db');
  // chamadas simultâneas com a mesma chave: só uma passa
  const r = await Promise.all(Array.from({ length: 10 }, () => q.enqueue({ idemKey: 'k2' })));
  assert.strictEqual(r.filter(x => x.ok).length, 1);
  assert.strictEqual((await store.listOps()).length, 2);
  await assert.rejects(() => q.enqueue({}), /idemKey/);
});

test('ciclo pending -> executing -> done e auditoria', async () => {
  const q = createSimQueue({ log: quiet }); await q.init();
  const { op } = await q.enqueue({ idemKey: 'run1', payload: { symbol: 'USDC/USDT' } });
  let ran = 0;
  const r = await q.run(op.id, async (o, ctx) => { ran++; assert.strictEqual(o.state, 'executing'); assert.match(ctx.clientOrderId('buy'), /^j7[0-9a-f]{28}$/); return { netProfit: 0.12 }; });
  assert.ok(r.ok); assert.strictEqual(r.op.state, 'done'); assert.deepStrictEqual(r.op.result, { netProfit: 0.12 });
  // segunda execução da mesma operação é recusada
  const again = await q.run(op.id, async () => { ran++; });
  assert.strictEqual(again.ok, false); assert.strictEqual(again.reason, 'not_pending'); assert.strictEqual(ran, 1);
  const audit = await q.store.listAudit({ opId: op.id });
  assert.deepStrictEqual(audit.map(a => a.to), ['pending', 'executing', 'done']);
});

test('execução concorrente da mesma operação: só uma corre', async () => {
  const q = createSimQueue({ log: quiet }); await q.init();
  const { op } = await q.enqueue({ idemKey: 'conc' });
  let ran = 0;
  const ex = async () => { ran++; await new Promise(r => setTimeout(r, 20)); return 1; };
  const rs = await Promise.all([q.run(op.id, ex), q.run(op.id, ex), q.run(op.id, ex)]);
  assert.strictEqual(ran, 1); assert.strictEqual(rs.filter(x => x.ok).length, 1);
});

test('falha total -> failed; falha parcial -> compensating -> compensada (failed); sem compensador fica marcada', async () => {
  const q = createSimQueue({ log: quiet }); await q.init();
  const a = (await q.enqueue({ idemKey: 'f1' })).op;
  const ra = await q.run(a.id, async () => { throw new Error('saldo insuficiente'); });
  assert.strictEqual(ra.op.state, 'failed'); assert.match(ra.op.error, /saldo/);
  const b = (await q.enqueue({ idemKey: 'f2' })).op;
  const rb = await q.run(b.id, async () => { const e = new Error('2.ª perna falhou'); e.partial = true; throw e; }, { compensate: async () => ({ soldBack: 10 }) });
  assert.strictEqual(rb.op.state, 'failed'); assert.strictEqual(rb.compensated, true); assert.deepStrictEqual(rb.op.result.compensation, { soldBack: 10 });
  const audit = await q.store.listAudit({ opId: b.id });
  assert.deepStrictEqual(audit.map(x => x.to), ['pending', 'executing', 'compensating', 'failed']);
  const c = (await q.enqueue({ idemKey: 'f3' })).op;
  const rc = await q.run(c.id, async () => { const e = new Error('parcial'); e.partial = true; throw e; });
  assert.strictEqual(rc.op.state, 'compensating'); assert.strictEqual(rc.op.needsReconcile, true);
});

test('arranque: executing fica marcada para reconciliação e NUNCA é re-executada; pending continua', async () => {
  const store = createMemoryQueueStore();
  const q1 = createSimQueue({ store, log: quiet }); await q1.init();
  const a = (await q1.enqueue({ idemKey: 'crash1' })).op;
  const b = (await q1.enqueue({ idemKey: 'pend1' })).op;
  await store.transition(a.id, ['pending'], 'executing', { attemptsInc: true });   // simula queda a meio da execução
  // "reinício"
  const q2 = createSimQueue({ store, log: quiet });
  const rec = await q2.init();
  assert.strictEqual(rec.flagged, 1); assert.deepStrictEqual(rec.ids, [a.id]); assert.strictEqual(rec.pendingKept, 1);
  let ran = [];
  const out = await q2.processPending(async op => { ran.push(op.id); return 'ok'; });
  assert.deepStrictEqual(ran, [b.id], 'só a pending é executada');
  assert.strictEqual(out[0].op.state, 'done');
  const ra = await q2.run(a.id, async () => { ran.push('X'); });
  assert.strictEqual(ra.reason, 'not_pending'); assert.ok(!ran.includes('X'));
  assert.strictEqual((await store.getOp(a.id)).needsReconcile, true);
  // 2.º reinício não volta a marcar (idempotente)
  const rec3 = await createSimQueue({ store, log: quiet }).init();
  assert.strictEqual(rec3.flagged, 0);
  // a chave da operação interrompida continua bloqueada
  assert.strictEqual((await q2.enqueue({ idemKey: 'crash1' })).duplicate, true);
});

test('reconcileOrders: preenchida -> done; inexistente -> failed; aberta -> mantém; parcial -> compensating; erro -> retry', async () => {
  const store = createMemoryQueueStore();
  const q = createSimQueue({ store, log: quiet }); await q.init();
  const mkStuck = async (key, refs) => { const op = (await q.enqueue({ idemKey: key, payload: { symbol: 'USDC/USDT', buyExchange: 'okx', sellExchange: 'okx' } })).op; await store.transition(op.id, ['pending'], 'executing', {}); for (const r of refs) await q.recordOrder(op.id, r); return op; };
  const full = await mkStuck('r-full', [{ exchange: 'okx', symbol: 'USDC/USDT', id: 'o1' }, { exchange: 'okx', symbol: 'USDC/USDT', id: 'o2' }]);
  const none = await mkStuck('r-none', [{ exchange: 'okx', symbol: 'USDC/USDT', id: 'zz', clientOrderId: clientOrderIdFor('r-none', 'buy') }]);
  const open = await mkStuck('r-open', [{ exchange: 'okx', symbol: 'USDC/USDT', id: 'o3' }]);
  const part = await mkStuck('r-part', [{ exchange: 'okx', symbol: 'USDC/USDT', id: 'o1' }, { exchange: 'okx', symbol: 'USDC/USDT', id: 'o4' }]);
  const norefs = await mkStuck('r-norefs', []);
  await q.recoverOnStartup();
  const ex = mockExchange({
    o1: { id: 'o1', status: 'closed', amount: 10, filled: 10 },
    o2: { id: 'o2', status: 'closed', amount: 10, filled: 10 },
    o3: { id: 'o3', status: 'open', amount: 10, filled: 0 },
    o4: { id: 'o4', status: 'canceled', amount: 10, filled: 0 }
  }, [{ id: 'other', clientOrderId: 'alheia', status: 'open', amount: 1, filled: 0 }]);
  const rep = await q.reconcileOrders(ex);
  const by = Object.fromEntries(rep.map(r => [r.idemKey, r]));
  assert.strictEqual(by['r-full'].decision, 'done'); assert.strictEqual((await store.getOp(full.id)).state, 'done'); assert.strictEqual((await store.getOp(full.id)).needsReconcile, false);
  assert.strictEqual(by['r-none'].decision, 'failed'); assert.strictEqual((await store.getOp(none.id)).state, 'failed');
  assert.strictEqual(by['r-open'].decision, 'open_orders'); assert.strictEqual((await store.getOp(open.id)).needsReconcile, true); assert.strictEqual((await store.getOp(open.id)).state, 'executing');
  assert.strictEqual(by['r-part'].decision, 'compensating'); assert.strictEqual((await store.getOp(part.id)).state, 'compensating'); assert.strictEqual((await store.getOp(part.id)).needsReconcile, true);
  assert.strictEqual(by['r-norefs'].decision, 'failed'); assert.strictEqual((await store.getOp(norefs.id)).state, 'failed');
  assert.strictEqual(ex.calls.createOrder, 0, 'nunca re-executa');
  assert.ok(ex.calls.fetchOpenOrders >= 2);
  // corretora em erro -> fica para depois
  const err = { async fetchOrder() { throw new Error('ExchangeNotAvailable 503'); }, async fetchOpenOrders() { throw new Error('503'); } };
  const rep2 = await q.reconcileOrders(err);
  assert.ok(rep2.every(r => r.decision === 'retry_later' || r.decision === undefined));
  assert.strictEqual((await store.getOp(open.id)).needsReconcile, true);
  // ordem sem registo mas encontrada aberta pelo clientOrderId determinístico
  const lost = await mkStuck('r-lost', []);
  await q.recoverOnStartup();
  const rep3 = await q.reconcileOrders(mockExchange({ o3: { id: 'o3', status: 'open', amount: 10, filled: 0 } }, [{ id: 'L1', clientOrderId: clientOrderIdFor('r-lost', 'buy'), status: 'open', amount: 5, filled: 0 }]));
  assert.strictEqual(rep3.find(r => r.idemKey === 'r-lost').decision, 'open_orders');
  assert.strictEqual((await store.getOp(lost.id)).state, 'executing');
  // resolver por corretora (função)
  const rep4 = await q.reconcileOrders(id => mockExchange({ o3: { id: 'o3', status: 'closed', amount: 10, filled: 10 } }));
  assert.strictEqual(rep4.find(r => r.idemKey === 'r-open').decision, 'done');
});

test('cancelar pending -> failed; cancelar executing é recusado', async () => {
  const q = createSimQueue({ log: quiet }); await q.init();
  const a = (await q.enqueue({ idemKey: 'c1' })).op;
  assert.strictEqual((await q.cancel(a.id)).state, 'failed');
  const b = (await q.enqueue({ idemKey: 'c2' })).op;
  await q.store.transition(b.id, ['pending'], 'executing', {});
  assert.strictEqual(await q.cancel(b.id), null);
});
