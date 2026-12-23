// JET7 2.5.0 — testes unitários: 10 etapas, falha/timeout/parcial, idempotência, adaptadores (simulação e real com ccxt falso),
// emergência, recuperação após reinício, critérios do automático, aprovações do semiautomático e persistência local.
// Nenhuma rede, nenhuma ordem real: o "ccxt" do adaptador real é um objeto falso em memória.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const X = require('./jet7-exec25');
const AD = require('./jet7-exec25-adapters');
const AB = require('./jet7-autobot25');
const core = require('./jet7-core');
const risk = require('./jet7-risk');
const { createLocalStore } = require('./jet7-local-store');

const FAST = { stepMs: 300, confirmMs: 250, pollMs: 20 };
const route = { symbol: 'USDC/USDT', buyExchange: 'binance', sellExchange: 'bybit', amount: 50 };
// adaptador simples e configurável (simulação)
function mockAdapter(o = {}) {
  const calls = { sendBuy: [], sendSell: [], cancel: [], confirm: [] };
  const a = {
    simulated: o.simulated !== false,
    async checkBalance(q) { return o.balance || { ok: true, qty: q, detail: 'saldo ok' }; },
    async sendBuy(q) { calls.sendBuy.push(q); if (o.sendBuy) return o.sendBuy(q); return { order: { id: 'b1' }, detail: 'compra enviada' }; },
    async confirm(side, order) { calls.confirm.push(side); if (o.confirm) return o.confirm(side, order); return { status: 'closed', filled: side === 'buy' ? (o.buyFill ?? 50) : (o.sellFill ?? calls.sendSell[calls.sendSell.length - 1]), average: 1, confirmedBy: o.confirmedBy || 'simulacao' }; },
    async cancel(side, order) { calls.cancel.push(side); if (o.cancel) return o.cancel(side, order); return { status: 'canceled', filled: o.cancelFill ?? 0, confirmedBy: o.confirmedBy || 'simulacao' }; },
    async transferNeeded() { return o.transfer || null; },
    async doTransfer() { return { ok: true, detail: 'movido' }; },
    async destination(f) { return { available: o.available ?? 1e9, detail: 'disponível' }; },
    async sendSell(q) { calls.sendSell.push(q); if (o.sendSell) return o.sendSell(q); return { order: { id: 's1' }, detail: 'venda enviada' }; },
    async result(f) { return { netProfit: 0.25, detail: 'líquido 0.25' }; },
    async reconcile() { return { detail: 'saldos coerentes' }; },
    calls
  };
  return a;
}
const mgr = (extra = {}) => X.createOpManager({ timeouts: FAST, log: { warn() {} }, ...extra });

test('2.5.0: as 10 etapas por ordem, com estado, hora e detalhe; SIMULADO em cada etapa', async () => {
  const m = mgr(), c = await m.create({ key: 'k1', route, simulated: true });
  assert.equal(c.op.steps.length, 10); assert.equal(c.op.steps[0].state, 'em_curso');
  assert.deepEqual(X.STEPS.map(s => s.label), ['Iniciada', 'Verificação de saldo', 'Ordem de compra enviada', 'Compra confirmada', 'Transferência/movimentação necessária', 'Ativo disponível no destino', 'Ordem de venda enviada', 'Venda confirmada', 'Resultado calculado', 'Concluída']);
  const seen = []; m.subscribe(c.op.id, o => seen.push(o.steps.map(s => s.state).join(',')));
  const op = await m.run(c.op.id, mockAdapter(), { qty: 50 });
  assert.equal(op.state, 'concluida');
  for (const s of op.steps) {
    assert.ok(['ok', 'na'].includes(s.state), s.label + ' ' + s.state);
    assert.ok(s.at && !isNaN(Date.parse(s.at)), 'hora em ' + s.label);
    assert.match(s.detail, /^SIMULADO · /, 'marca SIMULADO em ' + s.label); assert.equal(s.simulated, true);
  }
  assert.equal(op.steps[4].state, 'na'); assert.match(op.steps[4].detail, /não aplicável/);
  assert.ok(seen.length >= 10, 'progresso emitido etapa a etapa'); assert.ok(seen.some(x => x.includes('em_curso')));
  const pub = await m.get(c.op.id); assert.equal(pub.progress.done, 10); assert.equal(pub.terminal, true); assert.equal(pub.steps[4].stateLabel, 'n.a.');
});

