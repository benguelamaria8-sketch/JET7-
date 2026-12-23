// JET7 2.2 — testes de integração (ficheiro local, sem rede) e E2E (PostgreSQL local + OKX/KuCoin/Gate reais pela rede).
// Binance e Bybit são SEMPRE simuladas (jet7-test-mock.js): no sandbox respondem 451/403. Nenhuma ordem real é possível:
// DRY_RUN=true, chaves falsas só nas corretoras simuladas, createOrder/withdraw simulados rebentam e são contados (têm de ficar a 0).
// Correr:  node --test jet7-e2e.test.js
//   JET7_TEST_PG_URL=postgres://...  (omissão: Postgres local de testes 127.0.0.1:54329; cria e apaga uma BD temporária)
//   JET7_OFFLINE=1                    (só o cenário em ficheiro local, sem rede)
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');

const TOKEN = crypto.randomBytes(24).toString('hex');
const MASTER = crypto.randomBytes(32).toString('hex');
const PG_URL = process.env.JET7_TEST_PG_URL || 'postgres://jet7:jet7test@127.0.0.1:54329/jet7test';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const pgUp = () => new Promise(r => { try { const u = new URL(PG_URL); const s = net.connect(Number(u.port || 5432), u.hostname); s.on('connect', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); setTimeout(() => { s.destroy(); r(false); }, 1500); } catch (e) { r(false); } });
const PGmod = () => require(require.resolve('pg', { paths: [__dirname] }));

