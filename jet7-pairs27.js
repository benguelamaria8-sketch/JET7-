'use strict';
// JET7 2.7.0 — pares de stablecoins (USDS em vez de DAI, EURC) e fiat (USDT/EUR, USDT/USD), configuráveis por variáveis de ambiente.
// Regra: NUNCA presumir que um par existe. Cada corretora é confirmada pelo seu próprio loadMarkets (mercado spot, ativo).
// Pares inexistentes ou inativos são ignorados (não entram em rotas). Binance e Bybit só se verificam no servidor (Render):
// o sandbox de desenvolvimento recebe 451/403 — aceita-se o que o loadMarkets disser lá.
// Este módulo só LÊ mercados. Nunca envia ordens, levantamentos nem transferências.

const SYM_RE = /^[A-Z0-9]{2,12}\/[A-Z0-9]{2,12}$/;
const OFF_RE = /^(none|off|false|0|nenhum)$/i;

// lista "A/B,C/D" → ['A/B','C/D']; não definida → omissão; vazia/none/off → []
function parseSymbols(raw, def) {
  if (raw === undefined || raw === null) return def.slice();
  const s = String(raw).trim();
  if (!s || OFF_RE.test(s)) return [];
  return [...new Set(s.split(',').map(x => x.trim().toUpperCase()).filter(x => SYM_RE.test(x)))];
}
function parseList(raw, def, re = /^[A-Za-z0-9]{2,12}$/) {
  if (raw === undefined || raw === null) return def.slice();
  const s = String(raw).trim();
  if (!s || OFF_RE.test(s)) return [];
  return [...new Set(s.split(',').map(x => x.trim()).filter(x => re.test(x)))];
}

const DEFAULTS = {
  stableSymbols: ['USDS/USDT', 'EURC/USDC'],               // USDS/USDT entra nas rotas CEX–CEX (se existir em ≥2 corretoras); EURC/USDC só serve a triangulares
  fiatSymbols: ['USDT/EUR', 'USDT/USD'],                    // USDT/fiat no livro spot, só simulação (como USDT/BRL)
  triAssets: ['USDT', 'USDC', 'EURC', 'EUR', 'USD', 'USDS'],
  triStart: ['USDT'],
  // MEXC fora por omissão: 403 Akamai intermitente e símbolos invertidos/ambíguos (EUR/USDT, USD/USDT, USD/USDC) — ativar com TRI27_EXCHANGES
  triExcludeDefault: ['mexc']
};

// factos lidos a 22/12/2026 no sandbox (ccxt fetchMarkets, spot). SÓ REFERÊNCIA para a página/README: o motor usa o loadMarkets de cada corretora.
const SNAPSHOT_2026_12_22 = {
  readAt: '2026-12-22',
  source: 'ccxt fetchMarkets (spot) a partir do sandbox; Binance 451 e Bybit 403 → por verificar no Render',
  pairs: {
    'USDC/USDT': { okx: 'sim', kucoin: 'sim', gate: 'sim', bitget: 'sim', mexc: 'sim', binance: '?', bybit: '?' },
    'USDS/USDT': { okx: 'sim', kucoin: 'sim', gate: 'sim', bitget: 'inativo', mexc: 'inativo', binance: '?', bybit: '?' },
    'USDT/EUR': { okx: 'sim', kucoin: 'sim', bitget: 'sim', gate: 'não', mexc: 'não (lista EUR/USDT, símbolo invertido)', binance: '?', bybit: '?' },
    'USDT/USD': { okx: 'sim', bitget: 'sim', kucoin: 'não', gate: 'inativo', mexc: 'não (lista USD/USDT, símbolo invertido)', binance: '?', bybit: '?' },
    'USDC/EUR': { okx: 'sim', kucoin: 'sim', bitget: 'sim', mexc: 'sim', gate: 'não', binance: '?', bybit: '?' },
    'EURC/USDC': { okx: 'sim', kucoin: 'não', gate: 'não', bitget: 'não', mexc: 'não', binance: '?', bybit: '?' },
    'EURC/USDT': { okx: 'não', kucoin: 'não', gate: 'não', bitget: 'não', mexc: 'não', binance: '?', bybit: '?' },
    'DAI/USDT': { okx: 'não', kucoin: 'não', gate: 'não', bitget: 'não', mexc: 'não', binance: '?', bybit: '?' }
  }
};