test('2.5.0: saldo insuficiente → cancelada sem ordens; etapas seguintes n.a. (nunca fingidas)', async () => {
  const m = mgr(), c = await m.create({ key: 'k2', route }), ad = mockAdapter({ balance: { ok: false, detail: 'saldo virtual insuficiente' } });
  const op = await m.run(c.op.id, ad, { qty: 50 });
  assert.equal(op.state, 'cancelada'); assert.equal(op.steps[1].state, 'falhou'); assert.equal(ad.calls.sendBuy.length, 0);
  for (let i = 2; i < 9; i++) assert.equal(op.steps[i].state, 'na');
  assert.equal(op.steps[9].state, 'falhou');
});

test('2.5.0: timeout na confirmação da compra → cancelamento seguro; preenchido 0 → cancelada sem perda', async () => {
  const m = mgr(), c = await m.create({ key: 'k3', route });
  const ad = mockAdapter({ confirm: () => ({ status: 'open', filled: 0, confirmedBy: 'simulacao' }), cancelFill: 0 });
  const op = await m.run(c.op.id, ad, { qty: 50 });
  assert.equal(op.state, 'cancelada'); assert.deepEqual(ad.calls.cancel, ['buy']); assert.equal(ad.calls.sendSell.length, 0);
  assert.equal(op.steps[3].state, 'falhou'); assert.match(op.steps[3].detail, /tempo de confirmação esgotado/);
});

test('2.5.0: timeout ao enviar a compra (etapa pendurada) → falhou com timeout, cancelamento pelo id de cliente', async () => {
  const m = mgr(), c = await m.create({ key: 'k3b', route });
  const ad = mockAdapter({ sendBuy: () => new Promise(() => {}) });
  ad.clientOrderId = () => 'j7abc';
  const op = await m.run(c.op.id, ad, { qty: 50 });
  assert.equal(op.state, 'falhou'); assert.equal(op.steps[2].state, 'falhou'); assert.match(op.steps[2].detail, /excedeu/); assert.deepEqual(ad.calls.cancel, ['buy']);
});

test('2.5.0: compra parcial → regista a quantidade e NUNCA vende mais do que comprou', async () => {
  const m = mgr(), c = await m.create({ key: 'k4', route });
  const ad = mockAdapter({ buyFill: 30 });
  const op = await m.run(c.op.id, ad, { qty: 50 });
  assert.deepEqual(ad.calls.sendSell, [30], 'venda = comprado (30), não 50');
  assert.equal(op.state, 'parcial'); assert.match(op.steps[3].detail, /PARCIAL: preenchido 30 de 50/); assert.equal(op.result.filledBuy, 30);
  // compra cancelada após timeout com 12 preenchidos → vende 12
  const c2 = await m.create({ key: 'k4b', route }), ad2 = mockAdapter({ confirm: (s) => (s === 'buy' ? { status: 'open', filled: 5, confirmedBy: 'simulacao' } : { status: 'closed', filled: 12, confirmedBy: 'simulacao' }), cancelFill: 12 });
  const op2 = await m.run(c2.op.id, ad2, { qty: 50 });
  assert.deepEqual(ad2.calls.sendSell, [12]); assert.equal(op2.result.filledBuy, 12);
  // destino com menos do que o comprado → vende só o disponível
  const c3 = await m.create({ key: 'k4c', route }), ad3 = mockAdapter({ available: 20 });
  await m.run(c3.op.id, ad3, { qty: 50 }); assert.deepEqual(ad3.calls.sendSell, [20]);
});

test('2.5.0: venda parcial → parcial, resto mantido; resultado só do emparelhado', async () => {
  const m = mgr(), c = await m.create({ key: 'k5', route });
  const op = await m.run(c.op.id, mockAdapter({ sellFill: 20 }), { qty: 50 });
  assert.equal(op.state, 'parcial'); assert.equal(op.result.filledSell, 20); assert.equal(op.result.held, 30); assert.match(op.steps[7].detail, /PARCIAL: vendido 20/);
});

