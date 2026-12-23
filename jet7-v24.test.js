// JET7 2.4.0 — testes unitários: nível de risco, breaker/retry, filtros, contador 24 h, CORS, oportunidades e página.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const RL = require('./jet7-risklevel');
const BR = require('./jet7-breaker');
const { summarize24h } = require('./jet7-stats24h');
const CO = require('./jet7-cors');
const O24 = require('./jet7-opps24');

// ---------- risco ----------
const CTX = { minNetPct: 0.1, minProfitUsdt: 0, maxQuoteAgeMs: 5000, minDepthQuote: 250, maxSlippagePct: 0.1, balance: () => 1e6, health: () => ({ status: 'ok', recentFailures: 0 }) };
const good = { kind: 'simultanea', symbol: 'USDC/USDT', buyExchange: 'okx', sellExchange: 'kucoin', amount: 125, invest: 125, netPct: 0.2, netProfit: 0.25, depthQuote: 5000, slippagePct: 0.001, quoteAgeMs: 300, meetsMin: true, rejected: [],
  needBuy: { coin: 'USDT', amount: 125 }, needSell: { coin: 'USDC', amount: 125 } };

test('risco: rota boa = baixo e executável', () => {
  const r = RL.assessRoute(good, CTX);
  assert.equal(r.level, 'baixo'); assert.equal(r.executable, true); assert.equal(r.status, 'executável'); assert.equal(r.reason, null);
  assert.ok(r.riskAdjNet > 0 && r.riskAdjNet <= 0.25);
});
test('risco: líquido abaixo do mínimo nunca é executável', () => {
  const r = RL.assessRoute({ ...good, netPct: 0.05, netProfit: 0.06 }, CTX);
  assert.equal(r.executable, false); assert.match(r.reason, /abaixo do mínimo/);
});
test('risco: sem saldo / saldo desconhecido / saldo não verificado bloqueiam', () => {
  assert.match(RL.assessRoute(good, { ...CTX, balance: (ex, c) => (c === 'USDC' ? 10 : 1e6) }).reasons.join('|'), /saldo insuficiente na kucoin/);
  assert.match(RL.assessRoute(good, { ...CTX, balance: () => null }).reasons.join('|'), /saldo desconhecido/);
  const nb = { ...CTX }; delete nb.balance;
  assert.equal(RL.assessRoute(good, nb).executable, false);
});
test('risco: dados desatualizados e falta de liquidez bloqueiam e sobem o nível', () => {
  const st = RL.assessRoute({ ...good, quoteAgeMs: 9000 }, CTX);
  assert.equal(st.executable, false); assert.ok(st.reasons.includes('dados desatualizados')); assert.notEqual(st.level, 'baixo');
  const liq = RL.assessRoute({ ...good, depthQuote: 100 }, CTX);
  assert.equal(liq.executable, false); assert.ok(liq.reasons.includes('sem liquidez suficiente'));
  const both = RL.assessRoute({ ...good, depthQuote: 100, quoteAgeMs: 9000 }, CTX);
  assert.equal(both.level, 'alto');
});
test('risco: corretora degradada/indisponível, transferência e emergência', () => {
  const dg = RL.assessRoute(good, { ...CTX, health: id => ({ status: id === 'okx' ? 'degradada' : 'ok', recentFailures: 3 }) });
  assert.equal(dg.executable, false); assert.match(dg.reasons.join('|'), /okx degradada/);
  const ind = RL.assessRoute(good, { ...CTX, health: () => ({ status: 'indisponivel' }) });
  assert.equal(ind.level, 'alto');
  const tx = RL.assessRoute({ ...good, needsTransfer: true }, CTX);
  assert.equal(tx.executable, false); assert.match(tx.reasons.join('|'), /transferência/);
  assert.equal(RL.assessRoute(good, { ...CTX, killSwitch: true }).executable, false);
  const rf = RL.assessRoute(good, { ...CTX, health: () => ({ status: 'ok', recentFailures: 2 }) });
  assert.ok(rf.score > RL.assessRoute(good, CTX).score);
});
test('risco: tempo estimado e ordenação por líquido ajustado ao risco', () => {
  assert.equal(RL.estTimeSec({ latBuyMs: 500, latSellMs: 1000 }), 3);
  assert.equal(RL.estTimeSec({ latBuyMs: 500, latSellMs: 500, transferSec: 100 }), 102);
  const a = { id: 'a', risk: RL.assessRoute({ ...good, netProfit: 0.30, depthQuote: 260 }, CTX) };   // mais lucro, livro fino
  const b = { id: 'b', risk: RL.assessRoute({ ...good, netProfit: 0.28 }, CTX) };                     // pouco menos lucro, risco baixo
  assert.deepEqual(RL.rankRoutes([a, b]).map(x => x.id), ['b', 'a']);
  assert.equal(RL.levelOf(10), 'baixo'); assert.equal(RL.levelOf(30), 'médio'); assert.equal(RL.levelOf(60), 'alto');
  assert.equal(RL.normLevel('medio'), 'médio'); assert.equal(RL.normLevel('xyz'), null);
});

