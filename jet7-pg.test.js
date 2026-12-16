// Testes de persistência contra PostgreSQL REAL local (nunca a BD de produção).
// URL: JET7_TEST_PG_URL (por omissão o Postgres de testes em 127.0.0.1:54329). Sem servidor -> testes ignorados.
// Cada execução cria uma base de dados temporária e apaga-a no fim.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Client } = require('pg');
const { createPgExtras, MIGRATIONS } = require('./jet7-pg-migrations');
const { createSimQueue } = require('./jet7-queue');
const { createPgStore } = require('./storage-pg');

const BASE = process.env.JET7_TEST_PG_URL || 'postgres://jet7:jet7test@127.0.0.1:54329/jet7test';
if (/supabase|render\.com|amazonaws|neon\.tech/i.test(BASE)) throw new Error('recusado: os testes só correm contra um Postgres local');
const dbName = 'jet7t_' + Date.now();
const urlFor = db => { const u = new URL(BASE); u.pathname = '/' + db; return u.toString(); };
const URL_T = urlFor(dbName);
const quiet = { warn() {} };
let available = false;

test.before(async () => {
  const c = new Client({ connectionString: BASE, connectionTimeoutMillis: 3000 });
  try { await c.connect(); await c.query(`CREATE DATABASE ${dbName}`); available = true; }
  catch (e) { console.log('# Postgres local indisponível — testes de persistência ignorados:', String(e.message).slice(0, 80)); }
  finally { await c.end().catch(() => {}); }
});
test.after(async () => {
  if (!available) return;
  const c = new Client({ connectionString: BASE }); await c.connect();
  await c.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {}); await c.end();
});
const open = () => createPgExtras({ url: URL_T, ssl: false, log: quiet });

test('migração idempotente (2x) e coexistência com o esquema de storage-pg', async t => {
  if (!available) return t.skip('sem Postgres');
  const db = open();
  const r1 = await db.migrate();
  const r2 = await db.migrate();                                       // 2.ª vez: sem erros, sem alterações
  assert.strictEqual(r1.statements, MIGRATIONS.length); assert.deepStrictEqual(r1, r2);
  // duas migrações em paralelo (2 instâncias) também não falham
  const db2 = open();
  await Promise.all([db.migrate(), db2.migrate()]);
  await db2.close();
  const tabs = (await db.query(`SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name LIKE 'jet7_%' ORDER BY 1`)).rows.map(r => r.table_name);
  assert.deepStrictEqual(tabs, ['jet7_opp_history', 'jet7_schema_migrations', 'jet7_sim_queue', 'jet7_stable_snapshots', 'jet7_trade_audit']);
  assert.strictEqual(Number((await db.query('SELECT count(*) FROM jet7_schema_migrations')).rows[0].count), 1);
  // só instruções aditivas
  for (const s of MIGRATIONS) assert.match(s.trim(), /^CREATE (UNIQUE )?(TABLE|INDEX) IF NOT EXISTS/);
  // o esquema antigo (storage-pg) continua a funcionar na mesma BD, antes e depois
  const old = createPgStore({ url: URL_T, ssl: false, log: quiet });
  await old.init(); await old.init();
  const c = await old.counts(); assert.strictEqual(c.trades, 0);
  await old.loadAll();   // nota: close() antes de loadAll() deixa um temporizador de flush a reagendar-se (ver relatório)
  await old.close();
  await db.migrate();
  await db.close();
});

test('insert duplicado rejeitado pela BD (UNIQUE) e pela fila', async t => {
  if (!available) return t.skip('sem Postgres');
  const db = open(); await db.migrate();
  await db.insertOpStrict({ idemKey: 'dup-1', payload: { a: 1 } });
  await assert.rejects(() => db.insertOpStrict({ idemKey: 'dup-1', payload: { a: 2 } }), e => e.code === '23505');
  assert.strictEqual(await db.insertOp({ idemKey: 'dup-1' }), null);
  // dois "processos" (pools separados, sem memória partilhada) com a mesma chave em simultâneo: só um grava
  const dbA = open(), dbB = open();
  const qa = createSimQueue({ store: dbA, log: quiet }), qb = createSimQueue({ store: dbB, log: quiet });
  await Promise.all([qa.init(), qb.init()]);
  const res = await Promise.all([qa.enqueue({ idemKey: 'race-1' }), qb.enqueue({ idemKey: 'race-1' }), qa.enqueue({ idemKey: 'race-1' }), qb.enqueue({ idemKey: 'race-1' })]);
  assert.strictEqual(res.filter(r => r.ok).length, 1);
  assert.ok(res.some(r => r.layer === 'db'), 'pelo menos uma recusa veio da BD');
  assert.strictEqual(Number((await db.query(`SELECT count(*) FROM jet7_sim_queue WHERE idem_key='race-1'`)).rows[0].count), 1);
  // reivindicação concorrente da mesma operação em 2 processos: executa uma só vez
  const op = res.find(r => r.ok).op;
  let ran = 0; const ex = async () => { ran++; await new Promise(r => setTimeout(r, 30)); return { ok: 1 }; };
  const runs = await Promise.all([qa.run(op.id, ex), qb.run(op.id, ex)]);
  assert.strictEqual(ran, 1); assert.strictEqual(runs.filter(r => r.ok).length, 1);
  // valores com aspas/SQL são guardados literalmente (queries parametrizadas)
  const evil = "x'); DROP TABLE jet7_sim_queue; --";
  const e1 = await qa.enqueue({ idemKey: evil, payload: { note: evil } });
  assert.ok(e1.ok); assert.strictEqual((await db.getOpByKey(evil)).payload.note, evil);
  await Promise.all([dbA.close(), dbB.close(), db.close()]);
});