test('2.5.0: idempotência — mesma chave (memória, armazenamento e fila existente) não cria 2.ª operação', async () => {
  const m = mgr();
  const a = await m.create({ key: 'dup', route }); const b = await m.create({ key: 'dup', route });
  assert.ok(a.op.id); assert.equal(b.duplicate, true); assert.equal(b.op.id, a.op.id);
  const m2 = mgr({ externalKeyExists: async k => k === 'na-fila' });
  const c = await m2.create({ key: 'na-fila', route }); assert.equal(c.duplicate, true);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j25-')), st = createLocalStore({ dir });
  const m3 = X.createOpManager({ store: st, timeouts: FAST }), d1 = await m3.create({ key: 'persist', route });
  const m4 = X.createOpManager({ store: createLocalStore({ dir }), timeouts: FAST });   // "outro processo" com o mesmo ficheiro
  const d2 = await m4.create({ key: 'persist', route }); assert.equal(d2.duplicate, true); assert.equal(d2.op.id, d1.op.id);
  assert.equal(X.derivedKey(route, 10000), X.derivedKey(route, 19999)); assert.notEqual(X.derivedKey(route, 10000), X.derivedKey(route, 20001));
});

test('2.5.0: emergência — antes da compra cancela sem ordens; depois da compra termina com segurança', async () => {
  let emg = true;
  const m = mgr({ emergency: () => emg }), c = await m.create({ key: 'e1', route }), ad = mockAdapter();
  const op = await m.run(c.op.id, ad, { qty: 50 });
  assert.equal(op.state, 'cancelada'); assert.equal(ad.calls.sendBuy.length, 0); assert.match(op.steps[2].detail, /emergência/);
  emg = false;
  const c2 = await m.create({ key: 'e2', route });
  const ad2 = mockAdapter({ sendBuy: async () => { emg = true; return { order: { id: 'b' }, detail: 'compra' }; } });
  const op2 = await m.run(c2.op.id, ad2, { qty: 50 });
  assert.deepEqual(ad2.calls.sendSell, [50], 'a posição aberta é fechada'); assert.match(op2.steps[6].detail, /terminar com segurança|fechar a posição/);
  // cancelamento pedido pelo utilizador antes da compra
  emg = false; const c3 = await m.create({ key: 'e3', route }); m.requestCancel(c3.op.id);
  const op3 = await m.run(c3.op.id, mockAdapter(), { qty: 50 }); assert.equal(op3.state, 'cancelada');
});

test('2.5.0: recuperação após reinício — simulação interrompida sem reexecutar; real marcada para reconciliar', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j25r-')), st = createLocalStore({ dir });
  const m = X.createOpManager({ store: st, timeouts: FAST });
  const a = await m.create({ key: 'r1', route, simulated: true }); const b = await m.create({ key: 'r2', route, simulated: false });
  await m.flush();
  const m2 = X.createOpManager({ store: createLocalStore({ dir }), timeouts: FAST });   // novo processo
  const r = await m2.recover(); assert.equal(r.simInterrupted, 1); assert.equal(r.realFlagged, 1);
  const oa = await m2.get(a.op.id), ob = await m2.get(b.op.id);
  assert.equal(oa.state, 'interrompida'); assert.match(oa.steps[9].detail, /não reexecutada/);
  assert.equal(ob.state, 'interrompida'); assert.equal(ob.needsReconcile, true);
  assert.equal((await m2.recover()).simInterrupted, 0, 'idempotente');
});