const NOTES = {
  dai: 'DAI não foi acrescentado: não há mercado DAI/USDT em OKX, KuCoin, Gate, Bitget nem MEXC (lido a 22/12/2026). O DAI migrou para USDS; o JET7 usa USDS/USDT onde existe (OKX, KuCoin, Gate). Para tentar DAI à mesma, acrescente DAI/USDT a STABLE27_SYMBOLS — o motor confirma por loadMarkets e ignora onde não existir.',
  eurc: 'EURC só tem um mercado nas corretoras lidas: EURC/USDC na OKX. Com um só mercado não há arbitragem entre corretoras, e o EURC não fecha nenhum ciclo de 3 pernas (precisava de EURC/EUR ou EURC/USDT na mesma corretora). O ciclo USDT→USDC→EURC→EUR→USDT tem 4 pernas e falta-lhe o par EURC/EUR. O motor triangular mostra o EURC como "sem ciclo fechado" até a corretora abrir um segundo mercado.',
  binanceBybit: 'Binance e Bybit não se conseguem ler fora do servidor (451/403). No Render, o loadMarkets de cada uma decide: o que não existir é ignorado.',
  mexc: 'MEXC: 403 intermitente (Akamai) e símbolos invertidos (EUR/USDT, USD/USDT). Não entra no motor triangular por omissão; USDT/EUR e USDT/USD da MEXC não são usados (o par lido é o invertido).'
};

function config(env = process.env) {
  const exchanges = parseList(env.EXCHANGES, ['binance', 'bybit', 'okx', 'kucoin', 'bitget', 'mexc', 'gate'], /^[a-z0-9]{2,20}$/).map(x => x.toLowerCase());
  const triEx = env.TRI27_EXCHANGES !== undefined ? parseList(env.TRI27_EXCHANGES, [], /^[a-z0-9]{2,20}$/).map(x => x.toLowerCase())
    : exchanges.filter(x => !DEFAULTS.triExcludeDefault.includes(x));
  const modeRaw = String(env.TRI27_MODE || 'monitorizar').toLowerCase();
  const triMode = ['simular', 'simulacao', 'simulação', 'sim'].includes(modeRaw) ? 'simular' : (OFF_RE.test(modeRaw) || modeRaw === 'desligado' ? 'desligado' : 'monitorizar');
  return {
    stableSymbols: parseSymbols(env.STABLE27_SYMBOLS, DEFAULTS.stableSymbols),
    fiatSymbols: parseSymbols(env.FIAT27_SYMBOLS, DEFAULTS.fiatSymbols),
    triAssets: parseList(env.TRI27_ASSETS, DEFAULTS.triAssets).map(x => x.toUpperCase()),
    triStart: parseList(env.TRI27_START, DEFAULTS.triStart).map(x => x.toUpperCase()),
    triExchanges: triEx.filter(x => exchanges.includes(x)),
    triMode,
    triScanSec: Math.max(15, Number(env.TRI27_SCAN_SEC) || 60),
    triMaxCycles: Math.min(60, Math.max(1, Number(env.TRI27_MAX_CYCLES) || 24)),
    triMinProfitPct: env.TRI27_MIN_PROFIT_PCT !== undefined && env.TRI27_MIN_PROFIT_PCT !== '' && Number.isFinite(Number(env.TRI27_MIN_PROFIT_PCT)) ? Number(env.TRI27_MIN_PROFIT_PCT) : null,
    triMinProfitUsdt: Math.max(0, Number(env.TRI27_MIN_PROFIT_USDT) || 0),
    checkTtlSec: Math.max(60, Number(env.MARKETS_CHECK_TTL_SEC) || 600)
  };
}

// une as listas (sem duplicados, mantém a ordem): base primeiro
const union = (...lists) => [...new Set(lists.flat().filter(Boolean))];
// pares de stablecoins que entram no motor CEX–CEX: só os cotados em USDT (o motor mede o lucro em USDT)
const cexStableSymbols = cfg => cfg.stableSymbols.filter(s => s.endsWith('/USDT'));

// estado de um par nos mercados carregados de UMA corretora: 'sim' | 'inativo' | 'não' (+ símbolo invertido, se existir)
function pairStatus(markets, symbol) {
  const m = markets && markets[symbol];
  if (m && m.spot !== false && m.active !== false) return { status: 'sim' };
  if (m) return { status: 'inativo' };
  const [b, q] = symbol.split('/'), inv = markets && markets[q + '/' + b];
  return inv ? { status: 'não', inverted: q + '/' + b, invertedActive: inv.active !== false } : { status: 'não' };
}
// um mercado conta para as rotas? (existe, spot, não inativo)
const usable = (markets, symbol) => pairStatus(markets, symbol).status === 'sim';