// ---------- filtros ----------
test('filtros: corretora, par, stablecoin, rentabilidade, liquidez, risco, executáveis, tipo', () => {
  const mk = (o) => ({ ...o, risk: RL.assessRoute({ ...good, ...o }, CTX) });
  const list = [
    mk({ id: 1, symbol: 'USDC/USDT', buyExchange: 'okx', sellExchange: 'kucoin', netPct: 0.2, depthQuote: 5000, kind: 'simultanea' }),
    mk({ id: 2, symbol: 'USDT/BRL', buyExchange: 'bybit', sellExchange: 'bitget', netPct: 0.15, depthQuote: 900, kind: 'fiat' }),
    mk({ id: 3, symbol: 'USDT/BRL', buyExchange: 'binance', sellExchange: 'okx', netPct: 0.05, depthQuote: 100, kind: 'fiat' })
  ];
  const ids = f => RL.filterRoutes(list, f).map(o => o.id);
  assert.deepEqual(ids({ exchange: 'okx' }), [1, 3]);
  assert.deepEqual(ids({ symbol: 'usdt/brl' }), [2, 3]);
  assert.deepEqual(ids({ stable: 'USDC' }), [1]);
  assert.deepEqual(ids({ minNetPct: 0.12 }), [1, 2]);
  assert.deepEqual(ids({ minDepth: 800 }), [1, 2]);
  assert.deepEqual(ids({ risk: 'baixo' }), [1, 2]);
  assert.deepEqual(ids({ onlyExecutable: true }), [1, 2]);
  assert.deepEqual(ids({ kind: 'fiat' }), [2, 3]);
  assert.deepEqual(ids({}), [1, 2, 3]);
  const q = O24.parseQuery({ exchange: 'OKX', symbol: 'usdc/usdt', minNetPct: '0.1', risk: 'medio', onlyExecutable: '1', kind: 'hack', stable: '<script>' });
  assert.equal(q.exchange, 'okx'); assert.equal(q.symbol, 'USDC/USDT'); assert.equal(q.minNetPct, 0.1); assert.equal(q.risk, 'médio'); assert.equal(q.onlyExecutable, true); assert.equal(q.kind, null); assert.equal(q.stable, null);
});

