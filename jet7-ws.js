// JET7 2.2 — livros de ordens por WebSocket (ccxt.pro) com recurso automático a REST.
// - um ciclo watchOrderBook por (corretora, par), reconexão com backoff exponencial + jitter
// - deteção de livro parado (stale): getBook passa a REST; se TODOS os livros de uma corretora ficarem parados
//   demasiado tempo, a ligação dessa corretora é fechada e reaberta (o watch pendente é rejeitado e o ciclo reconecta)
// - limite de símbolos (WS_MAX_SYMBOLS), medição de memória e corte automático se o RSS passar WS_MAX_RSS_MB
// - WS_ENABLED=false por omissão: getBook usa só REST (comportamento igual ao da 2.1)
// Clientes WS são só públicos (nunca recebem chaves de API).
'use strict';

const DEFAULT_EXCHANGES = ['binance', 'okx', 'bybit'];
const bool = (v, d) => (v == null || v === '' ? d : !/^(0|false|no|off|nao|não)$/i.test(String(v).trim()));
const numEnv = (v, d) => (v != null && v !== '' && isFinite(Number(v)) ? Number(v) : d);
const short = e => String((e && e.message) || e || '').replace(/(apiKey|secret|signature|passphrase|token)=([^&\s"']+)/gi, '$1=***').slice(0, 160);

// atraso n.º `attempt` (1, 2, 3…): base·factor^(n−1), máx. maxMs, com jitter ±jitter (0–1) — "equal jitter"
function backoffDelay(attempt, { baseMs = 1000, maxMs = 60000, factor = 2, jitter = 0.5 } = {}, rnd = Math.random) {
  const exp = Math.min(maxMs, baseMs * Math.pow(factor, Math.max(0, attempt - 1)));
  const j = Math.max(0, Math.min(1, jitter));
  return Math.round(exp * (1 - j) + exp * j * rnd());
}

function spotOpts(id) {
  const o = { defaultType: 'spot', fetchMarkets: { types: ['spot'] }, fetchMargins: false };
  if (id === 'binance') o.fetchCurrencies = false;
  return o;
}

function mem() {
  const m = process.memoryUsage();
  const mb = x => Math.round(x / 1048576 * 10) / 10;
  return { rssMB: mb(m.rss), heapUsedMB: mb(m.heapUsed), heapTotalMB: mb(m.heapTotal), externalMB: mb(m.external) };
}

/**
 * createWsManager(opts)
 *  ccxt          módulo ccxt (usa ccxt.pro[id]); nos testes um mock
 *  createClient  (id) => cliente com watchOrderBook/close (substitui ccxt.pro)
 *  restFetch     async (ex, sym) => {bids, asks, timestamp}  (recurso REST; ex.: bookOf do server.js)
 *  enabled       WS ligado (omissão: env WS_ENABLED, senão false)
 *  sharedMarkets async (id) => objeto markets já carregado (ex.: ensureMarkets(client(id)) do server.js)
 *  onError       (ex, err, sym) => void  — erro/queda de WS (2.2-C: alimenta o disjuntor do servidor)
 *  onLive        (ex, sym) => void       — o livro voltou a chegar por WS
 */
function createWsManager(o = {}) {
  const env = o.env || process.env;
  const cfg = {
    enabled: o.enabled != null ? !!o.enabled : bool(env.WS_ENABLED, false),
    exchanges: o.exchanges || (env.WS_EXCHANGES ? env.WS_EXCHANGES.split(',').map(s => s.trim().toLowerCase()).filter(Boolean) : DEFAULT_EXCHANGES),
    maxSymbols: o.maxSymbols != null ? o.maxSymbols : numEnv(env.WS_MAX_SYMBOLS, 12),       // total de (corretora, par)
    depth: o.depth != null ? o.depth : numEnv(env.WS_DEPTH, 20),
    staleMs: o.staleMs != null ? o.staleMs : numEnv(env.WS_STALE_MS, 15000),                // livro mais velho que isto -> REST
    restartAfterMs: o.restartAfterMs != null ? o.restartAfterMs : numEnv(env.WS_RESTART_MS, 45000), // tudo parado há isto -> fecha e reabre
    restCacheMs: o.restCacheMs != null ? o.restCacheMs : 3000,
    maxRssMB: o.maxRssMB != null ? o.maxRssMB : numEnv(env.WS_MAX_RSS_MB, 420),             // acima disto o WS desliga-se sozinho
    watchdogMs: o.watchdogMs != null ? o.watchdogMs : 5000,
    backoff: { baseMs: 1000, maxMs: 60000, factor: 2, jitter: 0.5, ...(o.backoff || {}) }
  };
  const log = o.log || console;
  const now = o.now || Date.now;
  const sleep = o.sleep || (ms => new Promise(r => { const t = setTimeout(r, ms); if (t.unref) t.unref(); }));
  const rnd = o.random || Math.random;
  const memFn = o.memory || mem;
  const keepSymbols = o.keepSymbols || null;     // função opcional: () => array de pares a manter nos mercados

  const clients = new Map();   // ex -> cliente ccxt.pro
  const subs = new Map();      // 'ex|sym' -> estado
  const restCache = new Map(); // 'ex|sym' -> { at, p }
  const unsupported = new Set(); // 'ex|sym' que a corretora não tem
  const stats = { unsupported: 0, wsHits: 0, restHits: 0, restErrors: 0, staleEvents: 0, reconnects: 0, restarts: 0, errors: 0, rejectedLimit: 0, memDisabledAt: null, lastError: null };
  let running = cfg.enabled, watchdog = null;

  function makeClient(id) {
    if (o.createClient) return o.createClient(id);
    const C = o.ccxt && o.ccxt.pro && o.ccxt.pro[id];
    if (!C) throw new Error(`ccxt.pro não suporta ${id}`);
    const ex = new C({ enableRateLimit: true, timeout: 15000, options: spotOpts(id) });
    // mercados leves: só spot e só os pares subscritos (a lista completa de mercados é o que pesa na memória)
    let loading = null;
    const origLoad = ex.loadMarkets.bind(ex);
    ex.loadMarkets = async (reload = false) => {
      if (ex.markets && !reload) return ex.markets;
      if (!loading) loading = (async () => {
        // reutiliza os mercados já carregados pelo cliente REST do servidor (evita 2.ª cópia em memória)
        if (o.sharedMarkets) { const mk = await o.sharedMarkets(id); if (mk && Object.keys(mk).length) { ex.setMarkets(Object.values(mk)); return ex.markets; } }
        let list = id === 'binance' ? await ex.fetchMarkets({ showPermissionSets: false }) : await ex.fetchMarkets();
        const want = new Set([...subs.values()].filter(s => s.ex === id).map(s => s.sym).concat(keepSymbols ? keepSymbols() : []));
        const mk = list.filter(m => m && m.spot !== false && want.has(m.symbol)); list = null;
        if (!mk.length) return origLoad(reload);
        ex.setMarkets(mk); if (global.gc) global.gc();
        return ex.markets;
      })().finally(() => { loading = null; });
      return loading;
    };
    return ex;
  }
  function clientOf(id) { let c = clients.get(id); if (!c) { c = makeClient(id); clients.set(id, c); } return c; }

  // ---------- ciclo por par ----------
  async function loop(s) {
    while (running && !s.stopped) {
      try {
        const c = clientOf(s.ex);
        if (s.attempt > 0 && c.markets && !c.markets[s.sym]) c.markets = undefined;   // par novo depois da 1.ª carga
        const ob = await c.watchOrderBook(s.sym, cfg.depth);
        if (s.stopped || !running) break;
        const t = now();
        s.book = { bids: (ob.bids || []).slice(0, cfg.depth).map(l => [l[0], l[1]]), asks: (ob.asks || []).slice(0, cfg.depth).map(l => [l[0], l[1]]), ts: ob.timestamp || t };
        s.recvAt = t; s.updates++;
        if (s.state !== 'live') { if (s.attempt > 0) stats.reconnects++; s.state = 'live'; if (o.onLive) { try { o.onLive(s.ex, s.sym); } catch (e2) {} } }
        s.attempt = 0; s.lastError = null;
      } catch (e) {
        if (s.stopped || !running) break;
        // par que a corretora não tem: não insiste (liberta o lugar e fica sempre em REST)
        if (/BadSymbol|does not have market symbol|not support(ed)? symbol/i.test(String(e && (e.constructor && e.constructor.name) + ' ' + (e && e.message)))) {
          s.stopped = true; s.state = 'unsupported'; s.lastError = short(e); stats.unsupported++;
          subs.delete(s.ex + '|' + s.sym); unsupported.add(s.ex + '|' + s.sym);
          return;
        }
        s.attempt++; s.errors++; stats.errors++;
        if (o.onError) { try { o.onError(s.ex, e, s.sym); } catch (e2) {} }   // 2.2-C: o servidor liga isto ao disjuntor
        s.state = 'reconnecting'; s.lastError = short(e); stats.lastError = `${s.ex} ${s.sym}: ${s.lastError}`;
        const d = backoffDelay(s.attempt, cfg.backoff, rnd);
        s.nextRetryAt = now() + d;
        await sleep(d);
      }
    }
    s.state = 'stopped';
  }

  function subscribe(ex, sym) {
    ex = String(ex).toLowerCase();
    const k = ex + '|' + sym;
    if (subs.has(k)) return { ok: true, existing: true };
    if (unsupported.has(k)) return { ok: false, reason: 'unsupported' };
    if (!cfg.exchanges.includes(ex)) return { ok: false, reason: 'exchange_not_enabled' };
    if (subs.size >= cfg.maxSymbols) { stats.rejectedLimit++; return { ok: false, reason: 'limit' }; }
    const s = { ex, sym, state: 'connecting', book: null, recvAt: 0, attempt: 0, errors: 0, updates: 0, stopped: false, lastError: null, subscribedAt: now(), staleSince: null };
    subs.set(k, s);
    if (running) { s.promise = loop(s); ensureWatchdog(); }
    return { ok: true };
  }
  async function unsubscribe(ex, sym) {
    const k = String(ex).toLowerCase() + '|' + sym, s = subs.get(k); if (!s) return false;
    s.stopped = true; subs.delete(k);
    const c = clients.get(s.ex);
    if (c && typeof c.unWatchOrderBook === 'function') { try { await c.unWatchOrderBook(sym); } catch (e) {} }
    return true;
  }

  const isFresh = s => !!(s && s.book && now() - s.recvAt <= cfg.staleMs);

  // ---------- vigilância: livros parados, memória ----------
  async function tick() {
    const t = now();
    const byEx = new Map();
    for (const s of subs.values()) {
      if (s.book && !isFresh(s)) { if (!s.staleSince) { s.staleSince = t; stats.staleEvents++; } }
      else if (isFresh(s)) s.staleSince = null;
      const arr = byEx.get(s.ex) || []; arr.push(s); byEx.set(s.ex, arr);
    }
    // corretora com todos os livros parados (ou nunca recebidos) há restartAfterMs -> fecha a ligação
    for (const [ex, arr] of byEx) {
      const allStuck = arr.every(s => t - Math.max(s.recvAt, s.subscribedAt) > cfg.restartAfterMs && s.state !== 'reconnecting');
      if (allStuck && clients.has(ex)) await restartExchange(ex, 'stale');
    }
    const m = memFn();
    if (cfg.maxRssMB > 0 && m.rssMB > cfg.maxRssMB && running) {
      stats.memDisabledAt = new Date(t).toISOString();
      log.warn && log.warn(`[ws] RSS ${m.rssMB} MB > ${cfg.maxRssMB} MB — WebSocket desligado, a usar REST`);
      await stop();
    }
  }
  async function restartExchange(ex, why) {
    const c = clients.get(ex); if (!c) return;
    clients.delete(ex); stats.restarts++;
    for (const s of subs.values()) if (s.ex === ex) s.subscribedAt = now();   // conta de novo o tempo até ao próximo reinício
    try { if (typeof c.close === 'function') await c.close(); } catch (e) {}
    log.warn && log.warn(`[ws] ${ex}: ligação reiniciada (${why})`);
  }
  function ensureWatchdog() {
    if (watchdog || o.manualTick) return;
    watchdog = setInterval(() => { tick().catch(() => {}); }, cfg.watchdogMs);
    if (watchdog.unref) watchdog.unref();
  }

  // ---------- API principal ----------
  async function restBook(ex, sym) {
    if (!o.restFetch) throw new Error('sem livro WS fresco e sem recurso REST');
    const k = ex + '|' + sym, c = restCache.get(k);
    if (c && now() - c.at < cfg.restCacheMs) return c.p;
    const p = Promise.resolve(o.restFetch(ex, sym)).then(ob => ({
      bids: (ob.bids || []).slice(0, cfg.depth), asks: (ob.asks || []).slice(0, cfg.depth), ts: ob.timestamp || ob.fetchedAt || now(), source: 'rest'
    }));
    restCache.set(k, { at: now(), p });
    p.catch(() => { restCache.delete(k); stats.restErrors++; });
    if (restCache.size > 300) for (const [kk, v] of restCache) if (now() - v.at > 10000) restCache.delete(kk);
    return p;
  }
  // getBook(ex, sym) -> { bids, asks, ts, source: 'ws'|'rest' }. Subscreve automaticamente (até ao limite).
  async function getBook(ex, sym, { subscribe: sub = true } = {}) {
    ex = String(ex).toLowerCase();
    if (running) {
      const s = subs.get(ex + '|' + sym);
      if (isFresh(s)) { stats.wsHits++; return { bids: s.book.bids, asks: s.book.asks, ts: s.book.ts, source: 'ws' }; }
      if (!s && sub) subscribe(ex, sym);
    }
    stats.restHits++;
    return restBook(ex, sym);
  }

  async function start() { if (running) return; running = true; for (const s of subs.values()) { s.stopped = false; s.attempt = 0; s.promise = loop(s); } ensureWatchdog(); }
  async function stop() {
    running = false;
    if (watchdog) { clearInterval(watchdog); watchdog = null; }
    const cs = [...clients.values()]; clients.clear();
    await Promise.all(cs.map(c => (typeof c.close === 'function' ? Promise.resolve(c.close()).catch(() => {}) : null)));
    // espera (no máx. 2 s) que os ciclos terminem; temporizador sem unref para o processo não sair a meio do stop()
    let tm; const cap = new Promise(r => { tm = setTimeout(r, 2000); });
    await Promise.race([Promise.all([...subs.values()].map(s => s.promise).filter(Boolean)), cap]); clearTimeout(tm);
  }

  function status() {
    const list = [...subs.values()].map(s => ({ exchange: s.ex, symbol: s.sym, state: s.state, fresh: isFresh(s), ageMs: s.book ? now() - s.recvAt : null,
      updates: s.updates, errors: s.errors, attempt: s.attempt, lastError: s.lastError }));
    return { enabled: running, configured: cfg.enabled, exchanges: cfg.exchanges, maxSymbols: cfg.maxSymbols, staleMs: cfg.staleMs, maxRssMB: cfg.maxRssMB,
      subscriptions: list.length, unsupported: [...unsupported], live: list.filter(x => x.fresh).length, memory: memFn(), stats: { ...stats }, books: list };
  }

  return { getBook, subscribe, unsubscribe, start, stop, status, tick, restartExchange, config: cfg, _subs: subs };
}

module.exports = { createWsManager, backoffDelay, spotOpts, memoryUsage: mem, DEFAULT_EXCHANGES };