function harness({ dataDir, ctl, env }) {
  let child = null, out = '';
  const port = 21000 + Math.floor(Math.random() * 20000);
  const base = `http://127.0.0.1:${port}`;
  const start = async () => {
    const e = { PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(port), ACCESS_TOKEN: TOKEN, MASTER_KEY: MASTER, DRY_RUN: 'true', DATA_DIR: dataDir,
      JET7_MOCK_CTL: ctl, JET7_MOCK_EXCHANGES: 'binance,bybit', BINANCE_API_KEY: 'mock-binance-key-0000', BINANCE_SECRET: 'mock-binance-secret-0000', BYBIT_API_KEY: 'mock-bybit-key-0000', BYBIT_SECRET: 'mock-bybit-secret-0000',
      FIAT_SCAN_SEC: '3600', REBALANCE_COST_PER_OP: '0.02', SCANNER_FIRST_SEC: '2', SCANNER_INTERVAL_SEC: '15', STABLE_FIRST_SEC: '4', SIM_DEDUPE_COOLDOWN_SEC: '1', MAX_CONCURRENT_ORDERS: '3', ...env };
    for (const k of ['DATABASE_URL', 'GITHUB_TOKEN']) if (!env[k]) delete e[k];
    child = spawn(process.execPath, ['--expose-gc', '--require', path.join(__dirname, 'jet7-test-mock.js'), 'server.js'], { cwd: __dirname, env: e, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
    for (let i = 0; i < 160; i++) { try { const r = await fetch(base + '/ping'); if (r.ok) return; } catch (er) {} await sleep(250); }
    throw new Error('servidor não arrancou: ' + out.slice(-1500));
  };
  const kill = async (sig = 'SIGKILL') => { if (!child) return; const c = child; child = null; c.kill(sig); await new Promise(r => { c.on('exit', r); setTimeout(r, 3000); }); };
  const req = async (method, p, body, headers = {}, ms = 60000) => {
    const r = await fetch(base + p, { method, headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(ms) });
    const txt = await r.text(); let j = null; try { j = JSON.parse(txt); } catch (e) {}
    return { status: r.status, j, txt, type: r.headers.get('content-type') || '' };
  };
  return { start, kill, req, base, log: () => out, get alive() { return !!child; } };
}
const setCtl = (f, v) => fs.writeFileSync(f, JSON.stringify(v));
const calls = f => { try { return JSON.parse(fs.readFileSync(f + '.calls', 'utf8')); } catch (e) { return {}; } };
async function until(fn, ms, step = 500) { const t = Date.now(); let last; while (Date.now() - t < ms) { try { last = await fn(); if (last) return last; } catch (e) {} await sleep(step); } return last; }

// cenário completo; db = { url, client } quando há Postgres
async function scenario(t, { mode, db, extraEnv }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jet7e2e-'));
  const ctl = path.join(dataDir, 'mock-ctl.json'); setCtl(ctl, {});
  const env = { EXCHANGES: mode === 'pg' ? 'binance,bybit,okx,kucoin,gate' : 'binance,bybit', WS_ENABLED: 'true', WS_EXCHANGES: 'binance', WS_STALE_MS: '4000', ...(extraEnv || {}) };
  if (db) { env.DATABASE_URL = db.url; env.DATABASE_SSL = 'false'; }
  const h = harness({ dataDir, ctl, env });
  t.after(() => h.kill());
  await h.start();
  const R = {};   // resultados para o relatório

  await t.test('arranque: versão 2.2.0, armazenamento e migrações', async () => {
    const hl = await until(async () => { const r = await h.req('GET', '/api/health'); return r.j && r.j.v22 && r.j.v22.migrations && (!db || (r.j.db && r.j.db.ready)) ? r.j : null; }, 60000);
    assert.ok(hl, 'health com v22.migrations');
    assert.equal(hl.version, '2.7.0'); assert.equal(hl.dryRun, true); assert.equal(hl.mode.realOrders, false);
    if (db) { assert.equal(hl.storage, 'postgres'); assert.equal(hl.v22.migrations, '2.5.0-a1'); const tb = await db.q(`SELECT count(*)::int n FROM information_schema.tables WHERE table_name IN ('jet7_sim_queue','jet7_trade_audit','jet7_opp_history','jet7_stable_snapshots','jet7_schema_migrations')`); assert.equal(tb.rows[0].n, 5); }
    else { assert.equal(hl.storage, 'gist'); assert.equal(hl.v22.migrations, 'ficheiro local'); }
  });

  await t.test('Autobot: um ciclo simulado (LIVE-DEMO) pela fila, auditoria e sem ordens reais', async () => {
    await h.req('POST', '/api/autobot', { intervalSec: 20, amount: 50, cooldownSec: 0 });
    // 2.5.0: instalação nova sem configuração arranca em «monitorização» (só deteta); o automático (só simulação) é escolhido explicitamente
    await h.req('POST', '/api/autobot25', { mode: 'automatico' });
    const ab = await until(async () => { const r = await h.req('GET', '/api/autobot'); return r.j && r.j.state && r.j.state.simulated > 0 ? r.j : null; }, 90000, 1000);
    assert.ok(ab, 'o Autobot simulou pelo menos uma operação: ' + JSON.stringify((await h.req('GET', '/api/autobot')).j?.state?.lastAction));
    R.autobot = ab.state.lastAction;
    const hist = (await h.req('GET', '/api/history')).j.trades.filter(x => x.source === 'autobot' && x.mode === 'LIVE_DEMO');
    assert.ok(hist.length >= 1 && hist[0].opKey && hist[0].opKey.startsWith('auto:'), 'registo do Autobot ligado à fila (opKey)');
    const q = (await h.req('GET', '/api/queue?limit=50')).j;
    assert.ok(q.recent.some(o => o.idemKey === hist[0].opKey && o.state === 'done'), 'operação do Autobot "done" na fila');
    const au = (await h.req('GET', '/api/audit')).j;
    assert.ok(au.entries.some(e => e.mode === 'SIMULADO' && e.pnlEstimatedLabel === 'ESTIMADO' && e.pnlRealizedLabel === 'SIMULADO'), 'auditoria SIMULADO (nunca REALIZADO)');
    assert.equal(au.totals.real.n, 0);
    await h.req('POST', '/api/autobot/control', { action: 'pause' });
    await sleep(500);
  });

  await t.test('rotas novas: GET 200 com etiquetas; CSV da auditoria; simulação POST', async () => {
    await until(async () => (await h.req('GET', '/api/scanner')).j?.status?.runs >= 1, 40000);
    const routes = ['/api/scanner', '/api/scanner/history', '/api/risk/status', '/api/sim?buy=binance&sell=bybit&symbol=USDC/USDT&qty=50', '/api/capital', '/api/stables', '/api/perf', '/api/intel', '/api/audit', '/api/executive', '/api/queue'];
    for (const p of routes) { const r = await h.req('GET', p); assert.equal(r.status, 200, p + ' → ' + r.status + ' ' + r.txt.slice(0, 200)); assert.equal(r.j.ok, true, p); }
    const sc = (await h.req('GET', '/api/scanner')).j;
    assert.equal(sc.label, 'ESTIMADO'); assert.ok(sc.counts.total > 0, 'scanner encontrou rotas');
    assert.ok(sc.opportunities.some(o => o.kind === 'cex' && o.buyExchange === 'binance' && o.sellExchange === 'bybit'), 'CEX–CEX binance→bybit');
    assert.ok(sc.counts.triangular > 0, 'rotas triangulares avaliadas');
    R.scanner = sc.counts;
    const csv = await h.req('GET', '/api/audit?format=csv');
    assert.equal(csv.status, 200); assert.match(csv.type, /text\/csv/); assert.match(csv.txt.split('\n')[0], /^id,at,mode,type,symbol/);
    const sim = await h.req('POST', '/api/sim', { buy: 'binance', sell: 'bybit', symbol: 'USDC/USDT', qty: 100, driftBpsPerSec: 1 });
    assert.equal(sim.status, 200); assert.equal(sim.j.label, 'SIMULADO'); assert.ok(sim.j.predicted && sim.j.possible);
    const ex = (await h.req('GET', '/api/executive')).j;
    for (const k of ['total', 'available']) assert.ok(['REAL', 'SIMULADO', 'INDISPONÍVEL'].includes(ex.capital[k].label));
    assert.equal(ex.profit.realized.label, 'REAL'); assert.equal(ex.profit.estimated.kind, 'ESTIMADO'); assert.equal(ex.profit.estimated.label, 'SIMULADO');
    // as corretoras simuladas têm "chaves" e devolvem saldos pela API: o capital vem etiquetado REAL (lido da corretora), o virtual à parte
    assert.equal(ex.capital.total.label, 'REAL'); assert.equal(ex.capital.total.value, 4000);
    const cap = (await h.req('GET', '/api/capital')).j; assert.equal(cap.realLabel, 'REAL'); assert.equal(cap.virtualLabel, 'SIMULADO'); assert.ok(cap.virtual.totalUsd > 0, 'capital virtual LIVE-DEMO separado');
    const st = await until(async () => { const r = (await h.req('GET', '/api/stables')).j; return r.stables ? r : null; }, 30000);
    assert.ok(st && st.stables.length === 6, 'stablecoins analisadas'); R.stables = st.stables.map(s => s.coin + ':' + (s.mid == null ? '—' : s.mid));
    if (db) {
      const o = await until(async () => (await db.q(`SELECT count(*)::int n FROM jet7_opp_history WHERE source='scanner'`)).rows[0].n > 0, 15000);
      assert.ok(o, 'oportunidades gravadas em jet7_opp_history');
      const sn = await until(async () => (await db.q(`SELECT count(*)::int n FROM jet7_opp_history WHERE symbol='__snapshot__'`)).rows[0].n > 0, 15000); assert.ok(sn, 'instantâneo para backtest gravado');
      const ss = await until(async () => (await db.q(`SELECT count(*)::int n FROM jet7_stable_snapshots`)).rows[0].n > 0, 20000); assert.ok(ss, 'fotografias das stablecoins gravadas');
      const ae = await until(async () => (await db.q(`SELECT count(*)::int n FROM jet7_trade_audit WHERE event='audit_entry'`)).rows[0].n > 0, 15000); assert.ok(ae, 'auditoria persistida em jet7_trade_audit');
    }
  });

  await t.test('ordem duplicada: a mesma chave (sequencial e em paralelo) só executa uma vez', async () => {
    const body = { buyExchange: 'binance', sellExchange: 'bybit', symbol: 'USDC/USDT', amount: 50 };
    const a = await h.req('POST', '/api/execute', body, { 'Idempotency-Key': 'e2e-dup' });
    assert.equal(a.status, 200, a.txt); assert.ok(['dry_run', 'not_filled'].includes(a.j.status), a.txt.slice(0, 300));
    const b = await h.req('POST', '/api/execute', body, { 'Idempotency-Key': 'e2e-dup' });
    assert.equal(b.status, 409); assert.equal(b.j.status, 'duplicate');
    const par = await Promise.all([1, 2, 3].map(() => h.req('POST', '/api/execute', body, { 'Idempotency-Key': 'e2e-par' })));
    assert.equal(par.filter(r => r.status !== 409).length, 1, 'só uma das 3 em paralelo passou: ' + par.map(r => r.status).join(','));
    if (db) { const n = (await db.q(`SELECT count(*)::int n FROM jet7_sim_queue WHERE idem_key IN ('manual:e2e-dup','manual:e2e-par')`)).rows[0].n; assert.equal(n, 2); }
    R.duplicate = { first: a.j.status, second: b.status, parallel: par.map(r => r.status) };
  });

  await t.test('cotação antiga: bloqueia (nada executado)', async () => {
    setCtl(ctl, { stale: true }); await sleep(4500);
    const r = await h.req('POST', '/api/execute', { buyExchange: 'binance', sellExchange: 'bybit', symbol: 'USDC/USDT', amount: 50 }, { 'Idempotency-Key': 'e2e-stale' });
    setCtl(ctl, {});
    assert.equal(r.status, 200); assert.equal(r.j.status, 'held'); assert.equal(r.j.reason, 'stale_quote', r.txt.slice(0, 300));
    const hist = (await h.req('GET', '/api/history')).j.trades.filter(x => x.opKey === 'manual:e2e-stale');
    assert.ok(hist.every(x => x.status === 'held'), 'nenhuma execução com cotação antiga');
    R.stale = r.j.message;
    await sleep(4000);
  });

  await t.test('queda do WebSocket: cai para REST e continua a cotar/executar; disjuntor informado', async () => {
    const before = (await h.req('GET', '/api/health')).j.v22.ws;
    assert.equal(before.enabled, true); assert.ok(before.stats.wsHits > 0, 'livros por WS antes da queda: ' + JSON.stringify(before.stats));
    setCtl(ctl, { wsDrop: true }); await sleep(6000);
    const r = await h.req('POST', '/api/execute', { buyExchange: 'binance', sellExchange: 'bybit', symbol: 'USDC/USDT', amount: 50 }, { 'Idempotency-Key': 'e2e-ws' });
    assert.equal(r.status, 200, r.txt); assert.ok(['dry_run', 'not_filled'].includes(r.j.status), r.txt.slice(0, 300));
    const mid = (await h.req('GET', '/api/health')).j;
    assert.ok(mid.v22.ws.stats.errors > before.stats.errors, 'erros de WS registados');
    assert.ok(mid.v22.ws.stats.restHits > before.stats.restHits, 'recurso a REST');
    const bn = mid.exchanges.find(x => x.id === 'binance'); assert.ok(bn.errorCount > 0, 'o disjuntor recebeu as falhas do WS');
    setCtl(ctl, {});
    const back = await until(async () => { const w = (await h.req('GET', '/api/health')).j.v22.ws; return w.live > 0 && w.stats.reconnects > before.stats.reconnects ? w : null; }, 90000, 1000);
    assert.ok(back, 'o WS voltou a ligar');
    R.ws = { before: before.stats, during: mid.v22.ws.stats, after: back.stats };
  });

  await t.test('emergência: bloqueia todas as execuções (cex, triangular, maker, transferência) e fica persistida', async () => {
    const e = await h.req('POST', '/api/risk/emergency', { action: 'engage', reason: 'teste E2E' });
    assert.equal(e.status, 200); assert.equal(e.j.killSwitch.active, true);
    const b = { buyExchange: 'binance', sellExchange: 'bybit', symbol: 'USDC/USDT', amount: 50 };
    assert.equal((await h.req('POST', '/api/execute', b, { 'Idempotency-Key': 'e2e-emg' })).status, 423);
    assert.equal((await h.req('POST', '/api/execute-maker', b)).status, 423);
    assert.equal((await h.req('POST', '/api/execute-transfer', b)).status, 423);
    assert.equal((await h.req('POST', '/api/execute-triangle', { exchange: 'binance', path: 'USDT→FDUSD→USDC→USDT', amount: 50 })).status, 423);
    assert.equal((await h.req('POST', '/api/risk/emergency', { action: 'x' })).status, 400);
    if (db) { const s = await until(async () => { const r = await db.q(`SELECT value FROM settings WHERE key='shield'`); return r.rows[0] && r.rows[0].value.killSwitch.active ? r.rows[0].value : null; }, 10000); assert.ok(s, 'estado do Shield gravado em settings'); }
    else assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'shield.json'), 'utf8')).killSwitch.active, true);
    const rl = await h.req('POST', '/api/risk/emergency', { action: 'release' });
    assert.equal(rl.j.killSwitch.active, false);
  });

  await t.test('reinício com operação a meio: reconcilia, não reexecuta; emergência sobrevive ao reinício', async () => {
    setCtl(ctl, { slowMs: 20000 });      // o livro fresco da execução LIVE-DEMO fica pendurado
    await sleep(3500);
    const pending = h.req('POST', '/api/execute', { buyExchange: 'binance', sellExchange: 'bybit', symbol: 'USDC/USDT', amount: 50 }, { 'Idempotency-Key': 'e2e-crash' }, 60000).catch(() => null);
    const inExec = await until(async () => (await h.req('GET', '/api/queue?limit=50')).j.recent.find(o => o.idemKey === 'manual:e2e-crash' && o.state === 'executing'), 20000, 300);
    assert.ok(inExec, 'operação ficou em executing');
    await h.req('POST', '/api/risk/emergency', { action: 'engage', reason: 'antes do reinício' });
    await sleep(3000);                      // deixa o settings chegar à BD (flush 2,5 s)
    await h.kill('SIGKILL'); await pending;
    setCtl(ctl, {});
    await h.start();
    const q = await until(async () => { const r = (await h.req('GET', '/api/queue?limit=100')).j; const op = r && r.recent.find(o => o.idemKey === 'manual:e2e-crash'); return op && op.state !== 'executing' && (!db || r.store === 'pg') ? { r, op } : null; }, 60000);
    assert.ok(q, 'a operação foi reconciliada depois do reinício');
    assert.equal(q.op.state, 'failed'); assert.equal(q.op.needsReconcile, false); assert.match(q.op.reconcileNote, /simulação interrompida/);
    const hist = (await h.req('GET', '/api/history')).j.trades.filter(x => x.opKey === 'manual:e2e-crash');
    assert.equal(hist.filter(x => x.status === 'dry_run').length, 0, 'não foi reexecutada');
    const again = await h.req('POST', '/api/execute', { buyExchange: 'binance', sellExchange: 'bybit', symbol: 'USDC/USDT', amount: 50 }, { 'Idempotency-Key': 'e2e-crash' });
    assert.ok([409, 423].includes(again.status), 'a mesma chave não volta a executar (' + again.status + ')');
    const rs = (await h.req('GET', '/api/risk/status')).j;
    assert.equal(rs.killSwitch.active, true, 'emergência continua ativa depois do reinício');
    const again2 = await h.req('POST', '/api/risk/emergency', { action: 'release' }); assert.equal(again2.j.killSwitch.active, false);
    const dup = await h.req('POST', '/api/execute', { buyExchange: 'binance', sellExchange: 'bybit', symbol: 'USDC/USDT', amount: 50 }, { 'Idempotency-Key': 'e2e-crash' });
    assert.equal(dup.status, 409, 'depois de libertar, a chave continua duplicada');
    if (db) {
      const a = (await db.q(`SELECT a.event FROM jet7_trade_audit a JOIN jet7_sim_queue s ON s.id=a.op_id WHERE s.idem_key='manual:e2e-crash' ORDER BY a.id`)).rows.map(x => x.event);
      assert.deepEqual(a, ['enqueue', 'claim', 'reconcile_flag', 'reconcile']);
      R.crashTrail = a;
    }
    R.crash = { state: q.op.state, note: q.op.reconcileNote, lastReconcile: q.r.lastReconcile };
  });

  await t.test('sem ordens reais, sem levantamentos, memória e logs sem segredos', async () => {
    const c = calls(ctl);
    assert.equal(c.createOrder || 0, 0, 'createOrder chamado'); assert.equal(c.withdraw || 0, 0); assert.equal(c.transfer || 0, 0);
    const m = (await h.req('GET', '/api/memory')).j;
    assert.ok(m.peakMb < 512 && m.rssMb < 512, 'RSS ' + m.rssMb + ' / pico ' + m.peakMb);
    R.memory = { rssMb: m.rssMb, peakMb: m.peakMb };
    const log = h.log();
    assert.ok(!log.includes(TOKEN) && !log.includes(MASTER), 'token/MASTER_KEY nos logs');
    assert.ok(!log.includes('mock-binance-secret-0000'), 'segredo de corretora nos logs');
    if (db) assert.ok(!log.includes(new URL(db.url).password), 'palavra-passe da BD nos logs');
    assert.ok(/"event":"(reconcile|emergency|shield_block)"/.test(log), 'logs JSON estruturados');
  });
  console.log(`[${mode}] RESUMO ` + JSON.stringify(R));
}

test('INTEGRAÇÃO — ficheiro local, sem BD e sem rede (Binance/Bybit simuladas)', { timeout: 420000 }, async (t) => {
  await scenario(t, { mode: 'file' });
});

test('E2E — PostgreSQL local + OKX/KuCoin/Gate reais (rede) + Binance/Bybit simuladas', { timeout: 480000, skip: process.env.JET7_OFFLINE === '1' && 'JET7_OFFLINE=1' }, async (t) => {
  if (!(await pgUp())) return t.skip('Postgres local de testes indisponível (' + PG_URL.replace(/:[^:@/]+@/, ':***@') + ')');
  const { Client } = PGmod();
  const name = 'jet7e2e_' + Date.now();
  const admin = new Client({ connectionString: PG_URL }); await admin.connect(); await admin.query('CREATE DATABASE ' + name); await admin.end();
  const url = PG_URL.replace(/\/[^/]+$/, '/' + name);
  const c = new Client({ connectionString: url }); await c.connect();
  t.after(async () => { try { await c.end(); } catch (e) {} const a = new Client({ connectionString: PG_URL }); await a.connect(); await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await a.end(); });
  await scenario(t, { mode: 'pg', db: { url, q: (s, p) => c.query(s, p) } });
});
