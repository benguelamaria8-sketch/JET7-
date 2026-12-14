// JET7 2.1 — teste de fumo: arranca o servidor localmente (DRY_RUN=true, sem DATABASE_URL → ficheiros locais, sem chaves)
// e chama as rotas GET principais, o bloqueio do LIVE, os limites de autenticação e a página. Nenhuma ordem é enviada.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const TOKEN = crypto.randomBytes(24).toString('hex');
function startServer(extraEnv = {}) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jet7-'));
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(port), ACCESS_TOKEN: TOKEN, MASTER_KEY: crypto.randomBytes(32).toString('hex'),
    DRY_RUN: 'true', DATA_DIR: dataDir, FIAT_SCAN_SEC: '3600', EXCHANGES: process.env.JET7_TEST_EXCHANGES || 'okx,kucoin,bitget', AUTH_FAIL_MAX: '5', ...extraEnv };
  delete env.DATABASE_URL; delete env.GITHUB_TOKEN;
  const child = spawn(process.execPath, ['server.js'], { cwd: __dirname, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
  const base = `http://127.0.0.1:${port}`;
  const ready = (async () => { for (let i = 0; i < 120; i++) { try { const r = await fetch(base + '/ping'); if (r.ok) return; } catch (e) {} await new Promise(r => setTimeout(r, 250)); } throw new Error('servidor não arrancou: ' + out.slice(-800)); })();
  return { base, child, ready, log: () => out, dataDir };
}
const get = (base, p, tok = TOKEN, ms = 90000) => fetch(base + p, { headers: tok ? { Authorization: 'Bearer ' + tok } : {}, signal: AbortSignal.timeout(ms) });
const post = (base, p, body, tok = TOKEN) => fetch(base + p, { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });

test('servidor arranca em ficheiros locais (sem DATABASE_URL), DRY_RUN=true, modo LIVE-DEMO e Autobot ligado', async (t) => {
  const s = startServer();
  t.after(() => s.child.kill('SIGKILL'));
  await s.ready;
  const h = await (await get(s.base, '/api/health')).json();
  assert.equal(h.version, '2.1.0');
  assert.equal(h.dryRun, true);
  assert.equal(h.storage, 'gist'); assert.equal(h.db.enabled, false); assert.equal(h.db.fallback, 'ficheiros locais');
  assert.equal(h.mode.current, 'LIVE_DEMO'); assert.equal(h.mode.realOrders, false); assert.match(h.mode.liveBlocked, /DRY_RUN/);
  assert.equal(h.autobot.enabled, true);
  assert.equal(h.dexWatch, false);
  assert.ok(Array.isArray(h.exchanges) && h.exchanges.every(e => 'circuit' in e && 'latencyMs' in e && 'errorCount' in e));
  assert.ok(h.quotes && 'staleDiscards' in h.quotes); assert.ok('activePairs' in h);

  // rotas GET principais
  const routes = ['/api/mode', '/api/settings', '/api/alerts', '/api/demo', '/api/keys', '/api/history', '/api/daily-stats', '/api/autobot', '/api/backtest?days=7', '/api/triangles', '/api/inventory', '/api/fees', '/api/stablecoins', '/api/memory', '/api/opportunities?amount=50', '/api/fiat-opportunities?amount=125', '/public/plans', '/public/dex-watch'];
  for (const p of routes) {
    const r = await get(s.base, p);
    assert.equal(r.status, 200, p + ' → ' + r.status);
    const j = await r.json(); assert.equal(j.ok, true, p);
    if (p === '/api/keys') { const txt = JSON.stringify(j); assert.ok(!/apiKey|secret|password/i.test(txt), 'GET /api/keys não devolve segredos'); }
    if (p === '/public/dex-watch') assert.equal(j.enabled, false);
  }
  // LIVE recusado (DRY_RUN=true)
  const lv = await post(s.base, '/api/mode', { mode: 'LIVE' });
  assert.equal(lv.status, 423);
  const pm = await (await post(s.base, '/api/mode', { mode: 'PAPER' })).json(); assert.equal(pm.mode, 'PAPER');
  const ld = await (await post(s.base, '/api/mode', { mode: 'LIVE_DEMO' })).json(); assert.equal(ld.mode, 'LIVE_DEMO');
  // controlos do Autobot
  for (const a of ['pause', 'resume', 'stop', 'start']) { const r = await post(s.base, '/api/autobot/control', { action: a }); assert.equal(r.status, 200, a); }
  const em = await (await post(s.base, '/api/autobot/control', { action: 'emergency' })).json(); assert.equal(em.stopped, true);
  const ex = await post(s.base, '/api/execute', { buyExchange: 'okx', sellExchange: 'kucoin', symbol: 'USDC/USDT', amount: 10 }); assert.equal(ex.status, 423, 'emergência bloqueia execução');
  await post(s.base, '/api/autobot/control', { action: 'resume' });
  // validação de entradas
  assert.equal((await post(s.base, '/api/execute', { buyExchange: 'x', sellExchange: 'okx', symbol: 'USDC/USDT', amount: 1 })).status, 400);
  assert.equal((await post(s.base, '/api/autobot/control', { action: 'boom' })).status, 400);
  assert.equal((await fetch(s.base + '/api/keys/naoexiste', { method: 'DELETE', headers: { Authorization: 'Bearer ' + TOKEN } })).status, 400);
  // definições validadas
  const st = await (await post(s.base, '/api/settings', { filters: { minNetPct: 999 }, risk: { dailyLossLimit: 7, maxConcurrent: 50 } })).json();
  assert.equal(st.filters.minNetPct, 5); assert.equal(st.risk.dailyLossLimit, 7); assert.equal(st.risk.maxConcurrent, 10);
  // página
  const pg = await get(s.base, '/', null); assert.equal(pg.status, 200);
  const html = await pg.text();
  assert.ok(html.includes('id="estado"') && html.includes('id="modeSel"') && html.includes('id="abEmg"'));
  assert.ok(!html.includes('7777'), 'sem PIN de demonstração');
  for (const f of ['/manifest.webmanifest', '/sw.js', '/icons/icon-192.png']) assert.equal((await get(s.base, f, null)).status, 200, f);
  // nenhum segredo nos logs
  assert.ok(!s.log().includes(TOKEN), 'token não aparece nos logs');
});

test('autenticação: token errado = 401 e bloqueio (429) após várias tentativas', async (t) => {
  const s = startServer();
  t.after(() => s.child.kill('SIGKILL'));
  await s.ready;
  for (let i = 0; i < 5; i++) assert.equal((await get(s.base, '/api/health', 'errado')).status, 401);
  assert.equal((await get(s.base, '/api/health', 'errado')).status, 429);
  assert.equal((await get(s.base, '/api/health', TOKEN)).status, 429, 'o IP fica bloqueado 10 min, mesmo com o token certo');
});

test('LIVE continua bloqueado com DRY_RUN=false sem LIVE_ARMED (servidor local sem chaves)', async (t) => {
  const s = startServer({ DRY_RUN: 'false', EXCHANGES: 'okx' });
  t.after(() => s.child.kill('SIGKILL'));
  await s.ready;
  const h = await (await get(s.base, '/api/health')).json();
  assert.equal(h.mode.realOrders, false); assert.match(h.mode.liveBlocked, /LIVE_ARMED/);
  assert.equal((await post(s.base, '/api/mode', { mode: 'LIVE' })).status, 423);
});

test('todos os botões da página têm um handler', () => {
  const html = fs.readFileSync(path.join(__dirname, fs.existsSync(path.join(__dirname, 'public')) ? 'public/index.html' : 'index.html'), 'utf8');
  const scripts = (html.match(/<script>([\s\S]*?)<\/script>/g) || []).join('\n');
  const ids = [...html.matchAll(/<button[^>]*\sid="([^"]+)"/g)].map(m => m[1]);
  const missing = ids.filter(id => !new RegExp('\\$\\("' + id + '"\\)\\.addEventListener|getElementById\\("' + id + '"\\)|\\["' + id + '"|"' + id + '"\\]\\.forEach|\\[\\["' + id + '"|\\["' + id + '",').test(scripts) && !scripts.includes('"' + id + '"'));
  assert.deepEqual(missing, [], 'botões sem handler: ' + missing.join(', '));
  assert.ok(ids.length > 30);
});

test('integração LIVE-DEMO no servidor: execução manual e fiat USDT/BRL pelo Autobot com capital virtual, idempotência e deduplicação (filtros forçados, livros reais)', { skip: process.env.JET7_OFFLINE === '1' && 'sem rede' }, async (t) => {
  // filtros abertos só para forçar operações em teste: nenhuma ordem real é possível (DRY_RUN=true, sem chaves)
  const s = startServer({ EXCHANGES: 'okx,bitget,kucoin', FIAT_SCAN_SEC: '6', MIN_NET_PCT: '-5', MIN_DEPTH_QUOTE: '0', MAX_SLIPPAGE_PCT: '5', MAX_QUOTE_AGE_MS: '20000', FIAT_MIN_PROFIT_USDT: '-100', SIM_DEDUPE_COOLDOWN_SEC: '3600', MAX_CONCURRENT_ORDERS: '3' });
  t.after(() => s.child.kill('SIGKILL'));
  await s.ready;
  const body = { buyExchange: 'okx', sellExchange: 'bitget', symbol: 'USDC/USDT', amount: 10 };
  const hdr = { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json', 'Idempotency-Key': 'teste-1' };
  const r1 = await fetch(s.base + '/api/execute', { method: 'POST', headers: hdr, body: JSON.stringify(body) });
  const j1 = await r1.json();
  if (j1.status === 'held') return t.skip('cotações indisponíveis neste momento (rede)');
  assert.equal(j1.mode, 'LIVE_DEMO'); assert.ok(['dry_run', 'not_filled'].includes(j1.status));
  assert.ok(j1.steps.some(x => x.startsWith('VERIFICAR SALDO')) && j1.steps.some(x => x.startsWith('RECONCILIAR')));
  const r2 = await fetch(s.base + '/api/execute', { method: 'POST', headers: hdr, body: JSON.stringify(body) });
  assert.equal(r2.status, 409, 'mesma chave de idempotência não repete');
  // fiat USDT/BRL: espera pelo Autobot (fiatTick) em LIVE-DEMO
  let fiat = [];
  for (let i = 0; i < 30 && !fiat.length; i++) { await new Promise(r => setTimeout(r, 2000)); fiat = (await (await get(s.base, '/api/history')).json()).trades.filter(x => x.type === 'fiat_sim' && x.mode === 'LIVE_DEMO'); }
  if (!fiat.length) return t.skip('livros USDT/BRL indisponíveis daqui neste momento');
  assert.ok(fiat[0].steps.length >= 4);
  const demo = await (await get(s.base, '/api/demo')).json();
  assert.ok(Object.keys(demo.ledger.bal).some(ex => demo.ledger.bal[ex].BRL > 0), 'capital virtual em BRL semeado');
  await new Promise(r => setTimeout(r, 14000));                        // mais 2 ciclos: o mesmo livro não volta a contar (cooldown 1 h)
  const h = await (await get(s.base, '/api/health')).json();
  const fiat2 = (await (await get(s.base, '/api/history')).json()).trades.filter(x => x.type === 'fiat_sim' && x.mode === 'LIVE_DEMO');
  assert.ok(h.simulation.dedupe.counted >= 1);
  assert.ok(fiat2.length <= h.simulation.dedupe.counted, 'cada registo corresponde a uma oportunidade contada uma vez');
  console.log('fiat LIVE-DEMO:', fiat2.length, 'registos · dedupe', JSON.stringify(h.simulation.dedupe), '· capital', JSON.stringify(demo.ledger.bal));
});
