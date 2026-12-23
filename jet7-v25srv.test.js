// JET7 2.5.0 — integração local: arranca o servidor (DRY_RUN=true, sem BD) com Binance/Bybit simuladas (jet7-test-mock.js,
// spread ~1% em USDC/USDT) e verifica: operação assíncrona até ao fim com as 10 etapas (ok/n.a., SIMULADO), duplicado → 409,
// janela de confirmação, emergência 423 + persistência após reinício + RETOMAR, semiautomático (aprovar e rejeitar),
// uma execução do automático e que nenhum createOrder/withdraw/transfer real é chamado. Nenhuma ordem real é enviada.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const TOKEN = crypto.randomBytes(24).toString('hex');
const MASTER = crypto.randomBytes(32).toString('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const calls = f => { try { return JSON.parse(fs.readFileSync(f + '.calls', 'utf8')); } catch (e) { return {}; } };

function startServer({ dataDir, ctl }) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(port), ACCESS_TOKEN: TOKEN, MASTER_KEY: MASTER, DRY_RUN: 'true', DATA_DIR: dataDir,
    JET7_MOCK_CTL: ctl, JET7_MOCK_EXCHANGES: 'binance,bybit', EXCHANGES: 'binance,bybit',
    BINANCE_API_KEY: 'mock-binance-key-0000', BINANCE_SECRET: 'mock-binance-secret-0000', BYBIT_API_KEY: 'mock-bybit-key-0000', BYBIT_SECRET: 'mock-bybit-secret-0000',
    FIAT_SCAN_SEC: '3600', FIAT_TX_SCAN_SEC: '3600', SCANNER_FIRST_SEC: '2', SCANNER_INTERVAL_SEC: '5', STABLE_FIRST_SEC: '3600', SIM_DEDUPE_COOLDOWN_SEC: '1',
    AUTOBOT_DEFAULT_ENABLED: 'false', AUTOBOT_MIN_INTERVAL_SEC: '2', EXEC_CONFIRM_POLL_MS: '100', EXEC_CONFIRM_TIMEOUT_SEC: '5', EXEC_STEP_TIMEOUT_SEC: '10',
    MAX_CONCURRENT_ORDERS: '3', WS_ENABLED: 'false' };
  const child = spawn(process.execPath, ['--expose-gc', '--require', path.join(__dirname, 'jet7-test-mock.js'), 'server.js'], { cwd: __dirname, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
  const base = `http://127.0.0.1:${port}`;
  const ready = (async () => { for (let i = 0; i < 160; i++) { try { const r = await fetch(base + '/ping'); if (r.ok) return; } catch (e) {} await sleep(250); } throw new Error('servidor não arrancou: ' + out.slice(-800)); })();
  const req = async (method, p, body, headers = {}) => {
    const r = await fetch(base + p, { method, headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    let j = null; try { j = await r.json(); } catch (e) {}
    return { status: r.status, j };
  };
  const stop = async () => { if (child.exitCode != null) return; child.kill('SIGTERM'); for (let i = 0; i < 40 && child.exitCode == null; i++) await sleep(100); if (child.exitCode == null) child.kill('SIGKILL'); await sleep(200); };
  return { base, child, ready, req, stop, log: () => out };
}
async function until(fn, ms, every = 300) { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(every); } return null; }
const ROUTE = { buyExchange: 'binance', sellExchange: 'bybit', symbol: 'USDC/USDT' };
const terminalOp = (s, id, ms = 60000) => until(async () => { const r = await s.req('GET', '/api/ops/' + id); return r.j && r.j.op && r.j.op.terminal ? r.j.op : null; }, ms, 200);
function checkSteps(op) {
  assert.equal(op.steps.length, 10);
  for (const st of op.steps) {
    assert.ok(['ok', 'na'].includes(st.state), `etapa ${st.n} ${st.label}: ${st.state} — ${st.detail}`);
    assert.equal(st.simulated, true, `etapa ${st.n} marcada SIMULADO`);
    assert.match(String(st.detail || ''), /^SIMULADO · /, `etapa ${st.n} com prefixo SIMULADO`);
  }
  assert.equal(op.simulated, true); assert.equal(op.label, 'SIMULADO');
}

test('2.5.0 integração: operações com 10 etapas, duplicado, confirmação, emergência persistente, Autobot semi/automático, 0 ordens reais', { timeout: 300000 }, async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jet7-25-'));
  const ctl = path.join(dataDir, 'mock-ctl.json'); fs.writeFileSync(ctl, JSON.stringify({ spreadPct: 1 }));
  let s = startServer({ dataDir, ctl }); t.after(() => s.stop());
  await s.ready;

  // saúde: 2.5.0, simulação, sem ordens reais; taxa com origem e lista da Gate 0%
  const h = (await s.req('GET', '/api/health')).j;
  assert.equal(h.version, '2.7.0'); assert.equal(h.dryRun, true); assert.equal(h.mode.realOrders, false);
  const eh = (await s.req('GET', '/api/exchange-health')).j;
  assert.equal(eh.gateZeroFee.pairs.length, 18); assert.match(eh.gateZeroFee.source, /103375/);
  assert.ok(eh.exchanges.every(e => typeof e.feeSource === 'string' && e.feeSources && typeof e.feeSources === 'object'));

  // janela de confirmação
  const cf = await until(async () => { const r = await s.req('GET', `/api/exec/confirm?buy=binance&sell=bybit&symbol=${encodeURIComponent('USDC/USDT')}&amount=50`); return r.j && r.j.available ? r.j : null; }, 30000, 500);
  assert.ok(cf, 'confirmação disponível'); assert.equal(cf.label, 'SIMULADO'); assert.equal(cf.realOrders, false); assert.equal(cf.steps.length, 10);
  assert.ok(cf.netExpected > 0, 'lucro líquido estimado positivo com spread 1%'); assert.ok(cf.risks && cf.useMax && Array.isArray(cf.useMax.limits));

  // operação assíncrona: 202 com id, polling até ao fim, 10 etapas ok/n.a. e SIMULADO
  const k1 = 'v25srv-' + crypto.randomBytes(4).toString('hex');
  const st = await s.req('POST', '/api/ops', { ...ROUTE, amount: 50 }, { 'Idempotency-Key': k1 });
  assert.equal(st.status, 202, JSON.stringify(st.j)); assert.ok(st.j.opId); assert.equal(st.j.label, 'SIMULADO');
  const op1 = await terminalOp(s, st.j.opId);
  assert.ok(op1, 'operação terminou'); assert.ok(['concluida', 'parcial'].includes(op1.state), op1.state + ' ' + JSON.stringify(op1.steps.map(x => x.state + ':' + x.detail)));
  checkSteps(op1); assert.ok(op1.result && Number.isFinite(Number(op1.result.netProfit)));

  // duplicado (mesma Idempotency-Key) → 409, nada executado
  const dup = await s.req('POST', '/api/ops', { ...ROUTE, amount: 50 }, { 'Idempotency-Key': k1 });
  assert.equal(dup.status, 409); assert.equal(dup.j.status, 'duplicate');

  // emergência: ativa → 423 em operação nova; persiste após reinício; retomar exige RETOMAR
  const em = await s.req('POST', '/api/emergency', { action: 'ativar', reason: 'teste v25srv' });
  assert.equal(em.status, 200); assert.equal(em.j.active, true);
  const blocked = await s.req('POST', '/api/ops', { ...ROUTE, amount: 50 }, { 'Idempotency-Key': k1 + '-b' });
  assert.equal(blocked.status, 423); assert.equal(blocked.j.reason, 'emergency');
  await s.stop();
  s = startServer({ dataDir, ctl }); await s.ready;
  const em2 = (await s.req('GET', '/api/emergency')).j; assert.equal(em2.active, true, 'emergência persiste após reinício');
  assert.equal((await s.req('POST', '/api/ops', { ...ROUTE, amount: 50 }, { 'Idempotency-Key': k1 + '-c' })).status, 423);
  // a operação concluída antes do reinício continua consultável e não muda de estado
  const old = await s.req('GET', '/api/ops/' + st.j.opId); assert.equal(old.status, 200); assert.equal(old.j.op.state, op1.state);
  assert.equal((await s.req('POST', '/api/emergency', { action: 'desativar' })).status, 400, 'sem RETOMAR não desativa');
  const rel = await s.req('POST', '/api/emergency', { action: 'desativar', confirm: 'RETOMAR' }); assert.equal(rel.status, 200); assert.equal(rel.j.active, false);

  // semiautomático: cria pedidos de aprovação; aprovar executa (com etapas); rejeitar não executa
  const semi = await s.req('POST', '/api/autobot25', { enabled: true, paused: false, mode: 'semiautomatico', intervalSec: 2, amount: 50, cooldownSec: 0, approvalTtlSec: 120, approvalPriceTolBps: 100 });
  assert.equal(semi.status, 200); assert.equal(semi.j.mode, 'semiautomatico');
  const pending = () => until(async () => { const r = await s.req('GET', '/api/autobot25/approvals'); return r.j && r.j.approvals && r.j.approvals.find(a => a.status === 'pendente' || a.state === 'pendente' || !a.decidedAt) || null; }, 60000, 500);
  const a1 = await pending(); assert.ok(a1, 'pedido de aprovação criado: ' + JSON.stringify((await s.req('GET', '/api/autobot25')).j.lastAction));
  const ap = await s.req('POST', '/api/autobot25/approvals/' + a1.id, { decision: 'aprovar' });
  assert.ok([200, 202].includes(ap.status), 'aprovar: ' + ap.status + ' ' + JSON.stringify(ap.j)); assert.ok(ap.j.opId, 'aprovação gerou operação');
  const opSemi = await terminalOp(s, ap.j.opId); assert.ok(opSemi); assert.equal(opSemi.source, 'autobot-semi'); assert.ok(['concluida', 'parcial'].includes(opSemi.state), opSemi.state); checkSteps(opSemi);
  const a2 = await until(async () => { const r = await s.req('GET', '/api/autobot25/approvals'); return r.j.approvals.find(a => a.id !== a1.id && !a.decidedAt && a.status !== 'aprovado') || null; }, 60000, 500);
  assert.ok(a2, 'segundo pedido de aprovação');
  const opsBefore = (await s.req('GET', '/api/ops?limit=100')).j.ops.length;
  const rj = await s.req('POST', '/api/autobot25/approvals/' + a2.id, { decision: 'rejeitar' });
  assert.equal(rj.status, 200, JSON.stringify(rj.j)); assert.ok(!rj.j.opId, 'rejeitar não executa');
  await sleep(500); assert.equal((await s.req('GET', '/api/ops?limit=100')).j.ops.filter(o => o.source === 'autobot-semi').length, 1);
  assert.ok((await s.req('GET', '/api/ops?limit=100')).j.ops.length >= opsBefore);

  // automático: pelo menos uma execução com etapas, em simulação
  const au = await s.req('POST', '/api/autobot25', { mode: 'automatico', enabled: true, paused: false, intervalSec: 2, cooldownSec: 0 });
  assert.equal(au.status, 200); assert.equal(au.j.mode, 'automatico');
  const opAuto = await until(async () => { const r = await s.req('GET', '/api/ops?limit=100'); const o = r.j.ops.find(x => x.source === 'autobot' && x.terminal); return o || null; }, 90000, 500);
  assert.ok(opAuto, 'automático executou uma operação: ' + JSON.stringify((await s.req('GET', '/api/autobot25')).j.lastAction));
  assert.equal(opAuto.simulated, true); assert.ok(['concluida', 'parcial', 'cancelada'].includes(opAuto.state), opAuto.state);
  await s.req('POST', '/api/autobot25', { enabled: false, mode: 'monitorizacao' });

  // nenhuma ordem/levantamento/transferência real chamado nas corretoras (o mock rebenta e conta)
  const c = calls(ctl);
  assert.equal(c.createOrder || 0, 0, 'createOrder nunca chamado'); assert.equal(c.withdraw || 0, 0); assert.equal(c.transfer || 0, 0);
  const h2 = (await s.req('GET', '/api/health')).j; assert.equal(h2.dryRun, true); assert.equal(h2.mode.realOrders, false);
});