// ---------- breaker / retry ----------
test('retry: repete erros transitórios com backoff e desiste nos definitivos', async () => {
  const sleeps = []; let n = 0;
  const r = await BR.retry(async () => { n++; if (n < 3) { const e = new Error('okx GET https://x RequestTimeout after 15000 ms'); throw e; } return 'ok'; }, { retries: 2, baseMs: 100, sleep: ms => { sleeps.push(ms); }, random: () => 0.5 });
  assert.equal(r, 'ok'); assert.equal(n, 3); assert.deepEqual(sleeps, [100, 200]);
  let m = 0;
  class InvalidOrder extends Error {}
  await assert.rejects(BR.retry(async () => { m++; throw new InvalidOrder('bad'); }, { retries: 3, sleep: () => {} }));
  assert.equal(m, 1);
  let k = 0;
  await assert.rejects(BR.retry(async () => { k++; throw new Error('ETIMEDOUT'); }, { retries: 2, sleep: () => {} }), /ETIMEDOUT/);
  assert.equal(k, 3);
});
test('retry: classificação (403 Akamai sim; chave inválida não; ordens nunca)', () => {
  class AuthenticationError extends Error {} class PermissionDenied extends AuthenticationError {} class NetworkError extends Error {} class RequestTimeout extends NetworkError {}
  assert.equal(BR.isRetryableError(new PermissionDenied('mexc 403 Access Denied <html> Reference #18.abc akamai')), true);
  assert.equal(BR.isRetryableError(new AuthenticationError('Invalid API key')), false);
  assert.equal(BR.isRetryableError(new RequestTimeout('x')), true);
  assert.equal(BR.isRetryableError(new Error('503 Service Unavailable')), true);
  assert.equal(BR.isRetryableError(new Error('insufficient balance')), false);
  assert.ok(BR.backoffMs(5, 250, 1500, () => 0.5) <= 1500);
});
test('ExchangeHealth: degradada após N falhas na janela e volta sozinha; memória limitada', () => {
  let t = 1e6; const h = new BR.ExchangeHealth({ degradeAfter: 3, windowMs: 60000, recoverMs: 120000, now: () => t });
  h.failure('mexc', new Error('403')); t += 1000; h.failure('mexc', new Error('403'));
  assert.equal(h.status('mexc'), 'ok');
  t += 1000; h.failure('mexc', new Error('403'));
  assert.equal(h.status('mexc'), 'degradada'); assert.equal(h.snapshot('mexc').health, 'degradada');
  t += 119000; assert.equal(h.isDegraded('mexc'), true);
  t += 2000; assert.equal(h.isDegraded('mexc'), false); assert.equal(h.status('mexc'), 'ok');
  // falhas espaçadas (fora da janela) não degradam
  h.failure('okx', 'x'); t += 70000; h.failure('okx', 'x'); t += 70000; h.failure('okx', 'x');
  assert.equal(h.status('okx'), 'ok');
  for (let i = 0; i < 500; i++) h.failure('gate', 'e');
  assert.ok(h.s.get('gate').fails.length <= 6);
  const e = BR.healthFromEnv({ DEGRADE_AFTER: '5', DEGRADE_WINDOW_SEC: '30', DEGRADE_RECOVER_SEC: '60' });
  assert.deepEqual(e.config(), { degradeAfter: 5, windowSec: 30, recoverSec: 60 });
  assert.deepEqual(BR.retryOptsFromEnv({}), { retries: 2, baseMs: 250, maxMs: 1500 });
});