test('2.5.0: adaptador de simulação — livro real (falso aqui), fills parciais, capital virtual e reconciliação coerente', async () => {
  const L = new risk.VirtualLedger(); L.seed('binance', 'USDT', 125); L.seed('binance', 'USDC', 125); L.seed('bybit', 'USDT', 125); L.seed('bybit', 'USDC', 125);
  const books = { binance: { asks: [[0.995, 30], [0.996, 1000]], bids: [[0.994, 1000]] }, bybit: { asks: [[1.006, 1000]], bids: [[1.005, 1000]] } };
  const ad = AD.createSimAdapter({ symbol: 'USDC/USDT', buyExchange: 'binance', sellExchange: 'bybit', buyLimit: 0.995, sellLimit: 1.005, feeBuy: 0.001, feeSell: 0.001, ledger: L,
    fetchBook: async ex => books[ex], simulateIoc: core.simulateIoc, rebalanceFee: () => 0.01 });
  const m = mgr(), c = await m.create({ key: 's1', route });
  const op = await m.run(c.op.id, ad, { qty: 50 });
  assert.equal(op.result.filledBuy, 30, 'só 30 no preço limite'); assert.equal(op.result.filledSell, 30); assert.equal(op.state, 'parcial');
  assert.ok(Math.abs(L.get('binance', 'USDC') - 155) < 1e-9); assert.ok(Math.abs(L.get('bybit', 'USDC') - 95) < 1e-9);
  assert.ok(op.result.netProfit > 0); assert.match(op.steps[9].detail, /saldos coerentes/);
  // sem inventário do ativo no destino → reequilíbrio virtual (etapa 5 ok, SIMULADO)
  const L2 = new risk.VirtualLedger(); L2.seed('binance', 'USDT', 125); L2.seed('bybit', 'USDC', 10); L2.seed('okx', 'USDC', 200);
  const ad2 = AD.createSimAdapter({ symbol: 'USDC/USDT', buyExchange: 'binance', sellExchange: 'bybit', buyLimit: 0.996, sellLimit: 1.005, feeBuy: 0.001, feeSell: 0.001, ledger: L2,
    fetchBook: async ex => books[ex], simulateIoc: core.simulateIoc, rebalanceFee: () => 0.01 });
  const c2 = await m.create({ key: 's2', route }); const op2 = await m.run(c2.op.id, ad2, { qty: 50 });
  assert.equal(op2.steps[4].state, 'ok'); assert.match(op2.steps[4].detail, /SIMULADO · reequilíbrio virtual/); assert.equal(op2.result.filledSell, 50);
  // capital virtual insuficiente → cancelada na etapa 2
  const L3 = new risk.VirtualLedger(); L3.seed('binance', 'USDT', 0.5);
  const ad3 = AD.createSimAdapter({ symbol: 'USDC/USDT', buyExchange: 'binance', sellExchange: 'bybit', buyLimit: 0.995, sellLimit: 1.005, feeBuy: 0.001, feeSell: 0.001, ledger: L3, fetchBook: async ex => books[ex], simulateIoc: core.simulateIoc });
  const c3 = await m.create({ key: 's3', route }); const op3 = await m.run(c3.op.id, ad3, { qty: 50 });
  assert.equal(op3.state, 'cancelada'); assert.match(op3.steps[1].detail, /insuficiente/);
});

test('2.5.0: adaptador real — só existe com LIVE desbloqueado; ok só com fetchOrder; Gate sem id de cliente', async () => {
  assert.throws(() => AD.createRealAdapter({ realAllowed: () => false }), /LIVE bloqueado/);
  assert.throws(() => AD.createRealAdapter({}), /LIVE bloqueado/);
  let allowed = true; const orders = {}; let seq = 0, fetchCalls = 0;
  const fake = (bal) => ({
    amountToPrecision: (s, v) => String(v), priceToPrecision: (s, v) => String(v),
    async fetchBalance() { return { free: bal }; },
    async createOrder(sym, type, side, amt, px, params) { const id = 'o' + (++seq); orders[id] = { id, status: 'closed', filled: side === 'buy' ? amt * 0.6 : amt, average: px, params }; return { id, status: 'open' }; },
    async fetchOrder(id) { fetchCalls++; return orders[id]; }, async cancelOrder() { return {}; }, async fetchOpenOrders() { return []; }
  });
  const bx = fake({ USDT: 1000, USDC: 0 }), sx = fake({ USDT: 0, USDC: 1000 });
  const ad = AD.createRealAdapter({ realAllowed: () => allowed, bx, sx, symbol: 'USDC/USDT', buyExchange: 'binance', sellExchange: 'gate', buyLimit: 0.999, sellLimit: 1.002, feeBuy: 0.001, feeSell: 0.001, clientOrderId: leg => 'j7' + leg });
  const m = mgr(), c = await m.create({ key: 'real1', route, simulated: false });
  const op = await m.run(c.op.id, ad, { qty: 100 });
  assert.equal(op.simulated, false); assert.ok(!/SIMULADO/.test(op.steps[3].detail));
  assert.equal(op.steps[3].state, 'ok'); assert.match(op.steps[3].detail, /confirmado por fetchOrder/); assert.ok(fetchCalls >= 2);
  assert.equal(op.result.filledBuy, 60); assert.equal(orders.o2.params.timeInForce, 'IOC');
  assert.equal(orders.o1.params.clientOrderId, 'j7buy'); assert.equal(orders.o2.params.clientOrderId, undefined, 'Gate não recebe clientOrderId');
  assert.equal(Number(Object.values(orders)[1].filled), 60, 'venda = comprado (60)');
  // sem confirmação por fetchOrder → a etapa NÃO fica ok
  const m2 = mgr(), c2 = await m2.create({ key: 'real2', route, simulated: false });
  const op2 = await m2.run(c2.op.id, mockAdapter({ simulated: false, confirmedBy: 'nada' }), { qty: 50 });
  assert.equal(op2.steps[3].state, 'falhou'); assert.match(op2.steps[3].detail, /fetchOrder/);
  // LIVE volta a ficar bloqueado a meio → a ordem seguinte é recusada antes de chegar à corretora
  allowed = false; await assert.rejects(ad.sendSell(1), /LIVE bloqueado/);
});

