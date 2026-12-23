// JET7 2.4.0 — integração local: arranca o servidor (DRY_RUN=true, sem BD, sem chaves) e verifica as rotas novas,
// o CORS restrito, o /client/execute-maker (já não dá 404) e os ficheiros da UI 2.4. Nenhuma ordem é enviada.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const TOKEN = crypto.randomBytes(24).toString('hex');
const SELF = 'https://jet7-teste.onrender.com';
function startServer() {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(port), ACCESS_TOKEN: TOKEN, MASTER_KEY: crypto.randomBytes(32).toString('hex'), DRY_RUN: 'true',
    DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'jet7-24-')), FIAT_SCAN_SEC: '3600', FIAT_TX_SCAN_SEC: '3600', EXCHANGES: process.env.JET7_TEST_EXCHANGES || 'okx,kucoin',
    SCANNER_FIRST_SEC: '3600', STABLE_FIRST_SEC: '3600', AUTOBOT_DEFAULT_ENABLED: 'false', RENDER_EXTERNAL_URL: SELF };
  const child = spawn(process.execPath, ['server.js'], { cwd: __dirname, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
  const base = `http://127.0.0.1:${port}`;
  const ready = (async () => { for (let i = 0; i < 120; i++) { try { const r = await fetch(base + '/ping'); if (r.ok) return; } catch (e) {} await new Promise(r => setTimeout(r, 250)); } throw new Error('servidor não arrancou: ' + out.slice(-800)); })();
  return { base, child, ready, pid: child.pid, log: () => out };
}
const H = (extra = {}) => ({ Authorization: 'Bearer ' + TOKEN, ...extra });

test('2.4.0: rotas novas, CORS restrito, maker de cliente sem 404, UI servida', { timeout: 240000 }, async (t) => {
  const s = startServer(); t.after(() => s.child.kill('SIGKILL'));
  await s.ready;
  const h = await (await fetch(s.base + '/api/health', { headers: H() })).json();
  assert.equal(h.version, '2.7.0'); assert.equal(h.dryRun, true); assert.equal(h.mode.realOrders, false);
  assert.ok(h.exchanges.every(e => /^(conta|promo 0%|fixa|genérica)( \+ (conta|promo 0%|fixa|genérica))*$/.test(e.feeSource) && 'health' in e && 'recentFailures' in e));

  // CORS: origem estranha não recebe Access-Control-Allow-Origin; a do Render e a mesma origem sim
  const evil = await fetch(s.base + '/ping', { headers: { Origin: 'https://evil.example' } });
  assert.equal(evil.headers.get('access-control-allow-origin'), null);
  const pre = await fetch(s.base + '/api/health', { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'GET' } });
  assert.equal(pre.headers.get('access-control-allow-origin'), null);
  const mine = await fetch(s.base + '/ping', { headers: { Origin: SELF } });
  assert.equal(mine.headers.get('access-control-allow-origin'), SELF);
  const same = await fetch(s.base + '/ping', { headers: { Origin: s.base } });
  assert.equal(same.headers.get('access-control-allow-origin'), s.base);

  // /client/execute-maker: existe (401 sem sessão, nunca 404)
  const cm = await fetch(s.base + '/client/execute-maker', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(cm.status, 401);

  // UI 2.4 servida em ficheiros à parte (modo plano)
  for (const f of ['/jet7-ui24.js', '/jet7-ui24.css']) { const r = await fetch(s.base + f); assert.equal(r.status, 200, f); }
  const page = await (await fetch(s.base + '/')).text(); assert.match(page, /jet7-ui24\.js/);

  // rotas novas (só dono)
  assert.equal((await fetch(s.base + '/api/opps24')).status, 401);
  const eh = await (await fetch(s.base + '/api/exchange-health', { headers: H() })).json();
  assert.equal(eh.ok, true); assert.equal(eh.config.degradeAfter, 3); assert.equal(eh.config.retry.retries, 2);
  const o = await (await fetch(s.base + '/api/opps24?minNetPct=-5', { headers: H(), signal: AbortSignal.timeout(180000) })).json();
  assert.equal(o.ok, true); assert.equal(o.label, 'SIMULADO'); assert.ok(Array.isArray(o.routes)); assert.ok(o.facets && Array.isArray(o.facets.exchanges));
  for (const r of o.routes) {
    assert.ok(['baixo', 'médio', 'alto'].includes(r.risk.level));
    if (r.risk.executable) { assert.ok(r.netPct >= o.minNetPct); assert.ok(r.quoteAgeMs <= 5000); }
    else assert.ok(r.risk.reason);
  }
  const b = await (await fetch(s.base + '/api/best-route', { headers: H() })).json();
  assert.equal(b.ok, true); assert.equal(b.label, 'SIMULADO');
  if (b.best) assert.ok('executable' in b.best && 'grossPct' in b.best && 'netPct' in b.best);
  const ex = await (await fetch(s.base + '/api/executive', { headers: H() })).json();
  assert.ok(ex.profit.last24hSimulated.breakdown && 'fiat' in ex.profit.last24hSimulated.breakdown);
  assert.equal(ex.profit.last24hFiatTransferSimulated.method, 'fiat_transfer_sim');
  const fees = await (await fetch(s.base + '/api/fees', { headers: H() })).json();
  assert.equal(fees.ok, true);
});