// ---------- contador 24 h ----------
test('contador 24 h: soma USDT/BRL (fiat_sim) no total e separa fiat_transfer_sim', () => {
  const now = Date.parse('2026-12-22T18:00:00Z'), at = h => new Date(now - h * 3600000).toISOString();
  const rows = [
    { at: at(1), type: 'fiat_sim', status: 'dry_run', symbol: 'USDT/BRL', netProfit: 0.5 },
    { at: at(2), type: 'fiat_sim', status: 'dry_run', symbol: 'USDT/BRL', netProfit: 0.25 },
    { at: at(3), type: 'fiat_transfer_sim', status: 'dry_run', symbol: 'USDT/BRL', netProfit: -0.4 },
    { at: at(3), type: 'fiat_transfer_sim', status: 'dry_run', symbol: 'USDT/BRL', netProfit: 0.1 },
    { at: at(4), status: 'dry_run', symbol: 'USDC/USDT', buyExchange: 'okx', sellExchange: 'kucoin', netProfit: 0.1 },
    { at: at(4), type: 'rebalance', status: 'dry_run', netProfit: -0.05 },
    { at: at(30), type: 'fiat_sim', status: 'dry_run', netProfit: 9 },          // mais de 24 h: fora
    { at: at(1), type: 'fiat_sim', status: 'dry_run', netProfit: 7, source: 'client' }   // cliente: fora
  ];
  const s = summarize24h(rows, { now });
  assert.equal(s.fiat.sims, 2); assert.equal(s.fiat.profit, 0.75);
  assert.equal(s.cexProfit, 0.05);
  assert.equal(s.totalProfit, 0.8);                      // antes da 2.4.0 dava 0,05 (ignorava o fiat)
  assert.equal(s.fiatTransfer.sims, 2); assert.equal(s.fiatTransfer.profit, -0.3); assert.equal(s.fiatTransfer.positive, 1); assert.equal(s.fiatTransfer.includedInTotal, false);
  assert.equal(s.totalSims, 3);
  assert.equal(summarize24h([], { now }).totalProfit, 0);
});

// ---------- CORS ----------
test('CORS: por omissão só a própria origem do Render e a mesma origem; lista configurável; * só explícito', () => {
  const cfg = CO.parseOrigins({ RENDER_EXTERNAL_URL: 'https://jet7-server-olic.onrender.com' });
  assert.equal(cfg.any, false); assert.deepEqual(cfg.origins, ['https://jet7-server-olic.onrender.com']);
  const req = host => ({ headers: { host } });
  assert.equal(CO.isAllowed('https://jet7-server-olic.onrender.com', req('x'), cfg), true);
  assert.equal(CO.isAllowed('https://evil.example', req('jet7-server-olic.onrender.com'), cfg), false);
  assert.equal(CO.isAllowed('http://localhost:8080', req('localhost:8080'), cfg), true);       // mesma origem (local)
  assert.equal(CO.isAllowed(undefined, req('x'), cfg), true);                                  // sem Origin (curl/servidor)
  const c2 = CO.parseOrigins({ CORS_ORIGINS: 'https://a.example, https://b.example/' });
  assert.equal(CO.isAllowed('https://b.example', req('x'), c2), true); assert.equal(CO.isAllowed('https://c.example', req('x'), c2), false);
  assert.equal(CO.parseOrigins({ CORS_ORIGINS: '*' }).any, true);
  assert.equal(CO.parseOrigins({ ALLOWED_ORIGINS: 'https://old.example' }).origins[0], 'https://old.example');
  assert.equal(CO.parseOrigins({ CORS_ORIGINS: 'https://n.example', ALLOWED_ORIGINS: '*' }).any, false);   // CORS_ORIGINS tem prioridade
  const d = CO.corsDelegate(cfg); let out;
  d({ headers: { origin: 'https://evil.example', host: 'jet7-server-olic.onrender.com' } }, (e, o) => { out = o; }); assert.equal(out.origin, false);
  d({ headers: { origin: 'https://jet7-server-olic.onrender.com', host: 'x' } }, (e, o) => { out = o; }); assert.equal(out.origin, 'https://jet7-server-olic.onrender.com');
});

