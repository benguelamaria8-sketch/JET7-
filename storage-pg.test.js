// JET7 2.2 — storage-pg.js: correção do close() antes de loadAll() (temporizador infinito) e regressão do close() normal.
// Correr: node --test storage-pg.test.js   (o 2.º teste usa o Postgres local de testes; ignora-se sozinho se não houver)
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const net = require('node:net');

const STORE = process.env.JET7_STORAGE_PG_PATH || path.join(__dirname, 'storage-pg.js');
const PG_URL = process.env.JET7_TEST_PG_URL || 'postgres://jet7:jet7test@127.0.0.1:54329/jet7test';

// corre um script num processo à parte e mede se sai sozinho (sem process.exit) dentro do prazo
function runChild(code, ms) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['-e', code], { cwd: __dirname, env: { PATH: process.env.PATH, STORE }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
    const t = setTimeout(() => { child.kill('SIGKILL'); resolve({ exited: false, out }); }, ms);
    child.on('exit', c => { clearTimeout(t); resolve({ exited: true, code: c, out }); });
  });
}
const pgUp = () => new Promise(r => { const u = new URL(PG_URL); const s = net.connect(Number(u.port || 5432), u.hostname); s.on('connect', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); setTimeout(() => { s.destroy(); r(false); }, 1500); });

test('close() antes de loadAll(): o processo termina sozinho (sem temporizador infinito)', async () => {
  // BD inexistente de propósito: init/loadAll nunca correm; há escritas em fila (agendam flush)
  const code = `(async () => {
    const s = require(process.env.STORE).createPgStore({ url: 'postgres://u:p@127.0.0.1:1/nada', ssl: false, flushMs: 100, log: { warn() {} } });
    s.queueTrade('', { at: new Date().toISOString(), type: 'taker', status: 'dry_run', symbol: 'USDC/USDT' });
    s.setSetting('x', { a: 1 });
    await new Promise(r => setTimeout(r, 350));   // deixa o flush ver ready=false e tentar reagendar
    await s.close();
    console.log('fechado', s.status().ready);
  })();`;
  const r = await runChild(code, 6000);
  assert.equal(r.exited, true, 'o processo ficou pendurado depois de close(): ' + r.out.slice(-300));
  assert.equal(r.code, 0);
  assert.match(r.out, /fechado false/);
});

test('close() depois de loadAll(): grava o que estava em fila e termina (Postgres local)', async (t) => {
  if (!(await pgUp())) return t.skip('Postgres local de testes indisponível');
  const { Client } = require(require.resolve('pg', { paths: [__dirname] }));
  const db = 'jet7s_' + Date.now();
  const admin = new Client({ connectionString: PG_URL }); await admin.connect(); await admin.query('CREATE DATABASE ' + db); await admin.end();
  const url = PG_URL.replace(/\/[^/]+$/, '/' + db);
  try {
    const code = `(async () => {
      const s = require(process.env.STORE).createPgStore({ url: ${JSON.stringify(url)}, ssl: false, flushMs: 60000, log: { warn() {} } });
      await s.init(); await s.loadAll({});
      s.queueTrade('', { at: new Date().toISOString(), id: 't1', type: 'taker', status: 'dry_run', symbol: 'USDC/USDT', netProfit: 0.01 });
      await s.close();
      console.log('ok');
    })().catch(e => { console.error(e.message); process.exit(2); });`;
    const r = await runChild(code, 15000);
    assert.equal(r.exited, true, 'pendurado: ' + r.out);
    assert.equal(r.code, 0, r.out);
    const c = new Client({ connectionString: url }); await c.connect();
    const n = (await c.query('SELECT count(*)::int n FROM trades')).rows[0].n; await c.end();
    assert.equal(n, 1, 'o trade em fila foi gravado no close()');
  } finally {
    const a = new Client({ connectionString: PG_URL }); await a.connect(); await a.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`); await a.end();
  }
});
