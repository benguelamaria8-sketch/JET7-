// JET7 2.1 — teste da página (opcional: precisa do jsdom, que NÃO é dependência do servidor).
// Correr: JSDOM_PATH=/caminho/node_modules/jsdom node --test jet7-ui.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
let JSDOM = null;
try { JSDOM = require(process.env.JSDOM_PATH || 'jsdom').JSDOM; } catch (e) {}

const file = fs.existsSync(path.join(__dirname, 'public/index.html')) ? path.join(__dirname, 'public/index.html') : path.join(__dirname, 'index.html');

test('página carrega sem erros, todos os botões têm handler e cliques não rebentam', { skip: !JSDOM && 'jsdom não instalado' }, async () => {
  const html = fs.readFileSync(file, 'utf8');
  const errors = [];
  const dom = new JSDOM(html, {
    runScripts: 'dangerously', pretendToBeVisual: true, url: 'https://jet7.example/',
    beforeParse(w) {
      const orig = w.EventTarget.prototype.addEventListener;
      w.__clicks = new WeakSet();
      w.EventTarget.prototype.addEventListener = function (type, fn, o) { if (type === 'click') w.__clicks.add(this); return orig.call(this, type, fn, o); };
      w.fetch = () => Promise.reject(new Error('sem rede no teste'));
      w.confirm = () => false; w.print = () => {}; w.scrollTo = () => {};
      w.URL.createObjectURL = () => 'blob:teste'; w.URL.revokeObjectURL = () => {};   // o jsdom não implementa (exportar CSV)
      w.Element.prototype.scrollIntoView = function () {};
      w.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {} });
      w.addEventListener('error', ev => errors.push(ev.message || String(ev.error)));
    }
  });
  const w = dom.window;
  w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
  await new Promise(r => setTimeout(r, 300));
  assert.deepEqual(errors, [], 'erros ao carregar: ' + errors.join(' | '));
  const skipAnc = new Set([w.document, w.document.body, w.document.documentElement]);
  const buttons = [...w.document.querySelectorAll('button')];
  const orphan = buttons.filter(b => { for (let el = b; el && !skipAnc.has(el); el = el.parentNode) if (w.__clicks.has(el)) return false; return true; })
    .map(b => b.id || (b.outerHTML.slice(0, 80)));
  assert.deepEqual(orphan, [], 'botões sem handler: ' + orphan.join(' || '));
  // clicar em todos (sem servidor): nenhum erro não tratado
  for (const b of buttons) { try { if (!b.disabled) b.click(); } catch (e) { errors.push((b.id || '?') + ': ' + e.message); } }
  await new Promise(r => setTimeout(r, 300));
  assert.deepEqual(errors, [], 'erros ao clicar: ' + errors.join(' | '));
  // etiquetas de origem
  assert.ok(w.document.querySelectorAll('.x-bd').length >= 15);
  assert.equal(w.document.getElementById('bdMode').textContent, 'SIMULADO');
  assert.ok(!html.includes('PIN demo'));
  assert.ok(w.document.querySelector('#modeSel button[data-m="LIVE"]').disabled, 'LIVE bloqueado no seletor');
  w.close();
});

test('ligado ao servidor (respostas simuladas): painel de Estado mostra LIVE-DEMO como SIMULADO, LIVE bloqueado e alertas', { skip: !JSDOM && 'jsdom não instalado' }, async () => {
  const html = fs.readFileSync(file, 'utf8');
  const health = { ok: true, version: '2.1.0', dryRun: true, mode: { current: 'LIVE_DEMO', label: 'LIVE-DEMO · simulado com capital virtual', realOrders: false, liveBlocked: 'LIVE bloqueado: DRY_RUN=true', simulated: true },
    stopped: false, symbols: ['USDC/USDT'], fiatSymbols: ['USDT/BRL'], activePairs: 2, quotes: { lastQuoteAgeSec: 2, maxQuoteAgeMs: 5000, staleDiscards: 3 }, opportunities: { count: 5, passing: 0, fiatPassing: 1 },
    risk: { pnlToday: -0.5, dailyLossLimit: 10, maxExposurePerExchange: 500, maxConcurrent: 1, lossLimitHit: false }, autobot: { enabled: true, paused: false }, simulation: { dedupe: { skipped: 7, cooldownSec: 300 } },
    storage: 'postgres', db: { ready: true, ok: true }, bootAt: new Date().toISOString(), alerts: [{ level: 'critico', code: 'server_down', message: 'Servidor esteve parado ~8.0 h', count: 1, at: new Date().toISOString(), lastAt: new Date().toISOString() }],
    exchanges: [{ id: 'okx', keys: true, status: 'ok', circuit: 'fechado', latencyMs: 120, lastQuoteAgeSec: 1, errorCount: 0 }, { id: 'mexc', keys: true, status: 'indisponivel', circuit: 'aberto', latencyMs: null, lastQuoteAgeSec: null, errorCount: 9, lastError: '403 Forbidden' }] };
  const autobot = { ok: true, config: { enabled: true, amount: 125 }, state: {}, liveDemo: { capitalPerExchangeUsdt: 125, balances: { okx: { USDT: 125, BRL: 675 } }, stats: { trades: 2, partial: 1, pnl: 0.2 } } };
  const R = { '/api/health': health, '/api/autobot': autobot, '/api/opportunities': { ok: true, opportunities: [] }, '/api/balances': { ok: true, balances: [] }, '/api/history': { ok: true, trades: [{ at: new Date().toISOString(), mode: 'LIVE_DEMO', status: 'dry_run', simFill: 'partial', symbol: 'USDT/BRL', buyExchange: 'okx', sellExchange: 'bitget', amount: 125, netProfit: 0.1 }] } };
  const errors = [];
  const dom = new JSDOM(html, { runScripts: 'dangerously', pretendToBeVisual: true, url: 'https://jet7.example/',
    beforeParse(w) {
      w.fetch = (u) => { const p = new URL(u, 'https://jet7.example').pathname; const body = R[p] || { ok: true }; return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(body)), json: () => Promise.resolve(body) }); };
      w.confirm = () => true; w.Element.prototype.scrollIntoView = function () {}; w.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {} });
      w.addEventListener('error', ev => errors.push(ev.message));
    } });
  const w = dom.window, d = w.document;
  await new Promise(r => setTimeout(r, 200));
  d.querySelector('#mode [data-mode="real"]').click(); d.getElementById('realGo').click();
  d.getElementById('srvTok').value = 'x'.repeat(48); d.getElementById('srvTest').click();
  await new Promise(r => setTimeout(r, 1200));
  assert.deepEqual(errors, []);
  assert.equal(d.getElementById('estOn').hidden, false);
  assert.match(d.getElementById('bdMode').textContent, /SIMULADO · LIVE-DEMO/);
  assert.equal(d.querySelector('#modeSel button[data-m="LIVE_DEMO"]').getAttribute('aria-pressed'), 'true');
  assert.equal(d.querySelector('#modeSel button[data-m="LIVE"]').disabled, true);
  assert.match(d.getElementById('alList').textContent, /parado/);
  assert.match(d.getElementById('exStBody').textContent, /aberto/);
  assert.match(d.getElementById('demoBody').textContent, /okx/);
  assert.match(d.getElementById('histBody').innerHTML, /LIVE-DEMO · PARCIAL/);
  w.close();
});
