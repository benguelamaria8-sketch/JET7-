// JET7 2.6.0 — integração local: arranca o servidor (DRY_RUN=true, sem BD) com Binance/Bybit simuladas (jet7-test-mock.js)
// e verifica: livro de ofertas com profundidade/spread, candles, negociações, simulação de compra/venda registada como
// SIMULADO, autenticação de dono e limite de pedidos nas rotas novas, histórico paginado e filtrado (trades + jet7_exec_ops),
// CSV com coluna REAL/SIMULADO, dashboard sem misturar realizado e simulado — e que NENHUM createOrder/cancelOrder/
// withdraw/transfer é chamado. Nenhuma ordem real é enviada.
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
    AUTOBOT_DEFAULT_ENABLED: 'false', EXEC_CONFIRM_POLL_MS: '100', EXEC_CONFIRM_TIMEOUT_SEC: '5', EXEC_STEP_TIMEOUT_SEC: '10', MAX_CONCURRENT_ORDERS: '3', WS_ENABLED: 'false',
    HISTORY26_CSV_PER_MIN: '2', HISTORY26_CACHE_SEC: '2' };
  const child = spawn(process.execPath, ['--expose-gc', '--require', path.join(__dirname, 'jet7-test-mock.js'), 'server.js'], { cwd: __dirname, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
  const base = `http://127.0.0.1:${port}`;
  const ready = (async () => { for (let i = 0; i < 160; i++) { try { const r = await fetch(base + '/ping'); if (r.ok) return; } catch (e) {} await sleep(250); } throw new Error('servidor não arrancou: ' + out.slice(-800)); })();
  const req = async (method, p, body, headers = {}, raw = false) => {
    const r = await fetch(base + p, { method, headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    if (raw) return { status: r.status, text: await r.text(), headers: r.headers };
    let j = null; try { j = await r.json(); } catch (e) {}
    return { status: r.status, j };
  };
  const stop = async () => { if (child.exitCode != null) return; child.kill('SIGTERM'); for (let i = 0; i < 40 && child.exitCode == null; i++) await sleep(100); if (child.exitCode == null) child.kill('SIGKILL'); await sleep(200); };
  return { base, child, ready, req, stop, log: () => out };
}
async function until(fn, ms, every = 300) { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(every); } return null; }

test('2.6.0 integração: livro/spot só leitura, simulação, histórico paginado/filtrado, CSV REAL/SIMULADO, dashboard, 0 ordens reais', { timeout: 240000 }, async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jet7-26-'));
  const ctl = path.join(dataDir, 'mock-ctl.json'); fs.writeFileSync(ctl, JSON.stringify({ spreadPct: 1 }));
  const s = startServer({ dataDir, ctl }); t.after(() => s.stop());
  await s.ready;

  const h = (await s.req('GET', '/api/health')).j;
  assert.equal(h.version, '2.7.0'); assert.equal(h.dryRun, true); assert.equal(h.mode.realOrders, false); assert.equal(h.v26.realOrders, false);

  // autenticação de dono nas rotas novas
  for (const p of ['/api/market26/meta', '/api/market26/book?exchange=binance&symbol=USDC/USDT', '/api/history26', '/api/history26.csv', '/api/dash26']) {
    const r = await fetch(s.base + p); assert.equal(r.status, 401, p + ' sem token');
  }
  // meta: pares suportados, botão real desativado, WebSockets desligados
  const meta = (await s.req('GET', '/api/market26/meta')).j;
  assert.equal(meta.realOrders, false); assert.equal(meta.realButton.enabled, false); assert.equal(meta.ws.enabled, false);
  assert.deepEqual(meta.exchanges.map(e => e.id), ['binance', 'bybit']); assert.ok(meta.exchanges[0].symbols.includes('USDC/USDT'));
  // livro: profundidade, acumulado, spread
  const b = await s.req('GET', '/api/market26/book?exchange=binance&symbol=USDC/USDT&depth=10');
  assert.equal(b.status, 200); assert.equal(b.j.bids.length, 10); assert.equal(b.j.asks.length, 10);
  assert.ok(b.j.summary.bestAsk > b.j.summary.bestBid); assert.ok(b.j.summary.spreadPct > 0);
  assert.equal(b.j.bids[9].cumBase, 500000); assert.equal(b.j.label, 'REAL');
  assert.equal((await s.req('GET', '/api/market26/book?exchange=okx&symbol=USDC/USDT')).status, 400, 'corretora fora da lista');
  assert.equal((await s.req('GET', '/api/market26/book?exchange=binance&symbol=BTC/USDT')).status, 400, 'par fora dos configurados');
  // candles e negociações (dados diretos da corretora simulada)
  const o = (await s.req('GET', '/api/market26/ohlcv?exchange=bybit&symbol=USDC/USDT&timeframe=15m&limit=30')).j;
  assert.equal(o.available, true); assert.equal(o.candles.length, 30); assert.equal(o.candles[0].length, 6);
  const tr = (await s.req('GET', '/api/market26/trades?exchange=bybit&symbol=USDC/USDT&limit=20')).j;
  assert.equal(tr.available, true); assert.equal(tr.trades.length, 20); assert.ok(tr.trades[0].t >= tr.trades[1].t);
  // simulação de compra (mercado) e venda (limitada) — registo SIMULADO, nunca ordem real
  const sb = (await s.req('POST', '/api/market26/simulate', { exchange: 'binance', symbol: 'USDC/USDT', side: 'buy', type: 'market', amount: 120000, record: true })).j;
  assert.equal(sb.ok, true); assert.equal(sb.simulated, true); assert.equal(sb.realOrder, false); assert.equal(sb.immediate.levelsUsed, 3); assert.ok(sb.slippagePct > 0); assert.ok(sb.total > sb.immediate.notional);
  assert.equal(sb.recorded.label, 'SIMULADO');
  const ss = (await s.req('POST', '/api/market26/simulate', { exchange: 'bybit', symbol: 'USDC/USDT', side: 'sell', type: 'limit', price: 2, amount: 10 })).j;
  assert.equal(ss.immediate.qty, 0); assert.equal(ss.resting.qty, 10); assert.equal(ss.recorded, undefined);
  assert.equal((await s.req('GET', '/api/market26/sims')).j.sims.length, 1);

  // duas operações simuladas pelo motor 2.5 (LIVE-DEMO) para encher o histórico
  for (const amount of [40, 60]) {
    const r = await s.req('POST', '/api/ops', { buyExchange: 'binance', sellExchange: 'bybit', symbol: 'USDC/USDT', amount }, { 'Idempotency-Key': 'v26-' + amount });
    assert.ok([200, 202].includes(r.status), JSON.stringify(r.j)); const id = r.j.opId;
    const op = await until(async () => { const x = await s.req('GET', '/api/ops/' + id); return x.j && x.j.op && x.j.op.terminal ? x.j.op : null; }, 60000, 200);
    assert.ok(op, 'operação terminou'); assert.equal(op.simulated, true);
  }
  await sleep(2200);   // cache curta do histórico (HISTORY26_CACHE_SEC=2)
  const all = (await s.req('GET', '/api/history26?limit=100')).j;
  const execRows = all.rows.filter(r => r.opId && r.opId.startsWith('op25-'));
  assert.equal(new Set(execRows.map(r => r.opId)).size, execRows.length, 'cada operação 2.5 aparece uma só vez');
  assert.ok(execRows.length >= 2); assert.ok(execRows.every(r => r.mode === 'SIMULADO'));
  const done = execRows.find(r => r.status === 'concluida');
  assert.ok(done, 'há uma concluída'); assert.ok(done.fees > 0 && done.gross > done.net, 'bruto > líquido, taxas separadas');
  // paginação e filtros
  const p1 = (await s.req('GET', '/api/history26?limit=1&page=1')).j, p2 = (await s.req('GET', '/api/history26?limit=1&page=2')).j;
  assert.equal(p1.rows.length, 1); assert.equal(p2.rows.length, 1); assert.notEqual(p1.rows[0].id, p2.rows[0].id); assert.equal(p1.total, all.total); assert.ok(p1.pages >= 2);
  assert.equal((await s.req('GET', '/api/history26?mode=REAL')).j.total, 0, 'nenhuma operação real');
  assert.equal((await s.req('GET', '/api/history26?exchange=binance')).j.total, all.total);
  assert.equal((await s.req('GET', '/api/history26?from=2099-01-01')).j.total, 0);
  assert.ok((await s.req('GET', '/api/history26?status=concluida')).j.rows.every(r => r.status === 'concluida'));
  // resumos: realizado 0, simulado > 0 e separado
  const sum = (await s.req('GET', '/api/history26/summary')).j;
  assert.equal(sum.realized.net, 0); assert.equal(sum.totals.real.n, 0); assert.ok(sum.totals.simulated.n >= 1); assert.ok(sum.totals.simulated.fees > 0);
  assert.ok(sum.daily.length >= 1 && sum.weekly.length >= 1 && sum.monthly.length >= 1); assert.ok(sum.byExchange.some(x => x.exchange === 'bybit')); assert.ok(sum.byStable.some(x => x.stable === 'USDC'));
  // CSV com filtros e coluna REAL/SIMULADO
  const csv = await s.req('GET', '/api/history26.csv?mode=SIMULADO', null, {}, true);
  assert.equal(csv.status, 200); assert.match(csv.headers.get('content-type'), /text\/csv/);
  const lines = csv.text.trim().split('\n'), head = lines[0].replace(/^\ufeff/, '').split(',');
  for (const c of ['modo', 'bruto', 'taxas', 'liquido']) assert.ok(head.includes(c), c);
  assert.equal(lines.length - 1, all.total); assert.ok(lines.slice(1).every(l => l.split(',')[head.indexOf('modo')] === 'SIMULADO'));
  assert.equal((await s.req('GET', '/api/history26.csv?mode=REAL', null, {}, true)).text.trim().split('\n').length, 1, 'só cabeçalho');
  // limite de pedidos do CSV (HISTORY26_CSV_PER_MIN=2)
  const lim = await s.req('GET', '/api/history26.csv', null, {}, true); assert.equal(lim.status, 429);
  // dashboard
  await sleep(1500);
  const d = (await s.req('GET', '/api/dash26')).j;
  assert.equal(d.profit.realized.value, 0); assert.equal(d.profit.realized.label, 'REAL');
  assert.equal(d.profit.simulated.label, 'SIMULADO'); assert.ok(d.profit.simulated.n >= 1);
  assert.equal(d.operations.real.value, 0); assert.equal(d.capital.virtual.tag, 'LIVE-DEMO'); assert.ok(d.capital.virtual.total.value > 0);
  assert.equal(d.connections.list.length, 2); assert.equal(d.balances.list.length, 2);
  assert.ok(d.balances.list.every(x => ['REAL', 'A LER'].includes(x.label)));
  assert.ok(d.capitalCurve.simulated.length >= 1); assert.equal(d.capitalCurve.real.length, 0);
  const ex = (await s.req('GET', '/api/exchange-health')).j; assert.deepEqual(d.connections.list.map(x => x.id), ex.exchanges.map(x => x.id));
  // a página e os ficheiros novos são servidos
  const ui = await fetch(s.base + '/jet7-ui26.js'); assert.equal(ui.status, 200); assert.match(await ui.text(), /JET7_UI26/);
  assert.equal((await fetch(s.base + '/jet7-ui26.css')).status, 200);

  await s.stop(); await sleep(300);
  const c = calls(ctl);
  assert.equal(c.createOrder || 0, 0, 'nenhum createOrder'); assert.equal(c.cancelOrder || 0, 0, 'nenhum cancelOrder');
  assert.equal(c.withdraw || 0, 0, 'nenhum withdraw'); assert.equal(c.transfer || 0, 0, 'nenhum transfer');
  assert.ok((c.fetchTrades || 0) >= 1 && (c.fetchOHLCV || 0) >= 1, 'leituras feitas na corretora simulada');
});