// ---------------- Autobot 3 modos ----------------
const good = { id: 'USDC/USDT:binance>bybit', symbol: 'USDC/USDT', buyExchange: 'binance', sellExchange: 'bybit', invest: 50, netProfit: 0.3, netPct: 0.6, grossPct: 0.9, slippagePct: 0.01, depthQuote: 5000, quoteAgeMs: 800, buyPrice: 0.995, sellPrice: 1.005 };
const ctx = (over = {}) => ({ cfg: { minProfitUsdt: 0 }, minNetPctServer: 0.1, maxSlippageServer: 0.1, minDepthServer: 250, maxAgeServer: 5000, balanceOk: () => ({ ok: true, detail: 'ok' }), health: () => 'ok', openOps: 0, riskMaxConcurrent: 1, usedTodayUsdt: 0, pnlToday: 0, riskDailyLoss: 10, emergency: false, ...over });

test('2.5.0: critérios do automático — passa só com todos; recusa líquido negativo, dados velhos, saldo insuficiente, etc.', () => {
  assert.equal(AB.evaluate(good, ctx()).pass, true);
  const neg = AB.evaluate({ ...good, netProfit: -0.01, netPct: -0.02 }, ctx()); assert.equal(neg.pass, false); assert.ok(neg.failed.includes('net_positive') && neg.failed.includes('net_min'));
  const old = AB.evaluate({ ...good, quoteAgeMs: 9000 }, ctx()); assert.deepEqual(old.failed, ['fresh']);
  assert.deepEqual(AB.evaluate({ ...good, quoteAgeMs: null }, ctx()).failed, ['fresh']);
  const bal = AB.evaluate(good, ctx({ balanceOk: () => ({ ok: false, detail: 'USDT na binance: 3' }) })); assert.deepEqual(bal.failed, ['balance']);
  assert.deepEqual(AB.evaluate(good, ctx({ health: id => (id === 'bybit' ? 'degradada' : 'ok') })).failed, ['exchange_ok']);
  assert.deepEqual(AB.evaluate({ ...good, slippagePct: 0.5 }, ctx()).failed, ['slippage']);
  assert.deepEqual(AB.evaluate({ ...good, depthQuote: 100 }, ctx()).failed, ['liquidity']);
  assert.deepEqual(AB.evaluate(good, ctx({ openOps: 1 })).failed, ['concurrency']);
  assert.deepEqual(AB.evaluate(good, ctx({ cfg: { maxDailyUsdt: 100 }, usedTodayUsdt: 80 })).failed, ['daily_capital']);
  assert.deepEqual(AB.evaluate(good, ctx({ pnlToday: -10 })).failed, ['loss_limit']);
  assert.deepEqual(AB.evaluate(good, ctx({ emergency: true })).failed, ['emergency']);
  assert.deepEqual(AB.evaluate({ ...good, grossPct: 0.05 }, ctx({ cfg: { minSpreadPct: 0.2 } })).failed, ['spread_min']);
  assert.deepEqual(AB.evaluate(good, ctx({ cfg: { stables: ['USDT', 'FDUSD'] } })).failed, ['stables']);
  assert.deepEqual(AB.evaluate(good, ctx({ cfg: { exchanges: ['okx', 'bybit'] } })).failed, ['exchanges']);
  // a configuração do Autobot só pode apertar (nunca alargar) os limites do servidor/utilizador
  assert.equal(AB.evaluate({ ...good, slippagePct: 0.2 }, ctx({ cfg: { maxSlippagePct: 1 } })).pass, false);
  assert.equal(AB.evaluate(good, ctx({ cfg: { lossLimitUsdt: 50 }, pnlToday: -10 })).pass, false);
  assert.equal(AB.evaluate(good, ctx({ cfg: { maxConcurrent: 5 }, openOps: 1 })).pass, false);
});