test('reinício simulado (fechar e reabrir ligação): executing marcada, nunca re-executada, reconciliada', async t => {
  if (!available) return t.skip('sem Postgres');
  let db = open(); await db.migrate();
  await db.query(`UPDATE jet7_sim_queue SET state='failed', finished_at=now() WHERE state='pending'`);   // isola dos testes anteriores (BD partilhada)
  let q = createSimQueue({ store: db, log: quiet }); await q.init();
  const a = (await q.enqueue({ idemKey: 'rs-exec', payload: { symbol: 'USDC/USDT', buyExchange: 'okx', sellExchange: 'binance', amount: 10 } })).op;
  const b = (await q.enqueue({ idemKey: 'rs-pend', payload: { symbol: 'USDC/USDT' } })).op;
  const c = (await q.enqueue({ idemKey: 'rs-part', payload: { symbol: 'USDC/USDT' } })).op;
  // A: executor grava as ordens e o processo "morre" antes de terminar (fecha a ligação a meio)
  let crash;
  const pRun = q.run(a.id, async (op, ctx) => {
    await ctx.recordOrder({ exchange: 'okx', symbol: 'USDC/USDT', id: 'B-1', clientOrderId: ctx.clientOrderId('buy'), side: 'buy' });
    await ctx.recordOrder({ exchange: 'binance', symbol: 'USDC/USDT', id: 'S-1', clientOrderId: ctx.clientOrderId('sell'), side: 'sell' });
    await new Promise(r => { crash = r; });               // fica pendurado até à "queda"
  });
  await new Promise(r => setTimeout(r, 100));
  // C: também a meio, com uma perna preenchida e outra cancelada
  await db.transition(c.id, ['pending'], 'executing', { attemptsInc: true });
  await db.addOrderRef(c.id, { exchange: 'okx', symbol: 'USDC/USDT', id: 'B-2' });
  await db.addOrderRef(c.id, { exchange: 'binance', symbol: 'USDC/USDT', id: 'S-2' });
  assert.strictEqual((await db.getOp(a.id)).state, 'executing');
  await db.close();                                       // "queda": a ligação fecha com A e C em executing
  crash(); await pRun.catch(() => {});                   // o executor antigo já não consegue gravar nada

  // ---- arranque novo ----
  db = open(); await db.migrate();
  q = createSimQueue({ store: db, log: quiet });
  const rec = await q.init();
  assert.strictEqual(rec.flagged, 2); assert.deepStrictEqual(rec.ids.sort(), [a.id, c.id].sort()); assert.strictEqual(rec.pendingKept, 1);
  const A = await db.getOp(a.id);
  assert.strictEqual(A.state, 'executing'); assert.strictEqual(A.needsReconcile, true); assert.strictEqual(A.orderRefs.length, 2);
  // só a pending corre; A nunca é re-executada
  const executed = [];
  await q.processPending(async op => { executed.push(op.idemKey); return { netProfit: 0.01 }; });
  assert.deepStrictEqual(executed, ['rs-pend']);
  assert.strictEqual((await db.getOp(b.id)).state, 'done');
  assert.strictEqual((await q.run(a.id, async () => executed.push('NAO'))).reason, 'not_pending');
  assert.strictEqual((await q.enqueue({ idemKey: 'rs-exec' })).duplicate, true);
  // reconciliação com a corretora (simulada)
  const orders = { okx: { 'B-1': { id: 'B-1', status: 'closed', amount: 10, filled: 10 }, 'B-2': { id: 'B-2', status: 'closed', amount: 10, filled: 10 } },
    binance: { 'S-1': { id: 'S-1', status: 'closed', amount: 10, filled: 10 }, 'S-2': { id: 'S-2', status: 'canceled', amount: 10, filled: 0 } } };
  let created = 0;
  const cli = id => ({ async fetchOrder(oid) { if (!orders[id][oid]) throw Object.assign(new Error('order not found'), { name: 'OrderNotFound' }); return orders[id][oid]; },
    async fetchOpenOrders() { return []; }, async createOrder() { created++; } });
  const rep = await q.reconcileOrders(cli);
  const by = Object.fromEntries(rep.map(r => [r.idemKey, r.decision]));
  assert.deepStrictEqual(by, { 'rs-exec': 'done', 'rs-part': 'compensating' });
  assert.strictEqual(created, 0);
  const A2 = await db.getOp(a.id), C2 = await db.getOp(c.id);
  assert.strictEqual(A2.state, 'done'); assert.strictEqual(A2.needsReconcile, false); assert.strictEqual(A2.result.reconciled, true);
  assert.strictEqual(C2.state, 'compensating'); assert.strictEqual(C2.needsReconcile, true);
  // 3.º arranque: nada novo para marcar, C continua à espera de revisão
  await db.close(); db = open();
  const rec3 = await createSimQueue({ store: db, log: quiet }).init();
  assert.strictEqual(rec3.flagged, 0); assert.deepStrictEqual(rec3.ids, [c.id]);
  // trilho de auditoria completo de A
  const trail = (await db.listAudit({ opId: a.id })).map(x => x.event);
  assert.deepStrictEqual(trail, ['enqueue', 'claim', 'reconcile_flag', 'reconcile']);
  await db.close();
});

