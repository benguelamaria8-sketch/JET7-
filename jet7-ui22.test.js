// JET7 2.2 — testes da página (jsdom): Executive Dashboard e secções novas. O painel antigo continua (jet7-ui.test.js).
// Correr: JSDOM_PATH=/caminho/node_modules/jsdom node --test jet7-ui22.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
let JSDOM = null;
try { JSDOM = require(process.env.JSDOM_PATH || 'jsdom').JSDOM; } catch (e) {}
const file = fs.existsSync(path.join(__dirname, 'public/index.html')) ? path.join(__dirname, 'public/index.html') : path.join(__dirname, 'index.html');
const wait = ms => new Promise(r => setTimeout(r, ms));

test('offline: dashboard no topo com todos os valores INDISPONÍVEL; painel antigo intacto; botões novos sem erros', { skip: !JSDOM && 'jsdom não instalado' }, async () => {
  const html = fs.readFileSync(file, 'utf8');
  const errors = [], toasts = [];
  const dom = new JSDOM(html, { runScripts: 'dangerously', pretendToBeVisual: true, url: 'https://jet7.example/',
    beforeParse(w) { w.fetch = () => Promise.reject(new Error('sem rede')); w.confirm = () => { throw new Error('confirm não devia ser chamado offline'); };
      w.Element.prototype.scrollIntoView = function () {}; w.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {} });
      w.addEventListener('error', ev => errors.push(ev.message)); } });
  const w = dom.window, d = w.document;
  w.JET7.toast = m => toasts.push(m);
  await wait(300);
  assert.deepEqual(errors, []);
  const main = d.querySelector('main');
  const sections = [...main.querySelectorAll(':scope > section')].map(s => s.id);
  assert.equal(sections[0], 'x22', 'Executive Dashboard é a primeira secção');
  for (const id of ['estado', 'cotacoes', 'oportunidades', 'autobot', 'historico', 'config', 'planos', 'admin']) assert.ok(d.getElementById(id), 'secção antiga ' + id + ' mantida');
  const cards = [...d.querySelectorAll('#x22Grid .x22-c')];
  assert.ok(cards.length >= 11);
  for (const k of ['Capital total', 'Disponível', 'Lucro REALIZADO', 'Lucro ESTIMADO', 'Rentabilidade diária', 'Oportunidades', 'Operações concluídas', 'Risco atual', 'Corretoras', 'Autobot', 'Serviços'])
    assert.ok(cards.some(c => c.dataset.k === k), 'cartão ' + k);
  assert.ok(cards.every(c => c.querySelector('[data-label]').dataset.label === 'INDISPONÍVEL'), 'offline = INDISPONÍVEL');
  for (const id of ['x22-scanner', 'x22-risk', 'x22-sim', 'x22-cap', 'x22-st', 'x22-perf', 'x22-intel', 'x22-audit']) assert.ok(d.getElementById(id), id);
  for (const id of ['x22Refresh', 'scRefresh', 'rkEmg', 'rkRelease', 'rkRefresh', 'simRun', 'capRefresh', 'stRefresh', 'pfRefresh', 'inRefresh', 'auRefresh', 'auCsv']) { d.getElementById(id).click(); }
  await wait(100);
  assert.deepEqual(errors, []);
  assert.ok(toasts.filter(t => /Ligue o servidor/.test(t)).length >= 10, 'cada botão pede a ligação ao servidor');
  // telemóvel: grelha responsiva e tabelas com scroll horizontal
  assert.match(html, /\.x22-grid \{ display: grid; grid-template-columns: repeat\(auto-fit, minmax\(160px, 1fr\)\)/);
  assert.match(html, /@media \(max-width: 560px\) \{ \.x22-grid/);
  assert.ok([...d.querySelectorAll('#x22 table')].every(t => t.parentElement.classList.contains('x-tw')));
  assert.ok(d.querySelector('meta[name="viewport"]'));
  w.close();
});