// ---------- oportunidades 2.4 ----------
test('opps24: normaliza rotas reais do scanner, nada inventado, melhor rota e etiqueta SIMULADO', () => {
  const now = Date.now();
  const cex = [{ id: 'USDC/USDT:okx>kucoin', symbol: 'USDC/USDT', buyExchange: 'okx', sellExchange: 'kucoin', amount: 125, buyPrice: 0.9995, sellPrice: 1.0008, grossPct: 0.13, netPct: 0.12, netProfit: 0.15, depthQuote: 8000, slippagePct: 0.001, quoteAgeMs: 200, computedAt: now,
    preview: { invest: 124.94, feesTotal: 0.02, meetsMin: true, rejected: [] } }];
  const fiat = [{ type: 'fiat', id: 'FIAT:USDT/BRL:bybit>bitget', symbol: 'USDT/BRL', fiat: 'BRL', buyExchange: 'bybit', sellExchange: 'bitget', amount: 125, buyPrice: 6.1, sellPrice: 6.12, grossPct: 0.33, netPct: 0.05, netProfit: 0.06,
    fees: { buy: 0.001, sell: 0.001 }, rebalanceUsdtPerOp: 0.01, depthQuote: 61000, slippagePct: 0.002, quoteAgeMs: 300, computedAt: now, meetsMin: false, rejected: ['líquido 0.05% < mínimo 0.1%'] }];
  const fiatTx = { 'USDT/BRL': { at: new Date(now - 60000).toISOString(), symbol: 'USDT/BRL', buyExchange: 'bybit', sellExchange: 'bitget', usdt: 125, buyAvg: 6.1, sellAvg: 6.13, netPct: 0.2, netUsdt: 0.25, grossPct: 0.4, feesFiat: 3, network: 'BEP20', meetsMin: true } };
  const routes = O24.buildRoutes({ cex, fiat, fiatTx, now, simulated: true, transferSec: 100, latency: () => 300, assessCtx: { ...CTX, balance: () => 1e6 } });
  assert.equal(routes.length, 3);
  const c = routes.find(o => o.kind === 'simultanea'), f = routes.find(o => o.kind === 'fiat'), t = routes.find(o => o.kind === 'fiat_transfer');
  assert.equal(c.risk.executable, true); assert.equal(c.label, 'SIMULADO'); assert.equal(c.invest, 124.94); assert.equal(c.feesTotal, 0.02);
  assert.equal(f.risk.executable, false); assert.ok(Math.abs(f.depthQuote - 61000 / 6.11) < 1e-6);
  assert.equal(t.risk.executable, false); assert.equal(t.slippagePct, null); assert.equal(t.depthQuote, null); assert.ok(t.estTimeSec >= 100);
  const b = O24.bestRoute(routes);
  assert.equal(b.symbol, 'USDC/USDT'); assert.equal(b.executable, true); assert.equal(b.label, 'SIMULADO');
  // sem rota executável: mostra a de maior líquido, marcada como não executável e com motivo
  const b2 = O24.bestRoute(O24.buildRoutes({ cex: [], fiat, fiatTx, now, simulated: true, assessCtx: CTX }));
  assert.equal(b2.executable, false); assert.ok(b2.reason);
  assert.equal(O24.bestRoute([]), null);
});

// ---------- página ----------
test('página: maker escondido em modo cliente, UI 2.4 em ficheiros à parte, service worker 2.4', () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  assert.match(html, /function cliOn\(\)/);
  assert.match(html, /!cliOn\(\) \? '<button class="btn btn--ghost" type="button" data-rmaker=/);
  assert.match(html, /<script src="\/jet7-ui24\.js" defer><\/script>/);
  assert.match(html, /href="\/jet7-ui24\.css"/);
  assert.match(html, /id="j24Bar"/); assert.match(html, /id="j24Ops"/);
  const js = fs.readFileSync(path.join(__dirname, 'jet7-ui24.js'), 'utf8');
  assert.match(js, /\/api\/best-route/); assert.match(js, /\/api\/opps24/);
  assert.doesNotMatch(js, /method:\s*"POST"|execute/i, 'a UI 2.4 só lê (GET), nunca executa');
  const sw = fs.readFileSync(path.join(__dirname, 'sw.js'), 'utf8');
  assert.match(sw, /jet7-static-2\.[4567]\.0/); assert.match(sw, /\/jet7-ui24\.js/);   // 2.5.0: a cache sobe de versão a cada release
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
  assert.match(pkg.version, /^2\.[4567]\.0$/);
  const srv = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  assert.match(srv, /const VERSION = '2\.[4567]\.0'/);
  assert.doesNotMatch(srv, /cors\(\{ origin: ALLOWED_ORIGINS/);
});