test('oportunidades, stablecoins e retenção limitada (fila só apaga terminadas)', async t => {
  if (!available) return t.skip('sem Postgres');
  const db = open(); await db.migrate();
  const now = Date.now();
  const opps = Array.from({ length: 250 }, (_, i) => ({ at: new Date(now - i * 1000).toISOString(), symbol: i % 2 ? 'USDC/USDT' : 'FDUSD/USDT', buyExchange: 'okx', sellExchange: 'binance', grossPct: 0.3, netPct: 0.1, amount: 100, source: 'scanner' }));
  opps.push({ at: new Date(now - 10 * 86400000).toISOString(), symbol: 'DAI/USDT', grossPct: 0.2, netPct: 0.05 });     // antiga
  assert.strictEqual(await db.addOpportunities(opps), 251);
  assert.strictEqual((await db.recentOpportunities({ symbol: 'USDC/USDT', limit: 5 })).length, 5);
  assert.strictEqual(await db.addStableSnapshots([{ symbol: 'USDC', exchanges: 3, mid: 1.0001, deviationPct: 0.01, depthQuote: 1e6, score: 87.6, depeg: false },
    { symbol: 'USDE', at: new Date(now - 40 * 86400000).toISOString(), exchanges: 1, mid: 0.99, deviationPct: 1, score: 20, depeg: true }]), 2);
  assert.strictEqual((await db.recentStableSnapshots({ symbol: 'USDC' }))[0].score, 87.6);
  const comp = await db.insertOp({ idemKey: 'cl-comp' }); await db.transition(comp.id, ['pending'], 'executing', {}); await db.transition(comp.id, ['executing'], 'compensating', {});
  const stuck = await db.insertOp({ idemKey: 'cl-failed-flag' }); await db.transition(stuck.id, ['pending'], 'failed', {}); await db.setReconcile(stuck.id, true, 'rever');
  for (let i = 0; i < 5; i++) { const op = await db.insertOp({ idemKey: 'cl-done-' + i }); await db.transition(op.id, ['pending'], 'executing', {}); await db.transition(op.id, ['executing'], 'done', {}); }
  await db.query(`UPDATE jet7_sim_queue SET created_at = now() - interval '60 days' WHERE idem_key LIKE 'cl-%' OR idem_key LIKE 'rs-%' OR idem_key LIKE 'dup-%' OR idem_key LIKE 'race-%'`);
  const before = await db.counts();
  const out = await db.cleanup({ oppDays: 7, stableDays: 30, queueDays: 30, maxOpp: 100, auditDays: 30, maxAudit: 50000 });
  const after = await db.counts();
  assert.strictEqual(after.jet7_opp_history, 100);                                    // limite por número (a antiga saiu por idade)
  assert.strictEqual(out.jet7_opp_history, 151);
  assert.strictEqual(after.jet7_stable_snapshots, 1);
  // as não terminadas e as marcadas para reconciliação ficam; as done/failed antigas saem
  const left = (await db.query(`SELECT idem_key, state, needs_reconcile FROM jet7_sim_queue WHERE created_at < now() - interval '30 days' ORDER BY idem_key`)).rows;
  assert.ok(left.every(r => !['done', 'failed'].includes(r.state) || r.needs_reconcile), JSON.stringify(left));
  assert.ok(left.some(r => r.idem_key === 'cl-comp'), 'compensating nunca é apagada');
  assert.ok(left.some(r => r.idem_key === 'cl-failed-flag'), 'failed com reconciliação pendente nunca é apagada');
  assert.ok(out.jet7_sim_queue >= 5);
  assert.ok(before.jet7_sim_queue > after.jet7_sim_queue);
  // limpeza repetida é segura
  const again = await db.cleanup({ oppDays: 7, maxOpp: 100 });
  assert.strictEqual(again.jet7_opp_history, 0);
  await db.close();
});