test('ligado ao servidor (respostas simuladas): etiquetas REAL/SIMULADO/INDISPONÍVEL, emergência com confirmação, simulador, scanner e CSV', { skip: !JSDOM && 'jsdom não instalado' }, async () => {
  const html = fs.readFileSync(file, 'utf8');
  const health = { ok: true, version: '2.2.0', dryRun: true, mode: { current: 'LIVE_DEMO', label: 'LIVE-DEMO', realOrders: false, liveBlocked: 'LIVE bloqueado: DRY_RUN=true', simulated: true }, stopped: false, symbols: ['USDC/USDT'], fiatSymbols: [], activePairs: 1, quotes: {}, opportunities: {}, risk: {}, autobot: { enabled: true }, simulation: { dedupe: {} }, storage: 'postgres', db: { ready: true }, alerts: [], exchanges: [] };
  const exec = { ok: true, version: '2.2.0', mode: { current: 'LIVE_DEMO', realOrders: false, label: 'SIMULADO' },
    capital: { total: { value: 4000, label: 'REAL', note: 'saldos reais' }, available: { value: 3900, label: 'REAL' } },
    profit: { realized: { value: 0, label: 'REAL', note: 'nenhuma ordem real hoje' }, estimated: { value: 1.2345, label: 'SIMULADO', kind: 'ESTIMADO' }, simulated: { value: 0.5, label: 'SIMULADO' }, last24hSimulated: { value: 0.7, label: 'SIMULADO' } },
    dailyReturnPct: { value: null, label: 'INDISPONÍVEL' }, opportunities: { total: { value: 12, label: 'SIMULADO' }, executable: { value: 2, label: 'SIMULADO' }, at: new Date().toISOString(), kind: 'ESTIMADO' },
    completed: { real: { value: 0, label: 'REAL' }, simulated: { value: 3, label: 'SIMULADO' } }, risk: { level: { value: 'baixo', label: 'REAL' }, lossLimitUsedPct: { value: 0, label: 'SIMULADO' }, killSwitch: false, orphans: 0 },
    exchanges: { ok: { value: 3, label: 'REAL' }, total: 5, list: [{ id: 'okx', status: 'ok' }, { id: 'binance', status: 'indisponivel' }] }, autobot: { enabled: true, paused: false, stopped: false, label: 'SIMULADO', lastAction: { message: 'Nenhuma rota acima do mínimo' } },
    services: { database: { value: 'postgres OK', label: 'REAL' }, ws: { value: 'desligado (REST)', label: 'REAL' }, scanner: { value: null, label: 'INDISPONÍVEL' } } };
  let killed = false;
  const risk = () => ({ ok: true, level: killed ? 'bloqueado' : 'baixo', killSwitch: { active: killed, reason: killed ? 'painel' : null }, state: { dailyPnl: 0, consecutiveLosses: 0, orphans: [] }, config: { dailyLossLimit: 10, maxCapitalPerOp: 200, maxSlippagePct: 0.1, maxQuoteAgeMs: 5000 }, recentDecisions: [{ at: new Date().toISOString(), type: 'cex', route: 'okx→kucoin USDC/USDT', allowed: false, reasons: ['Cotação antiga'] }] });
  const R = { '/api/health': health, '/api/executive': exec, '/api/autobot': { ok: true, config: {}, state: {} }, '/api/opportunities': { ok: true, opportunities: [] }, '/api/history': { ok: true, trades: [] }, '/api/balances': { ok: true, balances: [] },
    '/api/scanner': { ok: true, label: 'ESTIMADO', status: { at: new Date().toISOString() }, counts: { total: 2, cex: 1, triangular: 1, executable: 1 }, exchanges: ['binance', 'okx', 'bybit'], opportunities: [{ kind: 'cex', symbol: 'USDC/USDT', buyExchange: 'okx', sellExchange: 'bybit', netPct: 0.12, netProfit: 0.06, risk: { score: 20 }, executable: true }] },
    '/api/sim': { ok: true, label: 'SIMULADO', symbol: 'USDC/USDT', buyExchange: 'binance', sellExchange: 'okx', predicted: { pnl: 0.1, pnlPct: 0.1 }, possible: { pnl: 0.05 }, quoteAgeMs: 120 },
    '/api/capital': { ok: true, realLabel: 'REAL', virtualLabel: 'SIMULADO', real: { totalUsd: 4000, freeUsd: 3900, byExchange: { okx: { totalUsd: 4000, freeUsd: 3900, pct: 100 } } }, virtual: { totalUsd: 250, freeUsd: 250, byExchange: { okx: { totalUsd: 250, freeUsd: 250, pct: 100 } }, unpriced: [] }, note: 'nunca somados' },
    '/api/stables': { ok: true, at: new Date().toISOString(), everyMin: 15, stables: [{ coin: 'USDC', mid: 0.9999, deviationPct: 0.01, exchanges: 3, riskLevel: 'baixo', riskScore: 5 }] },
    '/api/perf': { ok: true, snapshots: 3, history7d: { trades: 4, netPnl: 0.2, winRatePct: 75, maxDrawdown: 0.01 }, backtest: [{ name: 'mínimo 0.1%', trades: 2, netPnl: 0.1, winRatePct: 50, maxDrawdown: 0 }] },
    '/api/intel': { ok: true, lines: ['Oportunidades analisadas: 2', 'Análise estatística consultiva: não executa nem autoriza operações.'] },
    '/api/audit': { ok: true, totals: { real: { n: 0, pnlRealized: 0 }, simulated: { n: 1, pnlSimulated: 0.05 }, estimated: { pnlEstimated: 0.06 } }, entries: [{ at: new Date().toISOString(), mode: 'SIMULADO', symbol: 'USDC/USDT', exchanges: ['okx', 'bybit'], status: 'dry_run', pnlEstimated: 0.06, pnlRealized: 0.05, pnlRealizedLabel: 'SIMULADO' }] } };
  const calls = [], errors = [];
  let confirmAnswer = false;
  const dom = new JSDOM(html, { runScripts: 'dangerously', pretendToBeVisual: true, url: 'https://jet7.example/',
    beforeParse(w) {
      w.fetch = (u, o = {}) => {
        const url = new URL(u, 'https://jet7.example'), p = url.pathname; calls.push({ p, q: url.search, method: o.method || 'GET', body: o.body ? JSON.parse(o.body) : null, auth: o.headers && o.headers.Authorization });
        if (p === '/api/risk/emergency') { killed = JSON.parse(o.body).action === 'engage'; }
        let body = p === '/api/risk/status' || p === '/api/risk/emergency' ? risk() : (R[p] || { ok: true });
        const text = p === '/api/audit' && url.search.includes('format=csv') ? 'id,at,mode\nop_1,2026-12-15,SIMULADO\n' : JSON.stringify(body);
        return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(text), json: () => Promise.resolve(body) });
      };
      w.confirm = () => confirmAnswer; w.Element.prototype.scrollIntoView = function () {}; w.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {} });
      w.URL.createObjectURL = () => 'blob:teste'; w.URL.revokeObjectURL = () => {};
      w.addEventListener('error', ev => errors.push(ev.message));
    } });
  const w = dom.window, d = w.document;
  await wait(200);
  d.querySelector('#mode [data-mode="real"]').click(); d.getElementById('realGo').click();
  d.getElementById('srvTok').value = 'x'.repeat(48); d.getElementById('srvTest').click();
  await wait(1500);
  assert.deepEqual(errors, []);
  assert.ok(calls.some(c => c.p === '/api/executive'), 'pediu /api/executive depois de ligar');
  const card = k => d.querySelector('#x22Grid .x22-c[data-k="' + k + '"]');
  const lab = k => card(k).querySelector('[data-label]');
  assert.equal(lab('Capital total').dataset.label, 'REAL'); assert.match(card('Capital total').querySelector('.fig').textContent, /4[\s.  ]?000/);
  assert.equal(lab('Lucro REALIZADO').dataset.label, 'REAL');
  assert.equal(lab('Lucro ESTIMADO').dataset.label, 'SIMULADO'); assert.equal(lab('Lucro ESTIMADO').textContent, 'SIMULADO · ESTIMADO', 'estimado nunca aparece como REAL');
  assert.equal(lab('Rentabilidade diária').dataset.label, 'INDISPONÍVEL'); assert.equal(card('Rentabilidade diária').querySelector('.fig').textContent, '—');
  assert.equal(lab('Serviços').dataset.label, 'INDISPONÍVEL', 'serviço em falha aparece INDISPONÍVEL');
  assert.equal(d.getElementById('x22Bd').textContent, 'SIMULADO · LIVE_DEMO');
  assert.match(d.getElementById('scBody').textContent, /okx→bybit/);
  assert.match(d.getElementById('capBody').innerHTML, /REAL[\s\S]*SIMULADO/);
  assert.match(d.getElementById('auBody').innerHTML, /SIMULADO/);
  assert.match(d.getElementById('inList').textContent, /consultiva/);
  // emergência: cancelar na confirmação não envia nada
  const n0 = calls.filter(c => c.p === '/api/risk/emergency').length;
  confirmAnswer = false; d.getElementById('rkEmg').click(); await wait(100);
  assert.equal(calls.filter(c => c.p === '/api/risk/emergency').length, n0, 'sem confirmação não há pedido');
  confirmAnswer = true; d.getElementById('rkEmg').click(); await wait(300);
  const em = calls.filter(c => c.p === '/api/risk/emergency');
  assert.equal(em.length, n0 + 1); assert.equal(em[em.length - 1].method, 'POST'); assert.equal(em[em.length - 1].body.action, 'engage'); assert.match(em[em.length - 1].auth, /^Bearer x{48}$/);
  assert.match(d.getElementById('rkBd').textContent, /EMERGÊNCIA ATIVA/);
  d.getElementById('rkRelease').click(); await wait(300);
  assert.equal(calls.filter(c => c.p === '/api/risk/emergency').pop().body.action, 'release');
  // simulador
  d.getElementById('simQty').value = '250'; d.getElementById('simRun').click(); await wait(300);
  const sc = calls.filter(c => c.p === '/api/sim').pop(); assert.equal(sc.method, 'POST'); assert.equal(sc.body.qty, 250); assert.equal(sc.body.buy, 'binance');
  assert.match(d.getElementById('simOut').textContent, /SIMULADO[\s\S]*Nenhuma ordem enviada/);
  // filtros do scanner e CSV
  d.getElementById('scMin').value = '0.05'; d.getElementById('scExec').checked = true; d.getElementById('scRefresh').click(); await wait(200);
  assert.match(calls.filter(c => c.p === '/api/scanner').pop().q, /minNetPct=0\.05&executable=1/);
  d.getElementById('auCsv').click(); await wait(200);
  assert.ok(calls.some(c => c.p === '/api/audit' && /format=csv/.test(c.q)), 'CSV pedido ao servidor');
  // as rotas novas só usam GET (exceto simulação e emergência)
  const posts = calls.filter(c => c.method === 'POST').map(c => c.p).filter(p => !['/api/risk/emergency', '/api/sim'].includes(p));
  assert.ok(posts.every(p => !/^\/api\/(scanner|capital|stables|perf|intel|audit|executive)/.test(p)), 'nada de POST nas rotas de leitura');
  assert.deepEqual(errors, []);
  w.close();
});
