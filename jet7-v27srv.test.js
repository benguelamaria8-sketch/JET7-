// JET7 2.7.0 — integração local: arranca o servidor (DRY_RUN=true, sem BD) com Binance/Bybit simuladas alargadas a EUR/triangular
// (jet7-test-mock.js com JET7_MOCK_EXTRA27=1) e um BNA simulado local (FX27_BNA_URL). Verifica: pares inexistentes/inativos ignorados
// e «não verificado» fora do conjunto carregado; motor triangular com taxas e slippage, só monitorização por omissão e nunca executável
// na tabela; simulação triangular só com TRI27_MODE=simular e critérios do Autobot (com saldo); BNA indisponível → sem valores;
// conversões AOA/EUR; custo fiat «por confirmar»; bloco v27 em /api/health; página 2.7 servida — e 0 createOrder/withdraw/transfer.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const TOKEN = crypto.randomBytes(24).toString('hex');
const MASTER = crypto.randomBytes(32).toString('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const calls = f => { try { return JSON.parse(fs.readFileSync(f + '.calls', 'utf8')); } catch (e) { return {}; } };

// BNA simulado: { fail: true } → 503
function bnaServer() {
  const st = { fail: false, hits: 0 };
  const srv = http.createServer((q, r) => {
    st.hits++;
    if (st.fail) { r.statusCode = 503; return r.end('indisponível'); }
    const c = (/moeda=(\w+)/.exec(q.url) || [])[1] || 'USD';
    r.setHeader('Content-Type', 'application/json');
    r.end(JSON.stringify({ success: true, genericResponse: [{ taxa: c === 'EUR' ? 1004.9963 : 913, tipoCambio: 'B', descricaoTipoCambio: 'Taxa de referencia - VENDA', data: '2026-12-22', codigoMoeda: c }] }));
  });
  const ready = new Promise(res => srv.listen(0, '127.0.0.1', () => res(srv.address().port)));
  return { st, ready, close: () => new Promise(res => srv.close(() => res())) };
}

function startServer({ dataDir, ctl, bnaPort, extra = {} }) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(port), ACCESS_TOKEN: TOKEN, MASTER_KEY: MASTER, DRY_RUN: 'true', DATA_DIR: dataDir,
    JET7_MOCK_CTL: ctl, JET7_MOCK_EXCHANGES: 'binance,bybit', JET7_MOCK_EXTRA27: '1', EXCHANGES: 'binance,bybit',
    BINANCE_API_KEY: 'mock-binance-key-0000', BINANCE_SECRET: 'mock-binance-secret-0000', BYBIT_API_KEY: 'mock-bybit-key-0000', BYBIT_SECRET: 'mock-bybit-secret-0000',
    FIAT_SCAN_SEC: '3', FIAT_TX_SCAN_SEC: '3600', SCANNER_FIRST_SEC: '3600', STABLE_FIRST_SEC: '3600', SIM_DEDUPE_COOLDOWN_SEC: '1', AUTOBOT_DEFAULT_ENABLED: 'false', WS_ENABLED: 'false',
    TRI27_FIRST_SEC: '2', TRI27_SCAN_SEC: '15', FX27_BNA_URL: `http://127.0.0.1:${bnaPort}/bna`, FX27_STALE_MAX_MIN: '0', FX27_TIMEOUT_MS: '2000', RATE_API_PER_MIN: '2000', ...extra };
  const child = spawn(process.execPath, ['--expose-gc', '--require', path.join(__dirname, 'jet7-test-mock.js'), 'server.js'], { cwd: __dirname, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
  const base = `http://127.0.0.1:${port}`;
  const ready = (async () => { for (let i = 0; i < 160; i++) { try { const r = await fetch(base + '/ping'); if (r.ok) return; } catch (e) {} await sleep(250); } throw new Error('servidor não arrancou: ' + out.slice(-800)); })();
  const get = async p => { const r = await fetch(base + p, { headers: { Authorization: 'Bearer ' + TOKEN } }); let j = null; try { j = await r.json(); } catch (e) {} return { status: r.status, j }; };
  const stop = async () => { if (child.exitCode != null) return; child.kill('SIGTERM'); for (let i = 0; i < 40 && child.exitCode == null; i++) await sleep(100); if (child.exitCode == null) child.kill('SIGKILL'); await sleep(200); };
  return { base, child, ready, get, stop, log: () => out };
}
async function until(fn, ms, every = 300) { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(every); } return null; }