test('2.5.0: modo inicial — nada configurado → monitorização; 2.4 ligada (LIVE-DEMO) → automático; sanitize não alarga limites', () => {
  assert.equal(AB.resolveInitialMode({ enabled: true }, { hadSavedConfig: false }).mode, 'monitorizacao');
  const mig = AB.resolveInitialMode({ enabled: true }, { hadSavedConfig: true }); assert.equal(mig.mode, 'automatico'); assert.match(mig.migrated, /LIVE-DEMO/);
  assert.equal(AB.resolveInitialMode({ enabled: false }, { hadSavedConfig: true }).mode, 'monitorizacao');
  assert.equal(AB.resolveInitialMode({ enabled: true, mode25: 'semi' }, { hadSavedConfig: true }).mode, 'semiautomatico');
  const s = AB.sanitize25({ mode25: 'AUTO', lossLimitUsdt: 999, maxConcurrent: 9, approvalTtlSec: 5, stables: ['usdc', 'bad!'] }, {}, { riskDailyLoss: 10, riskMaxConcurrent: 1 });
  assert.equal(s.mode25, 'automatico'); assert.equal(s.lossLimitUsdt, 10); assert.equal(s.maxConcurrent, 1); assert.equal(s.approvalTtlSec, 15); assert.deepEqual(s.stables, ['USDC']);
  assert.equal(AB.normMode('monitorização'), 'monitorizacao'); assert.equal(AB.normMode('xyz'), null);
});

test('2.5.0: semiautomático — pedido, um por rota, aprovar, rejeitar, expirar por idade e por preço, cancelar na emergência', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j25a-')), st = createLocalStore({ dir });
  const b = AB.createAutobot25({ store: st });
  const p1 = b.propose(good, { ttlSec: 60 }); assert.equal(p1.created, true);
  const p2 = b.propose(good, { ttlSec: 60 }); assert.equal(p2.created, false, 'um pendente por rota');
  const ok = b.decide(p1.approval.id, 'aprovar', { current: () => good }); assert.equal(ok.ok, true); assert.equal(ok.execute, true);
  assert.equal(b.decide(p1.approval.id, 'aprovar').code, 409, 'não se aprova duas vezes');
  const p3 = b.propose(good, { ttlSec: 60 }); const rj = b.decide(p3.approval.id, 'rejeitar'); assert.equal(rj.ok, true); assert.equal(rj.approval.state, 'rejeitado'); assert.ok(!rj.execute);
  const p4 = b.propose(good, { ttlSec: 60 }); const ex = b.expire({ now: Date.now() + 61000 }); assert.equal(ex.length, 1); assert.equal(b.decide(p4.approval.id, 'aprovar').code, 409);
  const p5 = b.propose(good, { ttlSec: 60 }); b.expire({ current: () => ({ ...good, sellPrice: 1.0 }), tolBps: 5 }); assert.equal(b._approvals.get(p5.approval.id).state, 'expirado'); assert.match(b._approvals.get(p5.approval.id).reason, /preço mudou/);
  const p6 = b.propose(good, { ttlSec: 60 }); const late = b.decide(p6.approval.id, 'aprovar', { current: () => null }); assert.equal(late.code, 410, 'rota desapareceu → expira na aprovação');
  b.propose(good, { ttlSec: 60 }); assert.equal(b.cancelAll('emergência'), 1); assert.equal(b.list().length, 0);
  assert.ok(b.activity().length >= 6);
  // persistência: um novo gestor lê os pedidos pendentes e a atividade do ficheiro
  b.propose({ ...good, buyExchange: 'okx' }, { ttlSec: 60 }); await new Promise(r => setTimeout(r, 30));
  const b2 = AB.createAutobot25({ store: createLocalStore({ dir }) }); await b2.load();
  assert.equal(b2.list().length, 1); assert.ok(b2.activity().length >= 6);
});

