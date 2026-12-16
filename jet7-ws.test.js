// Testes do gestor de WebSockets (cliente ccxt.pro simulado: queda, reconexão, livro parado, limite, memória)
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createWsManager, backoffDelay } = require('./jet7-ws');

const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 2000) { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await wait(5); } return false; }

// cliente simulado: mode = ok | fail | hang
class MockClient {
  constructor(id, shared) { this.id = id; this.shared = shared; this.calls = 0; this.pending = new Set(); this.closed = false; shared.created.push(this); }
  watchOrderBook(sym) {
    this.calls++; this.shared.calls++;
    const mode = this.shared.mode(this.id, sym, this);
    if (mode === 'bad') return Promise.reject(Object.assign(new Error(this.id + ' does not have market symbol ' + sym), { name: 'BadSymbol' }));
    if (mode === 'fail') return new Promise((_, rej) => setTimeout(() => rej(new Error('NetworkError: ligação caiu')), 2));
    if (mode === 'hang') return new Promise((res, rej) => { const p = { res, rej }; this.pending.add(p); });
    return new Promise(res => setTimeout(() => res({ bids: [[0.9999, 1000, 0]], asks: [[1.0001, 900, 0]], timestamp: Date.now(), symbol: sym }), 3));
  }
  async close() { this.closed = true; for (const p of this.pending) p.rej(new Error('connection closed by client')); this.pending.clear(); }
}
function mk(opts = {}, modeFn = () => 'ok') {
  const shared = { created: [], calls: 0, mode: modeFn };
  const restCalls = [];
  const m = createWsManager({
    enabled: true, manualTick: true, staleMs: 60, restartAfterMs: 150, restCacheMs: 0, maxRssMB: 0,
    backoff: { baseMs: 5, maxMs: 40, factor: 2, jitter: 0.5 }, log: { warn() {} },
    createClient: id => new MockClient(id, shared),
    restFetch: async (ex, sym) => { restCalls.push(ex + '|' + sym); return { bids: [[0.99, 1]], asks: [[1.01, 1]], timestamp: Date.now() }; },
    ...opts
  });
  return { m, shared, restCalls };
}

test('backoff exponencial com jitter e teto', () => {
  const o = { baseMs: 1000, maxMs: 60000, factor: 2, jitter: 0.5 };
  assert.strictEqual(backoffDelay(1, o, () => 0), 500);
  assert.strictEqual(backoffDelay(1, o, () => 1), 1000);
  assert.strictEqual(backoffDelay(3, o, () => 1), 4000);
  assert.strictEqual(backoffDelay(3, o, () => 0), 2000);
  assert.strictEqual(backoffDelay(20, o, () => 1), 60000);   // teto
  for (let i = 0; i < 100; i++) { const d = backoffDelay(4, o); assert.ok(d >= 4000 && d <= 8000); }
});

test('WS_ENABLED=false por omissão: getBook usa só REST e não cria clientes', async () => {
  const shared = { created: [] };
  const m = createWsManager({ env: {}, createClient: () => { shared.created.push(1); return {}; }, restFetch: async () => ({ bids: [[1, 1]], asks: [[1.1, 1]], timestamp: 5 }) });
  assert.strictEqual(m.config.enabled, false);
  const b = await m.getBook('okx', 'USDC/USDT');
  assert.strictEqual(b.source, 'rest');
  assert.strictEqual(shared.created.length, 0);
  assert.strictEqual(createWsManager({ env: { WS_ENABLED: 'true' } }).config.enabled, true);
});

test('livro WS fresco -> source ws; formato {bids, asks, ts, source}', async () => {
  const { m, restCalls } = mk();
  const first = await m.getBook('okx', 'USDC/USDT');            // 1.ª chamada: ainda sem WS -> REST e subscreve
  assert.strictEqual(first.source, 'rest');
  assert.ok(await until(() => m.status().live === 1));
  const b = await m.getBook('okx', 'USDC/USDT');
  assert.strictEqual(b.source, 'ws');
  assert.deepStrictEqual(Object.keys(b).sort(), ['asks', 'bids', 'source', 'ts']);
  assert.deepStrictEqual(b.bids[0], [0.9999, 1000]);
  assert.strictEqual(restCalls.length, 1);
  await m.stop();
});

test('queda e reconexão com backoff: falha 3x, volta a ligar, conta reconexões', async () => {
  let fails = 3;
  const { m } = mk({}, () => (fails-- > 0 ? 'fail' : 'ok'));
  m.subscribe('binance', 'USDC/USDT');
  assert.ok(await until(() => m.status().live === 1, 3000), 'devia reconectar');
  const st = m.status();
  assert.strictEqual(st.stats.errors, 3);
  assert.strictEqual(st.stats.reconnects, 1);
  assert.strictEqual(st.books[0].attempt, 0);
  assert.strictEqual(st.books[0].state, 'live');
  await m.stop();
});