test('2.7.0 integração (monitorização por omissão): pares, triangular nunca executável, BNA indisponível → sem valores, conversões, custos fiat, 0 ordens', { timeout: 180000 }, async (t) => {
  const bna = bnaServer(), bnaPort = await bna.ready; bna.st.fail = true;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jet7-27a-'));
  const ctl = path.join(dataDir, 'mock-ctl.json'); fs.writeFileSync(ctl, JSON.stringify({ spreadPct: 0, triEdgePct: 2 }));
  const s = startServer({ dataDir, ctl, bnaPort, extra: { FIAT_BANK_FEE_FIXED_USD: '1' } }); t.after(async () => { await s.stop(); await bna.close(); });
  await s.ready;

  const h = (await s.get('/api/health')).j;
  assert.equal(h.version, '2.7.0'); assert.equal(h.dryRun, true); assert.equal(h.mode.realOrders, false);
  assert.ok(h.v27, 'bloco v27'); assert.equal(h.v27.realOrders, false); assert.equal(h.v27.triangular.mode, 'monitorizar'); assert.equal(h.v27.triangular.executable, false);
  assert.deepEqual(h.symbols, ['USDC/USDT', 'USDS/USDT']); assert.deepEqual(h.fiatSymbols, ['USDT/BRL', 'USDT/EUR', 'USDT/USD']);
  assert.equal(h.v27.bank.EUR.status, 'por confirmar'); assert.equal(h.v27.bank.USD.status, 'configurado'); assert.equal(h.v27.fx.indicatorOnly, true);

  // rotas novas exigem o token
  for (const p of ['/api/tri27', '/api/fx27', '/api/markets/check', '/api/fiat27', '/api/angola27', '/api/pairs27']) { const r = await fetch(s.base + p); assert.equal(r.status, 401, p); }

  // pares: USDS/USDT inativo na bybit, USDT/USD e EURC/USDT inexistentes, fora do conjunto carregado = não verificado
  const mc = (await s.get('/api/markets/check')).j;
  assert.equal(mc.exchanges.bybit.pairs['USDS/USDT'].status, 'inativo'); assert.equal(mc.exchanges.binance.pairs['USDS/USDT'].status, 'sim');
  assert.deepEqual(mc.bySymbol['USDT/USD'].missing.sort(), ['binance', 'bybit']); assert.deepEqual(mc.bySymbol['EURC/USDC'].active, ['binance']);
  const nv = (await s.get('/api/markets/check?symbols=XYZ/ABC,USDC/USDT')).j;
  assert.equal(nv.exchanges.binance.pairs['XYZ/ABC'].status, 'não verificado'); assert.equal(nv.exchanges.binance.pairs['USDC/USDT'].status, 'sim');
  assert.equal((await s.get('/api/markets/check?symbols=lixo')).status, 400);

  // triangular: binance com bónus de 2% no USDC/EUR → ciclo positivo ≥ mínimo; bybit sem bónus → negativo; EURC sem ciclo
  const tr = await until(async () => { const j = (await s.get('/api/tri27')).j; return j && j.runs >= 1 ? j : null; }, 20000);
  assert.ok(tr, 'motor correu'); assert.equal(tr.mode, 'monitorizar'); assert.equal(tr.realOrders, false); assert.equal(tr.simulated, 0, 'monitorização não regista');
  const best = tr.opportunities[0]; assert.ok(best, 'oportunidade'); assert.equal(best.exchange, 'binance'); assert.equal(best.route, 'USDT→USDC→EUR→USDT');
  assert.ok(best.grossPct > 1.8 && best.netPct > 1.4 && best.netPct < best.grossPct, 'líquido = bruto − 3 taxas − reserva: ' + JSON.stringify([best.grossPct, best.netPct]));
  assert.equal(best.legs.length, 3); assert.ok(best.legs.every(l => l.fee === 0.001));
  const by = tr.monitored.find(c => c.exchange === 'bybit'); assert.ok(by.netPct < 0 && !by.meetsMin);
  assert.ok(tr.perExchange.binance.isolated.some(x => x.asset === 'EURC'));
  assert.ok(!tr.perExchange.bybit.markets.includes('USDS/USDT'), 'inativo fora do triangular');

  // oportunidades: triangular nunca executável; filtro por moeda
  const op = (await s.get('/api/opps24?kind=triangular')).j;
  assert.ok(op.shownCount >= 2); assert.ok(op.routes.every(o => o.kind === 'triangular' && o.risk.executable === false && o.executableFromTable === false));
  const eur = (await s.get('/api/opps24?ccy=EUR')).j; assert.ok(eur.routes.length >= 1 && eur.routes.every(o => o.symbol.includes('EUR') || String(o.route || '').includes('EUR')));
  assert.equal((await s.get('/api/opps24?symbol=USDS/USDT')).j.shownCount, 0, 'USDS/USDT ativo numa só corretora → sem rota');
  assert.ok(op.facets.kinds.includes('triangular')); assert.ok(op.facets.fiats.includes('EUR'));

  // fiat: USDT/USD inexistente ignorado; USDT/EUR com custo bancário «por confirmar»
  const f27 = await until(async () => { const j = (await s.get('/api/fiat27')).j; return j && j.support && j.support['USDT/EUR'] && j.support['USDT/EUR'].length ? j : null; }, 15000);
  assert.ok(f27); assert.deepEqual(f27.support['USDT/USD'], []); assert.equal(f27.bank.EUR.status, 'por confirmar'); assert.equal(f27.bank.USD.fixed, 1);
  const fo = (await s.get('/api/fiat-opportunities?limit=20')).j;
  const eurRoute = fo.opportunities.find(o => o.symbol === 'USDT/EUR'); assert.ok(eurRoute, 'rota USDT/EUR simulada');
  assert.equal(eurRoute.bankFee.status, 'por confirmar'); assert.equal(eurRoute.bankFee.ccy, 'EUR'); assert.ok(eurRoute.netPct < eurRoute.grossPct);
  assert.ok(!fo.opportunities.some(o => o.symbol === 'USDT/USD'));

  // BNA indisponível → sem valores em AOA (nunca inventa)
  const off = (await s.get('/api/fx27?ccy=AOA&refresh=1')).j;
  assert.equal(off.bna.status, 'indisponivel'); assert.equal(off.rates.AOA.value, null); assert.equal(off.result.ccy, null); assert.equal(off.fx.usdAoa, null); assert.equal(off.indicatorOnly, true);
  assert.ok(off.warnings.some(w => /Nenhuma corretora/.test(w)));
  // BNA volta → AOA = 913 × USD por USDT (USDT/USD sem livro: paridade 1:1 marcada como estimativa)
  bna.st.fail = false;
  const on = (await s.get('/api/fx27?ccy=AOA&refresh=1')).j;
  assert.equal(on.bna.status, 'ok'); assert.equal(on.fx.usdAoa, 913); assert.equal(on.fx.eurAoa, 1004.9963); assert.equal(on.rates.AOA.value, 913); assert.equal(on.rates.USD.assumed, true);
  assert.equal(on.conversionCost.pct, null); assert.equal(on.aoaSelected, true);
  const e = (await s.get('/api/fx27?ccy=EUR')).j;
  assert.ok(Math.abs(e.rates.EUR.value - 0.92) < 1e-6, 'EUR pelo livro USDT/EUR das CEX'); assert.ok(e.fxDiff.eurusd && Number.isFinite(e.fxDiff.eurusd.diffPct));
  assert.equal(e.conversionCost.status, 'custo bancário por confirmar');
  const hz = (await s.get('/api/health')).j; assert.equal(hz.v27.fx.status, 'ok'); assert.equal(hz.v27.fx.usdAoa, 913);

  // Angola
  const an = (await s.get('/api/angola27')).j; assert.equal(an.exchanges.find(x => x.id === 'gate-eu').angola, 'PROÍBE'); assert.equal(an.exchanges.find(x => x.id === 'binance').live, 'ok');

  // página 2.7 servida (modo plano)
  for (const p of ['/jet7-ui27.js', '/jet7-ui27.css']) { const r = await fetch(s.base + p); assert.equal(r.status, 200, p); }
  assert.match(await (await fetch(s.base + '/sw.js')).text(), /jet7-static-2\.7\.0/);

  await sleep(500);
  const c = calls(ctl); assert.equal(c.createOrder || 0, 0); assert.equal(c.withdraw || 0, 0); assert.equal(c.transfer || 0, 0); assert.equal(c.cancelOrder || 0, 0);
});