test('2.5.0: armazenamento local das operações (ficheiro), limpeza e migração PG aditiva', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j25s-')), st = createLocalStore({ dir });
  const op = { id: 'op25-x', key: 'kx', state: 'concluida', simulated: true, createdAt: new Date(Date.now() - 40 * 86400000).toISOString(), steps: [] };
  assert.ok(await st.insertExecOp(op)); assert.equal(await st.insertExecOp({ ...op, id: 'op25-y' }), null, 'mesma chave recusada');
  await st.updateExecOp({ ...op, state: 'parcial' }); assert.equal((await st.getExecOp('op25-x')).state, 'parcial');
  assert.equal((await createLocalStore({ dir }).getExecOpByKey('kx')).id, 'op25-x');
  const cl = await st.cleanup25({ opsDays: 30 }); assert.equal(cl.jet7_exec_ops, 1);
  const { MIGRATIONS, SCHEMA_VERSION } = require('./jet7-pg-migrations');
  assert.equal(SCHEMA_VERSION, '2.5.0-a1');
  const v25 = MIGRATIONS.filter(s => /jet7_exec_ops|jet7_autobot_/.test(s));
  assert.ok(v25.length >= 7); for (const s of MIGRATIONS) assert.match(s, /IF NOT EXISTS/, 'só migrações aditivas');
  assert.ok(!MIGRATIONS.some(s => /DROP |ALTER TABLE .* DROP|TRUNCATE/i.test(s)));
});

test('2.5.0: página — UI em ficheiros à parte, só dono, ganchos no index.html, versão 2.5.0+ (2.6.0)', () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  assert.match(html, /<script src="\/jet7-ui25\.js" defer><\/script>/); assert.match(html, /href="\/jet7-ui25\.css"/); assert.match(html, /id="j25Ab"/);
  assert.match(html, /window\.JET7_UI25 && \$\("srvTok"\)\.value\.trim\(\) && window\.JET7_UI25\.confirm\(o\)/);
  const js = fs.readFileSync(path.join(__dirname, 'jet7-ui25.js'), 'utf8');
  for (const r of ['/api/emergency', '/api/exec/confirm', '/api/ops', '/api/autobot25']) assert.ok(js.includes(r), r);
  assert.match(js, /function owner\(\)/); assert.match(js, /RETOMAR/); assert.match(js, /Idempotency-Key/);
  assert.doesNotMatch(js, /LIVE_ARMED|DRY_RUN=false|\/api\/mode/, 'a UI 2.5 não mexe no modo real');
  const sw = fs.readFileSync(path.join(__dirname, 'sw.js'), 'utf8'); assert.match(sw, /jet7-static-2\.[567]\.0/); assert.match(sw, /\/jet7-ui25\.js/);   // 2.6.0: a cache sobe a cada release
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')); assert.match(pkg.version, /^2\.[567]\.0$/);
  assert.match(pkg.scripts.test, /jet7-v25\.test\.js/); assert.match(pkg.scripts.test, /jet7-v25srv\.test\.js/); assert.match(pkg.scripts.check, /jet7-exec25\.js/);
  const srv = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  assert.match(srv, /const VERSION = '2\.[567]\.0'/);
  assert.match(srv, /createRealAdapter\(\{ realAllowed: \(\) => realOrdersAllowed\(\)/, 'adaptador real amarrado a realOrdersAllowed');
  assert.match(srv, /const DRY_RUN = String\(process\.env\.DRY_RUN \?\? 'true'\)/, 'DRY_RUN por omissão true');
});