test('livro parado (stale) -> recurso automático a REST; depois reinício da ligação e volta a WS', async () => {
  let phase = 'ok';
  const { m, shared, restCalls } = mk({}, () => phase);
  m.subscribe('bybit', 'USDC/USDT');
  assert.ok(await until(() => m.status().live === 1));
  phase = 'hang';                                                  // a corretora deixa de enviar atualizações
  await wait(90);                                                  // > staleMs
  const b = await m.getBook('bybit', 'USDC/USDT');
  assert.strictEqual(b.source, 'rest', 'livro parado tem de ir a REST');
  assert.ok(restCalls.length >= 1);
  await m.tick();
  assert.strictEqual(m.status().stats.staleEvents, 1);
  await wait(120);                                                 // > restartAfterMs
  phase = 'ok';
  await m.tick();                                                  // fecha a ligação: o watch pendente é rejeitado
  assert.strictEqual(m.status().stats.restarts, 1);
  assert.ok(shared.created[0].closed);
  assert.ok(await until(() => m.status().live === 1, 3000), 'devia voltar a WS após reinício');
  assert.strictEqual((await m.getBook('bybit', 'USDC/USDT')).source, 'ws');
  assert.ok(shared.created.length >= 2, 'novo cliente criado');
  await m.stop();
});

test('limite de símbolos: acima de maxSymbols não subscreve (fica em REST)', async () => {
  const { m } = mk({ maxSymbols: 2 });
  assert.ok(m.subscribe('okx', 'USDC/USDT').ok);
  assert.ok(m.subscribe('okx', 'FDUSD/USDT').ok);
  const r = m.subscribe('okx', 'DAI/USDT');
  assert.strictEqual(r.ok, false); assert.strictEqual(r.reason, 'limit');
  assert.strictEqual(m.subscribe('kraken', 'USDC/USDT').reason, 'exchange_not_enabled');
  const b = await m.getBook('okx', 'DAI/USDT');
  assert.strictEqual(b.source, 'rest');
  assert.strictEqual(m.status().subscriptions, 2);
  assert.ok(m.status().stats.rejectedLimit >= 2);
  await m.stop();
});

test('memória acima do limite -> WS desliga sozinho e passa a REST', async () => {
  let rss = 100;
  const { m } = mk({ maxRssMB: 400, memory: () => ({ rssMB: rss, heapUsedMB: 1, heapTotalMB: 1, externalMB: 0 }) });
  m.subscribe('okx', 'USDC/USDT');
  assert.ok(await until(() => m.status().live === 1));
  await m.tick(); assert.strictEqual(m.status().enabled, true);
  rss = 450; await m.tick();
  const st = m.status();
  assert.strictEqual(st.enabled, false);
  assert.ok(st.stats.memDisabledAt);
  assert.strictEqual((await m.getBook('okx', 'USDC/USDT')).source, 'rest');
});

test('stop() termina os ciclos e fecha clientes; start() retoma', async () => {
  const { m, shared } = mk({}, () => 'hang');
  m.subscribe('okx', 'USDC/USDT');
  await wait(20);
  await m.stop();
  assert.ok(shared.created.every(c => c.closed));
  assert.strictEqual(m.status().books[0].state, 'stopped');
  shared.mode = () => 'ok';
  await m.start();
  assert.ok(await until(() => m.status().live === 1));
  await m.stop();
});

test('erro do REST quando não há livro WS é propagado (sem livro inventado)', async () => {
  const m = createWsManager({ enabled: false, restFetch: async () => { throw new Error('timeout'); } });
  await assert.rejects(() => m.getBook('okx', 'USDC/USDT'), /timeout/);
});

test('par inexistente na corretora (BadSymbol): não insiste, liberta o lugar e fica em REST', async () => {
  const { m, shared } = mk({ maxSymbols: 1 }, (id, sym) => (sym === 'XXX/USDT' ? 'bad' : 'ok'));
  m.subscribe('okx', 'XXX/USDT');
  assert.ok(await until(() => m.status().unsupported.length === 1));
  const calls = shared.calls; await wait(50);
  assert.strictEqual(shared.calls, calls, 'sem novas tentativas');
  assert.strictEqual(m.subscribe('okx', 'XXX/USDT').reason, 'unsupported');
  assert.strictEqual((await m.getBook('okx', 'XXX/USDT')).source, 'rest');
  assert.ok(m.subscribe('okx', 'USDC/USDT').ok, 'o lugar ficou livre');
  assert.strictEqual(m.status().stats.errors, 0);
  await m.stop();
});

test('2.2-C: onError/onLive avisam o servidor (disjuntor) nas quedas e na reconexão; getBook cai para REST', async () => {
  let n = 0; const errs = [], lives = [];
  const { m, restCalls } = mk({ onError: (ex, e) => errs.push(ex + ':' + e.message), onLive: ex => lives.push(ex) }, () => (n++ < 3 ? 'fail' : 'ok'));
  const b = await m.getBook('binance', 'USDC/USDT');
  assert.strictEqual(b.source, 'rest');                       // sem livro WS -> REST
  assert.ok(await until(() => lives.length >= 1, 3000), 'reconectou');
  assert.ok(errs.length >= 3 && errs.every(x => x.startsWith('binance:')), 'cada queda informa o servidor');
  assert.ok(restCalls.length >= 1);
  await m.stop();
});