// mercados a guardar na poda de memória (ensureMarkets): os das listas + qualquer spot entre ativos do triangular
function keepMarket(m, cfg) {
  if (!m || !m.symbol) return false;
  if (cfg.stableSymbols.includes(m.symbol) || cfg.fiatSymbols.includes(m.symbol)) return true;
  if (m.spot === false) return false;
  return cfg.triAssets.includes(String(m.base).toUpperCase()) && cfg.triAssets.includes(String(m.quote).toUpperCase());
}

// confirmação por corretora: { exchange: { status:'ok'|'erro', pairs: {symbol: {status, inverted?}}, error? } }
// covered(symbol): o par foi coberto pelo carregamento leve? Se não foi e não está nos mercados guardados → 'não verificado'
// (o servidor poda os mercados para poupar memória; um par fora do conjunto carregado não pode ser dado como inexistente)
function confirmAll(results, symbols, covered) {
  const out = {};
  for (const [id, r] of Object.entries(results)) {
    if (!r || r.error) { out[id] = { status: 'erro', error: r ? String(r.error).slice(0, 160) : 'sem resposta', pairs: {} }; continue; }
    const pairs = {};
    for (const s of symbols) { const p = pairStatus(r.markets, s); pairs[s] = p.status === 'não' && typeof covered === 'function' && !covered(s) ? { status: 'não verificado', note: 'fora do conjunto de mercados carregado (carregamento leve)' } : p; }
    out[id] = { status: 'ok', pairs };
  }
  return out;
}
// resumo por par: em que corretoras existe
function bySymbol(confirmed, symbols) {
  const o = {};
  for (const s of symbols) { o[s] = { active: [], inactive: [], missing: [], unverified: [], errors: [] };
    for (const [id, r] of Object.entries(confirmed)) {
      if (r.status !== 'ok') { o[s].errors.push(id); continue; }
      const st = r.pairs[s] && r.pairs[s].status;
      (st === 'sim' ? o[s].active : st === 'inativo' ? o[s].inactive : st === 'não verificado' ? o[s].unverified : o[s].missing).push(id);
    }
  }
  return o;
}

// GET /api/markets/check?symbols=  e  GET /api/pairs27
// deps: { wrap, exchanges, loadMarkets: async id => markets, cfg, inUse: () => ({ symbols, fiatSymbols }) }
function register(app, deps) {
  const cache = { at: 0, key: '', data: null, pending: null };
  async function check(symbols) {
    const key = symbols.join(',');
    if (cache.data && cache.key === key && Date.now() - cache.at < deps.cfg.checkTtlSec * 1000) return cache.data;
    if (cache.pending && cache.key === key) return cache.pending;
    cache.key = key;
    cache.pending = (async () => {
      const results = {};
      for (const id of deps.exchanges) {                    // uma corretora de cada vez (memória do Render Free)
        try { results[id] = { markets: await deps.loadMarkets(id) }; } catch (e) { results[id] = { error: deps.redact ? deps.redact(e.message || String(e)) : String(e.message || e) }; }
      }
      const confirmed = confirmAll(results, symbols, deps.covered);
      const data = { at: new Date().toISOString(), symbols, exchanges: confirmed, bySymbol: bySymbol(confirmed, symbols) };
      cache.data = data; cache.at = Date.now(); return data;
    })().finally(() => { cache.pending = null; });
    return cache.pending;
  }
  const allSymbols = () => union(deps.inUse().symbols, deps.inUse().fiatSymbols, deps.cfg.stableSymbols, deps.cfg.fiatSymbols, ['USDC/EUR', 'EURC/USDT', 'DAI/USDT']);
  app.get('/api/markets/check', deps.wrap(async (req, res) => {
    const q = req.query.symbols ? parseSymbols(String(req.query.symbols).slice(0, 400), []) : allSymbols();
    if (!q.length) return res.status(400).json({ ok: false, error: 'symbols inválido (ex.: USDS/USDT,USDT/EUR)' });
    const data = await check(q.slice(0, 20));
    res.json({ ok: true, readOnly: true, ...data, note: NOTES.binanceBybit });
  }));
  app.get('/api/pairs27', deps.wrap(async (req, res) => {
    const data = cache.data || null;
    res.json({ ok: true, readOnly: true, config: { stableSymbols: deps.cfg.stableSymbols, fiatSymbols: deps.cfg.fiatSymbols, triAssets: deps.cfg.triAssets, triExchanges: deps.cfg.triExchanges, triMode: deps.cfg.triMode },
      inUse: deps.inUse(), lastCheck: data, snapshot: SNAPSHOT_2026_12_22, notes: NOTES });
  }));
  return { check, cache };
}

module.exports = { DEFAULTS, NOTES, SNAPSHOT_2026_12_22, parseSymbols, parseList, config, union, cexStableSymbols, pairStatus, usable, keepMarket, confirmAll, bySymbol, register };
