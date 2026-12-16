// JET7 2.2 — armazenamento local (sem BD): fila idempotente persistida, recuperação depois de reinício, histórico e retenção.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLocalStore } = require('./jet7-local-store');
const { createSimQueue } = require('./jet7-queue');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'jet7ls-'));
const quiet = { warn() {}, info() {} };

test('fila em ficheiro: duplicado barrado (memória e ficheiro, mesmo depois de reabrir) e 10 enqueue em paralelo = 1', async () => {
  const dir = tmp();
  const q = createSimQueue({ store: createLocalStore({ dir }), log: quiet }); await q.init();
  const a = await q.enqueue({ idemKey: 'k1', payload: { x: 1 } });
  assert.equal(a.ok, true);
  const b = await q.enqueue({ idemKey: 'k1' }); assert.equal(b.duplicate, true); assert.equal(b.layer, 'memory');
  const par = await Promise.all(Array.from({ length: 10 }, () => q.enqueue({ idemKey: 'k2' })));
  assert.equal(par.filter(r => r.ok).length, 1);
  // novo processo (nova fila, mesmo ficheiro): a chave continua conhecida
  const q2 = createSimQueue({ store: createLocalStore({ dir }), log: quiet }); await q2.init();
  const c = await q2.enqueue({ idemKey: 'k1' }); assert.equal(c.duplicate, true);
  const st2 = createLocalStore({ dir }); assert.equal(await st2.insertOp({ idemKey: 'k1' }), null, 'o ficheiro também rejeita');
});

test('a passagem para executing fica no disco ANTES do executor; reinício marca e nunca reexecuta', async () => {
  const dir = tmp();
  const store = createLocalStore({ dir });
  const q = createSimQueue({ store, log: quiet }); await q.init();
  const { op } = await q.enqueue({ idemKey: 'crash', payload: { real: false } });
  let seenOnDisk = null;
  // o executor "morre" a meio: lê o ficheiro enquanto corre e nunca termina
  const hang = q.run(op.id, async () => { seenOnDisk = JSON.parse(fs.readFileSync(path.join(dir, 'jet7-queue.json'), 'utf8')).ops.find(o => o.id === op.id).state; await new Promise(() => {}); });
  await new Promise(r => setTimeout(r, 50));
  assert.equal(seenOnDisk, 'executing');
  // "reinício": outra instância lê o mesmo ficheiro
  let ran = 0;
  const q2 = createSimQueue({ store: createLocalStore({ dir }), log: quiet });
  const rec = await q2.init();
  assert.equal(rec.flagged, 1);
  const r = await q2.run(op.id, async () => { ran++; });
  assert.equal(r.ok, false); assert.equal(r.reason, 'not_pending'); assert.equal(ran, 0);
  const again = await q2.init(); assert.equal(again.flagged, 0, 'segundo arranque não remarca');
  const trail = (await q2.store.listAudit({ opId: op.id })).map(a => a.event);
  assert.deepEqual(trail, ['enqueue', 'claim', 'reconcile_flag']);
  void hang;
});

test('histórico: oportunidades, instantâneos, stablecoins e auditoria com limites e retenção (fila só apaga terminadas)', async () => {
  const dir = tmp();
  const s = createLocalStore({ dir, flushMs: 10, limits: { maxOpp: 50, maxStable: 20, maxAudit: 30 } });
  const old = new Date(Date.now() - 20 * 86400000).toISOString();
  await s.addOpportunities(Array.from({ length: 80 }, (_, i) => ({ at: i < 10 ? old : new Date().toISOString(), symbol: i % 2 ? 'USDC/USDT' : '__snapshot__', source: 'scanner', netPct: i })));
  assert.equal((await s.counts()).jet7_opp_history, 50, 'teto de linhas');
  assert.equal((await s.recentOpportunities({ symbol: 'USDC/USDT', limit: 5 }))[0].netPct, 79, 'mais recentes primeiro');
  await s.addStableSnapshots(Array.from({ length: 25 }, (_, i) => ({ symbol: 'USDC', mid: 1 + i / 1e4 })));
  assert.equal((await s.recentStableSnapshots({ symbol: 'USDC', limit: 100 })).length, 20);
  for (let i = 0; i < 35; i++) await s.addAudit({ event: 'audit_entry', idemKey: 'op_' + i, data: { id: 'op_' + i, n: i } });
  const ae = await s.recentAuditEntries(100); assert.equal(ae.length, 30); assert.equal(ae[0].n, 34);
  // fila: done antigo sai, executing antigo e failed marcado para reconciliação ficam
  const a = await s.insertOp({ idemKey: 'a' }); await s.transition(a.id, ['pending'], 'executing'); await s.transition(a.id, ['executing'], 'done');
  const b = await s.insertOp({ idemKey: 'b' }); await s.transition(b.id, ['pending'], 'executing');
  const c = await s.insertOp({ idemKey: 'c' }); await s.transition(c.id, ['pending'], 'failed'); await s.setReconcile(c.id, true, 'rever');
  const qf = JSON.parse(fs.readFileSync(path.join(dir, 'jet7-queue.json'), 'utf8'));
  for (const o of qf.ops) o.createdAt = old; fs.writeFileSync(path.join(dir, 'jet7-queue.json'), JSON.stringify(qf));
  const s2 = createLocalStore({ dir });
  const out = await s2.cleanup({ queueDays: 7, oppDays: 7 });
  assert.equal(out.jet7_sim_queue, 1, 'só a done antiga sai');
  assert.deepEqual((await s2.listOps({})).map(o => o.idemKey).sort(), ['b', 'c']);
  assert.ok(out.jet7_opp_history >= 0);
  await s.close(); await s2.close();
  assert.ok(fs.readdirSync(dir).every(f => !f.endsWith('.tmp')), 'sem ficheiros temporários (escrita atómica)');
});