test('2.7.0 integração (TRI27_MODE=simular): regista simulação triangular só com critérios do Autobot (saldo do ativo inicial), sem duplicar, 0 ordens', { timeout: 120000 }, async (t) => {
  const bna = bnaServer(), bnaPort = await bna.ready;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jet7-27b-'));
  const ctl = path.join(dataDir, 'mock-ctl.json'); fs.writeFileSync(ctl, JSON.stringify({ spreadPct: 0, triEdgePct: 2 }));
  const s = startServer({ dataDir, ctl, bnaPort, extra: { TRI27_MODE: 'simular', TRI27_SCAN_SEC: '15', TRI27_FIRST_SEC: '2', FIAT_SCAN_SEC: '3600' } }); t.after(async () => { await s.stop(); await bna.close(); });
  await s.ready;
  const tr = await until(async () => { const j = (await s.get('/api/tri27')).j; return j && j.runs >= 1 ? j : null; }, 20000);
  assert.ok(tr); assert.equal(tr.mode, 'simular');
  const best = tr.opportunities.find(o => o.exchange === 'binance'); assert.ok(best);
  assert.ok(best.autobot, 'critérios do Autobot avaliados'); assert.equal(best.autobot.pass, true, 'falhou: ' + (best.autobot.failed || []).join(','));
  assert.equal(tr.simulated, 1);
  const h = (await s.get('/api/history26?type=triangular&limit=10')).j;
  const rows = (h.rows || h.items || h.list || []);
  assert.ok(rows.length >= 1, 'registo triangular no histórico: ' + JSON.stringify(h).slice(0, 300));
  assert.ok(rows.every(r => (r.mode || r.label || '').toString().toUpperCase() !== 'REAL'), 'simulado nunca como real');
  // segundo ciclo com os mesmos preços → não duplica
  const t2 = await until(async () => { const j = (await s.get('/api/tri27')).j; return j && j.runs >= 2 ? j : null; }, 25000);
  assert.ok(t2); assert.equal(t2.simulated, 1, 'mesmo ciclo e mesmos preços contam uma vez');
  const hh = (await s.get('/api/health')).j; assert.equal(hh.v27.triangular.executable, false); assert.equal(hh.mode.realOrders, false);
  await sleep(300);
  const c = calls(ctl); assert.equal(c.createOrder || 0, 0); assert.equal(c.withdraw || 0, 0); assert.equal(c.transfer || 0, 0); assert.equal(c.cancelOrder || 0, 0);
});
