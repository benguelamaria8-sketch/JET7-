// JET7 — servidor do Modo Real
// Arbitragem de inventário entre stablecoins (sem moeda local: funciona a partir de Angola).
// O saldo fica nas corretoras (USDT e a outra stablecoin em cada uma),
// compra-se numa e vende-se na outra ao mesmo tempo. Sem saques entre corretoras.
// DRY_RUN=true (padrão) calcula tudo com preços reais mas NÃO envia ordens.
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const ccxt = require('ccxt');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
// 2.1.0: módulos novos (ficheiros na raiz, compatível com o repositório "plano" do GitHub)
const core = require('./jet7-core');
const risk = require('./jet7-risk');
const guard = require('./jet7-guard');
guard.patchConsole();   // nenhum segredo (chaves, tokens, DATABASE_URL) sai nos logs
// 2.2.0: módulos da Fase 2 (ficheiros na raiz, como os da 2.1)
const scanner = require('./jet7-scanner');
const shield = require('./jet7-shield');
const simMod = require('./jet7-sim');
const fiatXfer = require('./jet7-fiatxfer');   // 2.3.0: USDT/fiat com transferência (só simulação)
const capitalMod = require('./jet7-capital');
const stableMod = require('./jet7-stable');
const perfMod = require('./jet7-perf');
const intelMod = require('./jet7-intel');
const auditMod = require('./jet7-audit');
const wsMod = require('./jet7-ws');
const queueMod = require('./jet7-queue');
const { createPgExtras } = require('./jet7-pg-migrations');
const { createLocalStore } = require('./jet7-local-store');
// 2.4.0: resiliência por corretora, CORS configurável, contador 24 h testável, risco e oportunidades com filtros
const breakerMod = require('./jet7-breaker');
const corsMod = require('./jet7-cors');
const feesMod = require('./jet7-fees');                 // 2.5.0: taxa por par com origem (Gate 0% em stablecoins)
const { summarize24h } = require('./jet7-stats24h');
const opps24 = require('./jet7-opps24');
// 2.5.0: execução com 10 etapas reais, adaptadores (simulação / real bloqueado), Autobot com 3 modos
const exec25Mod = require('./jet7-exec25');
const execAdapters = require('./jet7-exec25-adapters');
const autobot25Mod = require('./jet7-autobot25');
const riskLevel = require('./jet7-risklevel');
// 2.6.0: livro de ofertas/mercado spot só de leitura + simulação de compra/venda, histórico/análise/CSV e dashboard completo
const market26Mod = require('./jet7-market26');
const dash26Mod = require('./jet7-dash26');

// 2.7.0: pares USDS/EURC/USDT-EUR/USDT-USD confirmados por loadMarkets, motor triangular (3 pernas, só monitorização/simulação),
// indicadores BNA (AOA/USD/EUR, só informativos), custo bancário por moeda e avaliação Angola das corretoras
const pairs27 = require('./jet7-pairs27');
const tri27Mod = require('./jet7-tri27');
const fx27Mod = require('./jet7-fx27');
const fiat27 = require('./jet7-fiat27');
const angola27 = require('./jet7-angola27');
const CFG27 = pairs27.config(process.env);
const TRI27_ON = CFG27.triMode !== 'desligado' && CFG27.triExchanges.length > 0;   // mercados do triangular só são carregados se o motor estiver ligado
const VERSION = '2.7.0';
const PORT = process.env.PORT || 8080;
const ACCESS_TOKEN = process.env.ACCESS_TOKEN || '';
const MASTER_KEY = process.env.MASTER_KEY || '';
const DRY_RUN = String(process.env.DRY_RUN ?? 'true').toLowerCase() !== 'false';
const MIN_PROFIT_PCT = Number(process.env.MIN_PROFIT_PCT ?? 0.15);   // lucro líquido mínimo (%)
const MAX_ORDER_QUOTE = Number(process.env.MAX_ORDER_QUOTE ?? 200);  // valor máximo por operação (na moeda de cotação)
const DEFAULT_AMOUNT = Number(process.env.DEFAULT_AMOUNT ?? 50);     // quantidade base sugerida por oportunidade
const MAX_ATTEMPTS = Number(process.env.MAX_ATTEMPTS ?? 3);
// 2.7.2: SYMBOLS=none (ou off/nenhum) desliga os pares estáveis X/USDT; só ficam os pares fiat (ex.: USDT/BRL, USDC/BRL).
const SYMBOLS_OFF = /^(none|off|nenhum)$/i.test(String(process.env.SYMBOLS || '').trim());
const SYMBOLS_BASE = SYMBOLS_OFF ? [] : (process.env.SYMBOLS || 'USDC/USDT').split(',').map(s => s.trim()).filter(Boolean);
// 2.7.0: + STABLE27_SYMBOLS cotados em USDT (USDS/USDT por omissão). Pares inexistentes/inativos são ignorados por supports().
const SYMBOLS = pairs27.union(SYMBOLS_BASE, pairs27.cexStableSymbols(CFG27));
const EXCHANGES = (process.env.EXCHANGES || 'binance,bybit,okx,kucoin,bitget,mexc,gate').split(',').map(s => s.trim()).filter(Boolean);
const FIAT_SYMBOLS_BASE = (process.env.FIAT_SYMBOLS || 'USDT/BRL').split(',').map(s => s.trim()).filter(Boolean);
// 2.7.0: + FIAT27_SYMBOLS (USDT/EUR, USDT/USD por omissão; só simulação, como USDT/BRL)
const FIAT_SYMBOLS = pairs27.union(FIAT_SYMBOLS_BASE, CFG27.fiatSymbols);
// 2.7.0: custo bancário de devolver o fiat, POR MOEDA (FIAT_BANK_FEE_PCT_<MOEDA>, FIAT_BANK_FEE_FIXED_<MOEDA>); EUR/USD sem valor = "por confirmar"
const BANK27 = fiat27.bankConfig(process.env, pairs27.union(['BRL', 'EUR', 'USD'], FIAT_SYMBOLS.map(fiat27.fiatOf).filter(Boolean)));
const bank27Of = ccy => BANK27[ccy] || { pct: Number(process.env.FIAT_BANK_FEE_PCT ?? 0) || 0, fixed: 0, status: 'por confirmar', source: 'moeda sem configuração' };
// percentagem efetiva para uma transferência de amountFiat (pct + fixo ÷ valor); fixo amortizado por invOps operações
const bankPctEff27 = (ccy, amountFiat, invOps = 1) => { const b = bank27Of(ccy); return b.pct + (amountFiat > 0 ? (b.fixed / Math.max(1, invOps)) / amountFiat * 100 : 0); };
const COINS = [...new Set([...SYMBOLS.flatMap(s => s.split('/')), 'USDC', 'USDT'])];   // 2.7.2: saldos USDT/USDC sempre lidos, mesmo sem pares estáveis
// 2.4.0: CORS_ORIGINS (ou ALLOWED_ORIGINS) — por omissão só a própria origem do Render + mesma origem (já não é '*')
const CORS_CFG = corsMod.parseOrigins(process.env);

// ---------- 2.1.0: modos, filtros, risco e monitorização (todos configuráveis por variáveis de ambiente) ----------
const ENV = process.env;
const LIVE_ARMED = String(ENV.LIVE_ARMED ?? 'false').toLowerCase() === 'true';          // LIVE real só com DRY_RUN=false E LIVE_ARMED=true
const DEFAULT_MODE = risk.normMode(ENV.JET7_MODE) || 'LIVE_DEMO';                       // modo por omissão depois do deploy
const DEMO_CAPITAL_USDT = core.num(ENV.DEMO_CAPITAL_USDT, 125);                         // capital virtual por corretora com chaves (por moeda)
// substituições: 'binance:BRL:700,bitget:USDT:300'
const DEMO_CAPITAL = Object.fromEntries(String(ENV.DEMO_CAPITAL || '').split(',').map(x => x.trim().split(':')).filter(p => p.length === 3 && Number(p[2]) >= 0).map(p => [p[0].toLowerCase() + '|' + p[1].toUpperCase(), Number(p[2])]));
const ENV_FILTERS = core.loadFilters(ENV);
const RISK_DEFAULTS = {
  dailyLossLimit: core.num(ENV.DAILY_LOSS_LIMIT_USDT, 10),            // 0 = desligado
  maxExposurePerExchange: core.num(ENV.MAX_EXPOSURE_PER_EXCHANGE, 500), // 0 = desligado
  maxConcurrent: core.num(ENV.MAX_CONCURRENT_ORDERS, 1)
};
const SIM_DEDUPE_COOLDOWN_SEC = core.num(ENV.SIM_DEDUPE_COOLDOWN_SEC, 300), SIM_DEDUPE_TOL_BPS = core.num(ENV.SIM_DEDUPE_TOL_BPS, 2);
const DEX_WATCH_ENABLED = String(ENV.DEX_WATCH_ENABLED ?? 'false').toLowerCase() === 'true';   // CEX only: vigilância DEX desligada
const DEPEG_ALERT_PCT = core.num(ENV.DEPEG_ALERT_PCT, 0.5);
const STALE_ALERT_SEC = core.num(ENV.STALE_ALERT_SEC, 120);
const STABLECOINS = (ENV.STABLECOINS || guard.STABLE_DEFAULT.join(',')).split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
// 2.2.0: ativos das rotas triangulares do Scanner (USDT→USDC→X→USDT); os mercados X/USDC destes ativos passam a ser guardados
const SCAN_TRI_ASSETS = (ENV.SCANNER_TRI_ASSETS || STABLECOINS.filter(c => c !== 'USDT' && c !== 'USDC').join(',')).split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
const SCAN_KEEP_USDC = String(ENV.SCANNER_ENABLED ?? 'true').toLowerCase() !== 'false' && SCAN_TRI_ASSETS.length > 0;
const RT_DEFAULT = { mode: DEFAULT_MODE, filters: {}, risk: {} };
let RT = { ...RT_DEFAULT };                                 // definições de execução guardadas (settings 'runtime')
const filters = () => ({ ...ENV_FILTERS, ...core.sanitizeFilters(RT.filters) });
const modeInfo = () => risk.resolveMode({ requested: RT.mode, dryRun: DRY_RUN, liveArmed: LIVE_ARMED, fallback: 'LIVE_DEMO' });
const realOrdersAllowed = () => modeInfo().realOrders === true;   // ÚNICA porta para ordens reais
const SIM = () => !realOrdersAllowed();                    // true = simulação (DEMO, PAPER, LIVE_DEMO ou LIVE bloqueado)
const riskMgr = new risk.RiskManager(RISK_DEFAULTS);
const breaker = new risk.CircuitBreaker({ threshold: core.num(ENV.CB_THRESHOLD, 5), cooldownMs: core.num(ENV.CB_COOLDOWN_SEC, 300) * 1000 });
// 2.4.0: saúde por corretora ("degradada" após DEGRADE_AFTER falhas em DEGRADE_WINDOW_SEC; volta a "ok" após DEGRADE_RECOVER_SEC sem falhas).
// Todas as falhas/sucessos que já alimentavam o disjuntor alimentam também a saúde (um só ponto de entrada).
const exHealth = breakerMod.healthFromEnv(ENV);
const READ_RETRY = breakerMod.retryOptsFromEnv(ENV);
{ const bf = breaker.failure.bind(breaker), bs = breaker.success.bind(breaker);
  breaker.failure = (id, e) => { exHealth.failure(id, e); return bf(id, e); };
  breaker.success = (id, ms) => { exHealth.success(id); return bs(id, ms); }; }
// leituras de mercado com retry curto (timeouts OKX, 403 intermitente MEXC). NUNCA usado para ordens/levantamentos.
const readRetry = (id, fn) => breakerMod.retry(fn, { ...READ_RETRY, onRetry: () => exHealth.retried(id) });
const degraded = id => exHealth.isDegraded(id);
const hSnap = id => { const x = exHealth.snapshot(id); if (x.lastHealthError) x.lastHealthError = guard.redact(x.lastHealthError); return x; };   // mensagens sem segredos
const idem = new risk.IdempotencyStore({ ttlMs: 15 * 60000 });
const alerts = new guard.AlertCenter();
const simDedupe = new core.SimDedupe({ cooldownMs: SIM_DEDUPE_COOLDOWN_SEC * 1000, priceTolBps: SIM_DEDUPE_TOL_BPS });
let ledger = new risk.VirtualLedger();                     // capital virtual LIVE-DEMO / DEMO
let demoStats = { trades: 0, partial: 0, notFilled: 0, aborted: 0, pnl: 0, rebalances: 0, rebalanceCost: 0, since: new Date().toISOString() };
const qstats = { staleDiscards: 0, lastBookAt: {} };       // cotações descartadas por idade e última cotação por corretora

const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');   // 2.1.0: DATA_DIR opcional (testes)
const KEYS_FILE = path.join(DATA_DIR, 'keys.enc.json');
const HIST_FILE = path.join(DATA_DIR, 'history.json');
fs.mkdirSync(DATA_DIR, { recursive: true });

if (!ACCESS_TOKEN || ACCESS_TOKEN.length < 24) { console.error('Defina ACCESS_TOKEN (mín. 24 caracteres) no .env'); process.exit(1); }
// MASTER_KEY: 64 hex (como na 1.x) ou qualquer texto com 32+ caracteres (ex.: valor gerado pelo Render), convertido com SHA-256
if (!/^[0-9a-f]{64}$/i.test(MASTER_KEY) && MASTER_KEY.length < 32) { console.error('Defina MASTER_KEY (64 hex ou 32+ caracteres)'); process.exit(1); }

// ---------- 2.0.0: camada de armazenamento ----------
// DATABASE_URL definido -> Postgres (Supabase): users, api_keys, trades, payments, licenses, settings, daily_stats.
// Sem DATABASE_URL -> exatamente como na 1.x (ficheiros em data/ + Gist privado com GITHUB_TOKEN).
const DATABASE_URL = (process.env.DATABASE_URL || '').trim();
const PG = !!DATABASE_URL;
const STORAGE = PG ? 'postgres' : 'gist';
const TRADES_KEEP_DAYS = Number(process.env.TRADES_KEEP_DAYS ?? 90);   // trades mais antigos são apagados da BD (daily_stats fica)
const BACKUP_EVERY_H = Number(process.env.BACKUP_EVERY_H ?? 24);       // cópia da BD para o Gist (com GITHUB_TOKEN)
const db = PG ? require('./storage-pg').createPgStore({ url: DATABASE_URL, ssl: String(process.env.DATABASE_SSL ?? 'true').toLowerCase() !== 'false', flushMs: Number(process.env.DB_FLUSH_MS ?? 2500) }) : null;
let ownerKeyMem = null;   // chaves do dono (modo postgres: em memória, carregadas da BD)
const ownerKeys = () => (PG && ownerKeyMem) ? ownerKeyMem : readJSON(KEYS_FILE, {});
function saveOwnerKey(exchange, value) {
  const store = { ...ownerKeys() };
  if (value) store[exchange] = value; else delete store[exchange];
  writeJSON(KEYS_FILE, store);
  if (PG) { ownerKeyMem = store; if (value) db.putKey('', exchange, value); else db.delKey('', exchange); }
}

// ---------- encriptação das chaves API (AES-256-GCM) ----------
const KEY = /^[0-9a-f]{64}$/i.test(MASTER_KEY) ? Buffer.from(MASTER_KEY, 'hex') : crypto.createHash('sha256').update(MASTER_KEY).digest();
function enc(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const data = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return { iv: iv.toString('hex'), tag: c.getAuthTag().toString('hex'), data: data.toString('hex') };
}
function dec(e) {
  const d = crypto.createDecipheriv('aes-256-gcm', KEY, Buffer.from(e.iv, 'hex'));
  d.setAuthTag(Buffer.from(e.tag, 'hex'));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(e.data, 'hex')), d.final()]).toString('utf8'));
}
const readJSON = (f, def) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return def; } };
const writeJSON = (f, v) => fs.writeFileSync(f, JSON.stringify(v, null, 2), { mode: 0o600 });

// ---------- corretoras ----------
const clients = {};       // id -> instância ccxt (pública ou autenticada)
let STOPPED = false;      // botão de emergência (guardado no Gist: sobrevive a reinícios)
function setStopped(v, reason) { STOPPED = !!v; try { autobot.stopped = STOPPED; saveAutobot(); } catch (e) {} try { shieldSyncStopped(STOPPED, reason); } catch (e) {} }   // 2.2.0: estado persistido também no Risk Shield

function spotOpts(id) {
  // só mercado spot (evita carregar futuros e endpoints bloqueados por região)
  // 1.9.5: TODAS as corretoras só spot (a OKX carregava futuros+opções = milhares de mercados)
  const o = { defaultType: 'spot', fetchMarkets: { types: ['spot'] }, fetchMargins: false };
  if (id === 'bitget' && process.env.BITGET_UTA !== 'false') o.uta = true; // 2.7.1: conta Bitget Unificada (UTA) usa endpoints v3
  if (id === 'binance') o.fetchCurrencies = false; // a lista completa de moedas da Binance (dezenas de MB) só é lida em networksOf, uma vez
  return o;
}
function buildClient(id) {
  const store = ownerKeys();
  const creds = store[id] ? dec(store[id]) : envCreds(id);
  const ex = new ccxt[id]({ enableRateLimit: true, timeout: 15000, options: spotOpts(id), ...creds });
  // 1.9.5: qualquer chamada interna do ccxt (fetchBalance, fetchOrderBook...) passa pelo carregamento leve e em fila,
  // em vez de descarregar todos os mercados e moedas da corretora em paralelo (era isto que passava os 512 MB)
  ex.loadMarkets = async (reload = false) => { if (ex.markets && !reload) return ex.markets; if (reload) ex.markets = undefined; return ensureMarkets(ex); };
  clients[id] = ex;
  return ex;
}
const client = id => clients[id] || buildClient(id);
// chaves também podem vir de variáveis de ambiente (persistem no Render Free): KUCOIN_API_KEY, KUCOIN_SECRET, KUCOIN_PASSWORD
function envCreds(id) {
  const P = id.toUpperCase();
  let k = process.env[P + '_API_KEY'], s = process.env[P + '_SECRET'], pw = process.env[P + '_PASSWORD'];
  const all = process.env[P + '_CREDS']; // formato: APIKEY:SECRET[:PASSPHRASE]
  if (all && !k) { const parts = all.trim().split(':'); k = parts[0]; s = parts[1]; if (parts.length > 2) pw = parts.slice(2).join(':'); }
  if (!k || !s) return {};
  const c = { apiKey: k.trim(), secret: s.trim() }; if (pw) c.password = pw.trim(); return c;
}
const hasKeys = id => !!ownerKeys()[id] || !!envCreds(id).apiKey;

// carrega mercados UMA corretora de cada vez e guarda só os pares do JET7 (poupa centenas de MB no Render Free)
let marketLock = Promise.resolve();
const KEEP_COINS = () => new Set(SYMBOLS.flatMap(x => x.split('/')).concat(['BNB', 'KCS', 'MX', 'GT', 'BGB'], STABLECOINS));   // 2.1.0: + lista de stablecoins (só X/USDT spot)
// um mercado é guardado na poda? (também diz se um par pedido a /api/markets/check foi coberto pelo carregamento leve)
// 2.7.0: + mercados do triangular (só entre TRI27_ASSETS, spot)
function keepMarketPred(m, keep = KEEP_COINS()) {
  return !!(m && (SYMBOLS.includes(m.symbol) || FIAT_SYMBOLS.includes(m.symbol) || (m.spot && keep.has(m.base) && (m.quote === 'USDT' || (SCAN_KEEP_USDC && m.quote === 'USDC' && SCAN_TRI_ASSETS.includes(m.base)))) || (TRI27_ON && pairs27.keepMarket(m, CFG27))));
}
// par coberto pelo carregamento leve: se não estiver nos mercados guardados, então não existe (ou não é spot) nessa corretora
const coveredSymbol27 = sym => { const [base, quote] = String(sym).split('/'); return keepMarketPred({ symbol: sym, base, quote, spot: true }); };
async function ensureMarkets(ex) {
  if (ex.markets) return ex.markets;
  const run = marketLock.then(async () => {
    if (ex.markets) return;
    if (global.gc) global.gc();
    // só a lista de mercados spot, sem a lista de moedas; na Binance sem os 'permissionSets' (a maior parte dos ~20 MB)
    let list;
    if (ex.id === 'binance') { try { list = await ex.fetchMarkets({ showPermissionSets: false, symbolStatus: 'TRADING' }); } catch (e) { list = await ex.fetchMarkets({ showPermissionSets: false }); } }
    else list = await ex.fetchMarkets();
    const keep = KEEP_COINS(), mk = [];
    for (const m of list) if (keepMarketPred(m, keep)) mk.push(m);
    list = null;
    ex.setMarkets(mk);
    if (global.gc) global.gc();
  });
  marketLock = run.catch(() => {});
  await run; return ex.markets;
}

const marketFail = {}; // corretora indisponível (ex.: bloqueio regional) -> tenta de novo após 60s
async function supports(id, symbol) {
  if (marketFail[id] && Date.now() - marketFail[id] < 60000) return false;
  if (breaker.isOpen(id)) return false;                  // 2.1.0: disjuntor aberto = corretora fora das rotas
  try { const m = await ensureMarkets(client(id)); delete marketFail[id]; return pairs27.usable(m, symbol); }   // 2.7.0: mercado inativo/não spot = ignorado
  catch (e) { marketFail[id] = Date.now(); breaker.failure(id, e); console.warn(`[${id}] mercados indisponíveis: ${e.message.slice(0, 120)}`); return false; }
}

// desconto de taxa por pagar com o token da corretora (BNB, KCS, MX, GT). Só afeta o cálculo/simulação.
// FEE_DISCOUNT=false desliga; FEE_DISCOUNTS=binance:0.75,kucoin:0.8,... substitui os multiplicadores.
const FEE_DISCOUNT = String(process.env.FEE_DISCOUNT ?? 'true').toLowerCase() !== 'false';
const FEE_MULT = Object.assign({ binance: 0.75, kucoin: 0.8, mexc: 0.8, gate: 0.9, bitget: 0.8 },
  Object.fromEntries((process.env.FEE_DISCOUNTS || '').split(',').map(x => x.split(':').map(y => y.trim()))
    .filter(([k, v]) => k && !isNaN(Number(v))).map(([k, v]) => [k, Number(v)])));
// taxas reais da conta (lidas pela API de cada corretora, cache 6h). Sem chave ou se falhar: taxa geral do mercado.
const FEE_TTL = 6 * 3600 * 1000;
const accountFees = {}; // id -> { at, fees: {symbol: taker}, error }
const feeInflight = {};
function refreshFees(id) {
  if (!feeInflight[id]) feeInflight[id] = Promise.all([_refreshFees(id), refreshToken(id)]).finally(() => { delete feeInflight[id]; });
  return feeInflight[id];
}
// o desconto por token só conta se houver saldo desse token na corretora (lido a cada 10 min)
const FEE_TOKEN = { binance: 'BNB', kucoin: 'KCS', mexc: 'MX', gate: 'GT', bitget: 'BGB' };
const tokenBal = {}; // id -> { at, amount, error }
async function refreshToken(id) {
  const t = FEE_TOKEN[id], c = tokenBal[id];
  if (!t || !hasKeys(id) || (c && Date.now() - c.at < 600000)) return;
  try { const b = await client(id).fetchBalance(); tokenBal[id] = { at: Date.now(), amount: Number(b.free?.[t] ?? b.total?.[t] ?? 0) }; }
  catch (e) { tokenBal[id] = { at: Date.now(), amount: c?.amount ?? 0, error: guard.redact(e.message).slice(0, 120) }; }
}
const discountOn = id => FEE_DISCOUNT && !!FEE_MULT[id] && (tokenBal[id]?.amount || 0) > 0;
async function _refreshFees(id) {
  const c = accountFees[id];
  if (c && Date.now() - c.at < (c.error ? 600000 : FEE_TTL)) return;
  if (!hasKeys(id)) return;
  const ex = client(id), fees = {}, makers = {}, feeErrors = [];
  let gtDiscount = false;
  try {
    await ensureMarkets(ex);
    // 2.4.0: também os pares fiat (USDT/BRL); fetchTradingFees e fetchTradingFee falham de forma independente
    // (antes, um erro em fetchTradingFees deitava fora tudo e a Bybit ficava sempre com a taxa genérica do mercado)
    const syms = [...new Set(SYMBOLS.concat(FIAT_SYMBOLS))].filter(s => ex.markets[s]);
    const perSymbolFirst = id === 'bybit';                   // Bybit V5: /v5/account/fee-rate por símbolo é o caminho fiável
    const bulk = async () => {
      if (!ex.has.fetchTradingFees) return;
      try {
        const all = await readRetry(id, () => ex.fetchTradingFees());
        for (const s of syms) { if (fees[s] !== undefined) continue; if (all[s] && typeof all[s].taker === 'number') fees[s] = all[s].taker; if (all[s] && typeof all[s].maker === 'number') makers[s] = all[s].maker; }
        if (id === 'gate') gtDiscount = Object.values(all).some(f => f?.info?.gt_discount === true);
      } catch (e) { feeErrors.push('fetchTradingFees: ' + guard.redact(e.message).slice(0, 100)); }
    };
    const single = async () => {
      if (!ex.has.fetchTradingFee) return;
      for (const s of syms.filter(s => fees[s] === undefined).slice(0, 8)) {
        try { const f = await readRetry(id, () => ex.fetchTradingFee(s)); if (typeof f.taker === 'number') fees[s] = f.taker; if (typeof f.maker === 'number') makers[s] = f.maker; }
        catch (e) { feeErrors.push('fetchTradingFee ' + s + ': ' + guard.redact(e.message).slice(0, 100)); }
      }
    };
    if (perSymbolFirst) { await single(); await bulk(); } else { await bulk(); await single(); }
    // 2.5.0: Gate — pares da promoção 0%: confirmar a taxa real da conta par a par (fetchTradingFee). Se a API ainda devolver
    // a taxa antiga ou falhar, takerFee/makerFee aplicam 0 com origem "promo 0%" (jet7-fees.js)
    if (id === 'gate' && ex.has.fetchTradingFee) {
      for (const s of syms.filter(s => GATE_ZERO_FEE_PAIRS.has(s) && fees[s] !== 0).slice(0, 8)) {
        try { const f = await readRetry(id, () => ex.fetchTradingFee(s)); if (typeof f.taker === 'number') fees[s] = f.taker; if (typeof f.maker === 'number') makers[s] = f.maker; }
        catch (e) { feeErrors.push('fetchTradingFee ' + s + ' (promo 0%): ' + guard.redact(e.message).slice(0, 100)); }
      }
    }
    if (id === 'gate' && !gtDiscount) {
      for (const s of syms) { try { const f = await ex.fetchTradingFee(s); if (f?.info?.gt_discount === true) { gtDiscount = true; } break; } catch (e) { break; } }
    }
    if (!Object.keys(fees).length && feeErrors.length) throw new Error(feeErrors[0]);
    accountFees[id] = { at: Date.now(), fees, makers, gtDiscount, partialErrors: feeErrors.length ? feeErrors.slice(0, 3) : undefined };
  } catch (e) {
    accountFees[id] = { at: Date.now(), fees: accountFees[id]?.fees || {}, makers: accountFees[id]?.makers || {}, error: guard.redact(e.message).slice(0, 160) };
  }
}
// taxas fixas por corretora/par (ex.: OKX Brasil cobra 0,40% taker em pares BRL). Formato: corretora:PAR:taxa,...
const FEE_OVERRIDES = Object.fromEntries(String(process.env.FEE_OVERRIDES ?? 'okx:USDT/BRL:0.004').split(',').map(x => x.trim()).filter(Boolean)
  .map(x => { const p = x.split(':'); return [p[0] + '|' + p[1], Number(p[2])]; }).filter(([, v]) => Number.isFinite(v)));
// 2.5.0: Gate 0% maker/taker em 18 pares de stablecoins desde 2026-12-17 (jet7-fees.js; GATE_ZERO_FEE_PAIRS configura a lista)
const GATE_ZERO_FEE_PAIRS = feesMod.parseZeroFeePairs(process.env.GATE_ZERO_FEE_PAIRS);
function feeInfo(ex, symbol, side = 'taker') {
  const m = ex.markets && ex.markets[symbol];
  return feesMod.resolveFee({ exchange: ex.id, symbol, side, override: FEE_OVERRIDES[ex.id + '|' + symbol],
    account: side === 'taker' ? accountFees[ex.id]?.fees?.[symbol] : accountFees[ex.id]?.makers?.[symbol],
    market: m ? (side === 'taker' ? m.taker : m.maker) : undefined, zeroPairs: GATE_ZERO_FEE_PAIRS });
}
function takerFee(ex, symbol) {
  const r = feeInfo(ex, symbol, 'taker');
  if (r.source === 'fixa' || r.promo) return r.fee;                 // override fixo ou promoção 0% da Gate: sem descontos por cima
  // a Gate já devolve a taxa com desconto GT quando está ligado (gt_taker_fee): não aplicar o desconto duas vezes
  const already = r.source === 'conta' && ex.id === 'gate' && accountFees.gate?.gtDiscount;
  return discountOn(ex.id) && !already ? r.fee * FEE_MULT[ex.id] : r.fee;
}


// taxa maker (ordem limitada que fica no livro). Pode ser 0 ou negativa (rebate) — usa-se o valor real com sinal.
function makerFee(ex, symbol) {
  const r = feeInfo(ex, symbol, 'maker');
  if (r.promo) return r.fee;                                        // 2.5.0: Gate 0% nos pares de stablecoins da promoção
  const mk = ex.markets?.[symbol]?.maker;
  const base = r.source === 'conta' ? r.fee : (typeof mk === 'number' ? mk : takerFee(ex, symbol));
  const already = r.source === 'conta' && ex.id === 'gate' && accountFees.gate?.gtDiscount;
  return discountOn(ex.id) && !already && base > 0 ? base * FEE_MULT[ex.id] : base;
}
// SIMULAÇÃO maker numa ponta: (A) compra com ordem limitada no melhor bid da corretora de compra e vende a mercado,
// ou (B) compra a mercado e vende com ordem limitada no melhor ask da corretora de venda. Escolhe a melhor.
// Atenção: só lucra se alguém executar a ordem limitada; até lá o preço pode mudar.
const MAKER_MAX_SPREAD = Number(process.env.MAKER_MAX_SPREAD ?? 0.3); // livro com spread maior = mercado parado, ordem dificilmente executa
function makerVariant(bb, sb, fb, fs_, mb, ms, amount) {
  const out = [];
  const sell = walk(sb.bids, amount), bid = bb.bids[0]?.[0];
  if (sell && bid) { const cost = amount * bid * (1 + mb), rev = amount * sell.avg * (1 - fs_);
    const sp = ((bb.asks[0]?.[0] || bid) / bid - 1) * 100;
    out.push({ side: 'compra', bookSpreadPct: sp, makerExchangeFee: mb, limitPrice: bid, cost, revenue: rev, net: rev - cost, netPct: (rev - cost) / cost * 100 }); }
  const buy = walk(bb.asks, amount), ask = sb.asks[0]?.[0];
  if (buy && ask) { const cost = amount * buy.avg * (1 + fb), rev = amount * ask * (1 - ms);
    const sp = (ask / (sb.bids[0]?.[0] || ask) - 1) * 100;
    out.push({ side: 'venda', bookSpreadPct: sp, makerExchangeFee: ms, limitPrice: ask, cost, revenue: rev, net: rev - cost, netPct: (rev - cost) / cost * 100 }); }
  for (const o of out) o.realistic = o.bookSpreadPct <= MAKER_MAX_SPREAD;
  out.sort((a, b) => (b.realistic - a.realistic) || (b.net - a.net));
  return out[0] || null;
}

// preço médio (VWAP) para encher `amount` no livro (inclui slippage real) e o pior preço tocado — 2.1.0: jet7-core.vwap
function walk(levels, amount) { const r = core.vwap(levels, amount); return r ? { avg: r.avg, worst: r.worst } : null; }

// 2.1.0: custo de reequilíbrio amortizado por operação (moeda de cotação). Por omissão: 2 transferências por ciclo de SIM_INV_OPS operações.
const rebalPerOp = () => core.num(ENV.REBALANCE_COST_PER_OP, 2 * SIM_REBAL_FEE / Math.max(SIM_INV_OPS, 1));
// lucro líquido = VWAP venda − VWAP compra − taxas taker − slippage estimado − reequilíbrio (jet7-core.computeRoute)
function calcRoute(bb, sb, fb, fs_, amount) {
  return core.computeRoute(bb, sb, amount, { feeBuy: fb, feeSell: fs_, slippageBufferPct: filters().slippageBufferPct, rebalanceCost: rebalPerOp() });
}

// livro partilhado: cada corretora+par é lido uma vez a cada 3 s, mesmo que entre em várias rotas (menos memória e pedidos)
// 2.1.0: guarda quando chegou (fetchedAt), mede a latência e alimenta o disjuntor por corretora
const bookCache = new Map();
function bookOf(id, symbol, fresh = false) {
  const k = id + '|' + symbol, c = bookCache.get(k);
  if (!fresh && c && Date.now() - c.at < 3000) return c.p;
  const t0 = Date.now();
  const p = readRetry(id, () => client(id).fetchOrderBook(symbol, 20)).then(ob => {
    const now = Date.now(); breaker.success(id, now - t0); qstats.lastBookAt[id] = now;
    return { bids: ob.bids.slice(0, 20), asks: ob.asks.slice(0, 20), timestamp: ob.timestamp, fetchedAt: now };
  }, e => { breaker.failure(id, e); throw e; });
  bookCache.set(k, { at: Date.now(), p }); p.catch(() => bookCache.delete(k));
  if (bookCache.size > 300) for (const [kk, v] of bookCache) if (Date.now() - v.at > 10000) bookCache.delete(kk);
  return p;
}
const bookAgeMs = (...books) => Math.max(...books.map(b => core.quoteAge(b).effectiveMs));
async function quote(buyId, sellId, symbol, amount, opts = {}) {
  const bx = client(buyId), sx = client(sellId);
  await Promise.all([ensureMarkets(bx), ensureMarkets(sx)]);
  await Promise.all([refreshFees(buyId), refreshFees(sellId)]);
  // 2.2.0: livros por WebSocket quando WS_ENABLED=true e frescos; senão REST (bookOf) como na 2.1. A reverificação final (fresh) é sempre REST.
  const [bb, sb] = await Promise.all(opts.fresh ? [bookOf(buyId, symbol, true), bookOf(sellId, symbol, true)] : [bookFor(buyId, symbol), bookFor(sellId, symbol)]);
  const F = filters();
  // 2.1.0: cotações antigas são descartadas (MAX_QUOTE_AGE_MS)
  const ageMs = bookAgeMs(bb, sb);
  if (ageMs > F.maxQuoteAgeMs) { qstats.staleDiscards++; if (opts.why) opts.why.stale = (opts.why.stale || 0) + 1; return null; }
  const fb = takerFee(bx, symbol), fs_ = takerFee(sx, symbol);
  const r = calcRoute(bb, sb, fb, fs_, amount);
  if (!r) return null;
  const mb = makerFee(bx, symbol), ms = makerFee(sx, symbol), mv = makerVariant(bb, sb, fb, fs_, mb, ms, amount);
  // tamanho (até ao máximo por trade) que dá o MAIOR lucro com lucro líquido >= mínimo e dentro dos filtros
  const hiAmt = Math.min(MAX_ORDER_QUOTE, F.maxPerTrade) / Math.max(bb.asks[0]?.[0] || 1, 1e-9);
  let lo = 0, best = null;
  for (let i = 1; i <= 40; i++) {
    const amt = hiAmt * i / 40, m = calcRoute(bb, sb, fb, fs_, amt);
    if (m && core.checkFilters(m, F, { quoteAgeMs: ageMs, exchangesForSymbol: opts.exchangesForSymbol }).ok && (!best || m.net > best.net)) { best = m; lo = amt; }
  }
  const chk = core.checkFilters(r, F, { quoteAgeMs: ageMs, exchangesForSymbol: opts.exchangesForSymbol });
  const q = symbol.split('/')[1];
  return {
    symbol, buyExchange: buyId, sellExchange: sellId, amount,
    buyPrice: r.buy.avg, sellPrice: r.sell.avg, buyLimit: r.buy.worst, sellLimit: r.sell.worst,
    grossPct: r.grossSpreadPct,                 // spread bruto no topo do livro (informativo, NÃO é lucro)
    vwapSpreadPct: r.vwapSpreadPct, slippagePct: r.slippagePct, depthQuote: r.depthQuote,
    netPct: r.netPct, netProfit: r.net, quote: q, quoteAgeMs: ageMs, filters: chk,
    sig: core.bookSignature(bb, sb), computedAt: Date.now(), bookSource: bb.source === 'ws' && sb.source === 'ws' ? 'ws' : 'rest',
    fees: { buy: fb, sell: fs_, buyMaker: mb, sellMaker: ms },
    maker: mv ? { side: mv.side, limitPrice: mv.limitPrice, bookSpreadPct: mv.bookSpreadPct, realistic: mv.realistic, invest: mv.cost, revenue: mv.revenue, netProfit: mv.net, netPct: mv.netPct, meetsMin: mv.netPct >= minPct(),
      note: `Ordem limitada na ${mv.side} a ${mv.limitPrice} — só lucra se for executada; a outra ponta a mercado` } : null,
    // previsão em valores, antes de qualquer ordem
    preview: {
      invest: r.cost, revenue: r.revenue, grossProfit: r.gross - r.spend,
      feesTotal: r.fees, slippageCost: r.slippageCost, rebalanceCost: r.rebalanceCost, netProfit: r.net, netPct: r.netPct,
      meetsMin: chk.ok, minProfitPct: minPct(), rejected: chk.reasons,
      maxAmount: best ? lo : 0, maxInvest: best ? best.cost : 0, maxNetProfit: best ? best.net : 0
    }
  };
}
const minPct = () => filters().minNetPct;

// ---------- app ----------
const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'no-referrer'); res.setHeader('X-Frame-Options', 'DENY'); next(); });
app.use(express.json({ limit: '50kb' }));
app.use(cors(corsMod.corsDelegate(CORS_CFG)));
// 2.0.0: a página JET7 (PWA) é servida pelo próprio servidor, no mesmo endereço. /api, /client e /public/* continuam a ser a API.
const PUBLIC_DIR = path.join(__dirname, 'public');
// Modo "plano": se não existir a pasta public/ (upload pelo telemóvel sem pastas), serve os mesmos ficheiros a partir da raiz.
if (!fs.existsSync(PUBLIC_DIR)) {
  const FLAT = { '/': 'index.html', '/index.html': 'index.html', '/manifest.webmanifest': 'manifest.webmanifest', '/sw.js': 'sw.js',
    '/icons/icon-192.png': 'icon-192.png', '/icons/icon-512.png': 'icon-512.png', '/icons/maskable-512.png': 'maskable-512.png', '/icons/apple-touch-icon.png': 'apple-touch-icon.png',
    '/jet7-ui24.js': 'jet7-ui24.js', '/jet7-ui24.css': 'jet7-ui24.css',   // 2.4.0: UI nova em ficheiros à parte
    '/jet7-ui25.js': 'jet7-ui25.js', '/jet7-ui25.css': 'jet7-ui25.css',   // 2.5.0: execução por etapas, Autobot 3 modos, emergência
    '/jet7-ui26.js': 'jet7-ui26.js', '/jet7-ui26.css': 'jet7-ui26.css',   // 2.6.0: livro de ofertas, histórico/análise, dashboard
    '/jet7-ui27.js': 'jet7-ui27.js', '/jet7-ui27.css': 'jet7-ui27.css' };  // 2.7.0: moeda de referência AOA/USD/EUR, BNA, pares, custos fiat, triangulares, Angola
  app.get(Object.keys(FLAT), (req, res, next) => {
    const f = path.join(__dirname, FLAT[req.path]); if (!fs.existsSync(f)) return next();
    const b = FLAT[req.path];
    res.setHeader('Cache-Control', (b === 'sw.js' || b === 'index.html' || b.endsWith('.webmanifest') || b.startsWith('jet7-ui')) ? 'no-cache' : 'public, max-age=604800');
    if (b === 'sw.js') res.setHeader('Service-Worker-Allowed', '/');
    if (b.endsWith('.webmanifest')) res.type('application/manifest+json');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.sendFile(f);
  });
}
app.use(express.static(PUBLIC_DIR, {
  index: 'index.html', dotfiles: 'ignore', etag: true,
  setHeaders: (res, f) => {
    const b = path.basename(f);
    if (b === 'sw.js' || b === 'index.html' || b.endsWith('.webmanifest')) res.setHeader('Cache-Control', 'no-cache');
    else res.setHeader('Cache-Control', 'public, max-age=604800');
    if (b === 'sw.js') res.setHeader('Service-Worker-Allowed', '/');
    if (b.endsWith('.webmanifest')) res.type('application/manifest+json');
    res.setHeader('X-Content-Type-Options', 'nosniff');
  }
}));
// ---------- VIGILÂNCIA DEX (só leitura, sem carteira) ----------
// Compara o USDC/USDT das corretoras com a KyberSwap em redes baratas. Avisa quando a diferença líquida de gás
// passa de DEX_ALERT_PCT (0,3% por defeito), que já paga as transferências. Não envia nada para a blockchain.
const DEX_ALERT_PCT = Number(process.env.DEX_ALERT_PCT ?? 0.3), DEX_AMOUNT = Number(process.env.DEX_AMOUNT ?? 200), DEX_EVERY_MIN = Number(process.env.DEX_EVERY_MIN ?? 2);
const DEX_CHAINS = {
  bsc: { USDC: ['0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', 18], USDT: ['0x55d398326f99059fF775485246999027B3197955', 18] },
  polygon: { USDC: ['0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', 6], USDT: ['0xc2132D05D31c914a87C6611C10748AEb04B58e8F', 6] },
  base: { USDC: ['0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 6], USDT: ['0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2', 6] },
  arbitrum: { USDC: ['0xaf88d065e77c8cC2239327C5EDb3A432268e5831', 6], USDT: ['0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', 6] }
};
const dexWatch = { at: null, amount: DEX_AMOUNT, alertPct: DEX_ALERT_PCT, cex: null, routes: [], best: null, alerts: [], error: null };
async function kyberQuote(chain, from, to, amount) {
  const [ai, di] = DEX_CHAINS[chain][from], [ao] = DEX_CHAINS[chain][to];
  const amt = BigInt(Math.round(amount * 1e6)) * 10n ** BigInt(di - 6);
  const r = await fetch(`https://aggregator-api.kyberswap.com/${chain}/api/v1/routes?tokenIn=${ai}&tokenOut=${ao}&amountIn=${amt}`, { headers: { 'x-client-id': 'jet7' } });
  if (!r.ok) throw new Error('KyberSwap ' + chain + ' ' + r.status);
  const d = (await r.json())?.data?.routeSummary; if (!d) throw new Error('KyberSwap ' + chain + ' sem rota');
  const dout = DEX_CHAINS[chain][to][1];
  return { out: Number(BigInt(d.amountOut) / 10n ** BigInt(Math.max(dout - 6, 0))) / 1e6, gasUsd: Number(d.gasUsd) || 0 };
}
async function cexUsdcRef() {
  let bid = null, ask = null;
  for (const id of EXCHANGES) {
    if (!(await supports(id, 'USDC/USDT').catch(() => false))) continue;
    try { const ob = await client(id).fetchOrderBook('USDC/USDT', 20); const b = ob.bids[0]?.[0], a = ob.asks[0]?.[0];
      if (b && (!bid || b > bid.price)) bid = { exchange: id, price: b, fee: takerFee(client(id), 'USDC/USDT') };
      if (a && (!ask || a < ask.price)) ask = { exchange: id, price: a, fee: takerFee(client(id), 'USDC/USDT') }; } catch (e) {}
  }
  return { bid, ask };
}
async function dexWatchTick() {
  try {
    const cex = await cexUsdcRef(); if (!cex.bid || !cex.ask) throw new Error('Sem preço USDC/USDT nas corretoras');
    const A = DEX_AMOUNT, routes = [];
    await Promise.all(Object.keys(DEX_CHAINS).map(async chain => {
      try {
        // CEX→DEX: compra USDC na corretora, troca USDC→USDT na DEX
        const s1 = await kyberQuote(chain, 'USDC', 'USDT', A);
        const cost1 = A * cex.ask.price * (1 + cex.ask.fee);
        routes.push({ route: `Comprar USDC na ${cex.ask.exchange} → vender na KyberSwap (${chain})`, chain, dir: 'CEX→DEX', grossPct: (s1.out / (A * cex.ask.price) - 1) * 100, netPct: ((s1.out - s1.gasUsd) / cost1 - 1) * 100, netUsdt: s1.out - s1.gasUsd - cost1, gasUsd: s1.gasUsd });
        // DEX→CEX: troca USDT→USDC na DEX, vende USDC na corretora
        const s2 = await kyberQuote(chain, 'USDT', 'USDC', A);
        const rev2 = s2.out * cex.bid.price * (1 - cex.bid.fee);
        routes.push({ route: `Comprar USDC na KyberSwap (${chain}) → vender na ${cex.bid.exchange}`, chain, dir: 'DEX→CEX', grossPct: (s2.out * cex.bid.price / A - 1) * 100, netPct: ((rev2 - s2.gasUsd) / A - 1) * 100, netUsdt: rev2 - s2.gasUsd - A, gasUsd: s2.gasUsd });
      } catch (e) {}
    }));
    routes.sort((a, b) => b.netPct - a.netPct);
    Object.assign(dexWatch, { at: new Date().toISOString(), cex, routes, best: routes[0] || null, error: null });
    for (const r of routes) if (r.netPct >= DEX_ALERT_PCT) { dexWatch.alerts.unshift({ at: dexWatch.at, ...r }); console.log(`ALERTA DEX: ${r.route} ${r.netPct.toFixed(3)}%`); }
    dexWatch.alerts = dexWatch.alerts.slice(0, 50);
  } catch (e) { dexWatch.error = e.message; }
}
// 2.1.0: JET7 é só CEX — a vigilância DEX fica DESLIGADA por omissão (DEX_WATCH_ENABLED=true volta a ligá-la)
if (DEX_WATCH_ENABLED) { setTimeout(dexWatchTick, 15000); setInterval(dexWatchTick, DEX_EVERY_MIN * 60000); }
// só dados públicos de mercado (sem saldos nem chaves): pode ser lido sem token, para alertas externos
app.get('/public/dex-watch', (req, res) => res.json({ ok: true, version: VERSION, enabled: DEX_WATCH_ENABLED, ...dexWatch, routes: dexWatch.routes.map(r => ({ ...r, grossPct: +r.grossPct.toFixed(4), netPct: +r.netPct.toFixed(4), netUsdt: +r.netUsdt.toFixed(4) })) }));

// 2.1.0: limites de pedidos + token comparado em tempo constante (sem revelar o tamanho) + bloqueio após tentativas falhadas
const apiLimiter = new guard.RateLimiter({ windowMs: 60000, max: core.num(ENV.RATE_API_PER_MIN, 240) });
const adminLimiter = new guard.RateLimiter({ windowMs: 60000, max: core.num(ENV.RATE_ADMIN_PER_MIN, 30) });
const authFailLimiter = new guard.RateLimiter({ windowMs: 10 * 60000, max: core.num(ENV.AUTH_FAIL_MAX, 10) });
const publicLimiter = new guard.RateLimiter({ windowMs: 10 * 60000, max: core.num(ENV.RATE_PUBLIC_PAY_PER_10MIN, 10) });
// rotas de administração (alteram estado, mexem em chaves, pagamentos ou contas): limite mais apertado
const ADMIN_RE = /^\/api\/(keys|users|payments|licenses|backup|mode|settings|autobot|stop|resume|execute|gate|bitget|demo|alerts\/ack|risk|ops|emergency)/;   // 2.5.0: + ops, emergency
app.use('/api', (req, res, next) => {
  const ip = guard.clientIp(req);
  if (authFailLimiter.count(ip) >= authFailLimiter.max) return res.status(429).json({ ok: false, error: 'Demasiadas tentativas com token inválido. Espere 10 minutos.' });
  const h = req.headers.authorization || '';
  const t = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!guard.safeEqual(t, ACCESS_TOKEN)) { authFailLimiter.hit(ip); return res.status(401).json({ ok: false, error: 'Token inválido' }); }
  const lim = (ADMIN_RE.test(req.originalUrl) && req.method !== 'GET') ? adminLimiter : apiLimiter;
  const r = lim.hit(ip);
  if (!r.ok) { res.setHeader('Retry-After', String(r.retryAfterSec)); return res.status(429).json({ ok: false, error: 'Demasiados pedidos. Tente mais tarde.' }); }
  next();
});
// erros devolvidos ao cliente nunca levam segredos (as mensagens do ccxt podem trazer URLs assinados)
const wrap = fn => (req, res) => fn(req, res).catch(e => res.status(500).json({ ok: false, error: guard.redact(e.message) }));
const EX_OK = id => typeof id === 'string' && EXCHANGES.includes(id);

// 2.1.0: saúde detalhada — corretoras (chaves, último sucesso, latência, erros, disjuntor), idade das cotações,
// pares ativos, oportunidades, BD, Autobot (modo e estado) e alertas ativos
// 2.4.0: origem da taxa — "conta" (lida da API da conta) ou "genérica" (taxa pública do mercado)
// 2.5.0: origem por par ("conta" / "promo 0%" / "fixa" / "genérica") e resumo por corretora
function feeSourcesOf(id) {
  const ex = clients[id] || { id, markets: null }, out = {};
  const accOk = accountFees[id] && !accountFees[id].error;
  for (const s of [...new Set(SYMBOLS.concat(FIAT_SYMBOLS))]) {
    if (ex.markets && !ex.markets[s]) continue;
    const m = ex.markets && ex.markets[s];
    out[s] = feesMod.resolveFee({ exchange: id, symbol: s, override: FEE_OVERRIDES[id + '|' + s], account: accOk ? accountFees[id].fees?.[s] : undefined,
      market: m ? m.taker : undefined, zeroPairs: GATE_ZERO_FEE_PAIRS }).source;
  }
  return out;
}
const feeSourceOf = id => feesMod.summarizeSources(feeSourcesOf(id));
function exchangeStatus() {
  const now = Date.now();
  return EXCHANGES.map(id => {
    const b = breaker.snapshot(id), last = qstats.lastBookAt[id];
    return { id, keys: hasKeys(id), ...b, lastQuoteAgeSec: last ? Math.round((now - last) / 1000) : null,
      marketsLoaded: !!clients[id]?.markets, marketError: marketFail[id] ? new Date(marketFail[id]).toISOString() : null,
      feeSource: feeSourceOf(id), ...hSnap(id),
      status: b.circuit === 'aberto' ? 'indisponivel' : (!last ? 'sem dados' : (now - last > STALE_ALERT_SEC * 1000 ? 'desatualizado' : (degraded(id) ? 'degradada' : 'ok'))) };
  });
}
function healthPayload() {
  const mi = modeInfo(), F = filters(), ex = exchangeStatus();
  const lastAt = Math.max(0, ...Object.values(qstats.lastBookAt));
  return { ok: true, version: VERSION, dryRun: DRY_RUN, liveArmed: LIVE_ARMED,
    mode: { current: mi.mode, label: risk.MODE_LABEL[mi.mode], realOrders: mi.realOrders, liveBlocked: mi.blocked || (DRY_RUN ? 'LIVE bloqueado: DRY_RUN=true' : (!LIVE_ARMED ? 'LIVE bloqueado: falta LIVE_ARMED=true' : null)), simulated: !mi.realOrders },
    feeDiscount: FEE_DISCOUNT ? Object.fromEntries(Object.keys(FEE_TOKEN).map(id => [id, { token: FEE_TOKEN[id], balance: tokenBal[id]?.amount ?? null, active: discountOn(id), mult: FEE_MULT[id] }])) : false, stopped: STOPPED, symbols: SYMBOLS, fiatSymbols: FIAT_ENABLED ? FIAT_SYMBOLS : [],
    activePairs: SYMBOLS.length + (FIAT_ENABLED ? FIAT_SYMBOLS.length : 0),
    quotes: { lastQuoteAgeSec: lastAt ? Math.round((Date.now() - lastAt) / 1000) : null, maxQuoteAgeMs: F.maxQuoteAgeMs, staleDiscards: qstats.staleDiscards },
    opportunities: { count: (oppCache.data?.opportunities || []).length, passing: (oppCache.data?.opportunities || []).filter(o => o.preview?.meetsMin).length, fiatPassing: (fiatCache.list || []).filter(o => o.meetsMin).length, at: oppCache.at ? new Date(oppCache.at).toISOString() : null },
    memory: { rssMb: memState.rssMb, peakMb: memState.peakMb, cleanups: memState.cleanups, recycles: memState.recycles },
    uptimeSec: Math.round(process.uptime()), bootAt: BOOT_AT,
    minProfitPct: minPct(), maxOrderQuote: MAX_ORDER_QUOTE, filters: F, risk: riskMgr.state(),
    autobot: { enabled: autobot.enabled, paused: !!autobot.paused, mode: mi.mode, mode25: autobot.mode25 || null, lastScanAt: autoState.lastScanAt, simulated: autoState.simulated, trades: autoState.trades, lastAction: autoState.lastAction },
    simulation: { dedupe: simDedupe.stats(), liveDemo: demoStats },
    historySync: { enabled: histSync.enabled && !PG, gist: !!gistId, lastOk: histSync.lastOk, lastError: histSync.lastError },
    storage: STORAGE, db: PG ? db.status() : { enabled: false, fallback: GH_TOKEN ? 'gist' : 'ficheiros locais' },
    dexWatch: DEX_WATCH_ENABLED,
    alerts: alerts.active().slice(0, 20),
    exchanges: ex, v22: v22Health(),
    v25: { inFlight: exec25.inFlight().length, pendingApprovals: ab25.list().length, emergency: !!STOPPED, recover: V25.recover, execEngineAutobot: EXEC25_AUTOBOT ? 'etapas' : '2.4' },
    v26: (() => { try { return { market: market26.stats(), readOnly: true, realOrders: false }; } catch (e) { return null; } })(),
    v27: (() => { try { return v27Health(); } catch (e) { return null; } })() };
}
app.get('/api/health', wrap(async (req, res) => { res.json(healthPayload()); }));
// alertas (depeg, cotações desatualizadas, ligação perdida, BD, limite de perda, servidor parado)
app.get('/api/alerts', wrap(async (req, res) => res.json({ ok: true, active: alerts.active(), recent: alerts.all(50) })));
app.post('/api/alerts/ack', wrap(async (req, res) => { const code = String(req.body?.code || ''); if (!code || code.length > 80) return res.status(400).json({ ok: false, error: 'code inválido' }); alerts.resolve(code); res.json({ ok: true }); }));

// desconto GT na Gate (taxa spot 0,10% -> 0,09% em VIP0). Só muda a forma de pagar a taxa; não mexe na estratégia.
app.get('/api/gate/gt-fee', wrap(async (req, res) => {
  if (!hasKeys('gate')) return res.status(400).json({ ok: false, error: 'Gate sem chave' });
  const r = await client('gate').privateAccountGetDebitFee();
  res.json({ ok: true, gate: r });
}));
app.post('/api/gate/gt-fee', wrap(async (req, res) => {
  if (!hasKeys('gate')) return res.status(400).json({ ok: false, error: 'Gate sem chave' });
  const enabled = req.body?.enabled !== false;
  await client('gate').privateAccountPostDebitFee({ enabled });
  const r = await client('gate').privateAccountGetDebitFee();
  res.json({ ok: true, gate: r });
}));

// desconto BGB na Bitget (taxa spot -20% pagando em BGB). Só muda a forma de pagar a taxa.
async function bitgetDeduct(method, body) {
  // conta unificada (UTA) usa v3; conta clássica usa v2
  const c = client('bitget');
  try {
    return method === 'GET' ? await c.privateUtaGetV3AccountDeductInfo() : await c.privateUtaPostV3AccountSwitchDeduct(body || {});
  } catch (e) {
    if (!/40084|not.*unified|classic/i.test(e.message)) throw e;
    return c.request(method === 'GET' ? 'v2/spot/account/deduct-info' : 'v2/spot/account/switch-deduct', ['private', 'spot'], method, body || {});
  }
}
app.get('/api/bitget/bgb-fee', wrap(async (req, res) => {
  if (!hasKeys('bitget')) return res.status(400).json({ ok: false, error: 'Bitget sem chave' });
  res.json({ ok: true, bitget: await bitgetDeduct('GET') });
}));
app.post('/api/bitget/bgb-fee', wrap(async (req, res) => {
  if (!hasKeys('bitget')) return res.status(400).json({ ok: false, error: 'Bitget sem chave' });
  const deduct = req.body?.enabled === false ? 'off' : 'on';
  const r = await bitgetDeduct('POST', { deduct });
  res.json({ ok: true, result: r, bitget: await bitgetDeduct('GET') });
}));

app.get('/api/fees', wrap(async (req, res) => {
  const ids = EXCHANGES.filter(hasKeys);
  await Promise.all(ids.map(refreshFees));
  const out = {};
  for (const id of ids) {
    const ex = client(id); out[id] = { error: accountFees[id]?.error, source: {}, effective: {} };
    if (accountFees[id]?.partialErrors) out[id].partialErrors = accountFees[id].partialErrors;
    for (const s of [...new Set(SYMBOLS.concat(FIAT_SYMBOLS))]) if (ex.markets && ex.markets[s]) {
      { const src = feeInfo(ex, s, 'taker').source; out[id].source[s] = src === 'fixa' ? 'fixa (FEE_OVERRIDES)' : src; }
      out[id].effective[s] = +(takerFee(ex, s) * 100).toFixed(4);
    }
  }
  res.json({ ok: true, feesPct: out });
}));

app.post('/api/keys', wrap(async (req, res) => {
  const { exchange, apiKey, secret, password } = req.body || {};
  if (!EXCHANGES.includes(exchange)) return res.status(400).json({ ok: false, error: 'Corretora não suportada' });
  if (!apiKey || !secret) return res.status(400).json({ ok: false, error: 'API Key e Secret são obrigatórios' });
  if (String(apiKey).length > 512 || String(secret).length > 2048 || String(password || '').length > 256) return res.status(400).json({ ok: false, error: 'Chave demasiado longa' });
  const creds = { apiKey: String(apiKey).trim(), secret: String(secret).trim() };
  if (password) creds.password = String(password).trim();
  // valida a chave antes de guardar
  const test = new ccxt[exchange]({ enableRateLimit: true, timeout: 15000, options: spotOpts(exchange), ...creds });
  guard.addSecret(creds.apiKey); guard.addSecret(creds.secret); if (creds.password) guard.addSecret(creds.password);
  try { await test.fetchBalance(); } catch (e) { return res.status(400).json({ ok: false, error: 'Chave recusada pela corretora: ' + guard.redact(e.message) }); }
  saveOwnerKey(exchange, enc(creds));
  delete clients[exchange];
  res.json({ ok: true });
}));

// 2.1.0: lista só a PRESENÇA das chaves (nunca a chave, o segredo ou parte deles)
app.get('/api/keys', wrap(async (req, res) => res.json({ ok: true, keys: EXCHANGES.map(id => ({ exchange: id, configured: hasKeys(id), source: ownerKeys()[id] ? 'guardada (encriptada)' : (envCreds(id).apiKey ? 'variável de ambiente' : null) })) })));
app.delete('/api/keys/:exchange', wrap(async (req, res) => {
  if (!EX_OK(req.params.exchange)) return res.status(400).json({ ok: false, error: 'Corretora não suportada' });
  saveOwnerKey(req.params.exchange, null);
  delete clients[req.params.exchange]; res.json({ ok: true });
}));

app.get('/api/balances', wrap(async (req, res) => {
  const out = await Promise.all(EXCHANGES.filter(hasKeys).map(async id => {
    try {
      const b = await client(id).fetchBalance();
      const out = { exchange: id };
      for (const c of COINS) out[c] = b.total[c] ?? 0;
      return out;
    } catch (e) { return { exchange: id, error: guard.redact(e.message) }; }
  }));
  res.json({ ok: true, balances: out });
}));

let oppCache = { key: '', at: 0, data: null, pending: null };
const amountQ = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.min(n, 1e6) : d; };   // 2.1.0: validação
app.get('/api/opportunities', wrap(async (req, res) => {
  const amount = amountQ(req.query.amount, DEFAULT_AMOUNT);
  const key = amount + '|' + (req.query.all || '');
  if (oppCache.key === key && oppCache.data && Date.now() - oppCache.at < 5000) return res.json(oppCache.data);
  if (oppCache.key === key && oppCache.pending) return res.json(await oppCache.pending);
  oppCache.key = key;
  oppCache.pending = scanOpps(amount, req.query.all === '1');
  try { oppCache.data = await oppCache.pending; oppCache.at = Date.now(); } finally { oppCache.pending = null; }
  res.json(oppCache.data);
}));
let makerCache = { at: 0, list: [] };
// comparação taker × maker (simulação): as 20 rotas com maior lucro usando ordem maker numa ponta
app.get('/api/maker-opportunities', wrap(async (req, res) => {
  if (Date.now() - makerCache.at > 15000) await scanOpps(Number(req.query.amount) || DEFAULT_AMOUNT, true);
  res.json({ ok: true, minProfitPct: minPct(), simulation: true, opportunities: makerCache.list.map(q => ({ id: q.id, symbol: q.symbol, buyExchange: q.buyExchange, sellExchange: q.sellExchange, amount: q.amount,
    taker: { netPct: q.netPct, netProfit: q.netProfit }, maker: q.maker, fees: q.fees })) });
}));
async function scanOpps(amount, all) {
  const list = [];
  for (const symbol of SYMBOLS) {
    const ids = [];
    for (const id of EXCHANGES) if (await supports(id, symbol)) ids.push(id);
    if (ids.length < filters().minExchanges) continue;      // 2.1.0: par só ativo com >= MIN_EXCHANGES corretoras a responder
    const pairs = [];
    for (const a of ids) for (const b of ids) if (a !== b) pairs.push([a, b]);
    const qs = await Promise.all(pairs.map(([a, b]) => quote(a, b, symbol, amount, { exchangesForSymbol: ids.length }).catch(() => null)));
    for (const q of qs) if (q && (all || q.netPct > 0 || q.maker?.netPct > 0)) list.push({ id: `${symbol}:${q.buyExchange}>${q.sellExchange}`, ...q });
  }
  makerCache = { at: Date.now(), list: list.filter(q => q.maker).sort((x, y) => (y.maker.realistic - x.maker.realistic) || (y.maker.netProfit - x.maker.netProfit)).slice(0, 20) };
  // ordena pelo lucro em USDT: primeiro o maior lucro possível, depois o lucro na quantidade base
  list.sort((x, y) => (y.preview.maxNetProfit - x.preview.maxNetProfit) || (y.netProfit - x.netProfit));
  return { ok: true, minProfitPct: minPct(), filters: filters(), mode: modeInfo().mode, at: new Date().toISOString(), opportunities: list.slice(0, 20).map(({ sig, ...o }) => o) };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
// ---------- 1.11.0: ROTAS TRIANGULARES NA MESMA CORRETORA ----------
// USDT → X → USDC → USDT (ou o inverso), tudo dentro de uma corretora: sem transferências e sem precisar de saldo
// noutras corretoras. Com stablecoins de taxa 0% (Binance, MEXC, Bitget) pequenas diferenças de preço viram lucro.
const TRI_ENABLED = String(process.env.TRI_ENABLED ?? 'false').toLowerCase() !== 'false';
async function triQuote(id, X, amount) {
  const ex = client(id), sXT = X + '/USDT', sXC = X + '/USDC', sCT = 'USDC/USDT';
  const [bXT, bXC, bCT] = await Promise.all([bookOf(id, sXT), bookOf(id, sXC), bookOf(id, sCT)]);
  const f = s => takerFee(ex, s), out = [];
  // A: compra X com USDT → vende X por USDC → vende USDC por USDT
  if (bXT.asks[0] && bXC.bids[0] && bCT.bids[0]) {
    const qx = amount / bXT.asks[0][0], w1 = walk(bXT.asks, qx), w2 = walk(bXC.bids, qx * (1 - f(sXT)));
    if (w1 && w2) { const usdc = qx * (1 - f(sXT)) * w2.avg * (1 - f(sXC)), w3 = walk(bCT.bids, usdc);
      if (w3) { const cost = qx * w1.avg, back = usdc * w3.avg * (1 - f(sCT));
        out.push({ dir: 'A', slip: ((w1.avg / bXT.asks[0][0] - 1) + (1 - w2.avg / bXC.bids[0][0]) + (1 - w3.avg / bCT.bids[0][0])) * 100, path: `USDT→${X}→USDC→USDT`, legs: [{ symbol: sXT, side: 'buy', amount: qx, limit: w1.worst }, { symbol: sXC, side: 'sell', amount: qx * (1 - f(sXT)), limit: w2.worst }, { symbol: sCT, side: 'sell', amount: usdc, limit: w3.worst }], cost, back }); } }
  }
  // B: compra USDC com USDT → compra X com USDC → vende X por USDT
  if (bCT.asks[0] && bXC.asks[0] && bXT.bids[0]) {
    const qu = amount / bCT.asks[0][0], w1 = walk(bCT.asks, qu);
    if (w1) { const usdc = qu * (1 - f(sCT)), qx0 = usdc / bXC.asks[0][0], w2 = walk(bXC.asks, qx0);
      if (w2) { const qx = usdc / w2.avg * (1 - f(sXC)), w3 = walk(bXT.bids, qx);
        if (w3) { const cost = qu * w1.avg, back = qx * w3.avg * (1 - f(sXT));
          out.push({ dir: 'B', slip: ((w1.avg / bCT.asks[0][0] - 1) + (w2.avg / bXC.asks[0][0] - 1) + (1 - w3.avg / bXT.bids[0][0])) * 100, path: `USDT→USDC→${X}→USDT`, legs: [{ symbol: sCT, side: 'buy', amount: qu, limit: w1.worst }, { symbol: sXC, side: 'buy', amount: usdc / w2.avg, limit: w2.worst }, { symbol: sXT, side: 'sell', amount: qx, limit: w3.worst }], cost, back }); } } }
  }
  const triAge = bookAgeMs(bXT, bXC, bCT), triAt = Date.now();
  return out.map(o => ({ type: 'triangular', id: `TRI:${id}:${o.path}`, exchange: id, symbol: o.path, path: o.path, dir: o.dir, legs: o.legs, slippagePct: o.slip, quoteAgeMs: triAge, computedAt: triAt, invest: o.cost, netProfit: o.back - o.cost, netPct: (o.back / o.cost - 1) * 100, meetsMin: (o.back / o.cost - 1) * 100 >= minPct() }));
}
let triCache = { at: 0, list: [] };
async function scanTriangles(amount) {
  if (!TRI_ENABLED) return { ok: true, opportunities: [] };
  if (Date.now() - triCache.at < 20000 && triCache.amount === amount) return { ok: true, opportunities: triCache.list };
  const list = [];
  for (const id of EXCHANGES) {                       // uma corretora de cada vez (memória)
    if (!(await supports(id, 'USDC/USDT'))) continue;
    for (const X of COINS) {
      if (X === 'USDT' || X === 'USDC') continue;
      if (!(await supports(id, X + '/USDT')) || !(await supports(id, X + '/USDC'))) continue;
      try { list.push(...await triQuote(id, X, amount)); } catch (e) {}
    }
  }
  list.sort((a, b) => b.netProfit - a.netProfit);
  triCache = { at: Date.now(), amount, list: list.slice(0, 20) };
  return { ok: true, minProfitPct: minPct(), opportunities: triCache.list };
}
async function executeTriangle(input) {
  const send = (code, body) => ({ code, body }), source = input.source || 'manual';
  if (STOPPED) return send(423, { ok: false, status: 'aborted', message: 'Bot parado pelo botão de emergência' });
  const { exchange, path: wanted } = input, amount = Math.min(Number(input.amount) || DEFAULT_AMOUNT, MAX_ORDER_QUOTE);
  if (!EXCHANGES.includes(exchange)) return send(400, { ok: false, error: 'Corretora inválida' });
  const X = (String(wanted).split('→').find(c => c && c !== 'USDT' && c !== 'USDC')) || '';
  if (!COINS.includes(X)) return send(400, { ok: false, error: 'Rota inválida' });
  // recalcula com os livros de agora
  const q = (await triQuote(exchange, X, amount)).find(o => o.path === wanted);
  if (!q || !q.meetsMin) { const t = { type: 'triangular', status: 'held', exchange, symbol: wanted, amount, netProfit: 0, lastNetPct: q?.netPct ?? null }; record({ source, ...t }); return send(200, { ok: true, ...t, message: 'Triangular abaixo do mínimo após recálculo — nada enviado' }); }
  { const g = shieldGate({ id: q.id, type: 'triangular', exchange, symbol: wanted, notional: amount, slippagePct: q.slippagePct, quoteAgeMs: q.quoteAgeMs + (Date.now() - q.computedAt) }); if (!g.allowed) { const b = shieldBody(g); return send(b.code, b.body); } }   // 2.2.0: Risk Shield
  if (SIM()) { const t = { type: 'triangular', status: 'dry_run', exchange, symbol: wanted, amount, netProfit: q.netProfit, netPct: q.netPct }; record({ source, ...t }); return send(200, { ok: true, ...t, message: `Simulação triangular ${wanted} na ${exchange}: lucro ${q.netProfit.toFixed(4)} USDT (${q.netPct.toFixed(3)}%) — nenhuma ordem enviada` }); }
  if (!hasKeys(exchange)) return send(400, { ok: false, error: 'Falta a chave API desta corretora' });
  // real: 3 ordens IOC em sequência, cada uma com o que a anterior realmente rendeu; se uma falhar, fica em stablecoin (sem perda relevante)
  const ex = client(exchange), orders = []; let carry = null;
  for (const [i, L] of q.legs.entries()) {
    try {
      let amt = L.amount;
      if (carry != null) amt = L.side === 'sell' ? carry : Math.min(L.amount, carry / L.limit);
      const o = await ex.createOrder(L.symbol, 'limit', L.side, Number(ex.amountToPrecision(L.symbol, amt)), Number(ex.priceToPrecision(L.symbol, L.limit)), { timeInForce: 'IOC' });
      orders.push({ leg: i + 1, symbol: L.symbol, side: L.side, filled: o.filled, price: o.average ?? o.price });
      if (!(o.filled > 0)) break;
      carry = L.side === 'buy' ? o.filled : (o.cost ?? o.filled * (o.average ?? L.limit));
    } catch (e) { orders.push({ leg: i + 1, symbol: L.symbol, error: guard.redact(e.message) }); break; }
  }
  const done = orders.length === 3 && orders.every(o => o.filled > 0);
  const t = { type: 'triangular', status: done ? 'executed' : orders.some(o => o.filled > 0) ? 'partial' : 'aborted', exchange, symbol: wanted, amount, netProfit: done ? q.netProfit : 0, netPct: q.netPct, orders };
  record({ source, ...t });
  return send(200, { ok: true, ...t, message: done ? `Triangular executada: lucro estimado ${q.netProfit.toFixed(4)} USDT` : 'Triangular incompleta: o saldo ficou noutra stablecoin, sem perda relevante' });
}
app.get('/api/triangles', wrap(async (req, res) => res.json(await scanTriangles(Number(req.query.amount) || DEFAULT_AMOUNT))));
app.post('/api/execute-triangle', wrap(async (req, res) => { const r = await executeTriangle({ ...(req.body || {}), source: 'manual' }); res.status(r.code).json(r.body); }));

// 2.0.0: em modo postgres o histórico recente (1000) fica em memória e cada registo segue em lote para a tabela trades
let memHist = [];
const BOOT_AT = new Date().toISOString();
const histAll = () => PG ? memHist : readJSON(HIST_FILE, []);
function record(t) {
  const r = { at: new Date().toISOString(), ...t };
  try { auditHook(r); } catch (e) {}   // 2.2.0: auditoria previsto vs executado (persistida)
  if (PG) { memHist.unshift(r); if (memHist.length > 1000) memHist.length = 1000; db.queueTrade('', r); return; }
  const h = readJSON(HIST_FILE, []); h.unshift(r); writeJSON(HIST_FILE, h.slice(0, 1000)); scheduleHistSync();
}

// histórico persistente num Gist privado do GitHub (o disco do Render Free apaga-se a cada deploy).
// Ativo só com GITHUB_TOKEN (token com permissão Gists: leitura e escrita). GIST_ID é opcional: o servidor encontra ou cria o gist.
const GH_TOKEN = (process.env.GITHUB_TOKEN || '').trim();
const GIST_FILE = 'jet7-history.json';
let gistId = (process.env.GIST_ID || '').trim(), histSync = { enabled: !!GH_TOKEN, lastOk: null, lastError: null }, syncTimer = null;
async function gh(pathname, opts = {}) {
  const r = await fetch('https://api.github.com' + pathname, { ...opts, headers: { Authorization: 'Bearer ' + GH_TOKEN, Accept: 'application/vnd.github+json', 'User-Agent': 'jet7-server', 'Content-Type': 'application/json' } });
  if (!r.ok) throw new Error('GitHub ' + r.status + ': ' + (await r.text()).slice(0, 160));
  return r.json();
}
async function findOrCreateGist() {
  if (gistId) return gistId;
  for (let page = 1; page <= 5 && !gistId; page++) {
    const list = await gh('/gists?per_page=100&page=' + page);
    const g = list.find(x => x.files && x.files[GIST_FILE]); if (g) gistId = g.id;
    if (list.length < 100) break;
  }
  if (!gistId) gistId = (await gh('/gists', { method: 'POST', body: JSON.stringify({ description: 'JET7 histórico (privado)', public: false, files: { [GIST_FILE]: { content: '[]' } } }) })).id;
  return gistId;
}
async function loadHistFromGist() {
  if (!GH_TOKEN) return;
  try {
    const g = await gh('/gists/' + await findOrCreateGist());
    const f = g.files[GIST_FILE]; let remote = [];
    if (f) remote = JSON.parse(f.truncated ? await (await fetch(f.raw_url)).text() : (f.content || '[]'));
    const local = readJSON(HIST_FILE, []), seen = new Set(), merged = [];
    for (const t of [...local, ...remote]) { const k = t.at + '|' + (t.id || t.symbol || ''); if (!seen.has(k)) { seen.add(k); merged.push(t); } }
    merged.sort((a, b) => String(b.at).localeCompare(String(a.at)));
    writeJSON(HIST_FILE, merged.slice(0, 1000)); histSync.lastOk = new Date().toISOString(); histSync.lastError = null;
    console.log(`Histórico carregado do Gist: ${merged.length} registos`);
  } catch (e) { histSync.lastError = e.message; console.warn('Gist: ' + e.message); }
}
function scheduleHistSync() {
  if (!GH_TOKEN || PG) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(async () => {
    try {
      await gh('/gists/' + await findOrCreateGist(), { method: 'PATCH', body: JSON.stringify({ files: { [GIST_FILE]: { content: JSON.stringify(readJSON(HIST_FILE, []), null, 1) } } }) });
      histSync.lastOk = new Date().toISOString(); histSync.lastError = null;
    } catch (e) { histSync.lastError = e.message; console.warn('Gist: ' + e.message); }
  }, 3000);
}
if (!PG) loadHistFromGist();

// PREVISÃO: quanto se ganha nesta rota antes de executar (não envia ordens)
app.get('/api/preview', wrap(async (req, res) => {
  const { buy, sell, symbol } = req.query; const amount = Number(req.query.amount) || DEFAULT_AMOUNT;
  if (!EXCHANGES.includes(buy) || !EXCHANGES.includes(sell) || buy === sell) return res.status(400).json({ ok: false, error: 'Corretoras inválidas' });
  if (!SYMBOLS.includes(symbol)) return res.status(400).json({ ok: false, error: 'Par não permitido' });
  const q = await quote(buy, sell, symbol, amount);
  if (!q) return res.json({ ok: true, available: false, message: 'Livro sem profundidade suficiente para esta quantidade' });
  const p = q.preview, c = q.quote;
  res.json({ ok: true, available: true, ...q, dryRun: SIM(), mode: modeInfo().mode,
    message: `Previsão: investe ${p.invest.toFixed(4)} ${c}, recebe ${p.revenue.toFixed(4)} ${c}, taxas ${p.feesTotal.toFixed(4)} ${c} → lucro líquido ${p.netProfit.toFixed(4)} ${c} (${p.netPct.toFixed(3)}%). ` +
      (p.meetsMin ? 'Passa o mínimo.' : `Abaixo do mínimo de ${minPct()}% — não executaria.`) +
      (p.maxAmount > 0 ? ` Cabe até ${p.maxInvest.toFixed(2)} ${c} com lucro ≈ ${p.maxNetProfit.toFixed(4)} ${c}.` : '') });
}));

app.post('/api/execute', wrap(async (req, res) => {
  // 2.1.0: chave de idempotência opcional no cabeçalho Idempotency-Key (o mesmo clique repetido não duplica a operação)
  const ik = String(req.headers['idempotency-key'] || req.body?.idempotencyKey || '').slice(0, 120);
  const r = await executeRoute({ ...(req.body || {}), idempotencyKey: ik ? 'manual:' + ik : null, source: 'manual' });
  res.status(r.code).json(r.body);
}));

// ---------- 2.1.0: capital virtual LIVE-DEMO ----------
const LEDGER_FILE = path.join(DATA_DIR, 'live-demo.json');
const FIAT_CODES = new Set(['BRL', 'EUR', 'TRY', 'USD', 'ARS', 'MXN', 'COP', 'NGN', 'ZAR', 'UAH', 'IDR', 'PLN']);
(() => { const d = readJSON(LEDGER_FILE, null); if (d && d.ledger) { ledger = new risk.VirtualLedger(d.ledger); if (d.stats) demoStats = { ...demoStats, ...d.stats }; } })();
let ledgerTimer = null;
function saveLedger() {
  clearTimeout(ledgerTimer);
  ledgerTimer = setTimeout(() => { const v = { ledger: ledger.snapshot(), stats: demoStats, at: nowIso() }; try { writeJSON(LEDGER_FILE, v); } catch (e) {} if (PG) db.setSetting('live_demo', v); }, 1500);
}
// capital virtual por corretora: DEMO_CAPITAL_USDT (125) em USDT e o equivalente em cada outra moeda (USDC ≈ 125, BRL ≈ 125 × cotação)
function seedCapital(ex, coin, usdtPerCoin) {
  const ov = DEMO_CAPITAL[ex + '|' + coin];
  const amt = ov != null ? ov : (coin === 'USDT' ? DEMO_CAPITAL_USDT : DEMO_CAPITAL_USDT / Math.max(usdtPerCoin || 1, 1e-9));
  if (ledger.seed(ex, coin, amt)) saveLedger();
}
function seedAll() { for (const ex of EXCHANGES.filter(hasKeys)) { seedCapital(ex, 'USDT', 1); for (const s of SYMBOLS) { const [b, q] = s.split('/'); if (b !== 'USDT') seedCapital(ex, b, 1); if (q !== 'USDT') seedCapital(ex, q, 1); } } }
function rebalanceFee(coin, from, to, amount) {
  if (FIAT_CODES.has(coin)) return fiat27.bankCostFiat({ [coin]: bank27Of(coin) }, coin, amount, 1);   // 2.7.0: fiat volta por PIX/SEPA — custo por moeda (pct + fixo por transferência)
  const a = netCache[from]?.cur, b = netCache[to]?.cur;
  const n = a && b ? commonNets(a, b, coin)[0] : null;
  return n ? n.fee : SIM_REBAL_FEE;                                                   // rede mais barata em comum, senão estimativa
}
// fluxo LIVE completo com capital virtual (nenhuma ordem enviada). q traz buyLimit/sellLimit/fees e o lucro esperado.
async function runLiveDemo({ symbol, buyExchange, sellExchange, qty, q, source, type, usdtPerQuote = 1, rec = record }) {
  const [base, quoteCur] = symbol.split('/');
  // semear capital das 2 corretoras (BRL e outras fiat pela cotação atual)
  const mid = (q.buyPrice + q.sellPrice) / 2;
  seedCapital(buyExchange, quoteCur, quoteCur === 'USDT' ? 1 : 1 / mid); seedCapital(sellExchange, quoteCur, quoteCur === 'USDT' ? 1 : 1 / mid);
  seedCapital(buyExchange, base, base === 'USDT' ? 1 : mid); seedCapital(sellExchange, base, base === 'USDT' ? 1 : mid);
  const bx = client(buyExchange), sx = client(sellExchange);
  const prec = (ex, fn) => (e, v) => { try { return Number(ex[fn](symbol, v)); } catch (er) { return v; } };
  const r = await risk.liveDemoExecute({ symbol, buyExchange, sellExchange, qty, buyLimit: q.buyLimit, sellLimit: q.sellLimit, feeBuy: q.fees.buy, feeSell: q.fees.sell, ledger,
    amountPrec: (e, v) => Math.min(prec(bx, 'amountToPrecision')(e, v), prec(sx, 'amountToPrecision')(e, v)),
    pricePrec: (e, v) => e === buyExchange ? prec(bx, 'priceToPrecision')(e, v) : prec(sx, 'priceToPrecision')(e, v),
    minQty: Math.max(0, ...[bx, sx].map(c => { try { return Number(c.markets?.[symbol]?.limits?.amount?.min) || 0; } catch (e) { return 0; } })),
    rebalanceFee, fetchBooks: async () => { const [buyBook, sellBook] = await Promise.all([bookOf(buyExchange, symbol, true), bookOf(sellExchange, symbol, true)]); return { buyBook, sellBook }; } });
  const toUsdt = v => v * usdtPerQuote;
  const pnlU = toUsdt(r.netProfit), inv = r.filledBuy * (r.buyAvg || q.buyPrice) * usdtPerQuote;
  demoStats.rebalances += r.rebalances.length; demoStats.rebalanceCost += toUsdt(r.rebalanceCost || 0);
  if (r.status === 'executed') demoStats.trades++; else if (r.status === 'partial') demoStats.partial++; else if (r.status === 'not_filled') demoStats.notFilled++; else demoStats.aborted++;
  demoStats.pnl += pnlU; saveLedger();
  if (r.status === 'partial') alerts.raise('aviso', 'demo_partial', `LIVE-DEMO: execução parcial ${symbol} ${buyExchange}→${sellExchange} — desequilíbrio ${r.imbalance.toFixed(4)} ${base} (capital virtual)`);
  for (const rb of r.rebalances) rec({ source, type: 'rebalance', mode: 'LIVE_DEMO', status: 'dry_run', symbol, buyExchange: rb.from, sellExchange: rb.to, amount: rb.moved, netProfit: 0, message: `Reequilíbrio simulado ${rb.moved.toFixed(4)} ${rb.coin} ${rb.from}→${rb.to} (custo ${rb.fee.toFixed(4)} ${rb.coin}, já descontado no lucro da operação)` });
  const status = r.status === 'executed' || r.status === 'partial' ? 'dry_run' : r.status;
  const t = { type, mode: 'LIVE_DEMO', status, simFill: r.status, symbol, buyExchange, sellExchange, amount: r.amount ?? qty, filledBuy: r.filledBuy, filledSell: r.filledSell,
    netProfit: +pnlU.toFixed(6), netPct: inv > 0 ? +(pnlU / inv * 100).toFixed(4) : 0, expectedNetProfit: +(q.expectedUsdt != null ? q.expectedUsdt : toUsdt(q.netProfit || 0)).toFixed(6), grossPct: q.grossPct != null ? +Number(q.grossPct).toFixed(4) : null,
    rebalanceCost: +toUsdt(r.rebalanceCost || 0).toFixed(6), steps: r.steps.map(x => x.step + (x.info ? ': ' + x.info : '')),
    message: `LIVE-DEMO (capital virtual, nenhuma ordem real): ${r.status === 'executed' ? 'executada' : r.status === 'partial' ? 'execução parcial' : r.status === 'not_filled' ? 'não encheu' : 'cancelada — ' + (r.reason || '')} · P&L ${pnlU.toFixed(4)} USDT` };
  if (r.status !== 'aborted' || r.rebalances.length) rec({ source, ...t });
  return { ...t, raw: r };
}

// EXECUÇÃO DA ROTA COMPLETA (usada pelo clique manual e pelo Autobot)
// 2.1.0: idempotência, limites de risco (perda diária, exposição por corretora, operações em simultâneo) e disjuntor por corretora
async function executeRoute(input) {
  const owner = !input.getEx;
  // 2.2.0: chave sempre presente — sem Idempotency-Key, a mesma rota/valor em 10 s conta como a mesma operação (duplo clique)
  const baseKey = input.idempotencyKey || ('auto-manual:' + [input.buyExchange, input.sellExchange, input.symbol, Number(input.amount)].join(':') + ':' + Math.floor(Date.now() / 10000));
  const key = (owner ? '' : 'u:' + (input.uid || 'cliente') + ':') + String(baseKey).slice(0, 180);
  const claim = idem.begin(key);
  if (!claim.ok) return { code: 409, body: { ok: false, status: 'duplicate', message: 'Operação repetida (mesma chave de idempotência) — ignorada', previous: claim.result || null } };
  // 2.2.0: Risk Shield — pré-verificação (emergência, perdas, disjuntores, pernas órfãs) antes de qualquer cotação
  const pre = shieldGate({ id: key, type: 'cex', symbol: input.symbol, buyExchange: input.buyExchange, sellExchange: input.sellExchange, notional: Number(input.amount) || 0 }, { owner, pre: true, maxOrder: input.maxOrder });
  if (!pre.allowed) { idem.release(key); return shieldBody(pre); }
  const notional = Math.min(Number(input.amount) || 0, 1e7);
  for (const ex of [input.buyExchange, input.sellExchange]) if (EX_OK(ex) && breaker.isOpen(ex)) { idem.release(key); return { code: 503, body: { ok: false, status: 'aborted', message: `Corretora ${ex} bloqueada pelo disjuntor (erros seguidos) — tenta de novo mais tarde` } }; }
  const rk = owner ? riskMgr.canOpen({ buyExchange: input.buyExchange, sellExchange: input.sellExchange, notional }) : { ok: true };
  if (!rk.ok) { idem.release(key); if (rk.code === 'daily_loss') onLossLimit(); return { code: 429, body: { ok: false, status: 'blocked', reason: rk.code, message: rk.reason } }; }
  // 2.2.0: fila idempotente (memória + UNIQUE na BD/ficheiro); pending -> executing gravado ANTES de executar
  let enq;
  try { enq = await qEnqueue({ idemKey: key, uid: owner ? '' : String(input.uid || ''), kind: 'route', payload: { symbol: input.symbol, buyExchange: input.buyExchange, sellExchange: input.sellExchange, amount: Number(input.amount) || 0, source: input.source || 'manual', mode: owner ? modeInfo().mode : 'cliente', real: !(SIM() || !!input.forceDry) } }); }
  catch (e) { idem.release(key); return { code: 503, body: { ok: false, status: 'aborted', message: 'Fila de operações indisponível — nada executado (' + guard.redact(e.message).slice(0, 120) + ')' } }; }
  if (!enq.ok) { idem.finish(key, { status: 'duplicate' }); return { code: 409, body: { ok: false, status: 'duplicate', message: `Operação repetida (mesma chave de idempotência, camada ${enq.layer}) — ignorada`, previous: enq.op ? { id: enq.op.id, state: enq.op.state, result: enq.op.result || null } : null } }; }
  const rid = crypto.randomBytes(6).toString('hex');
  if (owner) riskMgr.begin(rid, { buyExchange: input.buyExchange, sellExchange: input.sellExchange, notional });
  let out = null, pnl = 0;
  try {
    const rr = await enq.q.run(enq.op.id, async (op, ctx) => {
      try { out = await _executeRoute({ ...input, idempotencyKey: key, _qctx: ctx, _opId: op.id }); }
      catch (e) { out = { code: 500, body: { ok: false, error: guard.redact(e.message) } }; throw e; }
      const st = out && out.body && out.body.status;
      if (st === 'executed' || st === 'dry_run') return { status: st, netProfit: Number(out.body.netProfit) || 0, mode: out.body.mode || null };
      if (st === 'partial') throw Object.assign(new Error(out.body.message || 'execução parcial'), { partial: true });
      throw new Error(String((out && out.body && (out.body.message || out.body.error)) || 'sem execução').slice(0, 200) + (st ? ' [' + st + ']' : ''));
    });
    if (!out) out = { code: 409, body: { ok: false, status: 'duplicate', message: 'Operação já reclamada por outra execução (' + (rr.reason || rr.state) + ') — ignorada' } };
    pnl = Number(out?.body?.netProfit) || 0;
  } catch (e) { out = { code: 500, body: { ok: false, error: guard.redact(e.message) } }; }
  finally { if (owner) riskMgr.end(rid, pnl); }
  if (owner && riskMgr.lossLimitHit()) onLossLimit();
  idem.finish(key, out.body);
  return out;
}
const rid0 = () => 'op-' + crypto.randomBytes(6).toString('hex');
function onLossLimit() {
  alerts.raise('critico', 'daily_loss', `Limite de perda diária atingido (${riskMgr.state().pnlToday} USDT) — Autobot em pausa até amanhã (UTC)`);
  if (!autobot.paused) { autobot.paused = true; autobot.pausedReason = 'limite de perda diária'; saveAutobot(); }
}
async function _executeRoute(input) {
  const send = (code, body) => ({ code, body });
  const source = input.source || 'manual';
  // 1.10.0: contexto por cliente (chaves, limites e histórico próprios); sem contexto = conta do dono
  const gx = input.getEx || client, hk = input.hasKeys || hasKeys, rec0 = input.record || record, dry = SIM() || !!input.forceDry;
  const rec = t => rec0({ ...t, opKey: input.idempotencyKey || null, queueOpId: input._opId || null });   // 2.2.0: liga histórico ↔ fila ↔ auditoria
  // 2.2.0: Risk Shield — verificação final com a cotação acabada de calcular (idade + slippage + valor + exposição)
  const gateNow = (q, attempt) => {
    const qc = q.symbol.split('/')[1], usd = ['USDT', 'USDC', 'FDUSD', 'DAI', 'USDE', 'PYUSD', 'USD'].includes(qc);
    const g = shieldGate({ id: input.idempotencyKey, type: 'cex', symbol: q.symbol, buyExchange: q.buyExchange, sellExchange: q.sellExchange, notional: usd ? q.amount * q.buyPrice : q.amount, slippagePct: q.slippagePct, quoteAgeMs: q.quoteAgeMs + (Date.now() - (q.computedAt || 0)) }, { owner: !input.getEx, maxOrder: input.maxOrder });
    if (g.allowed) return null;
    const b = shieldBody(g, { attempts: attempt, symbol: q.symbol, buyExchange: q.buyExchange, sellExchange: q.sellExchange, amount: q.amount });
    if (b.body.status === 'held') rec({ source, status: 'held', reason: g.codes[0], symbol: q.symbol, buyExchange: q.buyExchange, sellExchange: q.sellExchange, amount: q.amount, netProfit: 0, attempts: attempt, lastNetPct: q.netPct, message: b.body.message });
    return b;
  };
  const mode = input.getEx ? (dry ? 'PAPER' : 'LIVE') : modeInfo().mode;
  const maxQ = Math.min(input.maxOrder ?? MAX_ORDER_QUOTE, input.getEx ? Infinity : filters().maxPerTrade);
  if (STOPPED || (input.isStopped && input.isStopped())) return send(423, { ok: false, status: 'aborted', message: 'Bot parado pelo botão de emergência' });
  const { buyExchange, sellExchange, symbol } = input;
  const amount = Number(input.amount);
  if (!EX_OK(buyExchange) || !EX_OK(sellExchange) || buyExchange === sellExchange)
    return send(400, { ok: false, error: 'Corretoras inválidas' });
  if (!SYMBOLS.includes(symbol)) return send(400, { ok: false, error: 'Par não permitido' });
  if (!(amount > 0) || amount > 1e7) return send(400, { ok: false, error: 'Quantidade inválida' });
  if (!dry && (!hk(buyExchange) || !hk(sellExchange)))
    return send(400, { ok: false, error: 'Faltam chaves API nas duas corretoras' });

  const [base, quoteCur] = symbol.split('/');
  let last = null; const why = {};
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (STOPPED) break;
    // RECALCULAR ROTA com livros de ofertas atuais (cotações antigas são descartadas em quote())
    if (input._op25) exec25.note(input._op25, 1, `a recalcular a rota com livros atuais (tentativa ${attempt}/${MAX_ATTEMPTS})`);
    let q = await quote(buyExchange, sellExchange, symbol, amount, { why });
    last = q;
    if (!q) { await sleep(1500); continue; }
    if (q.amount * q.buyPrice > maxQ)
      return send(400, { ok: false, status: 'aborted', message: `Acima do limite por operação (${maxQ} ${quoteCur})` });

    // PROTEÇÃO ANTI-PERDA: só avança com lucro líquido (VWAP − taxas − slippage − reequilíbrio) acima do mínimo e dentro dos filtros
    if (!q.preview.meetsMin) { await sleep(1500 * attempt); continue; }
    { const b = gateNow(q, attempt); if (b) return b; }

    // 2.5.0: operação com etapas reais (sequencial: compra → confirma → vende ≤ comprado). Simulação ou, só com LIVE desbloqueado, real.
    if (input._op25 && !input.getEx) {
      if (!dry) {   // real: reverificação final com livros frescos e Shield outra vez, imediatamente antes das ordens (como no caminho 2.4)
        const f = await quote(buyExchange, sellExchange, symbol, amount, { fresh: true });
        if (!f || !f.preview.meetsMin) { last = f || last; await sleep(1500 * attempt); continue; }
        Object.assign(q, f); { const b = gateNow(q, attempt); if (b) return b; }
        if (!realOrdersAllowed()) return send(423, { ok: false, status: 'blocked', message: 'LIVE bloqueado' });
      }
      return send(200, await runOp25({ input: { ...input, amount: Math.min(amount, q.amount || amount) }, q, attempt, dry, mode, gx, rec, source }));
    }

    if (dry && mode === 'LIVE_DEMO') {
      const t = await runLiveDemo({ symbol, buyExchange, sellExchange, qty: amount, q, source, type: 'taker', rec });
      const { raw, ...body } = t;
      return send(200, { ok: true, ...body, attempts: attempt, preview: q.preview, orders: [] });
    }
    if (dry) {
      const t = { status: 'dry_run', mode, symbol, buyExchange, sellExchange, amount, netProfit: q.netProfit, netPct: q.netPct, attempts: attempt, preview: q.preview };
      if (mode === 'DEMO') { demoStats.pnl += q.netProfit; demoStats.trades++; saveLedger(); }
      rec({ source, ...t });
      return send(200, { ok: true, ...t, message: `Simulação (${mode}): lucro líquido ${q.netProfit.toFixed(4)} ${quoteCur} (${q.netPct.toFixed(3)}%) — nenhuma ordem enviada`, orders: [] });
    }
    if (!realOrdersAllowed() && !input.getEx) return send(423, { ok: false, status: 'blocked', message: 'LIVE bloqueado' });   // defesa extra

    // saldo suficiente nos dois lados (o dinheiro já está em cada corretora)
    const bx = gx(buyExchange), sx = gx(sellExchange);
    const [bBal, sBal] = await Promise.all([bx.fetchBalance(), sx.fetchBalance()]);
    if ((bBal.free[quoteCur] ?? 0) < amount * q.buyLimit * 1.002 || (sBal.free[base] ?? 0) < amount)
      return send(200, { ok: true, status: 'aborted', attempts: attempt, netProfit: 0, message: `Saldo insuficiente: precisa de ${quoteCur} na ${buyExchange} e ${base} na ${sellExchange}`, orders: [] });

    // REVERIFICAÇÃO FINAL: livros lidos de novo imediatamente antes de enviar as ordens
    const f = await quote(buyExchange, sellExchange, symbol, amount, { fresh: true });
    if (!f || !f.preview.meetsMin) { last = f || last; await sleep(1500 * attempt); continue; }
    Object.assign(q, f);
    { const b = gateNow(q, attempt); if (b) return b; }      // 2.2.0: Shield outra vez com os livros frescos, imediatamente antes das ordens
    // ordens LIMIT IOC no pior preço calculado: nunca executam a preço pior que o recalculado
    const amt = Number(bx.amountToPrecision(symbol, amount));
    // 2.2.0: clientOrderId determinístico (chave de idempotência + perna): a corretora recusa a 2.ª ordem com o mesmo id (Gate: sem id próprio)
    const cid = (ex, leg) => (input._qctx && ex.id !== 'gate' ? { clientOrderId: input._qctx.clientOrderId(leg) } : {});
    const [o1, o2] = await Promise.allSettled([
      bx.createOrder(symbol, 'limit', 'buy', amt, Number(bx.priceToPrecision(symbol, q.buyLimit)), { timeInForce: 'IOC', ...cid(bx, 'buy') }),
      sx.createOrder(symbol, 'limit', 'sell', amt, Number(sx.priceToPrecision(symbol, q.sellLimit)), { timeInForce: 'IOC', ...cid(sx, 'sell') })
    ]);
    const orders = [o1, o2].map((r, i) => r.status === 'fulfilled'
      ? { side: i ? 'sell' : 'buy', id: r.value.id, filled: r.value.filled, price: r.value.average ?? r.value.price, status: r.value.status, amount: amt, feeCost: r.value.fee && Number.isFinite(Number(r.value.fee.cost)) && r.value.fee.currency === quoteCur ? Number(r.value.fee.cost) : undefined }
      : { side: i ? 'sell' : 'buy', error: guard.redact(r.reason?.message || '') });
    if (input._qctx) for (const o of orders) if (o.id) await input._qctx.recordOrder({ exchange: o.side === 'buy' ? buyExchange : sellExchange, symbol, id: o.id, side: o.side, clientOrderId: cid(o.side === 'buy' ? bx : sx, o.side).clientOrderId || null }).catch(() => {});
    let fb = orders[0].filled || 0, fsl = orders[1].filled || 0;
    // PERNA INCOMPLETA: tenta completar o lado que ficou atrás (até 3x, sempre com lucro líquido >= 0 na rota completa)
    if ((fb > 0 || fsl > 0) && Math.abs(fb - fsl) > amt * 0.01) {
      const fix = await completeLeg({ bx, sx, symbol, fb, fsl, q });
      orders.push(...fix.orders); fb = fix.fb; fsl = fix.fsl;
    }
    if (input._qctx) for (const o of orders.slice(2)) if (o.id) await input._qctx.recordOrder({ exchange: o.side === 'buy' ? buyExchange : sellExchange, symbol, id: o.id, side: o.side, fix: true }).catch(() => {});
    const ok = fb > 0 && Math.abs(fb - fsl) <= amt * 0.01;
    if (!ok && (fb > 0 || fsl > 0)) { if (input.onImbalance) input.onImbalance(); else setStopped(true, 'desequilíbrio entre pernas'); } // continua desequilibrada: pára tudo até o utilizador verificar
    // 2.2.0: lucro REALIZADO calculado das ordens preenchidas (o netProfit continua a ser o ESTIMADO antes das ordens, como na 2.1)
    const realized = realizedFromOrders(orders, q.fees.buy, q.fees.sell);
    if (!input.getEx) shieldRecordReal(realized ? realized.pnl : NaN, { id: input.idempotencyKey || rid0(), type: 'cex', symbol, legs: [{ exchange: buyExchange, side: 'buy', symbol, qty: amt, filled: fb }, { exchange: sellExchange, side: 'sell', symbol, qty: amt, filled: fsl }] });
    const t = { status: ok ? 'executed' : (fb > 0 || fsl > 0) ? 'partial' : 'aborted', symbol, buyExchange, sellExchange, amount: amt, netProfit: ok ? q.netProfit : 0, netProfitLabel: 'ESTIMADO', realizedProfit: realized ? +realized.pnl.toFixed(8) : null, netPct: q.netPct, attempts: attempt, preview: q.preview, orders, feeBuy: q.fees.buy, feeSell: q.fees.sell };
    rec({ source, ...t });
    return send(200, { ok: true, ...t, message: ok
      ? `Executado: lucro estimado ${q.netProfit.toFixed(4)} ${quoteCur}`
      : (fb > 0 || fsl > 0)
        ? `Desequilíbrio: comprou ${fb} e vendeu ${fsl} ${base}. Bot parado — reequilibre os saldos e volte a ligar o servidor.`
        : 'Nenhuma ordem executou (preço mudou antes) — sem perda' });
  }
  const allStale = (why.stale || 0) >= MAX_ATTEMPTS;   // 2.2.0: cotação antiga em todas as tentativas = bloqueio explícito (nunca executa com cotação velha)
  const t = { status: 'held', symbol, buyExchange, sellExchange, amount, netProfit: 0, attempts: MAX_ATTEMPTS, lastNetPct: last?.netPct ?? null, ...(allStale ? { reason: 'stale_quote' } : {}) };
  rec({ source, ...t });
  return send(200, { ok: true, ...t, message: allStale ? `Cotação antiga (> ${filters().maxQuoteAgeMs} ms) em todas as ${MAX_ATTEMPTS} tentativas — bloqueado, nenhuma ordem enviada` : `Sem lucro após ${MAX_ATTEMPTS} recálculos — nenhuma ordem enviada, saldo mantido`, orders: [] });
}

// completa a perna que ficou para trás sem vender abaixo do custo da compra (nem comprar acima da venda)
async function completeLeg({ bx, sx, symbol, fb, fsl, q }) {
  const orders = [];
  for (let i = 0; i < 3 && Math.abs(fb - fsl) > 1e-9; i++) {
    const diff = Math.abs(fb - fsl);
    try {
      if (fb > fsl) {               // comprou mais do que vendeu: vender o resto na corretora de venda
        const ob = await sx.fetchOrderBook(symbol, 20); const w = walk(ob.bids, diff);
        const floor = q.buyPrice * (1 + q.fees.buy) / (1 - q.fees.sell); // preço mínimo sem prejuízo
        if (!w || w.worst < floor) { await sleep(1500); continue; }
        const o = await sx.createOrder(symbol, 'limit', 'sell', Number(sx.amountToPrecision(symbol, diff)), Number(sx.priceToPrecision(symbol, w.worst)), { timeInForce: 'IOC' });
        fsl += o.filled || 0; orders.push({ side: 'sell', fix: true, id: o.id, filled: o.filled, price: o.average ?? o.price });
      } else {                      // vendeu mais do que comprou: comprar o resto na corretora de compra
        const ob = await bx.fetchOrderBook(symbol, 20); const w = walk(ob.asks, diff);
        const cap = q.sellPrice * (1 - q.fees.sell) / (1 + q.fees.buy); // preço máximo sem prejuízo
        if (!w || w.worst > cap) { await sleep(1500); continue; }
        const o = await bx.createOrder(symbol, 'limit', 'buy', Number(bx.amountToPrecision(symbol, diff)), Number(bx.priceToPrecision(symbol, w.worst)), { timeInForce: 'IOC' });
        fb += o.filled || 0; orders.push({ side: 'buy', fix: true, id: o.id, filled: o.filled, price: o.average ?? o.price });
      }
    } catch (e) { orders.push({ fix: true, error: guard.redact(e.message) }); await sleep(1500); }
  }
  return { orders, fb, fsl };
}

// INVENTÁRIO: mostra quantas operações ainda cabem em cada lado e avisa quando é preciso reequilibrar
const REBALANCE_MIN_OPS = Number(process.env.REBALANCE_MIN_OPS ?? 2);
app.get('/api/inventory', wrap(async (req, res) => {
  const amount = Number(req.query.amount) || DEFAULT_AMOUNT;
  const ids = EXCHANGES.filter(hasKeys);
  const bals = {};
  await Promise.all(ids.map(async id => { try { bals[id] = (await client(id).fetchBalance()).free; } catch (e) { bals[id] = { error: guard.redact(e.message) }; } }));
  const out = ids.map(id => {
    const b = bals[id] || {}; if (b.error) return { exchange: id, error: b.error };
    const coins = Object.fromEntries(COINS.map(c => [c, b[c] ?? 0]));
    const opsBuy = Math.floor((coins.USDT || 0) / amount), opsBuyUSDC = Math.floor((coins.USDC || 0) / amount); // compras possíveis (pares /USDT e /USDC)
    const low = COINS.filter(c => c !== 'USDT' && c !== 'USDC' && (coins[c] || 0) > 0 && coins[c] < amount * REBALANCE_MIN_OPS);
    return { exchange: id, coins, opsBuy, opsBuyUSDC, needsRebalance: opsBuy < REBALANCE_MIN_OPS || low.length > 0, lowCoins: low };
  });
  res.json({ ok: true, amount, minOps: REBALANCE_MIN_OPS, inventory: out,
    note: 'Reequilibrar só quando necessário, pela rede mais barata (ex.: BEP20 / TRC20 conforme a moeda), e de preferência em lote.' });
}));


// ---------- EXECUÇÃO MAKER NUMA PONTA ----------
// 1) põe uma ordem limitada (post-only, fica no livro) no melhor preço da ponta maker;
// 2) espera até MAKER_WAIT_SEC que alguém a execute, verificando sempre se a outra ponta ainda dá lucro (senão cancela);
// 3) o que for executado é logo fechado na outra corretora a mercado (IOC com preço-limite sem prejuízo).
// Em DRY_RUN não envia ordens: segue os negócios públicos e só conta como executada se houver negócios ao nosso preço.
const MAKER_WAIT_SEC = Number(process.env.MAKER_WAIT_SEC ?? 180);
async function executeMaker(input) {
  const send = (code, body) => ({ code, body });
  const source = input.source || 'manual';
  if (STOPPED) return send(423, { ok: false, status: 'aborted', message: 'Bot parado pelo botão de emergência' });
  const { buyExchange, sellExchange, symbol } = input, amount = Number(input.amount);
  if (!EXCHANGES.includes(buyExchange) || !EXCHANGES.includes(sellExchange) || buyExchange === sellExchange) return send(400, { ok: false, error: 'Corretoras inválidas' });
  if (!SYMBOLS.includes(symbol)) return send(400, { ok: false, error: 'Par não permitido' });
  if (!(amount > 0)) return send(400, { ok: false, error: 'Quantidade inválida' });
  if (!SIM() && (!hasKeys(buyExchange) || !hasKeys(sellExchange))) return send(400, { ok: false, error: 'Faltam chaves API nas duas corretoras' });
  const q = await quote(buyExchange, sellExchange, symbol, amount);
  if (!q || !q.maker) return send(200, { ok: true, status: 'aborted', message: 'Livro sem profundidade suficiente' });
  if (amount * q.buyPrice > MAX_ORDER_QUOTE) return send(400, { ok: false, status: 'aborted', message: `Acima do limite por operação (${MAX_ORDER_QUOTE})` });
  const m = { ...q.maker }, [base, quoteCur] = symbol.split('/');
  // 1.11.0: pôr a ordem 1 tick À FRENTE do melhor preço (quando o spread deixa), para ficar primeiro na fila.
  // Antes ficava atrás de toda a quantidade já parada nesse preço e quase nunca era executada.
  let jumped = false;
  try {
    const mex = m.side === 'compra' ? client(buyExchange) : client(sellExchange);
    await ensureMarkets(mex);
    const pp = mex.markets?.[symbol]?.precision?.price; const tick = pp == null ? null : (pp >= 1 ? Math.pow(10, -pp) : pp);
    const mb = await bookOf(m.side === 'compra' ? buyExchange : sellExchange, symbol);
    const bb0 = mb.bids[0]?.[0], ba0 = mb.asks[0]?.[0];
    if (tick && bb0 && ba0 && ba0 - bb0 > tick * 1.5) {
      const np = m.side === 'compra' ? bb0 + tick : ba0 - tick;
      const fM0 = m.side === 'compra' ? q.fees.buyMaker : q.fees.sellMaker;
      const inv = m.side === 'compra' ? amount * np * (1 + fM0) : m.invest, rev = m.side === 'compra' ? m.revenue : amount * np * (1 - fM0);
      // só salta se ainda ficar acima do lucro mínimo; senão mantém o preço original
      if ((rev - inv) / inv * 100 >= minPct()) { m.invest = inv; m.revenue = rev; m.limitPrice = np; m.netProfit = rev - inv; m.netPct = m.netProfit / inv * 100; jumped = true; }
    }
  } catch (e) {}
  if (!m.realistic || m.netPct < minPct()) { const t = { type: 'maker', status: 'held', symbol, buyExchange, sellExchange, amount, netProfit: 0, lastNetPct: m.netPct }; record({ source, ...t }); return send(200, { ok: true, ...t, message: `Maker ${m.netPct.toFixed(3)}% abaixo do mínimo — nada enviado` }); }
  { const g = shieldGate({ type: 'maker', symbol, buyExchange, sellExchange, notional: amount * q.buyPrice, slippagePct: q.slippagePct, quoteAgeMs: q.quoteAgeMs + (Date.now() - q.computedAt) }); if (!g.allowed) { const b = shieldBody(g); return send(b.code, b.body); } }   // 2.2.0: Risk Shield
  const bx = client(buyExchange), sx = client(sellExchange);
  const mx = m.side === 'compra' ? bx : sx, tx = m.side === 'compra' ? sx : bx;   // corretora maker / corretora taker
  const makerSide = m.side === 'compra' ? 'buy' : 'sell';
  const fM = m.side === 'compra' ? q.fees.buyMaker : q.fees.sellMaker, fT = m.side === 'compra' ? q.fees.sell : q.fees.buy;
  // preço-limite da ponta taker que ainda dá lucro mínimo face ao nosso preço maker
  const takerLimit = m.side === 'compra' ? m.limitPrice * (1 + fM) * (1 + minPct() / 100) / (1 - fT) : m.limitPrice * (1 - fM) / ((1 + fT) * (1 + minPct() / 100));
  const stillOk = async () => { const ob = await tx.fetchOrderBook(symbol, 20); const w = walk(m.side === 'compra' ? ob.bids : ob.asks, amount); return w && (m.side === 'compra' ? w.worst >= takerLimit : w.worst <= takerLimit); };
  const t0 = Date.now(), deadline = t0 + MAKER_WAIT_SEC * 1000;
  let filled = 0, order = null, cancelled = null;
  if (SIM()) {
    // simulação: conta como executada a quantidade negociada publicamente ao nosso preço (ou melhor para quem nos vende/compra)
    let since = t0;
    // fila à nossa frente: quantidade que já estava nesse preço (essa é executada antes da nossa)
    let ahead = 0; if (!jumped) try { const ob0 = await mx.fetchOrderBook(symbol, 20); const lv = (makerSide === 'buy' ? ob0.bids : ob0.asks).find(([p]) => p === m.limitPrice); ahead = lv ? lv[1] : 0; } catch (e) {}
    while (Date.now() < deadline && filled < amount) {
      await sleep(5000);
      if (!(await stillOk().catch(() => false))) { cancelled = 'outra ponta deixou de dar lucro'; break; }
      try {
        const tr = await mx.fetchTrades(symbol, since);
        for (const x of tr) { if (x.timestamp < since) continue; const hit = makerSide === 'buy' ? (x.side === 'sell' && x.price <= m.limitPrice) : (x.side === 'buy' && x.price >= m.limitPrice); if (!hit) continue; const better = makerSide === 'buy' ? x.price < m.limitPrice : x.price > m.limitPrice; let a = x.amount; if (!better) { const use = Math.min(ahead, a); ahead -= use; a -= use; } filled += a; }
        if (tr.length) since = Math.max(since, ...tr.map(x => x.timestamp + 1));
      } catch (e) {}
    }
    filled = Math.min(filled, amount);
  } else {
    // saldo nos dois lados
    const [bBal, sBal] = await Promise.all([bx.fetchBalance(), sx.fetchBalance()]);
    if ((bBal.free[quoteCur] ?? 0) < amount * q.buyLimit * 1.002 || (sBal.free[base] ?? 0) < amount)
      return send(200, { ok: true, status: 'aborted', netProfit: 0, message: `Saldo insuficiente: precisa de ${quoteCur} na ${buyExchange} e ${base} na ${sellExchange}` });
    const amt = Number(mx.amountToPrecision(symbol, amount));
    order = await mx.createOrder(symbol, 'limit', makerSide, amt, Number(mx.priceToPrecision(symbol, m.limitPrice)), { postOnly: true });
    while (Date.now() < deadline) {
      await sleep(3000);
      const o = await mx.fetchOrder(order.id, symbol).catch(() => null); if (o) filled = o.filled || 0;
      if (filled >= amt * 0.999 || (o && o.status === 'closed')) break;
      if (o && o.status === 'canceled') { cancelled = 'corretora cancelou (post-only)'; break; }
      if (!(await stillOk().catch(() => false))) { cancelled = 'outra ponta deixou de dar lucro'; break; }
    }
    try { await mx.cancelOrder(order.id, symbol); } catch (e) {}
    const o = await mx.fetchOrder(order.id, symbol).catch(() => null); if (o) filled = o.filled || filled;
  }
  // fechar o que foi executado na outra corretora
  let closed = 0, closeOrder = null, profit = 0;
  if (filled > 0) {
    const ob = await tx.fetchOrderBook(symbol, 20), w = walk(m.side === 'compra' ? ob.bids : ob.asks, filled);
    const px = w ? w.avg : null;
    if (SIM()) { if (w) closed = filled; }
    else if (w) {
      const lim = m.side === 'compra' ? Math.max(w.worst, m.limitPrice * (1 + fM) / (1 - fT)) : Math.min(w.worst, m.limitPrice * (1 - fM) / (1 + fT));
      closeOrder = await tx.createOrder(symbol, 'limit', m.side === 'compra' ? 'sell' : 'buy', Number(tx.amountToPrecision(symbol, filled)), Number(tx.priceToPrecision(symbol, lim)), { timeInForce: 'IOC' });
      closed = closeOrder.filled || 0;
    }
    if (px && closed > 0) profit = m.side === 'compra' ? closed * (px * (1 - fT) - m.limitPrice * (1 + fM)) : closed * (m.limitPrice * (1 - fM) - px * (1 + fT));
    if (!SIM() && Math.abs(filled - closed) > filled * 0.01) setStopped(true);
  }
  const status = filled <= 0 ? 'not_filled' : Math.abs(filled - closed) > filled * 0.01 ? 'partial' : (SIM() ? 'dry_run' : 'executed');
  const t = { type: 'maker', status, symbol, buyExchange, sellExchange, makerSide: m.side, limitPrice: m.limitPrice, frontOfQueue: jumped, amount, filled, closed, netProfit: profit, expectedNetProfit: m.netProfit, waitedSec: Math.round((Date.now() - t0) / 1000), cancelled };
  record({ source, ...t });
  const msg = status === 'not_filled' ? `Ordem maker não foi executada em ${t.waitedSec}s${cancelled ? ' (' + cancelled + ')' : ''} — sem perda` :
    status === 'partial' ? `Desequilíbrio: executou ${filled} e fechou ${closed} ${base}. Bot parado — verifique os saldos.` :
    `${SIM() ? 'Simulação' : 'Executado'}: ${filled.toFixed(4)} ${base} com ordem maker na ${m.side} → lucro ${profit.toFixed(4)} ${quoteCur}${filled < amount ? ' (execução parcial)' : ''}`;
  return send(200, { ok: true, ...t, message: msg });
}
app.post('/api/execute-maker', wrap(async (req, res) => { const r = await executeMaker({ ...(req.body || {}), source: 'manual' }); res.status(r.code).json(r.body); }));

// ---------- ROTA COM TRANSFERÊNCIA (método Arb Desk) ----------
// Compra a moeda na corretora A, pede o endereço de depósito na B, saca pela rede mais barata em comum,
// espera o depósito, recalcula e só vende na B se ainda houver lucro (senão mantém a moeda, sem prejuízo).
// O lucro já desconta a taxa de saque da rede. Em DRY_RUN só simula; em real precisa de chaves com SAQUE
// (de preferência com lista branca de endereços) nas corretoras de origem.
const NET_TTL = 30 * 60000;
const TRANSFER_TIMEOUT_MIN = Number(process.env.TRANSFER_TIMEOUT_MIN ?? 30);
const netCache = {}; // id -> { at, cur, error }
const NET_ALIAS = { OPTIMISM: 'OP', 'AVAXC-CHAIN': 'AVAXC', AVAX_C: 'AVAXC', BSC: 'BEP20', TRX: 'TRC20', ETH: 'ERC20', POLYGON: 'MATIC', ARB: 'ARBITRUM', ARBONE: 'ARBITRUM', KAVAEVM: 'KAVAEVM' };
const normNet = n => { const u = String(n || '').toUpperCase(); return NET_ALIAS[u] || u; };
// 1.9.5: um pedido por corretora de cada vez (antes, cada par de rotas pedia a lista completa de moedas em paralelo:
// dezenas de cópias de vários MB ao mesmo tempo = falta de memória no Render)
const netInflight = {}; let netLock = Promise.resolve();
function networksOf(id) {
  const c = netCache[id];
  if (c && Date.now() - c.at < (c.error ? 300000 : NET_TTL)) return Promise.resolve(c.cur);
  if (!netInflight[id]) { const run = netLock.then(() => _networksOf(id)); netLock = run.catch(() => {}); netInflight[id] = run.finally(() => { delete netInflight[id]; }); }
  return netInflight[id];
}
async function _networksOf(id) {
  const c = netCache[id];
  if (c && Date.now() - c.at < (c.error ? 300000 : NET_TTL)) return c.cur;
  if (memNow() > MEM_SOFT_MB) { if (global.gc) global.gc(); if (memNow() > MEM_SOFT_MB) return c?.cur || {}; }
  const ex = client(id); let cur = {};
  try {
    { if (id === 'binance') ex.options.fetchCurrencies = true;
      let all; try { all = await ex.fetchCurrencies() || {}; } finally { if (id === 'binance') ex.options.fetchCurrencies = false; }
      const keep = KEEP_COINS(); cur = {}; for (const k of Object.keys(all)) if (keep.has(k)) { const v = all[k]; delete v.info; for (const n of Object.values(v.networks || {})) delete n.info; cur[k] = v; }
      all = null; if (global.gc) global.gc(); }
    const codes = [...new Set(SYMBOLS.map(x => x.split('/')[0]))];
    const missing = codes.some(code => Object.values(cur[code]?.networks || {}).some(n => typeof n.fee !== 'number'));
    if (missing && ex.has.fetchDepositWithdrawFees && hasKeys(id)) {
      try {
        const f = await ex.fetchDepositWithdrawFees(codes);
        for (const code of codes) for (const [net, v] of Object.entries(f[code]?.networks || {})) {
          const w = v?.withdraw?.fee; if (typeof w !== 'number') continue;
          cur[code] = cur[code] || { networks: {} }; cur[code].networks = cur[code].networks || {};
          const k = Object.keys(cur[code].networks).find(x => normNet(x) === normNet(net)) || net;
          cur[code].networks[k] = { ...(cur[code].networks[k] || {}), fee: w };
        }
      } catch (e) {}
    }
    netCache[id] = { at: Date.now(), cur };
  } catch (e) { netCache[id] = { at: Date.now(), cur: c?.cur || {}, error: guard.redact(e.message).slice(0, 160) }; }
  return netCache[id].cur;
}
// 1.15.1: taxas reais de levantamento por moeda/rede/corretora (só leitura) — base para calcular o custo de reequilíbrio
app.get('/api/withdraw-fees', wrap(async (req, res) => {
  const coins = String(req.query.coins || 'USDT,USDS').toUpperCase().split(',').map(x => x.trim()).filter(Boolean).slice(0, 6);
  const ids = EXCHANGES.filter(hasKeys), out = {};
  for (const id of ids) {
    let cur = {}; try { cur = await _networksOf(id); } catch (e) { out[id] = { error: guard.redact(e.message).slice(0, 120) }; continue; }
    out[id] = {};
    for (const c of coins) out[id][c] = Object.entries(cur[c]?.networks || {}).map(([k, v]) => ({ network: normNet(k), fee: typeof v.fee === 'number' ? v.fee : null, withdraw: v.withdraw !== false && v.active !== false, deposit: v.deposit !== false && v.active !== false, min: v.limits?.withdraw?.min ?? null }))
      .sort((a, b) => (a.fee ?? 1e9) - (b.fee ?? 1e9));
    if (global.gc) global.gc();
  }
  res.json({ ok: true, coins, fees: out });
}));
// redes em comum: saque ativo em A, depósito ativo em B, taxa de saque conhecida; a mais barata primeiro
function commonNets(curA, curB, code) {
  const a = curA[code]?.networks || {}, b = curB[code]?.networks || {};
  const bMap = {}; for (const [k, v] of Object.entries(b)) bMap[normNet(k)] = { key: k, ...v };
  const out = [];
  for (const [k, v] of Object.entries(a)) {
    const nb = bMap[normNet(k)];
    if (!nb || v.withdraw === false || v.active === false || nb.deposit === false || nb.active === false || typeof v.fee !== 'number') continue;
    out.push({ network: normNet(k), netA: k, netB: nb.key, fee: v.fee, min: v.limits?.withdraw?.min ?? null });
  }
  return out.sort((x, y) => x.fee - y.fee);
}
function calcTransfer(bb, sb, fb, fs_, amount, wfee) {
  const buy = walk(bb.asks, amount); if (!buy) return null;
  const got = amount * (1 - fb) - wfee;       // taxa de compra cobrada na moeda + taxa de saque
  if (got <= 0) return null;
  const sell = walk(sb.bids, got); if (!sell) return null;
  const cost = amount * buy.avg, revenue = got * sell.avg * (1 - fs_), net = revenue - cost;
  return { buy, sell, got, cost, revenue, net, netPct: net / cost * 100, feesTotal: cost * fb + wfee * buy.avg + got * sell.avg * fs_ };
}
async function quoteTransfer(buyId, sellId, symbol, amount) {
  const [base, q] = symbol.split('/');
  const bx = client(buyId), sx = client(sellId);
  await Promise.all([ensureMarkets(bx), ensureMarkets(sx), refreshFees(buyId), refreshFees(sellId)]);
  const [curA, curB] = await Promise.all([networksOf(buyId), networksOf(sellId)]);
  const nets = commonNets(curA, curB, base);
  if (!nets.length) return null;
  const net = nets[0];
  const [bb, sb] = await Promise.all([bookOf(buyId, symbol), bookOf(sellId, symbol)]);
  const fb = takerFee(bx, symbol), fs_ = takerFee(sx, symbol);
  const r = calcTransfer(bb, sb, fb, fs_, amount, net.fee);
  if (!r) return null;
  const hiAmt = MAX_ORDER_QUOTE / Math.max(bb.asks[0]?.[0] || 1, 1e-9);
  let best = null, bestAmt = 0;
  for (let i = 1; i <= 40; i++) {
    const amt = hiAmt * i / 40; if (net.min && amt < net.min) continue;
    const m = calcTransfer(bb, sb, fb, fs_, amt, net.fee);
    if (m && m.netPct >= minPct() && (!best || m.net > best.net)) { best = m; bestAmt = amt; }
  }
  return {
    type: 'transfer', symbol, buyExchange: buyId, sellExchange: sellId, amount, quote: q,
    network: net.network, withdrawFee: net.fee, withdrawMin: net.min, otherNetworks: nets.slice(1, 4).map(n => ({ network: n.network, fee: n.fee })),
    buyPrice: r.buy.avg, sellPrice: r.sell.avg, buyLimit: r.buy.worst, sellLimit: r.sell.worst,
    grossPct: (r.sell.avg / r.buy.avg - 1) * 100, netPct: r.netPct, netProfit: r.net, fees: { buy: fb, sell: fs_ },
    steps: ['VERIFICAR PREÇOS', 'VERIFICAR SALDO', `COMPRAR ${base} na ${buyId}`, `ENDEREÇO DE DEPÓSITO na ${sellId} (${net.network}, taxa ${net.fee} ${base})`, 'SAQUE', 'AGUARDAR DEPÓSITO', 'RECALCULAR ROTA', `VENDER ${base} na ${sellId}`],
    preview: { invest: r.cost, revenue: r.revenue, feesTotal: r.feesTotal, netProfit: r.net, netPct: r.netPct, meetsMin: r.netPct >= minPct(), minProfitPct: minPct(),
      maxAmount: best ? bestAmt : 0, maxInvest: best ? best.cost : 0, maxNetProfit: best ? best.net : 0 }
  };
}
async function scanTransfers(amount, all) {
  const list = [];
  for (const symbol of SYMBOLS) {
    const ids = [];
    for (const id of EXCHANGES) if (await supports(id, symbol)) ids.push(id);
    const pairs = []; for (const a of ids) for (const b of ids) if (a !== b) pairs.push([a, b]);
    const qs = await Promise.all(pairs.map(([a, b]) => quoteTransfer(a, b, symbol, amount).catch(() => null)));
    for (const q of qs) if (q && (all || q.netPct > 0)) list.push({ id: `T:${symbol}:${q.buyExchange}>${q.sellExchange}`, ...q });
  }
  list.sort((x, y) => (y.preview.maxNetProfit - x.preview.maxNetProfit) || (y.netProfit - x.netProfit));
  return { ok: true, type: 'transfer', minProfitPct: minPct(), opportunities: list.slice(0, 20) };
}
app.get('/api/transfer-opportunities', wrap(async (req, res) => res.json(await scanTransfers(Number(req.query.amount) || DEFAULT_AMOUNT, req.query.all === '1'))));
app.get('/api/networks', wrap(async (req, res) => {
  const code = String(req.query.coin || 'USDT').toUpperCase(), ids = EXCHANGES.filter(id => !(marketFail[id] && Date.now() - marketFail[id] < 60000));
  const out = {};
  await Promise.all(ids.map(async id => { const c = await networksOf(id); out[id] = Object.entries(c[code]?.networks || {}).map(([k, v]) => ({ network: normNet(k), fee: v.fee ?? null, withdraw: v.withdraw !== false, deposit: v.deposit !== false })).sort((a, b) => (a.fee ?? 1e9) - (b.fee ?? 1e9)); }));
  res.json({ ok: true, coin: code, networks: out });
}));

// execução da rota com transferência: corre em segundo plano (o depósito pode demorar minutos)
const transferJobs = new Map();
function jobStep(job, step, info) { job.steps.push({ at: new Date().toISOString(), step, info }); job.current = step; }
async function executeTransfer(input) {
  if (STOPPED) return { code: 423, body: { ok: false, status: 'aborted', message: 'Bot parado pelo botão de emergência' } };
  const { buyExchange, sellExchange, symbol } = input, source = input.source || 'manual';
  const amount = Number(input.amount);
  if (!EXCHANGES.includes(buyExchange) || !EXCHANGES.includes(sellExchange) || buyExchange === sellExchange) return { code: 400, body: { ok: false, error: 'Corretoras inválidas' } };
  if (!SYMBOLS.includes(symbol)) return { code: 400, body: { ok: false, error: 'Par não permitido' } };
  if (!(amount > 0)) return { code: 400, body: { ok: false, error: 'Quantidade inválida' } };
  const q = await quoteTransfer(buyExchange, sellExchange, symbol, amount);
  if (!q) return { code: 200, body: { ok: true, status: 'aborted', message: 'Sem rede em comum ou livro sem profundidade' } };
  if (q.amount * q.buyPrice > MAX_ORDER_QUOTE) return { code: 400, body: { ok: false, status: 'aborted', message: `Acima do limite por operação (${MAX_ORDER_QUOTE} ${q.quote})` } };
  if (q.withdrawMin && amount * (1 - q.fees.buy) < q.withdrawMin) return { code: 200, body: { ok: true, status: 'aborted', message: `Abaixo do saque mínimo da rede ${q.network} (${q.withdrawMin})` } };
  if (q.netPct < minPct()) { const t = { type: 'transfer', status: 'held', symbol, buyExchange, sellExchange, amount, netProfit: 0, lastNetPct: q.netPct, network: q.network }; record({ source, ...t }); return { code: 200, body: { ok: true, ...t, message: `Lucro ${q.netPct.toFixed(3)}% abaixo do mínimo depois da taxa de saque — nada executado` } }; }
  { const g = shieldGate({ type: 'transfer', symbol, fromExchange: buyExchange, toExchange: sellExchange, buyExchange, sellExchange, notional: amount * q.buyPrice }); if (!g.allowed) return shieldBody(g); }   // 2.2.0: Risk Shield
  if (SIM()) {
    const t = { type: 'transfer', status: 'dry_run', symbol, buyExchange, sellExchange, amount, network: q.network, withdrawFee: q.withdrawFee, netProfit: q.netProfit, netPct: q.netPct, steps: q.steps, preview: q.preview };
    record({ source, ...t });
    return { code: 200, body: { ok: true, ...t, message: `Simulação: ${q.steps.join(' → ')} · lucro líquido ${q.netProfit.toFixed(4)} ${q.quote} (${q.netPct.toFixed(3)}%) — nada enviado (DRY_RUN)` } };
  }
  if (!hasKeys(buyExchange) || !hasKeys(sellExchange)) return { code: 400, body: { ok: false, error: 'Faltam chaves API nas duas corretoras' } };
  const job = { id: crypto.randomBytes(6).toString('hex'), type: 'transfer', source, symbol, buyExchange, sellExchange, amount, network: q.network, status: 'running', steps: [], startedAt: new Date().toISOString() };
  transferJobs.set(job.id, job);
  runTransferJob(job, q).catch(e => { job.status = 'error'; job.error = e.message; jobStep(job, 'ERRO', e.message); record({ source, type: 'transfer', status: 'error', symbol, buyExchange, sellExchange, amount, netProfit: 0, message: e.message, steps: job.steps }); setStopped(true); });
  return { code: 202, body: { ok: true, status: 'running', jobId: job.id, message: 'Rota com transferência iniciada — acompanhe em /api/transfer-jobs/' + job.id } };
}
async function runTransferJob(job, q) {
  const { buyExchange, sellExchange, symbol, amount } = job, [base, quoteCur] = symbol.split('/');
  const bx = client(buyExchange), sx = client(sellExchange);
  jobStep(job, 'VERIFICAR SALDO');
  const bBal = await bx.fetchBalance();
  if ((bBal.free[quoteCur] ?? 0) < amount * q.buyLimit * 1.002) { job.status = 'aborted'; jobStep(job, 'CANCELADO', `Saldo insuficiente de ${quoteCur} na ${buyExchange}`); record({ source: job.source, type: 'transfer', status: 'aborted', symbol, buyExchange, sellExchange, amount, netProfit: 0, message: 'Saldo insuficiente' }); return; }
  jobStep(job, 'ENDEREÇO DE DEPÓSITO');
  const curB = await networksOf(sellExchange), curA = await networksOf(buyExchange);
  const net = commonNets(curA, curB, base).find(n => n.network === q.network);
  if (!net) throw new Error('Rede ' + q.network + ' deixou de estar disponível');
  const addr = await sx.fetchDepositAddress(base, { network: net.netB });
  if (!addr?.address) throw new Error('Sem endereço de depósito na ' + sellExchange);
  jobStep(job, 'COMPRAR CRIPTO');
  const f = await quoteTransfer(buyExchange, sellExchange, symbol, amount);
  if (!f || f.netPct < minPct()) { job.status = 'held'; jobStep(job, 'MANTIDO', 'Lucro desapareceu antes de comprar — nada executado'); record({ source: job.source, type: 'transfer', status: 'held', symbol, buyExchange, sellExchange, amount, netProfit: 0 }); return; }
  const amt = Number(bx.amountToPrecision(symbol, amount));
  const o = await bx.createOrder(symbol, 'limit', 'buy', amt, Number(bx.priceToPrecision(symbol, f.buyLimit)), { timeInForce: 'IOC' });
  const bought = o.filled || 0;
  if (!(bought > 0)) { job.status = 'aborted'; jobStep(job, 'CANCELADO', 'Compra não executou (preço mudou) — sem perda'); record({ source: job.source, type: 'transfer', status: 'aborted', symbol, buyExchange, sellExchange, amount, netProfit: 0 }); return; }
  const cost = o.cost ?? bought * (o.average ?? f.buyPrice);
  await sleep(1500);
  const freeBase = (await bx.fetchBalance()).free[base] ?? bought;
  const sendAmt = Math.min(bought, freeBase);
  jobStep(job, 'SAQUE', `${sendAmt} ${base} via ${net.network} (taxa ${net.fee})`);
  const w = await bx.withdraw(base, sendAmt, addr.address, addr.tag, { network: net.netA });
  job.withdrawId = w?.id;
  jobStep(job, 'AGUARDAR DEPÓSITO');
  const before = (await sx.fetchBalance()).free[base] ?? 0, expect = sendAmt - net.fee, deadline = Date.now() + TRANSFER_TIMEOUT_MIN * 60000;
  let arrived = false, got = 0;
  while (Date.now() < deadline) {
    await sleep(20000);
    const now = (await sx.fetchBalance()).free[base] ?? 0;
    if (now - before >= expect * 0.98) { arrived = true; got = Math.min(now - before, expect); break; }
  }
  if (!arrived) { job.status = 'waiting_deposit'; jobStep(job, 'DEPÓSITO ATRASADO', `Ainda não chegou após ${TRANSFER_TIMEOUT_MIN} min — Autobot parado até verificar`); setStopped(true); record({ source: job.source, type: 'transfer', status: 'waiting_deposit', symbol, buyExchange, sellExchange, amount: bought, netProfit: 0, withdrawId: job.withdrawId }); return; }
  const sellQty = got || expect, floor = cost / (sellQty * (1 - takerFee(sx, symbol)));  // preço mínimo de venda sem prejuízo
  for (let i = 1; i <= MAX_ATTEMPTS * 2; i++) {
    jobStep(job, 'RECALCULAR ROTA', 'tentativa ' + i);
    const ob = await sx.fetchOrderBook(symbol, 20), wk = walk(ob.bids, sellQty);
    if (wk && wk.worst >= floor) {
      jobStep(job, 'VENDER');
      const so = await sx.createOrder(symbol, 'limit', 'sell', Number(sx.amountToPrecision(symbol, sellQty)), Number(sx.priceToPrecision(symbol, wk.worst)), { timeInForce: 'IOC' });
      const rev = (so.cost ?? (so.filled || 0) * (so.average ?? wk.avg)) * (1 - takerFee(sx, symbol));
      if ((so.filled || 0) > 0) { const profit = rev - cost * ((so.filled || 0) / sellQty); job.status = 'executed'; job.netProfit = profit; jobStep(job, 'CONCLUÍDO', `lucro ${profit.toFixed(4)} ${quoteCur}`); record({ source: job.source, type: 'transfer', status: 'executed', symbol, buyExchange, sellExchange, amount: bought, network: net.network, netProfit: profit, steps: job.steps }); return; }
    }
    await sleep(15000 * i);
  }
  job.status = 'held_coin'; jobStep(job, 'MANTIDO', `Venda sem lucro neste momento — ${base} fica na ${sellExchange} (sem vender abaixo do custo)`);
  record({ source: job.source, type: 'transfer', status: 'held_coin', symbol, buyExchange, sellExchange, amount: bought, netProfit: 0 });
}
app.post('/api/execute-transfer', wrap(async (req, res) => { const r = await executeTransfer({ ...(req.body || {}), source: 'manual' }); res.status(r.code).json(r.body); }));
app.get('/api/transfer-jobs/:id', wrap(async (req, res) => { const j = transferJobs.get(req.params.id); if (!j) return res.status(404).json({ ok: false, error: 'Não encontrado' }); res.json({ ok: true, job: j }); }));
app.get('/api/transfer-jobs', wrap(async (req, res) => res.json({ ok: true, jobs: [...transferJobs.values()].slice(-20).reverse() })));

// ---------- AUTOBOT 24h no servidor ----------
// Corre sozinho com a configuração definida: procura a rota com maior lucro em USDT e executa-a
// pela mesma função do clique manual (recálculo, reverificação, anti-perda). Em DRY_RUN só simula.
const AUTOBOT_FILE = path.join(DATA_DIR, 'autobot.json');
const GIST_AUTOBOT = 'jet7-autobot.json';
// 2.1.0: o Autobot arranca LIGADO por omissão (em LIVE-DEMO não envia ordens reais); paused = em pausa sem desligar
const AUTOBOT_MIN_INTERVAL_SEC = Math.max(core.num(ENV.AUTOBOT_MIN_INTERVAL_SEC, 20), 1);   // 2.5.0: intervalo mínimo do Autobot (testes usam menos)
const AUTOBOT_DEFAULT = { enabled: String(ENV.AUTOBOT_DEFAULT_ENABLED ?? 'true').toLowerCase() !== 'false', paused: false, useMaker: false, routeTypes: ['simultanea', 'transferencia'], amount: DEFAULT_AMOUNT, minProfitUsdt: 0, intervalSec: 45, cooldownSec: 120, symbols: [], exchanges: [] };
const AUTOBOT_FILE_AT_BOOT = readJSON(AUTOBOT_FILE, null);   // 2.5.0: havia configuração guardada? (decide o modo inicial)
let autobot = { ...AUTOBOT_DEFAULT, ...(AUTOBOT_FILE_AT_BOOT || {}) };
const autoState = { running: false, lastScanAt: null, lastScanMs: null, lastBest: null, lastAction: null, lastError: null, trades: 0, simulated: 0, profitUsdt: 0, startedAt: null };
const routeCooldown = new Map();
let lastSharedScan = { at: 0, amount: 0, list: [] }; // última pesquisa do Autobot do dono, reutilizada pelos Autobots dos clientes
let autoTimer = null;

function sanitizeAutobot(c) {
  const o = { ...autobot };
  if (typeof c.enabled === 'boolean') o.enabled = c.enabled;
  if (typeof c.useMaker === 'boolean') o.useMaker = c.useMaker;
  if (typeof c.paused === 'boolean') { o.paused = c.paused; if (!c.paused) o.pausedReason = null; }
  if (c.amount != null) o.amount = Math.min(Math.max(Number(c.amount) || DEFAULT_AMOUNT, 1), MAX_ORDER_QUOTE);
  if (c.minProfitUsdt != null) o.minProfitUsdt = Math.max(Number(c.minProfitUsdt) || 0, 0);
  if (c.intervalSec != null) o.intervalSec = Math.min(Math.max(Number(c.intervalSec) || 45, AUTOBOT_MIN_INTERVAL_SEC), 3600);
  if (c.cooldownSec != null) o.cooldownSec = Math.min(Math.max(Number(c.cooldownSec) || 0, 0), 86400);
  if (Array.isArray(c.symbols)) o.symbols = c.symbols.filter(x => SYMBOLS.includes(x));
  if (Array.isArray(c.routeTypes)) o.routeTypes = c.routeTypes.filter(x => ['simultanea', 'transferencia'].includes(x));
  if (Array.isArray(c.exchanges)) o.exchanges = c.exchanges.filter(x => EXCHANGES.includes(x));
  return o;
}
async function saveAutobot() {
  writeJSON(AUTOBOT_FILE, autobot);
  if (PG) { db.setSetting('autobot', autobot); db.setSetting('stopped', { stopped: STOPPED, at: new Date().toISOString() }); return; }
  if (!GH_TOKEN) return;
  try { await gh('/gists/' + await findOrCreateGist(), { method: 'PATCH', body: JSON.stringify({ files: { [GIST_AUTOBOT]: { content: JSON.stringify(autobot, null, 1) } } }) }); }
  catch (e) { console.warn('Gist autobot: ' + e.message); }
}
async function loadAutobotFromGist() {
  if (!GH_TOKEN || PG) return;
  try {
    const g = await gh('/gists/' + await findOrCreateGist());
    const f = g.files[GIST_AUTOBOT];
    if (f && f.content) { AB_SAVED.at = true; autobot = { ...AUTOBOT_DEFAULT, ...JSON.parse(f.content) }; writeJSON(AUTOBOT_FILE, autobot); if (autobot.stopped) { STOPPED = true; console.log('Botão de emergência continua ATIVO'); } console.log('Autobot carregado do Gist: ' + (autobot.enabled ? 'LIGADO' : 'desligado')); }
  } catch (e) { console.warn('Gist autobot: ' + e.message); }
}


// ---------- 1.12.0: o Autobot aprende com o histórico ----------
// Para cada rota maker (moeda + compra → venda) conta tentativas e preenchimentos das últimas LEARN_HOURS horas.
// Rotas que falham sempre ficam em pausa; as que já preencheram ganham prioridade (lucro esperado = lucro × taxa de preenchimento).
const LEARN_HOURS = Number(process.env.LEARN_HOURS ?? 48), DEAD_MIN_TRIES = Number(process.env.DEAD_MIN_TRIES ?? 15), DEAD_PAUSE_H = Number(process.env.DEAD_PAUSE_H ?? 6);
const LOW_FILL_TRIES = Number(process.env.LOW_FILL_TRIES ?? 30), LOW_FILL_RATE = Number(process.env.LOW_FILL_RATE ?? 0.05);
const routeKey = (sym, b, s) => `${sym}|${b}|${s}`;
let learnCache = { at: 0, map: new Map() };
function routeLearning() {
  if (Date.now() - learnCache.at < 60000) return learnCache.map;
  const since = new Date(Date.now() - LEARN_HOURS * 3600000).toISOString(), map = new Map();
  for (const t of histAll()) {
    if (t.at < since || t.type !== 'maker' || t.status === 'held') continue;
    const k = routeKey(t.symbol, t.buyExchange, t.sellExchange), r = map.get(k) || { tries: 0, fills: 0, profit: 0, lastFill: null, lastTry: null };
    r.tries++; if ((t.filled || 0) > 0) { r.fills++; r.profit += t.netProfit || 0; if (!r.lastFill || t.at > r.lastFill) r.lastFill = t.at; }
    if (!r.lastTry || t.at > r.lastTry) r.lastTry = t.at;
    map.set(k, r);
  }
  for (const r of map.values()) { r.fillRate = (r.fills + 1) / (r.tries + 2); r.dead = (r.tries >= DEAD_MIN_TRIES && r.fills === 0) || (r.tries >= LOW_FILL_TRIES && r.fills / r.tries < LOW_FILL_RATE); r.pausedUntil = r.dead ? new Date(Date.parse(r.lastTry) + DEAD_PAUSE_H * 3600000).toISOString() : null; if (r.dead && Date.now() > Date.parse(r.pausedUntil)) r.dead = false; }
  learnCache = { at: Date.now(), map };
  return map;
}
// 2.4.0: lógica em jet7-stats24h.js (testada). totalProfit inclui USDT/fiat simultâneo; fiat_transfer_sim fica à parte.
function stats24h() { return summarize24h(histAll(), { hasKeys }); }
function learningSummary() {
  return [...routeLearning().entries()].map(([k, r]) => ({ route: k.replace(/\|/g, ' '), tries: r.tries, fills: r.fills, fillRatePct: Math.round(r.fillRate * 1000) / 10, profit: Math.round(r.profit * 10000) / 10000, paused: r.dead, pausedUntil: r.dead ? r.pausedUntil : null }))
    .sort((a, b) => b.fills - a.fills || b.tries - a.tries).slice(0, 15);
}
// ---------- 1.14.0: simulação realista do Autobot do dono ----------
// 1) só corretoras com chaves (a Bybit sem chaves não conta); 2) a mesma rota repete quando há liquidez nova
// (1.15.0: repete quando o livro mostra liquidez nova); 3) inventário virtual: compra gasta USDT na corretora de compra e venda gasta a moeda
// na de venda; quando um lado acaba, simula o reequilíbrio com custo SIM_REBAL_FEE USDT por transferência.
const SIM_REFILL_SEC = Number(process.env.SIM_REFILL_SEC ?? 45), SIM_INV_OPS = Number(process.env.SIM_INV_OPS ?? 4), SIM_REBAL_FEE = Number(process.env.SIM_REBAL_FEE ?? 0.5);
const SIM_INV_FILE = path.join(DATA_DIR, 'sim-inventory.json');
let simInv = readJSON(SIM_INV_FILE, {});
const simRepeat = new Map(); // id -> { sig, at }: assinatura do livro na última simulação
// 1.15.0: sem pausa fixa — repete a rota logo que o livro mostrar liquidez nova (preço/quantidade mudou)
// ou, com o mesmo livro, depois de SIM_REFILL_SEC (tempo típico de reposição pelos market makers)
const bookSig = o => [o.buyPrice, o.sellPrice, o.buyLimit, o.sellLimit, o.preview?.maxAmount].map(x => Number(x || 0).toFixed(6)).join('|');
// 2.1.0: deduplicação real (jet7-core.SimDedupe): a mesma oportunidade só volta a contar quando o preço efetivo muda ou após SIM_DEDUPE_COOLDOWN_SEC
const simBlocked = (o, now) => SIM() && simDedupe.blocked(o.id, { buy: o.buyPrice, sell: o.sellPrice }, now);
const simMark = o => { if (SIM()) simDedupe.check(o.id, { buy: o.buyPrice, sell: o.sellPrice }); };
function simBal(ex, coin) { simInv[ex] = simInv[ex] || {}; if (simInv[ex][coin] == null) simInv[ex][coin] = SIM_INV_OPS * (autobot.amount || DEFAULT_AMOUNT); return simInv[ex][coin]; }
// devolve null se cabe; se não cabe, simula o reequilíbrio (custo) e devolve o registo
function simReserve(o, amt) {
  const [base, q] = o.symbol.split('/'), price = (o.preview.invest || amt) / Math.max(o.amount || amt, 1e-9), cost = amt * price;
  const need = [];
  if (simBal(o.buyExchange, q) < cost * 1.002) need.push({ coin: q, to: o.buyExchange, from: o.sellExchange });
  if (simBal(o.sellExchange, base) < amt) need.push({ coin: base, to: o.sellExchange, from: o.buyExchange });
  let fee = 0;
  for (const n of need) { const full = SIM_INV_OPS * autobot.amount; const moved = Math.max(full - simBal(n.to, n.coin), 0); simInv[n.from][n.coin] = Math.max(simBal(n.from, n.coin) - moved, 0); simInv[n.to][n.coin] = full; fee += SIM_REBAL_FEE; }
  return { fee, need };
}
function simApply(o, amt, netProfit) {
  const [base, q] = o.symbol.split('/'), price = (o.preview.invest || amt) / Math.max(o.amount || amt, 1e-9), cost = amt * price;
  simInv[o.buyExchange][q] = simBal(o.buyExchange, q) - cost; simInv[o.buyExchange][base] = simBal(o.buyExchange, base) + amt;
  simInv[o.sellExchange][base] = simBal(o.sellExchange, base) - amt; simInv[o.sellExchange][q] = simBal(o.sellExchange, q) + cost + (netProfit || 0);
  writeJSON(SIM_INV_FILE, simInv);
  if (PG) db.setSetting('sim_inventory', simInv);
}
const TRANSFER_SCAN_MIN = Number(process.env.TRANSFER_SCAN_MIN ?? 15); let lastTransferScan = 0;
async function autobotTick() {
  if (!autobot.enabled || autoState.running) return;
  if (STOPPED) { autoState.lastAction = { at: new Date().toISOString(), status: 'paused', message: 'Botão de emergência ativo' }; return; }
  if (autobot.paused) { autoState.lastAction = { at: new Date().toISOString(), status: 'paused', message: 'Autobot em pausa' + (autobot.pausedReason ? ' (' + autobot.pausedReason + ')' : '') }; return; }
  if (riskMgr.lossLimitHit()) { onLossLimit(); return; }
  autoState.running = true; const t0 = Date.now();
  try {
    const types = autobot.routeTypes && autobot.routeTypes.length ? autobot.routeTypes : ['simultanea'];
    // em sequência (não em paralelo) e transferências só a cada TRANSFER_SCAN_MIN minutos — o Render Free tem 512 MB
    const p0 = types.includes('simultanea') ? await scanOpps(autobot.amount, false) : { opportunities: [] };
    if (global.gc) global.gc();
    const doT = types.includes('transferencia') && !memHigh() && Date.now() - lastTransferScan > TRANSFER_SCAN_MIN * 60000 && ![...transferJobs.values()].some(j => j.status === 'running');
    if (doT) lastTransferScan = Date.now();
    const p1 = doT ? await scanTransfers(autobot.amount, false) : { opportunities: [] };
    const p2 = TRI_ENABLED && autobot.triangular !== false && !memHigh() ? await scanTriangles(autobot.amount) : { opportunities: [] };
    const parts = [p0, p1];
    const score = o => Math.max(o.preview.maxNetProfit, autobot.useMaker && o.maker?.realistic ? o.maker.netProfit : 0);
    const data = { opportunities: parts[0].opportunities.concat(parts[1].opportunities).sort((x, y) => (score(y) - score(x)) || (y.netProfit - x.netProfit)) };
    autoState.lastScanAt = new Date().toISOString(); autoState.lastScanMs = Date.now() - t0;
    if (types.includes('simultanea')) lastSharedScan = { at: Date.now(), amount: autobot.amount, list: p0.opportunities };
    const now = Date.now();
    const cands = data.opportunities.filter(o =>
      (o.preview.meetsMin || (autobot.useMaker && o.type !== 'transfer' && o.maker?.realistic && o.maker.netPct >= minPct()) || (o.preview.maxNetProfit > 0 && o.preview.maxAmount <= autobot.amount)) && Math.max(o.netProfit, o.preview.maxNetProfit) >= autobot.minProfitUsdt &&
      (!autobot.symbols.length || autobot.symbols.includes(o.symbol)) &&
      (!autobot.exchanges.length || (autobot.exchanges.includes(o.buyExchange) && autobot.exchanges.includes(o.sellExchange))) &&
      hasKeys(o.buyExchange) && hasKeys(o.sellExchange) && !degraded(o.buyExchange) && !degraded(o.sellExchange) &&
      !((routeCooldown.get(o.id) || 0) > now) && !simBlocked(o, now));
    autoState.lastBestTriangle = p2.opportunities[0] ? { id: p2.opportunities[0].id, netPct: p2.opportunities[0].netPct, netProfit: p2.opportunities[0].netProfit } : null;
    autoState.lastBest = data.opportunities[0] ? { id: data.opportunities[0].id, netPct: data.opportunities[0].netPct, netProfit: data.opportunities[0].netProfit, maxNetProfit: data.opportunities[0].preview.maxNetProfit } : null;
    // 2.5.0: modos do Autobot — monitorização e semiautomático terminam aqui (nunca executam); automático só em simulação e com todos os critérios
    if (autobotTick25(data, cands)) return;
    { const ok = autoFilter25(cands); cands.length = 0; cands.push(...ok); }
    // triangulares (mesma corretora): executa a melhor se passar o mínimo e for melhor do que a melhor rota entre corretoras
    const tri = p2.opportunities.find(o => o.meetsMin && o.netProfit >= autobot.minProfitUsdt && !((routeCooldown.get(o.id) || 0) > now) && !simBlocked(o, now) && hasKeys(o.exchange) && (!autobot.exchanges.length || autobot.exchanges.includes(o.exchange)));
    if (tri && (!cands.length || tri.netProfit >= Math.max(cands[0].netProfit, cands[0].preview.maxNetProfit))) {
      const r = await executeTriangle({ exchange: tri.exchange, path: tri.path, amount: autobot.amount, source: 'autobot' }); const b = r.body || {};
      routeCooldown.set(tri.id, Date.now() + autobot.cooldownSec * 1000);
      if (SIM()) simMark(tri);
      autoState.lastAction = { at: new Date().toISOString(), route: tri.id, status: b.status, netProfit: b.netProfit ?? 0, message: b.message || b.error };
      if (b.status === 'dry_run') { autoState.simulated++; autoState.profitUsdt += b.netProfit || 0; }
      if (b.status === 'executed') { autoState.trades++; autoState.profitUsdt += b.netProfit || 0; }
      return;
    }
    if (!cands.length) { autoState.lastAction = { at: autoState.lastScanAt, status: 'waiting', message: 'Nenhuma rota acima do mínimo e com todos os critérios' }; return; }
    // 1.12.0: ordenar por lucro esperado real (maker × taxa de preenchimento aprendida) e saltar rotas maker mortas
    const learn = routeLearning();
    const isMk = o => autobot.useMaker && o.type !== 'transfer' && o.maker?.realistic && o.maker.netProfit > o.netProfit && o.maker.netPct >= minPct();
    const ev = o => { if (!isMk(o) || learn.get(routeKey(o.symbol, o.buyExchange, o.sellExchange))?.dead) return Math.max(o.netProfit, o.preview.maxNetProfit); const r = learn.get(routeKey(o.symbol, o.buyExchange, o.sellExchange)); return o.maker.netProfit * (r ? r.fillRate : 0.5); };
    const live = cands.filter(o => !(isMk(o) && !o.preview.meetsMin && learn.get(routeKey(o.symbol, o.buyExchange, o.sellExchange))?.dead)).sort((a, b) => ev(b) - ev(a));
    autoState.skippedDead = cands.length - live.length;
    if (!live.length) { autoState.lastAction = { at: autoState.lastScanAt, status: 'waiting', message: `Só rotas maker em pausa (falharam ${DEAD_MIN_TRIES}+ vezes sem preencher)` }; return; }
    for (const o of live.slice(0, 3)) {
      const args = { buyExchange: o.buyExchange, sellExchange: o.sellExchange, symbol: o.symbol, amount: o.preview.maxAmount > 0 ? Math.min(o.preview.maxAmount, autobot.amount) : autobot.amount, source: 'autobot' };
      // 1.13.0: se a rota normal (taker) já dá lucro garantido, só usa maker quando o lucro ESPERADO do maker (× taxa de preenchimento) for maior
      const lr = learn.get(routeKey(o.symbol, o.buyExchange, o.sellExchange));
      const takerOk = o.preview.meetsMin && Math.max(o.netProfit, o.preview.maxNetProfit) > 0;
      const useMk = isMk(o) && !(lr && lr.dead) && (!takerOk || o.maker.netProfit * (lr ? lr.fillRate : 0.5) > Math.max(o.netProfit, o.preview.maxNetProfit));
      if (!useMk && !takerOk) continue;   // nem maker viável nem taker com lucro: não gasta tentativa
      if (useMk) args.amount = autobot.amount;
      let rebal = null;
      if (SIM() && modeInfo().mode === 'PAPER' && !useMk && o.type !== 'transfer') { rebal = simReserve({ ...o, amount: o.amount || args.amount }, args.amount); }
      // chave de idempotência: rota + preços do livro + minuto — o mesmo livro nunca gera duas operações
      args.idempotencyKey = 'auto:' + o.id + ':' + Number(o.buyPrice).toPrecision(8) + ':' + Number(o.sellPrice).toPrecision(8) + ':' + Math.floor(Date.now() / 60000);
      const r = o.type === 'transfer' ? await executeTransfer(args) : useMk ? await executeMaker(args)
        : (EXEC25_AUTOBOT ? await startOp25(args, { source: 'autobot', rawKey: args.idempotencyKey, wait: true }) : await executeRoute(args));   // 2.5.0: com etapas
      const b = r.body || {};
      autoState.lastAction = { at: new Date().toISOString(), route: o.id, status: b.status || (b.ok ? 'ok' : 'error'), netProfit: b.netProfit ?? 0, message: b.message || b.error };
      if (b.status === 'duplicate' || b.status === 'blocked') { autoState.lastAction.message = b.message; break; }
      if (b.status === 'aborted' && /Saldo (virtual )?insuficiente|saldo virtual/i.test(b.message || '')) { routeCooldown.set(o.id, Date.now() + 10 * 60000); continue; }
      routeCooldown.set(o.id, Date.now() + autobot.cooldownSec * 1000);
      if (b.status === 'running') { autoState.trades++; break; }
      if (b.status === 'executed') { autoState.trades++; autoState.profitUsdt += b.netProfit || 0; }
      if (b.status === 'not_filled') { autoState.lastAction.message = b.message; break; }
      if (b.status === 'dry_run') {
        autoState.simulated++; autoState.profitUsdt += b.netProfit || 0;
        if (!useMk && o.type !== 'transfer') {
          simMark(o);
          // 2.1.0: o custo de reequilíbrio já vem amortizado no lucro líquido (REBALANCE_COST_PER_OP) — aqui só se regista o movimento
          if (rebal && rebal.fee > 0) record({ source: 'autobot', type: 'rebalance', status: 'dry_run', symbol: o.symbol, buyExchange: o.buyExchange, sellExchange: o.sellExchange, netProfit: 0, moves: rebal.need, message: `Reequilíbrio simulado (${rebal.need.map(n => n.coin + '→' + n.to).join(', ')}) — custo já amortizado no lucro de cada operação` });
          if (modeInfo().mode === 'PAPER') simApply({ ...o, amount: o.amount || args.amount }, b.amount || args.amount, b.netProfit);
        }
      }
      break;
    }
  } catch (e) { autoState.lastError = { at: new Date().toISOString(), message: e.message }; }
  finally { autoState.running = false; }
}
function scheduleAutobot() {
  clearTimeout(autoTimer);
  if (!autobot.enabled) return;
  autoTimer = setTimeout(async () => { await autobotTick(); scheduleAutobot(); }, autobot.intervalSec * 1000);
}
function autobotStatus() {
  const mi = modeInfo();
  return { ok: true, dryRun: SIM(), mode: mi.mode, modeLabel: risk.MODE_LABEL[mi.mode], realOrders: mi.realOrders, paused: !!autobot.paused, risk: riskMgr.state(), liveDemo: { stats: demoStats, capitalPerExchangeUsdt: DEMO_CAPITAL_USDT, balances: ledger.snapshot().bal, totals: ledger.totals() }, dedupe: simDedupe.stats(), stopped: STOPPED, config: autobot, state: autoState, last24h: stats24h(), learning: learningSummary(),
    simulation: { repeatRule: 'repete quando o livro tem liquidez nova', refillSec: SIM_REFILL_SEC, inventoryOps: SIM_INV_OPS, rebalanceFeeUsdt: SIM_REBAL_FEE, inventory: simInv },
    message: autobot.enabled ? (SIM() ? `Autobot ligado em ${risk.MODE_LABEL[modeInfo().mode]}: nenhuma ordem real é enviada` : 'Autobot ligado em MODO REAL') : 'Autobot desligado' };
}
app.get('/api/autobot', wrap(async (req, res) => res.json(autobotStatus())));
// 2.1.0: controlos do Autobot — start | pause | stop | emergency | resume
app.post('/api/autobot/control', wrap(async (req, res) => {
  const a = String(req.body?.action || '').toLowerCase();
  if (!['start', 'pause', 'stop', 'emergency', 'resume'].includes(a)) return res.status(400).json({ ok: false, error: 'Ação inválida (start, pause, stop, emergency, resume)' });
  if (a === 'start') { if (!autobot.enabled) { autoState.startedAt = nowIso(); autoState.trades = 0; autoState.simulated = 0; autoState.profitUsdt = 0; } autobot.enabled = true; autobot.paused = false; autobot.pausedReason = null; }
  if (a === 'pause') { autobot.paused = true; autobot.pausedReason = 'pausa manual'; }
  if (a === 'resume') { autobot.paused = false; autobot.pausedReason = null; if (STOPPED) setStopped(false); alerts.resolve('emergency'); }
  if (a === 'stop') { autobot.enabled = false; autobot.paused = false; }
  if (a === 'emergency') { autobot.enabled = false; setStopped(true); alerts.raise('critico', 'emergency', 'Paragem de emergência ativada — nenhuma operação até retomar'); }
  await saveAutobot(); scheduleAutobot();
  res.json(autobotStatus());
}));
// 2.1.0: modo de execução — DEMO | PAPER | LIVE_DEMO | LIVE (LIVE recusado sem DRY_RUN=false e LIVE_ARMED=true)
app.get('/api/mode', wrap(async (req, res) => res.json({ ok: true, ...modeInfo(), modes: risk.MODES.map(m => ({ id: m, label: risk.MODE_LABEL[m], available: m !== 'LIVE' || risk.liveAllowed({ dryRun: DRY_RUN, liveArmed: LIVE_ARMED }) })), dryRun: DRY_RUN, liveArmed: LIVE_ARMED })));
app.post('/api/mode', wrap(async (req, res) => {
  const m = risk.normMode(req.body?.mode);
  if (!m) return res.status(400).json({ ok: false, error: 'Modo inválido (DEMO, PAPER, LIVE_DEMO, LIVE)' });
  if (m === 'LIVE' && !risk.liveAllowed({ dryRun: DRY_RUN, liveArmed: LIVE_ARMED }))
    return res.status(423).json({ ok: false, error: 'LIVE bloqueado: exige DRY_RUN=false e LIVE_ARMED=true no servidor (autorização explícita do dono)', ...modeInfo() });
  RT.mode = m; saveRuntime(); res.json({ ok: true, ...modeInfo() });
}));
// 2.1.0: filtros e limites de risco ajustáveis (validados e com limites); vazio = valores das variáveis de ambiente
app.get('/api/settings', wrap(async (req, res) => res.json({ ok: true, filters: filters(), envFilters: ENV_FILTERS, risk: riskMgr.state(), riskDefaults: RISK_DEFAULTS, mode: modeInfo(), stablecoins: STABLECOINS, demoCapitalUsdt: DEMO_CAPITAL_USDT, bounds: core.FILTER_BOUNDS })));
app.post('/api/settings', wrap(async (req, res) => {
  const b = req.body || {};
  if (b.filters && typeof b.filters === 'object') RT.filters = { ...RT.filters, ...core.sanitizeFilters(b.filters) };
  if (b.reset === true) { RT.filters = {}; RT.risk = {}; riskMgr.setConfig(RISK_DEFAULTS); }
  if (b.risk && typeof b.risk === 'object') {
    const r = {}, clamp = (v, lo, hi) => Math.min(Math.max(Number(v), lo), hi);
    if (Number.isFinite(Number(b.risk.dailyLossLimit))) r.dailyLossLimit = clamp(b.risk.dailyLossLimit, 0, 1e6);
    if (Number.isFinite(Number(b.risk.maxExposurePerExchange))) r.maxExposurePerExchange = clamp(b.risk.maxExposurePerExchange, 0, 1e7);
    if (Number.isFinite(Number(b.risk.maxConcurrent))) r.maxConcurrent = Math.round(clamp(b.risk.maxConcurrent, 1, 10));
    RT.risk = { ...RT.risk, ...r }; riskMgr.setConfig(r);
  }
  saveRuntime(); res.json({ ok: true, filters: filters(), risk: riskMgr.state() });
}));
// 2.1.0: capital virtual LIVE-DEMO
app.get('/api/demo', wrap(async (req, res) => res.json({ ok: true, mode: modeInfo().mode, capitalPerExchangeUsdt: DEMO_CAPITAL_USDT, overrides: DEMO_CAPITAL, ledger: ledger.snapshot(), totals: ledger.totals(), stats: demoStats, simulated: true })));
app.post('/api/demo/reset', wrap(async (req, res) => { ledger = new risk.VirtualLedger(); demoStats = { trades: 0, partial: 0, notFilled: 0, aborted: 0, pnl: 0, rebalances: 0, rebalanceCost: 0, since: nowIso() }; seedAll(); saveLedger(); res.json({ ok: true, ledger: ledger.snapshot() }); }));
const RUNTIME_FILE = path.join(DATA_DIR, 'runtime.json');
(() => { const d = readJSON(RUNTIME_FILE, null); if (d) applyRuntime(d); })();
function applyRuntime(d) { RT = { ...RT_DEFAULT, ...(d || {}) }; if (!risk.normMode(RT.mode)) RT.mode = DEFAULT_MODE; riskMgr.setConfig({ ...RISK_DEFAULTS, ...(RT.risk || {}) }); }
function saveRuntime() { try { writeJSON(RUNTIME_FILE, RT); } catch (e) {} if (PG) db.setSetting('runtime', RT); }

app.post('/api/autobot', wrap(async (req, res) => {
  const was = autobot.enabled;
  autobot = sanitizeAutobot(req.body || {});
  if (autobot.enabled && !was) { autoState.startedAt = new Date().toISOString(); autoState.trades = 0; autoState.simulated = 0; autoState.profitUsdt = 0; }
  await saveAutobot(); scheduleAutobot();
  res.json(autobotStatus());
}));
function startAutobotLoop() { if (AUTOBOT_FILE_AT_BOOT) AB_SAVED.at = true; ensureMode25(); if (autobot.enabled) { autoState.startedAt = new Date().toISOString(); console.log('Autobot a correr no servidor (24h)'); } scheduleAutobot(); }
// modo postgres: o Autobot só arranca depois de a BD ser lida (storageInit, no fim do ficheiro)
if (!PG) (async () => { await loadAutobotFromGist(); startAutobotLoop(); })();

app.post('/api/stop', wrap(async (req, res) => { setStopped(true); alerts.raise('critico', 'emergency', 'Paragem de emergência ativada — nenhuma operação até retomar'); res.json({ ok: true, stopped: true }); }));
app.post('/api/resume', wrap(async (req, res) => { setStopped(false); alerts.resolve('emergency'); res.json({ ok: true, stopped: false }); }));
app.get('/api/history', wrap(async (req, res) => res.json({ ok: true, trades: histAll().slice(0, 200) })));


// ---------- VIGILANTE DE MEMÓRIA (1.9.4) ----------
// O Render Free mata a instância acima de 512 MB. A cada 20 s mede a memória:
//  > MEM_SOFT_MB: limpa caches e força GC; o Autobot salta o scan de transferências.
//  > MEM_HARD_MB: recria os clientes ccxt (liberta o que ficou preso dentro deles), fora de operações em curso.
//  > MEM_EXIT_MB: reinício controlado (melhor que ser morto a meio de um scan).
const MEM_SOFT_MB = Number(process.env.MEM_SOFT_MB ?? 330), MEM_HARD_MB = Number(process.env.MEM_HARD_MB ?? 400), MEM_EXIT_MB = Number(process.env.MEM_EXIT_MB ?? 470);
const memState = { rssMb: 0, heapMb: 0, peakMb: 0, cleanups: 0, recycles: 0, lastCleanupAt: null, lastRecycleAt: null };
const mb = n => Math.round(n / 1048576);
function memNow() { const m = process.memoryUsage(); memState.rssMb = mb(m.rss); memState.heapMb = mb(m.heapUsed); memState.peakMb = Math.max(memState.peakMb, memState.rssMb); return memState.rssMb; }
const memHigh = () => memNow() > MEM_SOFT_MB;
function busy() { return autoState.running || [...transferJobs.values()].some(j => j.status === 'running'); }
function memCleanup() {
  bookCache.clear();
  for (const [k, v] of routeCooldown) if (v < Date.now()) routeCooldown.delete(k);
  for (const [k, j] of transferJobs) if (j.status !== 'running' && transferJobs.size > 20) transferJobs.delete(k);
  try { market26.cache.clear(); dash26.invalidate(); } catch (e) {}   // 2.6.0: caches curtas do livro/candles/negociações e do histórico
  if (global.gc) { global.gc(); global.gc(); }
  memState.cleanups++; memState.lastCleanupAt = new Date().toISOString();
}
function memRecycle() {
  for (const id of Object.keys(clients)) delete clients[id];
  for (const id of Object.keys(marketFail)) delete marketFail[id];
  memCleanup(); memState.recycles++; memState.lastRecycleAt = new Date().toISOString();
}
let memLastLog = 0;
setInterval(() => {
  let r = memNow();
  if (Date.now() - memLastLog > 5 * 60000) { memLastLog = Date.now(); console.log(`[mem] rss=${r}MB heap=${memState.heapMb}MB pico=${memState.peakMb}MB limpezas=${memState.cleanups} reciclagens=${memState.recycles}`); }
  if (r <= MEM_SOFT_MB) return;
  memCleanup(); r = memNow();
  if (r > MEM_HARD_MB && !busy()) { memRecycle(); r = memNow(); console.warn(`[mem] clientes ccxt recriados, rss=${r}MB`); }
  if (r > MEM_EXIT_MB && !busy()) { console.warn(`[mem] rss=${r}MB acima de ${MEM_EXIT_MB}MB — reinício controlado`); setTimeout(safeExit, 200); }
}, 5000).unref();
app.get('/api/memory', (req, res) => { memNow(); res.json({ ok: true, ...memState, softMb: MEM_SOFT_MB, hardMb: MEM_HARD_MB, exitMb: MEM_EXIT_MB }); });


// ---------- 1.9.7: pagamentos de planos em USDT (endereço de depósito da Binance) ----------
// Cada pedido recebe um valor único (ex.: 19,0347 USDT). O servidor lê o histórico de depósitos da Binance
// (só leitura, pela chave já ligada) e, quando chega um depósito com esse valor exato, ativa o plano e emite a licença.
// Pedidos e licenças ficam no Gist privado (jet7-payments.json): sobrevivem a reinícios e deploys.
const PAY_EXCHANGE = 'binance';
const PAY_COIN = 'USDT';
const PAY_NETWORK = (process.env.PAY_NETWORK || 'TRX').toUpperCase();          // TRX = TRC20
const PAY_NET_LABEL = { TRX: 'TRC20 (Tron)', BSC: 'BEP20 (BNB Smart Chain)', ETH: 'ERC20 (Ethereum)' }[PAY_NETWORK] || PAY_NETWORK;
const PAY_ORDER_MIN = Number(process.env.PAY_ORDER_MIN ?? 60);                   // minutos para pagar
const PAY_LATE_HOURS = 24;                                                       // ainda aceita depósito atrasado até 24 h
const PLANS = {
  teste:    { name: 'Teste',     price: 0,   days: 7 },
  manual:   { name: 'Manual',    price: Number(process.env.PRICE_MANUAL ?? 19),  days: 30 },
  pro:      { name: 'Pro',       price: Number(process.env.PRICE_PRO ?? 49),     days: 30 },
  proanual: { name: 'Pro Anual', price: Number(process.env.PRICE_PROANUAL ?? 399), days: 365 },
};
const GIST_PAY = 'jet7-payments.json';
let pay = { orders: [], licenses: [] }, payAddr = null, payState = { lastCheck: null, lastError: null, addressError: null }, paySaveTimer = null;
const r4 = x => Math.round(x * 10000) / 10000;
const nowIso = () => new Date().toISOString();
function savePay() {
  clearTimeout(paySaveTimer);
  if (PG) { paySaveTimer = setTimeout(() => db.flush().catch(() => {}), 1500); return; }   // só grava as linhas que mudaram
  paySaveTimer = setTimeout(async () => {
    if (!GH_TOKEN) return;
    try { await gh('/gists/' + await findOrCreateGist(), { method: 'PATCH', body: JSON.stringify({ files: { [GIST_PAY]: { content: JSON.stringify(pay) } } }) }); }
    catch (e) { console.warn('Gist pagamentos: ' + e.message); }
  }, 2000);
}
async function loadPay() {
  if (!GH_TOKEN || PG) return;
  try {
    const g = await gh('/gists/' + await findOrCreateGist());
    const f = g.files && g.files[GIST_PAY];
    if (f && f.content) { const d = JSON.parse(f.content); pay = { orders: d.orders || [], licenses: d.licenses || [] }; console.log(`Pagamentos carregados: ${pay.orders.length} pedidos, ${pay.licenses.length} licenças`); }
  } catch (e) { console.warn('Gist pagamentos: ' + e.message); }
}
setTimeout(loadPay, 4000);
async function getPayAddress() {
  if (payAddr) return payAddr;
  if (process.env.PAY_ADDRESS) return (payAddr = { address: process.env.PAY_ADDRESS.trim(), tag: process.env.PAY_TAG || '' });
  if (!hasKeys(PAY_EXCHANGE)) throw new Error('Chave da Binance não ligada');
  try {
    const r = await client(PAY_EXCHANGE).sapiGetCapitalDepositAddress({ coin: PAY_COIN, network: PAY_NETWORK });
    if (!r || !r.address) throw new Error('A Binance não devolveu endereço');
    payAddr = { address: r.address, tag: r.tag || '' }; payState.addressError = null; return payAddr;
  } catch (e) { payState.addressError = e.message; throw e; }
}
function licKey() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', b = crypto.randomBytes(12);
  let s = ''; for (let i = 0; i < 12; i++) s += A[b[i] % A.length];
  return `J7-${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}
function issueLicense(order, info = {}) {
  // renova: se o mesmo email já tem licença ativa do mesmo plano, prolonga a partir do fim
  const now = Date.now();
  const active = pay.licenses.filter(l => l.email === order.email && new Date(l.expiresAt).getTime() > now && l.plan === order.plan).sort((a, b) => b.expiresAt.localeCompare(a.expiresAt))[0];
  const start = active ? new Date(active.expiresAt).getTime() : now;
  const lic = { key: licKey(), plan: order.plan, planName: PLANS[order.plan].name, email: order.email, orderId: order.id, issuedAt: nowIso(), expiresAt: new Date(start + PLANS[order.plan].days * 86400000).toISOString(), ...info };
  pay.licenses.unshift(lic); order.license = lic.key; return lic;
}
const pubOrder = o => ({ id: o.id, plan: o.plan, planName: PLANS[o.plan]?.name, email: o.email, amount: o.amount, coin: PAY_COIN, network: PAY_NETWORK, networkLabel: PAY_NET_LABEL, address: o.address, tag: o.tag || '', status: o.status, createdAt: o.createdAt, expiresAt: o.expiresAt, paidAt: o.paidAt || null, txId: o.txId || null, license: o.status === 'paid' ? (pay.licenses.find(l => l.key === o.license) || null) : null });
function expireOrders() {
  const now = Date.now(); let ch = false;
  for (const o of pay.orders) if (o.status === 'pending' && now - new Date(o.createdAt).getTime() > PAY_LATE_HOURS * 3600000) { o.status = 'expired'; ch = true; }
  if (ch) savePay();
}
let payChecking = false;
async function checkPayments() {
  expireOrders();
  const pend = pay.orders.filter(o => o.status === 'pending');
  if (!pend.length || payChecking || !hasKeys(PAY_EXCHANGE)) return;
  payChecking = true;
  try {
    const since = Math.min(...pend.map(o => new Date(o.createdAt).getTime())) - 5 * 60000;
    const deps = await client(PAY_EXCHANGE).sapiGetCapitalDepositHisrec({ coin: PAY_COIN, startTime: since, limit: 1000 });
    const used = new Set(pay.orders.filter(o => o.txId).map(o => o.txId));
    for (const d of deps || []) {
      if (String(d.status) !== '1' && String(d.status) !== '6') continue;      // 1 = creditado, 6 = creditado mas sem levantamento ainda
      if (String(d.network || '').toUpperCase() !== PAY_NETWORK) continue;
      if (used.has(d.txId)) continue;
      const amt = r4(Number(d.amount)), t = Number(d.insertTime);
      const o = pend.find(x => x.status === 'pending' && x.amount === amt && t >= new Date(x.createdAt).getTime() - 2 * 60000);
      if (!o) continue;
      o.status = 'paid'; o.paidAt = new Date(t).toISOString(); o.txId = d.txId; used.add(d.txId);
      const lic = issueLicense(o);
      console.log(`PAGAMENTO recebido: ${o.amount} USDT, plano ${o.plan}, licença ${lic.key}`);
    }
    payState.lastCheck = nowIso(); payState.lastError = null; savePay();
  } catch (e) { payState.lastError = e.message; console.warn('Pagamentos: ' + e.message); }
  finally { payChecking = false; }
}
setInterval(checkPayments, 45000);

const okEmail = e => /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(e);
app.get('/public/plans', (req, res) => res.json({ ok: true, coin: PAY_COIN, network: PAY_NETWORK, networkLabel: PAY_NET_LABEL, plans: Object.entries(PLANS).map(([id, p]) => ({ id, ...p })) }));
app.post('/public/pay/create', guard.limitMw(publicLimiter, null, 'Demasiados pedidos de pagamento. Espere 10 minutos.'), async (req, res) => {
  try {
    const plan = String(req.body?.plan || '').toLowerCase(), email = String(req.body?.email || '').trim().toLowerCase();
    if (!PLANS[plan]) return res.status(400).json({ ok: false, error: 'Plano inválido' });
    if (!okEmail(email)) return res.status(400).json({ ok: false, error: 'Email inválido' });
    if (plan === 'teste') {
      if (pay.licenses.some(l => l.email === email && l.plan === 'teste')) return res.status(400).json({ ok: false, error: 'Este email já usou o teste grátis' });
      const o = { id: crypto.randomBytes(8).toString('hex'), plan, email, amount: 0, status: 'paid', createdAt: nowIso(), expiresAt: nowIso(), paidAt: nowIso() };
      pay.orders.unshift(o); issueLicense(o, { trial: true }); savePay();
      return res.json({ ok: true, order: pubOrder(o) });
    }
    expireOrders();
    const pend = pay.orders.filter(o => o.status === 'pending');
    const mine = pend.find(o => o.email === email && o.plan === plan && Date.now() < new Date(o.expiresAt).getTime());
    if (mine) return res.json({ ok: true, order: pubOrder(mine) });
    if (pend.length >= 200) return res.status(429).json({ ok: false, error: 'Demasiados pedidos em aberto. Tente mais tarde.' });
    const a = await getPayAddress();
    const taken = new Set(pend.map(o => o.amount));
    let amount = 0;
    for (let i = 0; i < 500 && (!amount || taken.has(amount)); i++) amount = r4(PLANS[plan].price + (1 + crypto.randomInt(998)) / 10000);
    const o = { id: crypto.randomBytes(8).toString('hex'), plan, email, amount, address: a.address, tag: a.tag, status: 'pending', createdAt: nowIso(), expiresAt: new Date(Date.now() + PAY_ORDER_MIN * 60000).toISOString() };
    pay.orders.unshift(o); pay.orders = pay.orders.slice(0, 2000); savePay();
    res.json({ ok: true, order: pubOrder(o) });
  } catch (e) { res.status(500).json({ ok: false, error: 'Pagamentos indisponíveis: ' + e.message }); }
});
let lastPokeAt = 0;
app.get('/public/pay/:id', async (req, res) => {
  const o = pay.orders.find(x => x.id === req.params.id);
  if (!o) return res.status(404).json({ ok: false, error: 'Pedido não encontrado' });
  if (o.status === 'pending' && Date.now() - lastPokeAt > 15000) { lastPokeAt = Date.now(); await checkPayments(); }
  res.json({ ok: true, order: pubOrder(o) });
});
app.get('/public/license/:key', (req, res) => {
  const l = pay.licenses.find(x => x.key === String(req.params.key).trim().toUpperCase());
  if (!l) return res.status(404).json({ ok: false, valid: false, error: 'Licença não encontrada' });
  const valid = !l.revoked && new Date(l.expiresAt).getTime() > Date.now();
  res.json({ ok: true, valid, key: l.key, plan: l.plan, planName: l.planName, expiresAt: l.expiresAt, revoked: !!l.revoked });
});
app.get('/api/payments', wrap(async (req, res) => {
  let address = payAddr?.address || null;
  if (!address) { try { address = (await getPayAddress()).address; } catch (e) {} }
  const paid = pay.orders.filter(o => o.status === 'paid' && o.amount > 0);
  res.json({ ok: true, address, network: PAY_NETWORK, ...payState, totals: { paidOrders: paid.length, usdt: r4(paid.reduce((s, o) => s + o.amount, 0)), activeLicenses: pay.licenses.filter(l => !l.revoked && new Date(l.expiresAt) > new Date()).length }, orders: pay.orders.slice(0, 100).map(pubOrder), licenses: pay.licenses.slice(0, 200) });
}));
// confirmação manual pelo admin (ex.: cliente enviou valor ligeiramente diferente)
app.post('/api/payments/:id/confirm', wrap(async (req, res) => {
  const o = pay.orders.find(x => x.id === req.params.id);
  if (!o) return res.status(404).json({ ok: false, error: 'Pedido não encontrado' });
  if (o.status === 'paid') return res.json({ ok: true, order: pubOrder(o) });
  o.status = 'paid'; o.paidAt = nowIso(); o.txId = req.body?.txId || 'manual'; issueLicense(o, { manual: true }); savePay();
  res.json({ ok: true, order: pubOrder(o) });
}));
app.post('/api/licenses/:key/revoke', wrap(async (req, res) => {
  const l = pay.licenses.find(x => x.key === req.params.key);
  if (!l) return res.status(404).json({ ok: false, error: 'Licença não encontrada' });
  l.revoked = true; savePay(); res.json({ ok: true });
}));

// ---------- 1.10.0: contas de cliente (multi-cliente) ----------
// Cada cliente cria conta (email + palavra-passe), guarda as SUAS chaves API (encriptadas com AES-256-GCM)
// e usa o mesmo motor do dono. O plano da licença decide o que pode fazer:
//   Teste: só simulação manual · Manual: execução manual · Pro/Pro Anual: execução manual + Autobot 24h.
// Enquanto DRY_RUN=true no servidor, tudo é simulação para toda a gente.
const GIST_USERS = 'jet7-users.json';
const FEATURES = {
  teste:    { manual: true, autobot: false, forceDry: true,  opsPerDay: 20,   maxOrder: 100 },
  manual:   { manual: true, autobot: false, forceDry: false, opsPerDay: 50,   maxOrder: 2000 },
  pro:      { manual: true, autobot: true,  forceDry: false, opsPerDay: 1e9,  maxOrder: 10000 },
  proanual: { manual: true, autobot: true,  forceDry: false, opsPerDay: 1e9,  maxOrder: 10000 },
};
const PLAN_RANK = { teste: 1, manual: 2, pro: 3, proanual: 4 };
const CLI_AUTOBOT_DEFAULT = { enabled: false, amount: DEFAULT_AMOUNT, minProfitUsdt: 0, cooldownSec: 120, symbols: [], exchanges: [] };
let users = [], usersSaveTimer = null;
const SESSION_KEY = crypto.createHash('sha256').update(MASTER_KEY + ':jet7-session').digest();
function saveUsers() {
  clearTimeout(usersSaveTimer);
  if (PG) { clearTimeout(usersSaveTimer); usersSaveTimer = setTimeout(() => db.flush().catch(() => {}), 1500); return; }
  usersSaveTimer = setTimeout(async () => {
    if (!GH_TOKEN) return;
    try { await gh('/gists/' + await findOrCreateGist(), { method: 'PATCH', body: JSON.stringify({ files: { [GIST_USERS]: { content: JSON.stringify({ users }) } } }) }); }
    catch (e) { console.warn('Gist utilizadores: ' + e.message); }
  }, 2000);
}
async function loadUsers() {
  if (!GH_TOKEN || PG) return;
  try {
    const g = await gh('/gists/' + await findOrCreateGist());
    const f = g.files && g.files[GIST_USERS];
    if (f && f.content) { users = JSON.parse(f.content).users || []; console.log(`Contas de cliente carregadas: ${users.length}`); }
  } catch (e) { console.warn('Gist utilizadores: ' + e.message); }
}
setTimeout(loadUsers, 6000);
function hashPw(pw, salt = crypto.randomBytes(16).toString('hex')) { return 'scrypt$' + salt + '$' + crypto.scryptSync(pw, salt, 32).toString('hex'); }
function checkPw(pw, stored) {
  const [, salt, h] = String(stored).split('$'); if (!salt || !h) return false;
  const a = crypto.scryptSync(pw, salt, 32), b = Buffer.from(h, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const b64u = b => Buffer.from(b).toString('base64url');
function signSession(u) {
  const body = b64u(JSON.stringify({ u: u.id, v: u.tv || 0, exp: Date.now() + 30 * 86400000 }));
  return 'c1.' + body + '.' + crypto.createHmac('sha256', SESSION_KEY).update(body).digest('base64url');
}
function readSession(tok) {
  const [p, body, sig] = String(tok || '').split('.');
  if (p !== 'c1' || !body || !sig) return null;
  const good = crypto.createHmac('sha256', SESSION_KEY).update(body).digest('base64url');
  if (good.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(good), Buffer.from(sig))) return null;
  try { const d = JSON.parse(Buffer.from(body, 'base64url').toString()); if (d.exp < Date.now()) return null; const u = users.find(x => x.id === d.u); return u && (u.tv || 0) === d.v && !u.disabled ? u : null; } catch { return null; }
}
function bestLicense(email) {
  const now = Date.now();
  return pay.licenses.filter(l => l.email === email && !l.revoked && new Date(l.expiresAt).getTime() > now)
    .sort((a, b) => (PLAN_RANK[b.plan] - PLAN_RANK[a.plan]) || b.expiresAt.localeCompare(a.expiresAt))[0] || null;
}
const featuresOf = u => { const l = bestLicense(u.email); return l ? { plan: l.plan, planName: l.planName, expiresAt: l.expiresAt, licenseKey: l.key, ...FEATURES[l.plan] } : null; };
const userKeys = u => Object.keys(u.keys || {});
const pubUser = u => { const f = featuresOf(u); return { id: u.id, email: u.email, createdAt: u.createdAt, exchanges: userKeys(u), license: f ? { plan: f.plan, planName: f.planName, expiresAt: f.expiresAt, key: f.licenseKey } : null, features: f ? { manual: f.manual, autobot: f.autobot, simulationOnly: f.forceDry || SIM(), opsPerDay: f.opsPerDay >= 1e9 ? null : f.opsPerDay, maxOrder: f.maxOrder } : null, autobot: { enabled: !!u.autobot?.enabled } }; };

// limite de tentativas de login/registo por IP (10 em 10 min)
const loginHits = new Map();
function tooMany(req) {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(), now = Date.now();
  const h = (loginHits.get(ip) || []).filter(t => now - t < 600000); h.push(now); loginHits.set(ip, h);
  if (loginHits.size > 5000) loginHits.clear();
  return h.length > 10;
}
app.post('/public/account/register', (req, res) => {
  if (tooMany(req)) return res.status(429).json({ ok: false, error: 'Demasiadas tentativas. Espere 10 minutos.' });
  const email = String(req.body?.email || '').trim().toLowerCase(), pw = String(req.body?.password || '');
  if (!okEmail(email)) return res.status(400).json({ ok: false, error: 'Email inválido' });
  if (pw.length < 8) return res.status(400).json({ ok: false, error: 'A palavra-passe precisa de pelo menos 8 caracteres' });
  if (users.some(u => u.email === email)) return res.status(400).json({ ok: false, error: 'Já existe uma conta com este email. Entre com a palavra-passe.' });
  if (users.length >= 1000) return res.status(429).json({ ok: false, error: 'Limite de contas atingido' });
  const u = { id: crypto.randomBytes(8).toString('hex'), email, pass: hashPw(pw), createdAt: nowIso(), lastLoginAt: nowIso(), keys: {}, autobot: { ...CLI_AUTOBOT_DEFAULT }, hist: [] };
  users.push(u); saveUsers();
  res.json({ ok: true, token: signSession(u), account: pubUser(u) });
});
app.post('/public/account/login', (req, res) => {
  if (tooMany(req)) return res.status(429).json({ ok: false, error: 'Demasiadas tentativas. Espere 10 minutos.' });
  const email = String(req.body?.email || '').trim().toLowerCase(), pw = String(req.body?.password || '');
  const u = users.find(x => x.email === email);
  if (!u || !checkPw(pw, u.pass)) return res.status(401).json({ ok: false, error: 'Email ou palavra-passe errados' });
  if (u.disabled) return res.status(403).json({ ok: false, error: 'Conta suspensa. Contacte o suporte.' });
  u.lastLoginAt = nowIso(); saveUsers();
  res.json({ ok: true, token: signSession(u), account: pubUser(u) });
});

// tudo em /client exige sessão de cliente válida
app.use('/client', (req, res, next) => {
  const h = req.headers.authorization || '';
  const u = readSession(h.startsWith('Bearer ') ? h.slice(7) : '');
  if (!u) return res.status(401).json({ ok: false, error: 'Sessão inválida. Entre de novo.' });
  req.user = u; req.feat = featuresOf(u); next();
});
const needPlan = (req, res, what) => {
  if (!req.feat) { res.status(402).json({ ok: false, error: 'Precisa de um plano ativo. Escolha um plano na secção Planos.' }); return false; }
  if (what && !req.feat[what]) { res.status(403).json({ ok: false, error: what === 'autobot' ? 'O Autobot está incluído nos planos Pro e Pro Anual.' : 'O seu plano não inclui esta função.' }); return false; }
  return true;
};
app.get('/client/me', (req, res) => res.json({ ok: true, account: pubUser(req.user) }));
app.post('/client/password', (req, res) => {
  const { current, password } = req.body || {};
  if (!checkPw(String(current || ''), req.user.pass)) return res.status(400).json({ ok: false, error: 'Palavra-passe atual errada' });
  if (String(password || '').length < 8) return res.status(400).json({ ok: false, error: 'Mínimo 8 caracteres' });
  req.user.pass = hashPw(String(password)); req.user.tv = (req.user.tv || 0) + 1; saveUsers();
  res.json({ ok: true, token: signSession(req.user) });
});
// associar uma licença comprada com outro email
app.post('/client/link-license', (req, res) => {
  const l = pay.licenses.find(x => x.key === String(req.body?.key || '').trim().toUpperCase());
  if (!l) return res.status(404).json({ ok: false, error: 'Licença não encontrada' });
  if (l.email !== req.user.email && users.some(u => u.email === l.email)) return res.status(400).json({ ok: false, error: 'Esta licença pertence a outra conta' });
  l.email = req.user.email; savePay();
  res.json({ ok: true, account: pubUser(req.user) });
});

// clientes ccxt por cliente: poucos em memória ao mesmo tempo (Render Free) e com os mercados partilhados do dono
const userEx = new Map(); const USER_EX_MAX = 8;
function userClient(u, id) {
  const k = u.id + ':' + id; let ex = userEx.get(k);
  if (ex) { userEx.delete(k); userEx.set(k, ex); return ex; }
  if (!u.keys?.[id]) throw new Error('Sem chave da ' + id);
  ex = new ccxt[id]({ enableRateLimit: true, timeout: 15000, options: spotOpts(id), ...dec(u.keys[id]) });
  ex.loadMarkets = async () => { if (!ex.markets) ex.setMarkets(Object.values(await ensureMarkets(client(id)))); return ex.markets; };
  userEx.set(k, ex);
  while (userEx.size > USER_EX_MAX) userEx.delete(userEx.keys().next().value);
  return ex;
}
const dropUserEx = u => { for (const k of [...userEx.keys()]) if (k.startsWith(u.id + ':')) userEx.delete(k); };
function userRecord(u) { return t => { const r = { at: nowIso(), ...t }; try { auditHook(r, u.id); } catch (e) {} u.hist = [r, ...(u.hist || [])].slice(0, 200); if (PG) db.queueTrade(u.id, r); saveUsers(); }; }
const opsToday = u => { const d = new Date().toISOString().slice(0, 10); return (u.hist || []).filter(t => String(t.at).startsWith(d) && ['dry_run', 'executed', 'partial'].includes(t.status)).length; };
function userCtx(u, f) {
  return { uid: u.id, getEx: id => userClient(u, id), hasKeys: id => !!u.keys?.[id], record: userRecord(u), forceDry: !!f.forceDry, maxOrder: Math.min(f.maxOrder, MAX_ORDER_QUOTE * 50),
    isStopped: () => !!u.stopped, onImbalance: () => { u.stopped = true; u.autobot.enabled = false; saveUsers(); } };
}

app.get('/client/health', (req, res) => {
  const u = req.user, f = req.feat;
  res.json({ ok: true, client: true, version: VERSION, dryRun: SIM() || !!f?.forceDry, stopped: !!u.stopped, symbols: SYMBOLS, minProfitPct: minPct(),
    maxOrderQuote: f ? f.maxOrder : 0, account: pubUser(u), autobot: { enabled: !!u.autobot?.enabled }, exchanges: EXCHANGES.map(id => ({ id, keys: !!u.keys?.[id] })) });
});
app.post('/client/keys', wrap(async (req, res) => {
  if (!needPlan(req, res)) return;
  const { exchange, apiKey, secret, password } = req.body || {};
  if (!EXCHANGES.includes(exchange)) return res.status(400).json({ ok: false, error: 'Corretora não suportada' });
  if (!apiKey || !secret) return res.status(400).json({ ok: false, error: 'API Key e Secret são obrigatórios' });
  const creds = { apiKey: String(apiKey).trim(), secret: String(secret).trim() }; if (password) creds.password = String(password).trim();
  const test = new ccxt[exchange]({ enableRateLimit: true, timeout: 15000, options: spotOpts(exchange), ...creds });
  test.loadMarkets = async () => { if (!test.markets) test.setMarkets(Object.values(await ensureMarkets(client(exchange)))); return test.markets; };
  try { await test.fetchBalance(); } catch (e) { return res.status(400).json({ ok: false, error: 'Chave recusada pela corretora: ' + e.message }); }
  req.user.keys = req.user.keys || {}; req.user.keys[exchange] = enc(creds); if (PG) db.putKey(req.user.id, exchange, req.user.keys[exchange]); dropUserEx(req.user); saveUsers();
  res.json({ ok: true });
}));
app.delete('/client/keys/:exchange', (req, res) => { if (req.user.keys) delete req.user.keys[req.params.exchange]; if (PG && EXCHANGES.includes(req.params.exchange)) db.delKey(req.user.id, req.params.exchange); dropUserEx(req.user); saveUsers(); res.json({ ok: true }); });
app.get('/client/balances', wrap(async (req, res) => {
  if (!needPlan(req, res)) return;
  const out = [];
  for (const id of userKeys(req.user)) {   // uma de cada vez: poupa memória
    try { const b = await userClient(req.user, id).fetchBalance(); const o = { exchange: id }; for (const c of COINS) o[c] = b.total[c] ?? 0; out.push(o); }
    catch (e) { out.push({ exchange: id, error: guard.redact(e.message) }); }
  }
  res.json({ ok: true, balances: out });
}));
// oportunidades e previsões usam só dados públicos de mercado (partilhados com o dono)
app.get('/client/opportunities', wrap(async (req, res) => {
  if (!needPlan(req, res)) return;
  const amount = Math.min(Number(req.query.amount) || DEFAULT_AMOUNT, req.feat.maxOrder);
  const key = amount + '|';
  if (oppCache.key === key && oppCache.data && Date.now() - oppCache.at < 8000) return res.json(oppCache.data);
  if (oppCache.pending) return res.json(await oppCache.pending);
  oppCache.key = key; oppCache.pending = scanOpps(amount, false);
  try { oppCache.data = await oppCache.pending; oppCache.at = Date.now(); } finally { oppCache.pending = null; }
  res.json(oppCache.data);
}));
app.get('/client/preview', wrap(async (req, res) => {
  if (!needPlan(req, res)) return;
  const { buy, sell, symbol } = req.query; const amount = Math.min(Number(req.query.amount) || DEFAULT_AMOUNT, req.feat.maxOrder);
  if (!EXCHANGES.includes(buy) || !EXCHANGES.includes(sell) || buy === sell) return res.status(400).json({ ok: false, error: 'Corretoras inválidas' });
  if (!SYMBOLS.includes(symbol)) return res.status(400).json({ ok: false, error: 'Par não permitido' });
  const q = await quote(buy, sell, symbol, amount);
  if (!q) return res.json({ ok: true, available: false, message: 'Livro sem profundidade suficiente para esta quantidade' });
  const p = q.preview, c = q.quote;
  res.json({ ok: true, available: true, ...q, dryRun: SIM() || req.feat.forceDry,
    message: `Previsão: investe ${p.invest.toFixed(4)} ${c}, recebe ${p.revenue.toFixed(4)} ${c}, taxas ${p.feesTotal.toFixed(4)} ${c} → lucro líquido ${p.netProfit.toFixed(4)} ${c} (${p.netPct.toFixed(3)}%). ` + (p.meetsMin ? 'Passa o mínimo.' : `Abaixo do mínimo de ${minPct()}% — não executaria.`) });
}));
// 2.4.0: a página antiga chamava /client/execute-maker (404). O maker é experimental e só para o dono: resposta clara, sem executar nada.
app.post('/client/execute-maker', (req, res) => res.status(403).json({ ok: false, status: 'aborted', error: 'O teste maker é experimental e está disponível só para o dono do servidor. Use «Executar» (rota normal).' }));
app.post('/client/execute', wrap(async (req, res) => {
  if (!needPlan(req, res, 'manual')) return;
  if (opsToday(req.user) >= req.feat.opsPerDay) return res.status(429).json({ ok: false, error: `Limite do plano: ${req.feat.opsPerDay} operações por dia` });
  const r = await executeRoute({ ...(req.body || {}), source: 'manual', ...userCtx(req.user, req.feat) });
  res.status(r.code).json(r.body);
}));
app.get('/client/history', (req, res) => res.json({ ok: true, trades: (req.user.hist || []).slice(0, 200) }));
app.post('/client/stop', (req, res) => { req.user.stopped = true; req.user.autobot.enabled = false; saveUsers(); res.json({ ok: true, stopped: true }); });
app.post('/client/resume', (req, res) => { req.user.stopped = false; saveUsers(); res.json({ ok: true, stopped: false }); });

// Autobot por cliente: reutiliza a pesquisa de mercado mais recente (não multiplica o trabalho por cliente)
const cliState = new Map(); // id -> { lastAction, simulated, trades, profitUsdt, startedAt, cooldown: Map }
const stOf = u => { let s = cliState.get(u.id); if (!s) { s = { lastAction: null, lastScanAt: null, simulated: 0, trades: 0, profitUsdt: 0, startedAt: null, cooldown: new Map() }; cliState.set(u.id, s); } return s; };
function cliAutobotStatus(u) {
  const s = stOf(u), f = featuresOf(u);
  return { ok: true, dryRun: SIM() || !!f?.forceDry, stopped: !!u.stopped, config: { ...CLI_AUTOBOT_DEFAULT, ...u.autobot, useMaker: false, routeTypes: ['simultanea'], intervalSec: 60 },
    state: { running: false, lastScanAt: s.lastScanAt, lastAction: s.lastAction, simulated: s.simulated, trades: s.trades, profitUsdt: s.profitUsdt, startedAt: s.startedAt },
    message: u.autobot?.enabled ? ((SIM() || f?.forceDry) ? 'Autobot ligado em SIMULAÇÃO: nenhuma ordem real é enviada' : 'Autobot ligado em MODO REAL') : 'Autobot desligado' };
}
app.get('/client/autobot', (req, res) => res.json(cliAutobotStatus(req.user)));
app.post('/client/autobot', (req, res) => {
  const c = req.body || {}, u = req.user, a = { ...CLI_AUTOBOT_DEFAULT, ...u.autobot };
  if (c.enabled === true && !needPlan(req, res, 'autobot')) return;
  const max = req.feat ? req.feat.maxOrder : DEFAULT_AMOUNT;
  if (typeof c.enabled === 'boolean') { if (c.enabled && !a.enabled) Object.assign(stOf(u), { startedAt: nowIso(), simulated: 0, trades: 0, profitUsdt: 0 }); a.enabled = c.enabled; }
  if (c.amount != null) a.amount = Math.min(Math.max(Number(c.amount) || DEFAULT_AMOUNT, 1), max);
  if (c.minProfitUsdt != null) a.minProfitUsdt = Math.max(Number(c.minProfitUsdt) || 0, 0);
  if (c.cooldownSec != null) a.cooldownSec = Math.min(Math.max(Number(c.cooldownSec) || 0, 30), 86400);
  if (Array.isArray(c.symbols)) a.symbols = c.symbols.filter(x => SYMBOLS.includes(x));
  if (Array.isArray(c.exchanges)) a.exchanges = c.exchanges.filter(x => EXCHANGES.includes(x));
  u.autobot = a; saveUsers(); res.json(cliAutobotStatus(u));
});
let cliTickRunning = false;
async function clientAutobotTick() {
  const active = users.filter(u => u.autobot?.enabled && !u.disabled && !u.stopped);
  if (!active.length || cliTickRunning || STOPPED || memHigh()) return;
  cliTickRunning = true;
  try {
    // pesquisa partilhada: usa a do Autobot do dono se tiver menos de 2 min; senão faz uma
    if (Date.now() - lastSharedScan.at > 120000) { const r = await scanOpps(DEFAULT_AMOUNT, false); lastSharedScan = { at: Date.now(), amount: DEFAULT_AMOUNT, list: r.opportunities }; }
    const now = Date.now();
    for (const u of active) {
      const f = featuresOf(u), s = stOf(u), a = u.autobot;
      s.lastScanAt = new Date(lastSharedScan.at).toISOString();
      if (!f || !f.autobot) { a.enabled = false; s.lastAction = { at: nowIso(), status: 'paused', message: 'Plano sem Autobot ou expirado' }; saveUsers(); continue; }
      const dry = SIM() || f.forceDry;
      const cands = lastSharedScan.list.filter(o => o.type !== 'transfer' && o.preview?.meetsMin && Math.max(o.netProfit, o.preview.maxNetProfit) >= a.minProfitUsdt &&
        (!a.symbols.length || a.symbols.includes(o.symbol)) && (!a.exchanges.length || (a.exchanges.includes(o.buyExchange) && a.exchanges.includes(o.sellExchange))) &&
        (dry || (u.keys?.[o.buyExchange] && u.keys?.[o.sellExchange])) && !((s.cooldown.get(o.id) || 0) > now));
      if (!cands.length) { s.lastAction = { at: nowIso(), status: 'waiting', message: 'Nenhuma rota acima do mínimo' }; continue; }
      const o = cands[0];
      const r = await executeRoute({ buyExchange: o.buyExchange, sellExchange: o.sellExchange, symbol: o.symbol, amount: Math.min(o.preview.maxAmount > 0 ? o.preview.maxAmount : a.amount, a.amount), source: 'autobot', ...userCtx(u, f) });
      const b = r.body || {};
      s.cooldown.set(o.id, Date.now() + (/Saldo insuficiente/.test(b.message || '') ? 600 : a.cooldownSec) * 1000);
      s.lastAction = { at: nowIso(), route: o.id, status: b.status || (b.ok ? 'ok' : 'error'), netProfit: b.netProfit ?? 0, message: b.message || b.error };
      if (b.status === 'dry_run') { s.simulated++; s.profitUsdt += b.netProfit || 0; }
      if (b.status === 'executed') { s.trades++; s.profitUsdt += b.netProfit || 0; }
    }
  } catch (e) { console.warn('Autobot clientes: ' + e.message); }
  finally { cliTickRunning = false; }
}
setInterval(clientAutobotTick, 60000);

// admin (dono): lista de clientes, sem chaves nem palavras-passe
app.get('/api/users', (req, res) => res.json({ ok: true, users: users.map(u => ({ ...pubUser(u), lastLoginAt: u.lastLoginAt, disabled: !!u.disabled, stopped: !!u.stopped, opsToday: opsToday(u), lastAction: stOf(u).lastAction, profitSimUsdt: (u.hist || []).filter(t => t.status === 'dry_run').reduce((x, t) => x + (t.netProfit || 0), 0) })) }));
app.post('/api/users/:id/disable', (req, res) => { const u = users.find(x => x.id === req.params.id); if (!u) return res.status(404).json({ ok: false, error: 'Não encontrado' }); u.disabled = req.body?.disabled !== false; if (u.disabled) { u.autobot.enabled = false; u.tv = (u.tv || 0) + 1; } saveUsers(); res.json({ ok: true, disabled: u.disabled }); });
app.get('/ping', (req, res) => res.type('text').send('JET7 server ' + VERSION));   // a página fica em / (public/index.html)

// ---------- 1.16.0: ARBITRAGEM USDT/FIAT NO LIVRO SPOT (SÓ SIMULAÇÃO, SEM P2P) ----------
// Como o Arb Desk (USDT/BRL): compra USDT com fiat na corretora A (ask), vende USDT por fiat na B (bid), pelo livro spot.
// Inventário pré-posicionado: USDT na B e fiat na A. Custo de reequilíbrio = taxa real de levantamento de USDT (rede mais
// barata A→B) dividida pelas SIM_INV_OPS operações do ciclo + FIAT_BANK_FEE_PCT para o fiat voltar (PIX/SEPA; 0 por omissão).
// Nunca envia ordens: só regista simulações (type fiat_sim). P2P não é usado.
const FIAT_ENABLED = String(process.env.FIAT_ENABLED ?? 'true').toLowerCase() !== 'false';
const FIAT_BANK_FEE_PCT = Number(process.env.FIAT_BANK_FEE_PCT ?? 0);
const FIAT_SCAN_SEC = Number(process.env.FIAT_SCAN_SEC ?? 60);
const FIAT_MIN_PROFIT_USDT = core.num(ENV.FIAT_MIN_PROFIT_USDT, 0);   // 2.1.0: lucro mínimo em USDT por operação fiat (além da %)
// 2.0.2: corretoras excluídas por par fiat (livro fino / fiat sem levantamento). Formato: 'USDT/BRL:mexc,USDT/EUR:x'
const FIAT_EXCLUDE = new Set((process.env.FIAT_EXCLUDE ?? 'USDT/BRL:mexc').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
let fiatCache = { at: 0, list: [], support: {} };
const fiatRepeat = new Map();
async function quoteFiat(a, b, symbol, usdt) {
  const xa = client(a), xb = client(b);
  const [ba, bb] = await Promise.all([bookOf(a, symbol), bookOf(b, symbol)]);
  const F = filters(), ageMs = bookAgeMs(ba, bb);
  if (ageMs > F.maxQuoteAgeMs) { qstats.staleDiscards++; return null; }        // 2.1.0: cotação antiga descartada
  const fa = takerFee(xa, symbol), fb = takerFee(xb, symbol);
  let wfee = 1, net = null;
  try { const [ca, cb] = await Promise.all([networksOf(a), networksOf(b)]); const n = commonNets(ca, cb, 'USDT')[0]; if (n) { wfee = n.fee; net = n.network; } } catch (e) {}
  // 2.1.0: mesma matemática das outras rotas (VWAP, taxas, slippage estimado); reequilíbrio convertido para fiat
  const r0 = core.computeRoute(ba, bb, usdt, { feeBuy: fa, feeSell: fb, slippageBufferPct: F.slippageBufferPct, rebalanceCost: 0 });
  if (!r0) return null;
  const mid = (r0.buy.avg + r0.sell.avg) / 2;
  // 2.7.0: custo bancário por moeda (pct do valor + fixo por transferência ÷ SIM_INV_OPS), convertido para USDT
  const ccy = fiat27.fiatOf(symbol), bk = bank27Of(ccy);
  const bankUsdt = fiat27.bankCostFiat({ [ccy]: bk }, ccy, usdt * mid, SIM_INV_OPS) / mid;
  const rebalUsdt = wfee / Math.max(SIM_INV_OPS, 1) + bankUsdt;
  const netFiat = r0.net - rebalUsdt * mid, netUsdt = netFiat / mid;
  const netPct = netUsdt / usdt * 100;
  const chk = core.checkFilters({ ...r0, netPct }, F, { quoteAgeMs: ageMs, fiat: true });
  return { type: 'fiat', id: `FIAT:${symbol}:${a}>${b}`, symbol, fiat: symbol.split('/')[1], buyExchange: a, sellExchange: b, amount: usdt,
    buyPrice: r0.buy.avg, sellPrice: r0.sell.avg, buyLimit: r0.buy.worst, sellLimit: r0.sell.worst, grossPct: r0.grossSpreadPct, vwapSpreadPct: r0.vwapSpreadPct, slippagePct: r0.slippagePct, depthQuote: r0.depthQuote,
    fees: { buy: fa, sell: fb }, usdtNetwork: net, usdtWithdrawFee: wfee, rebalanceUsdtPerOp: rebalUsdt, slippageCostUsdt: r0.slippageCost / mid, quoteAgeMs: ageMs,
    bankFee: { ccy, pct: bk.pct, fixed: bk.fixed, status: bk.status, source: bk.source, costUsdtPerOp: bankUsdt },
    netFiat, netProfit: netUsdt, netPct, meetsMin: chk.ok, rejected: chk.reasons, computedAt: Date.now(), sig: [r0.buy.avg, r0.sell.avg].map(x => x.toFixed(6)).join('|') };
}
async function scanFiat(usdt) {
  const list = [], support = {};
  for (const symbol of FIAT_SYMBOLS) {
    const ids = []; for (const id of EXCHANGES) if (!FIAT_EXCLUDE.has((symbol + ':' + id).toLowerCase()) && await supports(id, symbol)) ids.push(id);
    support[symbol] = ids;
    if (ids.length < filters().minExchanges) continue;
    const pairs = []; for (const a of ids) for (const b of ids) if (a !== b) pairs.push([a, b]);
    const qs = await Promise.all(pairs.map(([a, b]) => quoteFiat(a, b, symbol, usdt).catch(() => null)));
    for (const q of qs) if (q) list.push(q);
    if (global.gc) global.gc();
  }
  list.sort((x, y) => y.netProfit - x.netProfit);
  fiatCache = { at: Date.now(), list, support, amount: usdt };
  return fiatCache;
}
let fiatBusy = false;
async function fiatTick() {
  if (!FIAT_ENABLED || STOPPED || memHigh() || fiatBusy) return;
  const mode = modeInfo().mode;
  fiatBusy = true;
  try {
    const amt = autobot.amount || DEFAULT_AMOUNT;
    const { list } = await scanFiat(amt), now = Date.now();
    try { await xferResolve(); await xferStart(list, amt); } catch (e) {}   // 2.8.0 modo transferência do JET7 (simulação)
    // 2.1.0: a melhor rota por par que passe os filtros; a MESMA oportunidade (mesmo livro) só conta uma vez (SimDedupe)
    const done = new Set();
    for (const o of list) {
      if (done.has(o.symbol) || !o.meetsMin || o.netProfit <= FIAT_MIN_PROFIT_USDT) continue;
      if (breaker.isOpen(o.buyExchange) || breaker.isOpen(o.sellExchange) || degraded(o.buyExchange) || degraded(o.sellExchange)) continue;
      if (simDedupe.blocked(o.id, { buy: o.buyPrice, sell: o.sellPrice }, now)) { done.add(o.symbol); continue; }
      done.add(o.symbol);
      { const g = shieldGate({ id: o.id, type: 'fiat', symbol: o.symbol, buyExchange: o.buyExchange, sellExchange: o.sellExchange, notional: amt, slippagePct: o.slippagePct, quoteAgeMs: o.quoteAgeMs + (Date.now() - (o.computedAt || Date.now())) }); if (!g.allowed) continue; }   // 2.2.0: Risk Shield
      if (mode === 'LIVE_DEMO' || mode === 'DEMO') {
        if (!autobot.enabled || autobot.paused || riskMgr.lossLimitHit()) continue;      // em LIVE-DEMO a execução é do Autobot
        const rk = riskMgr.canOpen({ buyExchange: o.buyExchange, sellExchange: o.sellExchange, notional: amt });
        if (!rk.ok) { if (rk.code === 'daily_loss') onLossLimit(); continue; }
        const key = 'fiat:' + o.id + ':' + o.sig;
        if (!idem.begin(key).ok) continue;
        simDedupe.check(o.id, { buy: o.buyPrice, sell: o.sellPrice }, now);
        const rid = crypto.randomBytes(6).toString('hex'); riskMgr.begin(rid, { buyExchange: o.buyExchange, sellExchange: o.sellExchange, notional: amt });
        let pnl = 0;
        try {
          if (mode === 'DEMO') { pnl = o.netProfit; demoStats.pnl += pnl; demoStats.trades++; saveLedger(); record({ source: 'fiat-sim', type: 'fiat_sim', mode, status: 'dry_run', symbol: o.symbol, buyExchange: o.buyExchange, sellExchange: o.sellExchange, amount: o.amount, netProfit: +pnl.toFixed(4), netPct: +o.netPct.toFixed(4), grossPct: +o.grossPct.toFixed(4), message: `DEMO ${o.symbol}: líquido ${o.netPct.toFixed(3)}% (capital virtual)` }); }
          else { const t = await runLiveDemo({ symbol: o.symbol, buyExchange: o.buyExchange, sellExchange: o.sellExchange, qty: amt, q: { ...o, expectedUsdt: o.netProfit }, source: 'fiat-sim', type: 'fiat_sim', usdtPerQuote: 1 / ((o.buyPrice + o.sellPrice) / 2) }); pnl = t.netProfit; idem.finish(key, { status: t.status }); }
        } finally { riskMgr.end(rid, pnl); }
        if (riskMgr.lossLimitHit()) onLossLimit();
        continue;
      }
      // PAPER: só regista a simulação (deduplicada)
      simDedupe.check(o.id, { buy: o.buyPrice, sell: o.sellPrice }, now);
      record({ source: 'fiat-sim', type: 'fiat_sim', mode, status: 'dry_run', symbol: o.symbol, buyExchange: o.buyExchange, sellExchange: o.sellExchange, amount: o.amount,
        netProfit: +o.netProfit.toFixed(4), netPct: +o.netPct.toFixed(4), grossPct: +o.grossPct.toFixed(4), rebalanceUsdtPerOp: +o.rebalanceUsdtPerOp.toFixed(4),
        message: `Simulação ${o.symbol}: compra USDT na ${o.buyExchange}, vende na ${o.sellExchange} — spread ${o.grossPct.toFixed(3)}%, líquido ${o.netPct.toFixed(3)}% (${o.netProfit.toFixed(2)} USDT)` });
    }
  } catch (e) { console.warn('[fiat] ' + e.message.slice(0, 120)); }
  finally { fiatBusy = false; }
}

// ---------- 2.8.0: MODO TRANSFERÊNCIA DO JET7 (só simulação) ----------
// Ciclo sequencial: compra USDT com fiat na corretora mais barata → levanta USDT pela rede mais barata (BEP20 ≈0,01) →
// espera XFER_DELAY_SEC → vende ao preço de CHEGADA no livro da outra corretora → fiat volta por PIX (custo bancário BRL).
// Nunca levanta nem envia ordens: só regista type 'xfer_sim'. Taxa de levantamento por operação (não amortizada).
const XFER_SIM = String(process.env.XFER_SIM ?? 'true').toLowerCase() !== 'false';
const XFER_DELAY_SEC = Math.max(30, Number(process.env.XFER_DELAY_SEC ?? 300));
const XFER_DEFAULT_FEE = Number(process.env.XFER_DEFAULT_FEE ?? 1);     // taxa de levantamento usada quando a corretora não devolve as redes
const XFER_PIX_FIXED_BRL = Math.max(0, Number(process.env.XFER_PIX_FIXED_BRL ?? 0));   // 2.8.1: custo fixo do saque PIX (BRL) por ciclo; PIX grátis por omissão
const XFER_MAX_PENDING = Math.max(1, Number(process.env.XFER_MAX_PENDING ?? 4));
const xferPending = [], xferDone = [];
async function xferStart(list, amt) {
  if (!XFER_SIM) return;
  const seen = new Set();
  for (const o of list) {
    if (xferPending.length >= XFER_MAX_PENDING) break;
    if (seen.has(o.symbol)) continue;
    seen.add(o.symbol);                                                   // a melhor rota de cada par
    if (!(o.grossPct > 0)) continue;
    if (xferPending.some(x => x.symbol === o.symbol && x.buyExchange === o.buyExchange && x.sellExchange === o.sellExchange)) continue;
    const fa = takerFee(client(o.buyExchange), o.symbol);
    const cost = o.amount * o.buyPrice * (1 + fa);                      // fiat gasto na compra (com taxa)
    const coin = o.symbol.split('/')[0];                                  // USDT ou USDC: a moeda que viaja
    let wfee = XFER_DEFAULT_FEE, net = null;
    try { const [ca, cb] = await Promise.all([networksOf(o.buyExchange), networksOf(o.sellExchange)]); const n = commonNets(ca, cb, coin)[0]; if (n) { wfee = n.fee; net = n.network; } } catch (e) {}
    const estNet = (o.amount - wfee) * o.sellPrice * (1 - takerFee(client(o.sellExchange), o.symbol)) - cost;
    if (estNet - (o.symbol.endsWith('/BRL') ? XFER_PIX_FIXED_BRL : 0) <= 0) continue;                                           // só inicia se, com a taxa inteira, ainda der lucro agora
    xferPending.push({ id: crypto.randomBytes(5).toString('hex'), symbol: o.symbol, buyExchange: o.buyExchange, sellExchange: o.sellExchange, amount: o.amount,
      buyPrice: o.buyPrice, buyFee: fa, cost, network: net, withdrawFee: wfee, feeSource: net ? 'rede real' : 'estimativa', expectedSell: o.sellPrice, estNetFiat: estNet, startedAt: Date.now(), arriveAt: Date.now() + XFER_DELAY_SEC * 1000 });
  }
}
async function xferResolve() {
  const now = Date.now();
  for (let i = xferPending.length - 1; i >= 0; i--) {
    const x = xferPending[i]; if (x.arriveAt > now) continue;
    xferPending.splice(i, 1);
    try {
      const qty = x.amount - x.withdrawFee, bk = await bookOf(x.sellExchange, x.symbol), v = core.vwap(bk && bk.bids, qty);
      if (!v) throw new Error('livro vazio na chegada');
      const fb = takerFee(client(x.sellExchange), x.symbol), received = qty * v.avg * (1 - fb);
      const ccy = fiat27.fiatOf(x.symbol), bank = fiat27.bankCostFiat({ [ccy]: bank27Of(ccy) }, ccy, received, 1) + (ccy === 'BRL' ? XFER_PIX_FIXED_BRL : 0);   // 2.8.1: taxa PIX fixa por saque (estimativa)
      const netFiat = received - bank - x.cost, netUsdt = netFiat / v.avg, netPct = netUsdt / x.amount * 100;
      const r = { ...x, sellPrice: v.avg, sellFee: fb, bankFiat: bank, netFiat: +netFiat.toFixed(4), netProfit: +netUsdt.toFixed(4), netPct: +netPct.toFixed(4),
        drift: +((v.avg / x.expectedSell - 1) * 100).toFixed(4), resolvedAt: now };
      xferDone.unshift(r); if (xferDone.length > 200) xferDone.pop();
      record({ source: 'xfer-sim', type: 'xfer_sim', mode: modeInfo().mode, status: 'dry_run', symbol: x.symbol, buyExchange: x.buyExchange, sellExchange: x.sellExchange, amount: x.amount,
        netProfit: r.netProfit, netPct: r.netPct, withdrawFee: x.withdrawFee, network: x.network, transferSec: XFER_DELAY_SEC, drift: r.drift,
        message: `JET7 transferência (sim): compra ${x.symbol.split('/')[0]} na ${x.buyExchange} a ${x.buyPrice.toFixed(4)}, envia por ${x.network || 'rede mais barata'} (taxa ${x.withdrawFee}), vende na ${x.sellExchange} a ${v.avg.toFixed(4)} após ${XFER_DELAY_SEC}s — líquido ${netPct.toFixed(3)}% (${netUsdt.toFixed(2)} USDT)` });
    } catch (e) { xferDone.unshift({ ...x, error: e.message.slice(0, 120), resolvedAt: now }); }
  }
}
app.get('/api/xfer-sim', wrap(async (req, res) => {
  const ok = xferDone.filter(x => !x.error), sum = ok.reduce((a, x) => a + x.netProfit, 0);
  res.json({ ok: true, simulation: true, enabled: XFER_SIM, delaySec: XFER_DELAY_SEC, pixFixedBrl: XFER_PIX_FIXED_BRL, realWithdrawals: false, pending: xferPending, done: xferDone.slice(0, Number(req.query.limit) || 30),
    summary: { count: ok.length, positive: ok.filter(x => x.netProfit > 0).length, netUsdt: +sum.toFixed(4), avgPct: ok.length ? +(ok.reduce((a, x) => a + x.netPct, 0) / ok.length).toFixed(4) : null } });
}));
if (FIAT_ENABLED) setInterval(fiatTick, FIAT_SCAN_SEC * 1000);
app.get('/api/fiat-opportunities', wrap(async (req, res) => {
  const amt = amountQ(req.query.amount, autobot.amount || DEFAULT_AMOUNT);
  const c = Date.now() - fiatCache.at < 30000 && fiatCache.amount === amt ? fiatCache : await scanFiat(amt);
  res.json({ ok: true, simulation: true, mode: modeInfo().mode, at: c.at ? new Date(c.at).toISOString() : null, p2p: false, minProfitPct: minPct(), bankFeePct: FIAT_BANK_FEE_PCT, bankFees: BANK27, inventoryOps: SIM_INV_OPS, support: c.support,
    opportunities: c.list.slice(0, Number(req.query.limit) || 15).map(({ sig, ...o }) => o) });
}));

// ---------- 2.3.0: USDT/fiat COM TRANSFERÊNCIA (SÓ SIMULAÇÃO) — comparar com o método simultâneo ----------
// Compra USDT com BRL na A, "saca" por BEP20 (taxa real), espera FIAT_TX_DELAY_SEC, vende na B ao preço da CHEGADA,
// desconta o PIX de regresso (FIAT_BANK_FEE_PCT). Nunca chama executeTransfer, nunca levanta nada, nunca envia ordens.
const FIAT_TX_ENABLED = String(process.env.FIAT_TX_ENABLED ?? 'true').toLowerCase() !== 'false';
const FIAT_TX_NETWORK = String(process.env.FIAT_TX_NETWORK || 'BEP20').toUpperCase();
const FIAT_TX_DELAY_SEC = Math.max(Number(process.env.FIAT_TX_DELAY_SEC ?? 100) || 100, 10);
const FIAT_TX_SCAN_SEC = Math.max(Number(process.env.FIAT_TX_SCAN_SEC ?? 300) || 300, 60);
const fiatTx = { pending: new Map(), last: {}, checks: 0, started: 0, finished: 0, errors: 0, lastError: null };
// 2.7.0: custo bancário da moeda para UMA transferência (no método com transferência o fiat volta em cada operação: fixo não amortizado)
function bankPctTx27(symbol, usdt, book) { const ask = Number(book && book.asks && book.asks[0] && book.asks[0][0]) || 0; return bankPctEff27(fiat27.fiatOf(symbol), usdt * ask, 1); }
async function quoteFiatTransfer(a, b, symbol, usdt) {
  const [ba, ca, cb] = await Promise.all([bookOf(a, symbol), networksOf(a), networksOf(b)]);
  const net = fiatXfer.pickNetwork(commonNets(ca, cb, 'USDT'), FIAT_TX_NETWORK);
  if (!net) return null;
  const sb = await bookOf(b, symbol);
  const r = fiatXfer.calcFiatTransfer({ buyBook: ba, sellBook: sb, usdt, feeBuy: takerFee(client(a), symbol), feeSell: takerFee(client(b), symbol), withdrawFee: net.fee, bankFeePct: bankPctTx27(symbol, usdt, ba) });
  return r ? { ...r, symbol, buyExchange: a, sellExchange: b, network: net.network, buyBook: ba } : null;
}
async function fiatTransferTick() {
  if (!FIAT_TX_ENABLED || !FIAT_ENABLED || STOPPED || memHigh()) return;
  const usdt = autobot.amount || DEFAULT_AMOUNT;
  for (const symbol of FIAT_SYMBOLS) {
    if (fiatTx.pending.has(symbol)) continue;
    // candidatos: as 3 melhores rotas do scanner fiat (por spread bruto)
    const cands = (fiatCache.list || []).filter(o => o.symbol === symbol && !breaker.isOpen(o.buyExchange) && !breaker.isOpen(o.sellExchange) && !degraded(o.buyExchange) && !degraded(o.sellExchange)).sort((x, y) => y.grossPct - x.grossPct).slice(0, 3);
    let best = null;
    for (const o of cands) { try { const q = await quoteFiatTransfer(o.buyExchange, o.sellExchange, symbol, usdt); if (q && (!best || q.netPct > best.netPct)) best = q; } catch (e) {} }
    fiatTx.checks++;
    if (!best) continue;
    const { buyBook, ...shown } = best;
    fiatTx.last[symbol] = { at: new Date().toISOString(), ...shown, meetsMin: best.netPct >= minPct() };
    if (best.netPct < minPct()) continue;                    // como no vídeo: só "começa" se o líquido previsto passar o mínimo
    fiatTx.started++;
    const job = { symbol, startedAt: Date.now(), predicted: shown };
    fiatTx.pending.set(symbol, job);
    setTimeout(async () => {
      try {
        const sb = await bookOf(best.sellExchange, symbol);           // livro da CHEGADA
        const r = fiatXfer.calcFiatTransfer({ buyBook, sellBook: sb, usdt, feeBuy: takerFee(client(best.buyExchange), symbol), feeSell: takerFee(client(best.sellExchange), symbol), withdrawFee: best.withdrawFee, bankFeePct: bankPctTx27(symbol, usdt, buyBook) });
        if (r) {
          fiatTx.finished++;
          record({ source: 'fiat-transfer-sim', type: 'fiat_transfer_sim', mode: modeInfo().mode, status: 'dry_run', symbol, buyExchange: best.buyExchange, sellExchange: best.sellExchange, amount: usdt,
            network: best.network, withdrawFee: best.withdrawFee, received: +r.received.toFixed(4), delaySec: FIAT_TX_DELAY_SEC, buyPrice: +r.buyAvg.toFixed(6), sellPricePredicted: +best.sellAvg.toFixed(6), sellPrice: +r.sellAvg.toFixed(6),
            predictedNetPct: +best.netPct.toFixed(4), netPct: +r.netPct.toFixed(4), netFiat: +r.netFiat.toFixed(4), netProfit: +r.netUsdt.toFixed(4), grossPct: +r.grossPct.toFixed(4),
            message: `Simulação COM TRANSFERÊNCIA ${symbol}: compra na ${best.buyExchange}, saque ${best.network} (taxa ${best.withdrawFee} USDT), venda na ${best.sellExchange} após ${FIAT_TX_DELAY_SEC}s — previsto ${best.netPct.toFixed(3)}%, à chegada ${r.netPct.toFixed(3)}% (${r.netFiat.toFixed(2)} ${symbol.split('/')[1]})` });
        }
      } catch (e) { fiatTx.errors++; fiatTx.lastError = String(e.message || e).slice(0, 120); }
      finally { fiatTx.pending.delete(symbol); }
    }, FIAT_TX_DELAY_SEC * 1000).unref?.();
  }
}
if (FIAT_TX_ENABLED && FIAT_ENABLED) setInterval(() => { fiatTransferTick().catch(e => { fiatTx.errors++; fiatTx.lastError = String(e.message || e).slice(0, 120); }); }, FIAT_TX_SCAN_SEC * 1000);
app.get('/api/fiat-transfer', wrap(async (req, res) => {
  const since = new Date(Date.now() - 86400000).toISOString();
  let rows = histAll();
  if (PG && db.state.ready && db.tradesSince) { try { rows = await db.tradesSince(since, ['fiat_sim', 'fiat_transfer_sim'], 20000); } catch (e) {} }
  rows = rows.filter(t => String(t.at) >= since && (t.type === 'fiat_transfer_sim' || t.type === 'fiat_sim')).sort((a, b) => String(b.at).localeCompare(String(a.at)));
  res.json({ ok: true, simulation: true, realTransfers: false, enabled: FIAT_TX_ENABLED, network: FIAT_TX_NETWORK, delaySec: FIAT_TX_DELAY_SEC, scanSec: FIAT_TX_SCAN_SEC, bankFeePct: FIAT_BANK_FEE_PCT, bankFees: BANK27, minProfitPct: minPct(),
    counters: { checks: fiatTx.checks, started: fiatTx.started, finished: fiatTx.finished, errors: fiatTx.errors, lastError: fiatTx.lastError },
    pending: [...fiatTx.pending.values()].map(j => ({ symbol: j.symbol, startedAt: new Date(j.startedAt).toISOString(), predictedNetPct: j.predicted.netPct, route: j.predicted.buyExchange + '→' + j.predicted.sellExchange })),
    lastCandidate: fiatTx.last, compare24h: fiatXfer.compareMethods(rows, since),
    recent: rows.filter(t => t.type === 'fiat_transfer_sim').slice(0, Number(req.query.limit) || 20) });
}));

// ---------- 2.0.0: arranque do armazenamento Postgres, migração única, estatísticas diárias e cópia diária para o Gist ----------
function gistContent(g, name) {
  const f = g && g.files && g.files[name];
  if (!f) return Promise.resolve(null);
  if (!f.truncated) return Promise.resolve(f.content || null);
  return fetch(f.raw_url).then(r => (r.ok ? r.text() : null)).catch(() => null);
}
const parseOr = (txt, def) => { try { return txt ? JSON.parse(txt) : def; } catch { return def; } };
async function migrateLegacy() {
  // BD vazia: importa o que a 1.x guardava (Gist, se houver GITHUB_TOKEN, e ficheiros locais em data/)
  const local = { history: readJSON(HIST_FILE, []), autobot: readJSON(AUTOBOT_FILE, null), ownerKeys: readJSON(KEYS_FILE, {}), simInventory: readJSON(SIM_INV_FILE, null) };
  let src = 'ficheiros locais', history = local.history, autobotL = local.autobot, payments = null, usersL = [];
  if (GH_TOKEN) {
    const g = await gh('/gists/' + await findOrCreateGist());   // um único pedido traz os 4 ficheiros
    const [h, a, p, u] = await Promise.all([gistContent(g, GIST_FILE), gistContent(g, GIST_AUTOBOT), gistContent(g, GIST_PAY), gistContent(g, GIST_USERS)]);
    const remote = parseOr(h, []), seen = new Set(), merged = [];
    for (const t of [...history, ...(Array.isArray(remote) ? remote : [])]) { const k = t.at + '|' + (t.id || t.symbol || ''); if (!seen.has(k)) { seen.add(k); merged.push(t); } }
    history = merged;
    const ga = parseOr(a, null); if (ga) autobotL = { ...AUTOBOT_DEFAULT, ...ga };
    const gp = parseOr(p, null); if (gp) payments = { orders: gp.orders || [], licenses: gp.licenses || [] };
    const gu = parseOr(u, null); if (gu) usersL = gu.users || [];
    src = 'gist' + (Object.keys(local.ownerKeys).length || local.history.length ? ' + ficheiros locais' : '');
  }
  if (!history.length && !autobotL && !payments && !usersL.length && !Object.keys(local.ownerKeys).length && !local.simInventory) return null;
  const info = await db.importLegacy({ history, autobot: autobotL, payments, users: usersL, ownerKeys: local.ownerKeys, simInventory: local.simInventory, from: src });
  console.log(`[db] migração única concluída (${src}): ${info.trades} registos, ${info.users} contas, ${info.orders} pedidos, ${info.licenses} licenças`);
  return info;
}
async function storageInit() {
  for (let attempt = 1; ; attempt++) {
    try {
      await db.init();
      if (await db.isEmpty()) { try { await migrateLegacy(); } catch (e) { console.warn('[db] migração: ' + e.message.slice(0, 160)); } }
      const migrated = db.state.migratedFrom && !db.state.migratedFrom.statsDone;
      const d = await db.loadAll({ histMax: 1000, userHistMax: 200, ordersMax: 2000 });
      // junta com o que já tiver entrado em memória antes de a BD responder (nada se perde)
      const ids = new Set(d.hist.map(t => db.tradeKey(t)));
      memHist = [...memHist.filter(t => !ids.has(db.tradeKey(t))), ...d.hist].sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 1000);
      const fileKeys = readJSON(KEYS_FILE, {});
      ownerKeyMem = { ...fileKeys, ...d.ownerKeys };
      for (const [ex, v] of Object.entries(fileKeys)) if (!d.ownerKeys[ex]) db.putKey('', ex, v);
      for (const id of Object.keys(clients)) delete clients[id];
      const oIds = new Set(d.pay.orders.map(o => o.id)), lKeys = new Set(d.pay.licenses.map(l => l.key));
      pay = { orders: [...pay.orders.filter(o => !oIds.has(o.id)), ...d.pay.orders].slice(0, 2000), licenses: [...pay.licenses.filter(l => !lKeys.has(l.key)), ...d.pay.licenses] };
      const uIds = new Set(d.users.map(u => u.id));
      users = [...d.users, ...users.filter(u => !uIds.has(u.id))];
      if (d.settings.autobot) { AB_SAVED.at = true; autobot = { ...AUTOBOT_DEFAULT, ...d.settings.autobot }; }
      if (autobot.stopped || d.settings.stopped?.stopped) { STOPPED = true; console.log('Botão de emergência continua ATIVO'); }
      if (d.settings.sim_inventory && typeof d.settings.sim_inventory === 'object') simInv = d.settings.sim_inventory;
      // 2.1.0: modo/filtros/risco, capital virtual LIVE-DEMO e deteção de paragem do servidor
      if (d.settings.runtime && typeof d.settings.runtime === 'object') applyRuntime(d.settings.runtime);
      try { if (Array.isArray(d.settings.spot_sims_26) && market26) market26.setSims(d.settings.spot_sims_26); } catch (e) {}   // 2.6.0: simulações manuais do painel spot
      if (d.settings.live_demo && d.settings.live_demo.ledger) { ledger = new risk.VirtualLedger(d.settings.live_demo.ledger); if (d.settings.live_demo.stats) demoStats = { ...demoStats, ...d.settings.live_demo.stats }; }
      checkDowntime(d.settings.heartbeat && d.settings.heartbeat.at);
      seedAll();
      writeJSON(AUTOBOT_FILE, autobot);
      db.setProviders({ pay: () => pay, users: () => users });
      await v22OnPg(d.settings);   // 2.2.0: migrações aditivas, fila na BD, recuperação e reconciliação (nunca lança)
      console.log(`[db] Postgres pronto: ${memHist.length} registos recentes, ${users.length} contas, ${pay.orders.length} pedidos, ${pay.licenses.length} licenças, autobot ${autobot.enabled ? 'LIGADO' : 'desligado'}`);
      db.flush().catch(() => {});
      startAutobotLoop();
      // logo a seguir à migração, calcula daily_stats de todos os dias importados; depois só hoje e ontem
      if (migrated) db.refreshDailyStats(true).catch(e => console.warn('[db] estatísticas: ' + e.message));
      else setTimeout(() => db.refreshDailyStats().catch(e => console.warn('[db] estatísticas: ' + e.message)), 30000);
      return true;
    } catch (e) {
      db.state.ok = false; db.state.lastError = String(e.message).replace(/postgres(ql)?:\/\/\S+/gi, 'postgres://***').slice(0, 200);
      const wait = Math.min(30000 * attempt, 300000);
      console.warn(`[db] Postgres indisponível (${db.state.lastError.slice(0, 120)}) — nova tentativa em ${wait / 1000}s`);
      await sleep(wait);
    }
  }
}
async function backupToGist() {
  if (!PG || !GH_TOKEN) return { ok: false, error: 'Cópia para o Gist precisa de DATABASE_URL e GITHUB_TOKEN' };
  if (!db.state.ready) return { ok: false, error: 'Base de dados ainda não carregada' };
  try {
    await db.flush();
    const at = nowIso(), counts = await db.counts(), dailyStats = await db.allDailyStats();
    // os 4 ficheiros no formato da 1.x (permite voltar atrás sem perder dados) + um resumo da BD
    const files = {
      [GIST_FILE]: { content: JSON.stringify(histAll(), null, 1) },
      [GIST_AUTOBOT]: { content: JSON.stringify(autobot, null, 1) },
      [GIST_PAY]: { content: JSON.stringify(pay) },
      [GIST_USERS]: { content: JSON.stringify({ users }) },
      'jet7-db-backup.json': { content: JSON.stringify({ version: VERSION, at, storage: 'postgres', counts, simInventory: simInv, dailyStats }) }
    };
    await gh('/gists/' + await findOrCreateGist(), { method: 'PATCH', body: JSON.stringify({ files }) });
    db.state.lastBackupAt = at; db.state.lastBackupError = null; db.setSetting('last_backup_at', { at, counts });
    console.log(`[db] cópia de segurança no Gist: ${counts.trades} trades, ${counts.users} contas`);
    return { ok: true, at, counts };
  } catch (e) { db.state.lastBackupError = e.message.slice(0, 200); console.warn('[db] cópia Gist: ' + db.state.lastBackupError); return { ok: false, error: db.state.lastBackupError }; }
}
let lastPruneAt = 0;
async function dbHousekeeping() {
  if (!PG || !db.state.ready) return;
  try { await db.refreshDailyStats(); } catch (e) { console.warn('[db] estatísticas: ' + e.message.slice(0, 120)); }
  if (Date.now() - lastPruneAt > 86400000) { lastPruneAt = Date.now(); try { const n = await db.prune(TRADES_KEEP_DAYS); if (n) console.log(`[db] ${n} trades com mais de ${TRADES_KEEP_DAYS} dias apagados (daily_stats mantém o resumo)`); } catch (e) {} }
  const last = Date.parse(db.state.lastBackupAt || 0) || 0;
  if (GH_TOKEN && BACKUP_EVERY_H > 0 && Date.now() - last > BACKUP_EVERY_H * 3600000 && process.uptime() > 600) await backupToGist();
}
function safeExit() {
  try { localStore.flush(); } catch (e) {}
  if (!PG) return process.exit(0);
  Promise.race([db.flush(), sleep(5000)]).catch(() => {}).finally(() => process.exit(0));
}
// estatísticas diárias: na BD (daily_stats) ou, sem BD, calculadas a partir do histórico local
app.get('/api/daily-stats', wrap(async (req, res) => {
  const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
  if (PG && db.state.ready) { await db.flush().catch(() => {}); await db.refreshDailyStats().catch(() => {}); return res.json({ ok: true, storage: STORAGE, timezone: 'UTC', days: await db.dailyStats(days) }); }
  const m = new Map(), since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
  for (const t of histAll()) { const day = String(t.at).slice(0, 10); if (day < since) continue; const k = day + '|' + (t.type || 'taker') + '|' + (t.status || ''); const r = m.get(k) || { day, type: t.type || 'taker', status: t.status || '', n: 0, netProfit: 0 }; r.n++; r.netProfit += t.netProfit || 0; m.set(k, r); }
  res.json({ ok: true, storage: STORAGE, timezone: 'UTC', days: [...m.values()].sort((a, b) => b.day.localeCompare(a.day) || a.type.localeCompare(b.type)) });
}));
app.post('/api/backup', wrap(async (req, res) => { const r = await backupToGist(); res.status(r.ok ? 200 : 400).json(r); }));
if (PG) {
  storageInit();
  setInterval(() => dbHousekeeping().catch(() => {}), 15 * 60000).unref();
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { console.log(`[db] ${sig}: a gravar o que falta antes de sair`); safeExit(); });
}

// ---------- 2.1.0: monitorização (paragem do servidor, cotações desatualizadas, ligação perdida, depeg, BD) ----------
const HEARTBEAT_FILE = path.join(DATA_DIR, 'heartbeat.json');
function checkDowntime(prevAt) {
  const t = Date.parse(prevAt || '');
  if (!Number.isFinite(t)) return;
  const gapMin = (Date.parse(BOOT_AT) - t) / 60000;
  if (gapMin > 5) alerts.raise(gapMin > 60 ? 'critico' : 'aviso', 'server_down', `Servidor esteve parado ~${gapMin >= 120 ? (gapMin / 60).toFixed(1) + ' h' : Math.round(gapMin) + ' min'} (último sinal ${new Date(t).toISOString()}, arranque ${BOOT_AT}). Render Free adormece/reinicia: considere keep-alive externo ou plano pago.`, { from: new Date(t).toISOString(), to: BOOT_AT });
}
if (!PG) { checkDowntime(readJSON(HEARTBEAT_FILE, {}).at); setTimeout(seedAll, 3000); }
function heartbeat() { const v = { at: nowIso(), version: VERSION }; try { writeJSON(HEARTBEAT_FILE, v); } catch (e) {} if (PG && db.state.ready) db.setSetting('heartbeat', v); }
setInterval(heartbeat, 60000).unref();
const depegState = {};
async function monitorTick() {
  const now = Date.now();
  // ligação perdida / dados desatualizados por corretora com chaves
  for (const id of EXCHANGES.filter(hasKeys)) {
    const st = breaker.state(id), last = qstats.lastBookAt[id];
    if (st === 'aberto') alerts.raise('aviso', 'conn_' + id, `Ligação à ${id} perdida (${breaker.snapshot(id).lastError || 'erros seguidos'}) — rotas com esta corretora bloqueadas pelo disjuntor`);
    else alerts.resolve('conn_' + id);
    if (last && now - last > STALE_ALERT_SEC * 1000) alerts.raise('aviso', 'stale_' + id, `Cotações da ${id} desatualizadas há ${Math.round((now - last) / 1000)} s`);
    else if (last) alerts.resolve('stale_' + id);
  }
  // BD
  if (PG && db.state.ok === false) alerts.raise('critico', 'db', 'Base de dados indisponível: ' + (db.state.lastError || '')); else alerts.resolve('db');
  // depeg: média dos preços médios de cada par estável contra 1,00
  for (const sym of SYMBOLS) {
    const mids = [];
    for (const id of EXCHANGES) { const c = bookCache.get(id + '|' + sym); if (!c) continue; try { const b = await c.p; if (b.bids[0] && b.asks[0] && !core.isStale(b, 60000)) mids.push((b.bids[0][0] + b.asks[0][0]) / 2); } catch (e) {} }
    if (!mids.length) continue;
    const mid = mids.reduce((a, b) => a + b, 0) / mids.length, dev = Math.abs(mid - 1) * 100;
    depegState[sym] = { mid, deviationPct: dev, exchanges: mids.length, at: nowIso() };
    if (dev > DEPEG_ALERT_PCT) { alerts.raise('critico', 'depeg_' + sym, `Depeg ${sym}: preço médio ${mid.toFixed(5)} (desvio ${dev.toFixed(3)}% > ${DEPEG_ALERT_PCT}%) — Autobot em pausa`); if (!autobot.paused) { autobot.paused = true; autobot.pausedReason = 'depeg ' + sym; saveAutobot(); } }
    else alerts.resolve('depeg_' + sym);
  }
}
setInterval(() => monitorTick().catch(() => {}), 30000).unref();

// ---------- 2.1.0: stablecoins — que pares existem (ccxt loadMarkets) e pontuação (corretoras, profundidade, desvio de 1,00) ----------
let stableCache = { at: 0, data: null };
async function stableReport() {
  if (stableCache.data && Date.now() - stableCache.at < 15 * 60000) return stableCache.data;
  const out = [];
  for (const coin of STABLECOINS) {
    if (coin === 'USDT') continue;
    const sym = coin + '/USDT', exs = {};
    for (const id of EXCHANGES) {                                   // uma de cada vez (memória do Render Free)
      if (breaker.isOpen(id)) continue;
      try {
        const ex = client(id); await ensureMarkets(ex);
        if (!ex.markets[sym]) continue;                               // o par não existe nesta corretora
        const ob = await ex.fetchOrderBook(sym, 20);
        if (ob.bids[0] && ob.asks[0]) exs[id] = { bid: ob.bids[0][0], ask: ob.asks[0][0], depthQuote: Math.min(core.depthNotional(ob.bids), core.depthNotional(ob.asks)) };
      } catch (e) {}
      if (global.gc) global.gc();
    }
    const sc = guard.scoreStable(sym, { exchanges: exs }, { depegPct: DEPEG_ALERT_PCT });
    out.push({ ...sc, enabled: SYMBOLS.includes(sym), eligible: sc.exchanges >= 2, venues: Object.keys(exs) });
  }
  stableCache = { at: Date.now(), data: out };
  return out;
}
app.get('/api/stablecoins', wrap(async (req, res) => {
  const pairs = req.query.refresh === '1' || req.query.scan === '1' ? await stableReport() : (stableCache.data || null);
  res.json({ ok: true, configured: STABLECOINS, enabled: SYMBOLS, rule: 'só pares com ≥2 corretoras; ativar = adicionar à variável SYMBOLS', depegAlertPct: DEPEG_ALERT_PCT, depeg: depegState, pairs, scannedAt: stableCache.at ? new Date(stableCache.at).toISOString() : null, hint: pairs ? null : 'use ?scan=1 para verificar (demora ~1 min)' });
}));

// ---------- 2.1.0: backtest sobre o histórico guardado (só dados passados, sem olhar para o futuro) ----------
app.get('/api/backtest', wrap(async (req, res) => {
  const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 90);
  const since = new Date(Date.now() - days * 86400000).toISOString();
  let rows = histAll();
  if (PG && db.state.ready && db.tradesSince) { try { rows = await db.tradesSince(since, ['fiat_sim', 'taker', null], 20000); } catch (e) {} }
  rows = rows.filter(t => String(t.at) >= since && ['dry_run'].includes(t.status) && (t.type === 'fiat_sim' || !t.type || t.type === 'taker'));
  const o = {}; for (const k of ['minNetPct', 'slippagePct', 'fillRatio', 'feePct', 'rebalancePerTrade', 'cooldownSec', 'capital']) if (req.query[k] != null && Number.isFinite(Number(req.query[k]))) o[k] = Number(req.query[k]);
  if (o.fillRatio != null) o.fillRatio = Math.min(Math.max(o.fillRatio, 0), 1);
  if (o.minNetPct == null) o.minNetPct = minPct();
  const r = guard.backtest(rows, o);
  res.json({ ok: true, days, source: PG ? 'postgres' : 'histórico local', simulated: true, note: 'Sobre registos de simulação: cada decisão usa só o registo do seu instante; aplica taxas, slippage, fill parcial e reequilíbrio; repetições do mesmo livro contam uma vez.', ...r });
}));

// =====================================================================================================================
// ---------- 2.2.0: integração da Fase 2 (Scanner, Risk Shield, Simulador, Capital, Stablecoins, Performance, ----------
// ----------        Inteligência, Auditoria, WebSocket, fila idempotente e migrações aditivas)                  ----------
// Regras: DRY_RUN=true por omissão; LIVE só com DRY_RUN=false + LIVE_ARMED=true + escolha no painel (inalterado);
// sem DEX; sem levantamentos novos; lucro ESTIMADO/SIMULADO nunca apresentado como REALIZADO; variáveis novas opcionais.
// =====================================================================================================================
const V22 = { bootAt: BOOT_AT, migrations: null, migrationsError: null, queueInit: null, pgQueueInit: null, lastReconcile: null, lastCleanup: null, cleanupError: null };
const nb = (v, d) => core.bool(v, d);
const RETENTION = { auditDays: core.num(ENV.AUDIT_KEEP_DAYS, 30), oppDays: core.num(ENV.OPP_KEEP_DAYS, 7), stableDays: core.num(ENV.STABLE_KEEP_DAYS, 30), queueDays: core.num(ENV.QUEUE_KEEP_DAYS, 30) };
const CLEANUP_EVERY_MIN = Math.max(core.num(ENV.CLEANUP_EVERY_MIN, 60), 5);
const RECONCILE_EVERY_MIN = Math.max(core.num(ENV.RECONCILE_EVERY_MIN, 5), 1);

// ---------- logs JSON estruturados e mascarados (eventos novos da 2.2) ----------
const jlog = auditMod.createLogger({ secrets: [ACCESS_TOKEN, MASTER_KEY, DATABASE_URL, GH_TOKEN].filter(Boolean), base: { svc: 'jet7', v: VERSION }, level: ENV.LOG_LEVEL || 'info' });

// ---------- armazenamento 2.2: Postgres (migrações aditivas) ou ficheiro local ----------
const localStore = createLocalStore({ dir: DATA_DIR, limits: { maxOpp: core.num(ENV.LOCAL_MAX_OPP, 3000), maxStable: core.num(ENV.LOCAL_MAX_STABLE, 3000), maxAudit: core.num(ENV.LOCAL_MAX_AUDIT, 5000) } });
let pgExtras = null;                                  // createPgExtras partilhando o pool do storage-pg (sem 2.º pool)
const histStore = () => pgExtras || localStore;
const qLog = { warn: m => jlog.warn('queue', { msg: m }), info: m => jlog.info('queue', { msg: m }) };
const qLocal = queueMod.createSimQueue({ store: localStore, log: qLog });
let qPg = null;
const activeQ = () => qPg || qLocal;
const queueReady = (async () => {
  V22.queueInit = await qLocal.init();
  if (!PG) V22.migrations = { version: 'ficheiro local', file: 'data/jet7-queue.json', at: nowIso() };
  await reconcileQueue(qLocal, 'arranque');
  await loadV22History();
  if (!PG) await v25Init();   // 2.5.0: operações interrompidas + aprovações/atividade (ficheiro local)
})().catch(e => { V22.migrationsError = guard.redact(e.message); jlog.error('v22_init', { error: e.message }); });

async function v22OnPg(settings) {
  // chamado em storageInit depois de db.init()/loadAll(): migrações aditivas + fila na BD + recuperação/reconciliação
  try {
    const extras = createPgExtras({ pool: db.pool, log: { warn: m => jlog.warn('db_extras', { msg: m }) } });
    V22.migrations = { ...(await extras.migrate()), at: nowIso() };
    const q = queueMod.createSimQueue({ store: extras, log: qLog });
    V22.pgQueueInit = await q.init();
    await queueReady;
    pgExtras = extras; qPg = q;
    jlog.info('migrations', { version: V22.migrations.version, statements: V22.migrations.statements, queue: V22.pgQueueInit });
    await reconcileQueue(qPg, 'arranque');
    await loadV22History();
    await v25Init();   // 2.5.0: operações interrompidas + aprovações/atividade (Postgres)
  } catch (e) { V22.migrationsError = guard.redact(e.message).slice(0, 200); jlog.error('migrations', { error: e.message }); }
  try { if (settings && settings.shield) applyShieldSaved(settings.shield); } catch (e) {}
}
// operação pendente no arranque = intenção antiga (cotação já velha): é cancelada, nunca executada
// operação marcada (executing/compensating no reinício): simulada -> falhada sem reexecutar; real -> reconciliada com a corretora (só leitura)
async function reconcileQueue(q, why) {
  const out = { at: nowIso(), why, store: q.store.kind || 'pg', cancelledPending: 0, simResolved: 0, real: [] };
  for (const op of await q.store.listOps({ states: ['pending'], limit: 500 })) { await q.cancel(op.id, 'cancelada no ' + why + ': intenção antiga (cotação desatualizada) — não executada'); out.cancelledPending++; }
  const flagged = await q.store.listOps({ needsReconcile: true, limit: 500 });
  for (const op of flagged) {
    if (op.payload && op.payload.real === true) continue;
    const note = 'simulação interrompida (reinício) — nenhuma ordem real foi enviada; reconciliada sem reexecutar';
    const r = await q.store.transition(op.id, ['executing', 'compensating'], 'failed', { needsReconcile: false, reconcileNote: note, error: note, event: 'reconcile', audit: { reason: 'reconcile_sim', why } });
    if (r) out.simResolved++;
  }
  if (flagged.some(op => op.payload && op.payload.real === true)) {
    try { out.real = await q.reconcileOrders(id => client(id)); } catch (e) { out.real = [{ decision: 'retry_later', error: guard.redact(e.message) }]; }
  }
  V22.lastReconcile = out;
  if (out.cancelledPending || out.simResolved || out.real.length) jlog.warn('reconcile', out);
  return out;
}
setInterval(() => { for (const q of [qLocal, qPg].filter(Boolean)) reconcileQueue(q, 'ciclo').catch(() => {}); }, RECONCILE_EVERY_MIN * 60000).unref();
async function v22Cleanup() {
  try {
    const r = {};
    if (pgExtras) r.postgres = await pgExtras.cleanup(RETENTION);
    r.local = await localStore.cleanup(RETENTION);
    try { r.v25 = await histStore().cleanup25({ opsDays: core.num(ENV.EXEC_OPS_KEEP_DAYS, 30), eventsDays: core.num(ENV.AUTOBOT_EVENTS_KEEP_DAYS, 7) }); } catch (e) {}   // 2.5.0
    V22.lastCleanup = { at: nowIso(), ...r }; V22.cleanupError = null;
  } catch (e) { V22.cleanupError = guard.redact(e.message).slice(0, 160); }
  return V22.lastCleanup;
}
setInterval(() => { v22Cleanup().catch(() => {}); }, CLEANUP_EVERY_MIN * 60000).unref();
process.on('exit', () => { try { localStore.flush(); } catch (e) {} });

// ---------- auditoria (previsto vs executado) persistida em jet7_trade_audit (ou ficheiro local) ----------
const auditLog = new auditMod.AuditLog({ max: core.num(ENV.AUDIT_MEM_MAX, 2000) });
async function loadV22History() {
  try { auditLog.load((await histStore().recentAuditEntries(2000)).reverse()); } catch (e) {}
  try { const snaps = await histStore().recentOpportunities({ symbol: '__snapshot__', limit: SNAP_RING_MAX }); for (const s of snaps.reverse()) if (s && s.snapshot && !snapRing.some(x => x.t === s.snapshot.t)) snapRing.push(s.snapshot); snapRing.sort((a, b) => a.t - b.t); while (snapRing.length > SNAP_RING_MAX) snapRing.shift(); } catch (e) {}
}
// lucro REALIZADO só a partir de ordens reais preenchidas (preço × quantidade preenchida), nunca do previsto
function realizedFromOrders(orders, feeBuy = 0.001, feeSell = 0.001) {
  let buy = 0, sell = 0, qb = 0, qs = 0, fee = 0, any = false;
  for (const o of orders || []) {
    const f = Number(o.filled) || 0, p = Number(o.price) || 0; if (!(f > 0 && p > 0)) continue; any = true;
    if (o.side === 'buy') { buy += f * p; qb += f; fee += Number.isFinite(Number(o.feeCost)) ? Number(o.feeCost) : f * p * feeBuy; }
    else if (o.side === 'sell') { sell += f * p; qs += f; fee += Number.isFinite(Number(o.feeCost)) ? Number(o.feeCost) : f * p * feeSell; }
  }
  if (!any) return null;
  return { pnl: sell - buy - fee, buyAvg: qb ? buy / qb : null, sellAvg: qs ? sell / qs : null, qty: Math.min(qb, qs) || Math.max(qb, qs), fees: fee };
}
function auditHook(t, uid = '') {
  if (!t || t.status === 'held' || t.type === 'rebalance') return;
  const real = !String(t.mode || '').includes('DEMO') && t.mode !== 'PAPER' && t.status !== 'dry_run' && Array.isArray(t.orders) && t.orders.some(o => o && o.id && !o.error);
  const pv = t.preview || {};
  const predictedPnl = t.expectedNetProfit != null ? t.expectedNetProfit : (pv.netProfit != null ? pv.netProfit : t.netProfit);
  const realized = real ? realizedFromOrders(t.orders, t.feeBuy, t.feeSell) : null;
  const e = {
    idempotencyKey: t.opKey || null, at: t.at, mode: real ? 'REAL' : 'SIMULADO', realOrders: real, type: t.type || 'cex', symbol: t.symbol,
    buyExchange: t.buyExchange, sellExchange: t.sellExchange, exchange: t.exchange,
    predicted: { qty: t.amount, fees: pv.feesTotal, slippagePct: t.slippagePct, pnl: predictedPnl },
    executed: real ? (realized ? { qty: realized.qty, buyPrice: realized.buyAvg, sellPrice: realized.sellAvg, fees: realized.fees, pnl: realized.pnl } : null)
      : (['dry_run', 'partial', 'not_filled', 'aborted'].includes(t.status) ? { qty: t.filledBuy != null ? t.filledBuy : t.amount, pnl: t.netProfit } : null),
    orders: (t.orders || []).filter(o => o && (o.id || o.error)).map(o => ({ exchange: o.side === 'buy' ? t.buyExchange : o.side === 'sell' ? t.sellExchange : (t.exchange || null), side: o.side, type: o.fix ? 'limit-fix' : 'limit', qty: o.amount, filled: o.filled, avg: o.price, price: o.price, status: o.status || (o.error ? 'erro' : null), orderId: o.id })),
    status: t.status, note: (uid ? 'cliente ' + uid + ' · ' : '') + (t.source || '')
  };
  if (!e.idempotencyKey) e.id = auditMod.opId({ type: e.type, symbol: e.symbol, buyExchange: e.buyExchange, sellExchange: e.sellExchange, exchange: e.exchange, qty: e.predicted.qty, at: t.at, bucketMs: 1, bookSig: (t.source || '') + '|' + (t.status || '') + '|' + uid });
  const r = auditLog.record(e);
  if (r.created) histStore().addAudit({ opId: t.queueOpId || null, idemKey: r.entry.id, event: 'audit_entry', data: r.entry }).catch(err => jlog.warn('audit_persist', { error: err.message }));
}

// ---------- RISK SHIELD: decide antes de TODA execução (cex, triangular, maker, fiat, transferência) ----------
// O RiskManager e o CircuitBreaker existentes continuam a funcionar e ALIMENTAM o estado do Shield (perda do dia,
// exposição aberta, disjuntores); o Shield junta emergência persistida, perdas seguidas (só ordens reais) e pernas órfãs.
const SHIELD_FILE = path.join(DATA_DIR, 'shield.json');
const SHIELD_MAX_CONSEC_LOSSES = core.num(ENV.SHIELD_MAX_CONSEC_LOSSES, 3);
let shieldOwn = shield.defaultState();
const shieldLog = [];                      // últimas decisões (para /api/risk/status)
function applyShieldSaved(s) {
  if (!s || typeof s !== 'object') return;
  shieldOwn = { ...shield.defaultState(), consecutiveLosses: Number(s.consecutiveLosses) || 0, orphans: Array.isArray(s.orphans) ? s.orphans : [], killSwitch: s.killSwitch && s.killSwitch.active ? s.killSwitch : { active: false, reason: null, at: null } };
  if (shieldOwn.killSwitch.active && !STOPPED) { STOPPED = true; console.log('Risk Shield: paragem de emergência continua ATIVA (estado guardado)'); }
}
(() => { applyShieldSaved(readJSON(SHIELD_FILE, null)); })();
function saveShield() {
  const v = { killSwitch: shieldOwn.killSwitch, consecutiveLosses: shieldOwn.consecutiveLosses, orphans: shieldOwn.orphans, at: nowIso() };
  try { writeJSON(SHIELD_FILE, v); } catch (e) {}
  if (PG) db.setSetting('shield', v);
}
function shieldSyncStopped(v, reason) {
  shieldOwn = v ? (shieldOwn.killSwitch.active ? shieldOwn : shield.engageKillSwitch(shieldOwn, reason || 'paragem de emergência')) : shield.releaseKillSwitch(shieldOwn);
  saveShield();
}
function shieldState() {
  const rs = riskMgr.state(), now = Date.now();
  const s = { ...shield.defaultState(now), consecutiveLosses: shieldOwn.consecutiveLosses, orphans: shieldOwn.orphans, day: rs.day, dailyPnl: rs.pnlToday };
  for (const ex of EXCHANGES) { const v = riskMgr.exposure(ex); if (v > 0) s.exposure[ex] = v; if (breaker.isOpen(ex)) s.breakers[ex] = { fails: breaker.snapshot(ex).consecutiveErrors, openedAt: now }; }
  s.killSwitch = STOPPED ? (shieldOwn.killSwitch.active ? shieldOwn.killSwitch : { active: true, reason: 'botão de emergência', at: null }) : { active: false, reason: null, at: null };
  return s;
}
function shieldCfg(owner = true, maxOrder = null) {
  const F = filters();
  return { dailyLossLimit: owner ? riskMgr.cfg.dailyLossLimit : 0, maxCapitalPerOp: owner ? Math.min(MAX_ORDER_QUOTE, F.maxPerTrade) : (maxOrder || MAX_ORDER_QUOTE),
    maxExposurePerExchange: owner ? riskMgr.cfg.maxExposurePerExchange : 0, maxSlippagePct: F.maxSlippagePct, maxQuoteAgeMs: F.maxQuoteAgeMs,
    maxConsecutiveLosses: owner ? SHIELD_MAX_CONSEC_LOSSES : 0, breakerThreshold: breaker.threshold, breakerCooldownMs: breaker.cooldownMs };
}
const PRE_CODES = new Set(['kill_switch', 'orphan_leg', 'daily_loss', 'loss_streak', 'circuit_breaker', 'route_type', 'exchange']);
const QUOTE_CODES = new Set(['stale_quote', 'slippage', 'slippage_unknown']);
// pre = antes da cotação (só emergência, perdas, disjuntores, órfãs); sem pre = verificação final com a cotação acabada de calcular
function shieldGate(op, { owner = true, pre = false, maxOrder = null } = {}) {
  const st = owner ? shieldState() : { ...shield.defaultState(), killSwitch: shieldState().killSwitch, breakers: shieldState().breakers };
  const r = shield.check(pre ? { ...op, slippagePct: 0, quoteAgeMs: 0, notional: op.notional > 0 ? op.notional : 1 } : op, st, shieldCfg(owner, maxOrder));
  if (pre) { const keep = r.codes.map((c, i) => [c, r.reasons[i]]).filter(([c]) => PRE_CODES.has(c)); r.codes = keep.map(x => x[0]); r.reasons = keep.map(x => x[1]); r.allowed = r.codes.length === 0; }
  shieldLog.unshift({ at: r.checkedAt, stage: pre ? 'pre' : 'final', type: op.type, route: op.route || [op.buyExchange, op.sellExchange, op.exchange].filter(Boolean).join('→') + ' ' + (op.symbol || ''), allowed: r.allowed, codes: r.codes, reasons: r.reasons, owner });
  if (shieldLog.length > 100) shieldLog.length = 100;
  if (!r.allowed) jlog.warn('shield_block', { stage: pre ? 'pre' : 'final', type: op.type, codes: r.codes });
  return r;
}
function shieldBody(r, extra = {}) {
  const c = r.codes[0];
  const quoteOnly = r.codes.every(x => QUOTE_CODES.has(x));
  const code = c === 'kill_switch' ? 423 : ['daily_loss', 'loss_streak', 'exposure', 'capital_per_op'].includes(c) ? 429 : c === 'circuit_breaker' ? 503 : quoteOnly ? 200 : 409;
  return { code, body: { ok: quoteOnly, status: quoteOnly ? 'held' : 'blocked', reason: c, codes: r.codes, reasons: r.reasons, netProfit: 0, shield: true,
    message: (c === 'kill_switch' ? 'Bot parado pelo botão de emergência (Risk Shield)' : 'Risk Shield bloqueou: ' + r.reasons.join('; ')) + (quoteOnly ? ' — nada executado' : ''), ...extra } };
}
function shieldRecordReal(pnl, legsOp) {
  if (Number.isFinite(pnl)) shieldOwn = shield.record(shieldOwn, { pnl });
  if (legsOp) { const r = shield.registerLegs(shieldOwn, legsOp); shieldOwn = r.state; if (r.orphan) alerts.raise('critico', 'orphan_leg', 'Perna órfã registada pelo Risk Shield — compensar antes de continuar (' + legsOp.id + ')'); }
  saveShield();
}

// ---------- fila idempotente (memória + BD/ficheiro) à volta de executeRoute ----------
async function qEnqueue(args) {
  await queueReady;
  if (qPg) { const prev = await localStore.getOpByKey(args.idemKey); if (prev) return { ok: false, duplicate: true, layer: 'file', op: prev }; }
  return { ...(await activeQ().enqueue(args)), q: activeQ() };
}

// ---------- WebSocket (WS_ENABLED=false por omissão → REST exatamente como na 2.1) ----------
const wsDown = new Map();   // corretoras com o WS em baixo (para informar o disjuntor uma vez por queda)
const ws = wsMod.createWsManager({ ccxt, restFetch: (ex, sym) => bookOf(ex, sym), sharedMarkets: id => ensureMarkets(client(id)),
  log: { warn: m => jlog.warn('ws', { msg: m }) },
  // o WS informa o disjuntor na queda (1 vez por corretora até voltar) e logo a seguir faz uma leitura REST de prova:
  // se o REST responde, o disjuntor fecha outra vez (sucesso) e as rotas continuam por REST; se o REST também falha, o disjuntor abre.
  onError: (ex, e, sym) => { if (wsDown.has(ex)) return; wsDown.set(ex, Date.now()); breaker.failure(ex, new Error('WebSocket: ' + String(e && e.message || e).slice(0, 120))); if (sym) bookOf(ex, sym, true).catch(() => {}); },
  onLive: ex => { wsDown.delete(ex); } });
// livro para cotações: WS fresco quando ligado, senão o bookOf da 2.1 (cache 3 s + disjuntor)
async function bookFor(id, symbol) {
  if (ws.config.enabled && ws.status().enabled) {
    try { const b = await ws.getBook(id, symbol); if (b && b.source === 'ws') return { bids: b.bids, asks: b.asks, timestamp: b.ts, fetchedAt: Date.now(), source: 'ws' }; } catch (e) {}
  }
  return bookOf(id, symbol);
}

// ---------- SCANNER contínuo: CEX–CEX (Binance/OKX/Bybit) + triangular, top oportunidades e instantâneos ----------
const SCANNER_ENABLED = nb(ENV.SCANNER_ENABLED, true);
const SCANNER_INTERVAL_SEC = Math.min(Math.max(core.num(ENV.SCANNER_INTERVAL_SEC, 60), 15), 3600);
const SCANNER_EXCHANGES = (ENV.SCANNER_EXCHANGES || 'binance,okx,bybit').split(',').map(s => s.trim().toLowerCase()).filter(x => x && EXCHANGES.includes(x));
const SCANNER_TOP = Math.min(Math.max(core.num(ENV.SCANNER_TOP, 10), 1), 50);
const SNAP_EVERY = Math.max(core.num(ENV.SCANNER_SNAPSHOT_EVERY, 5), 1);    // instantâneo persistido a cada N ciclos
const SNAP_RING_MAX = Math.min(Math.max(core.num(ENV.SCANNER_SNAPSHOTS_MAX, 120), 10), 1000);
const snapRing = [];
const scannerState = { at: null, ms: null, runs: 0, errors: [], last: null, busy: false, persisted: 0, snapshots: 0 };
const scanSymbols = () => [...new Set([...SYMBOLS.filter(s => s.endsWith('/USDT') || s.endsWith('/USDC')), 'USDC/USDT', ...SCAN_TRI_ASSETS.flatMap(x => [x + '/USDT', x + '/USDC'])])];
const compactBook = b => ({ bids: b.bids.slice(0, 5).map(l => [l[0], l[1]]), asks: b.asks.slice(0, 5).map(l => [l[0], l[1]]) });
async function scannerTick(force = false) {
  if (scannerState.busy || (!force && (!SCANNER_ENABLED || memHigh()))) return scannerState.last;
  scannerState.busy = true; const t0 = Date.now(), errors = [];
  try {
    const exs = SCANNER_EXCHANGES.filter(ex => !breaker.isOpen(ex)), books = {};
    for (const ex of exs) {                                        // uma corretora de cada vez (memória)
      let mk; try { mk = await ensureMarkets(client(ex)); } catch (e) { errors.push({ exchange: ex, error: guard.redact(e.message).slice(0, 120) }); continue; }
      const syms = scanSymbols().filter(s => mk[s]);
      const res = await Promise.all(syms.map(s => bookFor(ex, s).then(b => [s, b], e => { errors.push({ exchange: ex, symbol: s, error: guard.redact(e.message).slice(0, 100) }); return null; })));
      books[ex] = {}; for (const r of res) if (r && r[1] && r[1].bids && r[1].asks) books[ex][r[0]] = r[1];
    }
    const F = filters();
    const snap = scanner.scanSnapshot({ books, exchanges: exs, symbols: SYMBOLS, triExchanges: exs, triAssets: SCAN_TRI_ASSETS, amountQuote: autobot.amount || DEFAULT_AMOUNT,
      fee: (ex, s) => { try { return takerFee(client(ex), s); } catch (e) { return 0.001; } }, filters: F,
      errorRate: ex => { const b = breaker.snapshot(ex); const n = (b.errorCount || 0) + (b.okCount || 0); return n ? b.errorCount / n : 0; },
      feeFromAccount: ex => !!accountFees[ex] && !accountFees[ex].error, view: {} });
    const now = Date.now();
    scannerState.last = { ...snap, ranked: snap.ranked.slice(0, 50), exchanges: exs, filters: F };
    scannerState.at = snap.at; scannerState.ms = now - t0; scannerState.runs++; scannerState.errors = errors.slice(0, 20);
    const top = snap.ranked.slice(0, SCANNER_TOP).map(o => ({ at: snap.at, source: 'scanner', kind: o.kind, symbol: o.symbol, buyExchange: o.buyExchange || o.exchange, sellExchange: o.sellExchange || o.exchange,
      grossPct: o.grossPct, netPct: o.netPct, netProfit: o.netProfit, amount: o.amountQuote || o.amount, executable: !!o.executable, riskScore: o.risk ? o.risk.score : null, confidence: o.confidence, label: 'ESTIMADO' }));
    const s = { t: now, books: {} }; for (const ex of Object.keys(books)) { s.books[ex] = {}; for (const [sym, b] of Object.entries(books[ex])) s.books[ex][sym] = compactBook(b); }
    snapRing.push(s); while (snapRing.length > SNAP_RING_MAX) snapRing.shift();
    const persist = [...top];
    if (scannerState.runs % SNAP_EVERY === 1 || SNAP_EVERY === 1) { persist.push({ at: snap.at, symbol: '__snapshot__', source: 'book_snapshot', snapshot: s }); scannerState.snapshots++; }
    try { scannerState.persisted += await histStore().addOpportunities(persist); } catch (e) { errors.push({ error: 'gravar: ' + guard.redact(e.message).slice(0, 100) }); }
    jlog.debug('scanner', { ms: scannerState.ms, total: snap.total, executable: snap.executable });
    return scannerState.last;
  } catch (e) { scannerState.errors = [{ error: guard.redact(e.message).slice(0, 160) }]; jlog.warn('scanner_error', { error: e.message }); return scannerState.last; }
  finally { scannerState.busy = false; if (global.gc) global.gc(); }
}
if (SCANNER_ENABLED) { setTimeout(() => scannerTick().catch(() => {}), core.num(ENV.SCANNER_FIRST_SEC, 20) * 1000).unref(); setInterval(() => scannerTick().catch(() => {}), SCANNER_INTERVAL_SEC * 1000).unref(); }

// ---------- STABLECOINS: fotografias periódicas (USDT, USDC, FDUSD, DAI, PYUSD, USDe) ----------
const STABLE_SNAPSHOT_MIN = Math.max(core.num(ENV.STABLE_SNAPSHOT_MIN, 15), 1);
const stableState = { at: null, ms: null, list: null, error: null, busy: false, runs: 0 };
async function stableTick(force = false) {
  if (stableState.busy || (!force && memHigh())) return stableState.list;
  stableState.busy = true; const t0 = Date.now();
  try {
    const data = {};
    for (const coin of stableMod.STABLES) {
      const C = coin.toUpperCase(), exs = {};
      for (const id of EXCHANGES) {
        if (breaker.isOpen(id)) continue;
        try {
          const mk = await ensureMarkets(client(id));
          if (C === 'USDT') { if (!mk['USDC/USDT']) continue; const b = await bookOf(id, 'USDC/USDT'); if (b.bids[0] && b.asks[0]) exs[id] = { bid: 1 / b.asks[0][0], ask: 1 / b.bids[0][0], depthQuote: Math.min(core.depthNotional(b.bids), core.depthNotional(b.asks)) }; continue; }
          const sym = C + '/USDT'; if (!mk[sym]) continue;
          const b = await bookOf(id, sym);
          if (b.bids[0] && b.asks[0]) exs[id] = { bid: b.bids[0][0], ask: b.asks[0][0], depthQuote: Math.min(core.depthNotional(b.bids), core.depthNotional(b.asks)) };
        } catch (e) {}
      }
      let history = []; try { history = (await histStore().recentStableSnapshots({ symbol: coin, limit: 96 })).map(x => x.mid).filter(x => x > 0).reverse(); } catch (e) {}
      data[coin] = { exchanges: exs, history };
    }
    const list = stableMod.analyzeAll(data, { depegPct: DEPEG_ALERT_PCT });
    const at = nowIso();
    const rows = list.filter(s => s.mid != null).map(s => ({ at, symbol: s.coin, exchanges: s.exchanges, mid: s.mid, deviationPct: s.deviationPct, depthQuote: s.depthQuote, score: s.riskScore, depeg: !!s.depeg, riskLevel: s.riskLevel, qualityScore: s.qualityScore, spreadPct: s.spreadPct }));
    try { await histStore().addStableSnapshots(rows); } catch (e) { stableState.error = 'gravar: ' + guard.redact(e.message).slice(0, 120); }
    Object.assign(stableState, { at, ms: Date.now() - t0, list, runs: stableState.runs + 1 });
    if (!stableState.error || !String(stableState.error).startsWith('gravar')) stableState.error = null;
    return list;
  } catch (e) { stableState.error = guard.redact(e.message).slice(0, 160); return stableState.list; }
  finally { stableState.busy = false; if (global.gc) global.gc(); }
}
setTimeout(() => stableTick().catch(() => {}), core.num(ENV.STABLE_FIRST_SEC, 90) * 1000).unref();
setInterval(() => stableTick().catch(() => {}), STABLE_SNAPSHOT_MIN * 60000).unref();

// ---------- capital (só leitura): saldos reais das corretoras com chaves + capital virtual LIVE-DEMO, nunca somados ----------
let capCache = { at: 0, real: {}, errors: {} }, capInflight = null;
async function readRealBalances(force = false) {
  if (!force && Date.now() - capCache.at < 60000) return capCache;
  if (capInflight) return capInflight;
  const run = async () => {
    await sleep(0);
    const real = {}, errors = {};
    for (const id of EXCHANGES.filter(hasKeys)) {                 // uma de cada vez (memória)
      try { const b = await client(id).fetchBalance(); const r = {}; for (const c of Object.keys(b.total || {})) { const f = Number(b.free?.[c]) || 0, u = Number(b.used?.[c]) || 0; if (f || u) r[c] = { free: f, used: u }; } real[id] = r; }
      catch (e) { errors[id] = guard.redact(e.message).slice(0, 120); }
    }
    capCache = { at: Date.now(), real, errors };
    return capCache;
  };
  capInflight = run().finally(() => { capInflight = null; });
  return capInflight;
}
function capitalBook(cc) {
  const sum = capitalMod.summarize({ real: cc.real, virtual: ledger.bal });
  return { ...sum, keysOn: EXCHANGES.filter(hasKeys), errors: cc.errors, readAt: cc.at ? new Date(cc.at).toISOString() : null };
}

// ---------- rotas GET 2.2 (todas atrás do token, como as outras /api) ----------
app.get('/api/scanner', wrap(async (req, res) => {
  const last = req.query.refresh === '1' ? await scannerTick(true) : scannerState.last;
  const f = {}; if (req.query.minNetPct != null) f.minNetPct = Number(req.query.minNetPct); if (req.query.maxRisk != null) f.maxRiskScore = Number(req.query.maxRisk);
  if (req.query.executable === '1') f.executableOnly = true; if (req.query.kind) f.kinds = String(req.query.kind).split(',');
  const list = last ? scanner.filterOpportunities(last.ranked, f) : [];
  res.json({ ok: true, label: 'ESTIMADO', note: 'Lucro ESTIMADO (VWAP no instante da leitura, com taxas e slippage) — não é lucro realizado', enabled: SCANNER_ENABLED, intervalSec: SCANNER_INTERVAL_SEC,
    exchanges: SCANNER_EXCHANGES, triAssets: SCAN_TRI_ASSETS, status: { at: scannerState.at, ms: scannerState.ms, runs: scannerState.runs, persisted: scannerState.persisted, snapshots: snapRing.length, errors: scannerState.errors },
    counts: last ? { total: last.total, cex: last.cex, triangular: last.triangular, executable: last.executable } : null, opportunities: list.slice(0, Math.min(Number(req.query.limit) || 30, 50)) });
}));
app.get('/api/scanner/history', wrap(async (req, res) => {
  const rows = (await histStore().recentOpportunities({ limit: Math.min(Number(req.query.limit) || 100, 1000), sinceMs: req.query.hours ? Date.now() - Number(req.query.hours) * 3600000 : null })).filter(x => x.source === 'scanner');
  res.json({ ok: true, label: 'ESTIMADO', storage: pgExtras ? 'postgres' : 'ficheiro local', opportunities: rows });
}));
function riskStatus() {
  const st = shieldState(), cfg = shieldCfg(true);
  const breakers = EXCHANGES.map(id => ({ id, ...breaker.snapshot(id), shieldOpen: !!st.breakers[id] }));
  const blocked = st.killSwitch.active || st.orphans.length > 0 || (cfg.dailyLossLimit > 0 && st.dailyPnl <= -cfg.dailyLossLimit) || (cfg.maxConsecutiveLosses > 0 && st.consecutiveLosses >= cfg.maxConsecutiveLosses);
  const usedPct = cfg.dailyLossLimit > 0 ? Math.max(0, -st.dailyPnl) / cfg.dailyLossLimit * 100 : 0;
  const level = blocked ? 'bloqueado' : (usedPct >= 50 || breakers.some(b => b.circuit !== 'fechado')) ? 'alto' : (usedPct >= 20 || st.consecutiveLosses > 0) ? 'médio' : 'baixo';
  return { ok: true, decides: 'jet7-shield', level, killSwitch: st.killSwitch, stopped: STOPPED, state: st, config: cfg, lossLimitUsedPct: Math.round(usedPct * 10) / 10,
    legacy: { riskManager: riskMgr.state(), note: 'RiskManager e CircuitBreaker da 2.1 continuam ativos e alimentam o Shield' }, breakers, recentDecisions: shieldLog.slice(0, 30) };
}
app.get('/api/risk/status', wrap(async (req, res) => res.json(riskStatus())));
// botão de emergência do Risk Shield: engage | release | reset_streak | resolve_orphans (persistido em settings 'shield')
app.post('/api/risk/emergency', wrap(async (req, res) => {
  const a = String(req.body?.action || 'engage').toLowerCase(), reason = String(req.body?.reason || 'botão de emergência (painel)').slice(0, 120);
  if (!['engage', 'release', 'reset_streak', 'resolve_orphans'].includes(a)) return res.status(400).json({ ok: false, error: 'Ação inválida (engage, release, reset_streak, resolve_orphans)' });
  if (a === 'engage') { setStopped(true, reason); alerts.raise('critico', 'emergency', 'Paragem de emergência (Risk Shield) — nenhuma operação até libertar: ' + reason); }
  if (a === 'release') { setStopped(false); alerts.resolve('emergency'); }
  if (a === 'reset_streak') { shieldOwn = shield.resetLossStreak(shieldOwn); saveShield(); }
  if (a === 'resolve_orphans') { shieldOwn = { ...shieldOwn, orphans: [] }; saveShield(); alerts.resolve('orphan_leg'); }
  jlog.warn('emergency', { action: a, reason });
  res.json(riskStatus());
}));
// simulador (SIMULADO): profundidade, slippage, latência, deriva e parciais com os livros atuais. GET ou POST (é só simulação).
async function simHandler(req, res) {
  const p = { ...(req.query || {}), ...(req.body || {}) };
  const buy = String(p.buy || p.buyExchange || ''), sell = String(p.sell || p.sellExchange || ''), symbol = String(p.symbol || 'USDC/USDT');
  const qty = Math.min(Math.max(Number(p.qty || p.amount) || DEFAULT_AMOUNT, 0.000001), 1e6);
  const allowed = new Set([...SYMBOLS, ...FIAT_SYMBOLS, ...scanSymbols()]);
  if (!EX_OK(buy) || !EX_OK(sell) || buy === sell) return res.status(400).json({ ok: false, error: 'Corretoras inválidas' });
  if (!allowed.has(symbol)) return res.status(400).json({ ok: false, error: 'Par não permitido' });
  const bx = client(buy), sx = client(sell);
  await Promise.all([ensureMarkets(bx), ensureMarkets(sx)]);
  const [bb, sb] = await Promise.all([bookFor(buy, symbol), bookFor(sell, symbol)]);
  const lat = id => { const v = breaker.snapshot(id).latencyMs; return Number.isFinite(Number(p.latencyMs)) ? Number(p.latencyMs) : (v || 300); };
  const r = simMod.simulateCex({ buyBook: bb, sellBook: sb, qty, feeBuy: takerFee(bx, symbol), feeSell: takerFee(sx, symbol), latencyBuyMs: lat(buy), latencySellMs: lat(sell), driftBpsPerSec: Number(p.driftBpsPerSec) || 0 });
  const limit = p.side && Number(p.price) > 0 ? simMod.simulateLimit(p.side === 'sell' ? sb : bb, p.side === 'sell' ? 'sell' : 'buy', qty, Number(p.price), { tradeVolumePerSec: Number(p.tradeVolumePerSec) || 0, horizonMs: Number(p.horizonMs) || 60000 }) : null;
  res.json({ ok: true, label: 'SIMULADO', note: 'Simulação sobre os livros atuais — nenhuma ordem enviada', symbol, buyExchange: buy, sellExchange: sell, qty, quoteAgeMs: bookAgeMs(bb, sb), ...r, limit });
}
app.get('/api/sim', wrap(simHandler));
app.post('/api/sim', wrap(simHandler));
app.get('/api/capital', wrap(async (req, res) => {
  const cc = await readRealBalances(req.query.refresh === '1');
  const book = capitalBook(cc);
  const has = book.keysOn.length > 0 && Object.keys(cc.real).length > 0;
  const out = { ok: true, real: book.real, virtual: book.virtual, note: book.note, realLabel: has ? 'REAL' : 'INDISPONÍVEL', virtualLabel: 'SIMULADO', readAt: book.readAt, errors: book.errors,
    distribution: { real: capitalMod.distribution(book.real), virtual: capitalMod.distribution(book.virtual) }, underutilized: has ? capitalMod.underutilized(book.real) : [], rebalance: null };
  if (req.query.plan === '1' && has) {
    const fees = {};
    for (const id of book.keysOn) { try { const cur = await _networksOf(id); fees[id] = { USDT: Object.entries(cur.USDT?.networks || {}).map(([k, v]) => ({ network: normNet(k), fee: typeof v.fee === 'number' ? v.fee : null, withdraw: v.withdraw !== false && v.active !== false, deposit: v.deposit !== false && v.active !== false, min: v.limits?.withdraw?.min ?? null })) }; } catch (e) {} }
    out.rebalance = capitalMod.rebalancePlan({ balances: cc.real, coin: 'USDT', withdrawFees: fees, mode: 'REAL' });
  }
  res.json(out);
}));
app.get('/api/stables', wrap(async (req, res) => {
  const list = req.query.refresh === '1' ? await stableTick(true) : stableState.list;
  let history = []; if (req.query.coin) { try { history = await histStore().recentStableSnapshots({ symbol: String(req.query.coin), limit: Math.min(Number(req.query.limit) || 96, 1000) }); } catch (e) {} }
  res.json({ ok: true, label: 'REAL', note: 'Cotações reais das corretoras; pontuação de risco é análise (não executa nada)', at: stableState.at, everyMin: STABLE_SNAPSHOT_MIN, error: stableState.error, stables: list, history });
}));
let perfCache = { at: 0, data: null };
app.get('/api/perf', wrap(async (req, res) => {
  if (perfCache.data && Date.now() - perfCache.at < 30000 && req.query.refresh !== '1') return res.json(perfCache.data);
  const fee = (ex, s) => { try { return takerFee(client(ex), s); } catch (e) { return 0.001; } };
  const qty = Number(req.query.qty) || autobot.amount || DEFAULT_AMOUNT, capital = Number(req.query.capital) || DEMO_CAPITAL_USDT * Math.max(EXCHANGES.filter(hasKeys).length, 2);
  const strategies = {
    ['mínimo ' + minPct() + '%']: perfMod.thresholdStrategy({ minNetPct: minPct(), qty, symbols: SYMBOLS, fee }),
    'qualquer lucro > 0': perfMod.thresholdStrategy({ minNetPct: 0, qty, symbols: SYMBOLS, fee })
  };
  const snaps = snapRing.slice(-SNAP_RING_MAX);
  const cmp = snaps.length >= 2 ? perfMod.compareStrategies(snaps, strategies, { latencyMs: Number(req.query.latencyMs) || 500, fee, capital, cooldownMs: 60000 }) : [];
  const since = new Date(Date.now() - 7 * 86400000).toISOString();
  const simTrades = histAll().filter(t => t.at >= since && t.status === 'dry_run' && Number.isFinite(Number(t.netProfit))).map(t => ({ pnl: Number(t.netProfit), fees: 0, slippageCost: 0, costs: 0, exchanges: [t.buyExchange, t.sellExchange, t.exchange].filter(Boolean), coin: String(t.symbol || '').split('/')[0], executedAt: Date.parse(t.at) })).reverse();
  const data = { ok: true, label: 'SIMULADO', note: 'Backtest e métricas SIMULADOS (sem look-ahead; execução no instantâneo seguinte + latência). Não é lucro realizado.',
    snapshots: snaps.length, from: snaps[0] ? new Date(snaps[0].t).toISOString() : null, to: snaps.length ? new Date(snaps[snaps.length - 1].t).toISOString() : null,
    backtest: cmp.map(({ curve, ...c }) => c), history7d: perfMod.metrics(simTrades, { capital }) };
  if (data.history7d) delete data.history7d.curve;
  perfCache = { at: Date.now(), data };
  res.json(data);
}));
app.get('/api/intel', wrap(async (req, res) => {
  const opps = (scannerState.last && scannerState.last.ranked) || [];
  let recs = []; try { recs = (await histStore().recentOpportunities({ limit: 500, sinceMs: Date.now() - 7 * 86400000 })).filter(x => x.source === 'scanner').map(x => ({ at: x.at, netPct: x.netPct, buyExchange: x.buyExchange, sellExchange: x.sellExchange })); } catch (e) {}
  const history = recs.map(r => r.netPct).filter(Number.isFinite);
  const rep = intelMod.report({ opportunities: opps.slice(0, 30), history, records: recs, stables: stableState.list || [], perf: perfCache.data && perfCache.data.history7d, tzOffsetMin: Number(req.query.tz) || 60 });
  res.json({ ok: true, label: 'ANÁLISE', advisory: true, authorizes: false, note: 'Consultivo: estatística sobre dados reais e simulados — não executa nem autoriza operações', ...rep,
    classified: opps.slice(0, 20).map(o => intelMod.classify(o, { history })) });
}));
app.get('/api/audit', wrap(async (req, res) => {
  const f = {}; if (req.query.mode) f.mode = String(req.query.mode).toUpperCase(); if (req.query.from) f.from = String(req.query.from); if (req.query.to) f.to = String(req.query.to);
  const list = auditLog.list(f).sort((a, b) => String(b.at).localeCompare(String(a.at)));
  if (req.query.format === 'csv') { res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', 'attachment; filename="jet7-auditoria.csv"'); return res.send(auditMod.toCSV(list)); }
  const sum = m => list.filter(e => e.mode === m);
  res.json({ ok: true, note: 'Lucro previsto = ESTIMADO; executado em simulação = SIMULADO; só ordens reais preenchidas contam como REALIZADO',
    totals: { real: { n: sum('REAL').length, pnlRealized: r4(sum('REAL').reduce((s, e) => s + (e.pnlRealized || 0), 0)), label: 'REALIZADO' },
      simulated: { n: sum('SIMULADO').length, pnlSimulated: r4(sum('SIMULADO').reduce((s, e) => s + (e.pnlRealized || 0), 0)), label: 'SIMULADO' },
      estimated: { pnlEstimated: r4(list.reduce((s, e) => s + (e.pnlEstimated || 0), 0)), label: 'ESTIMADO' } },
    entries: list.slice(0, Math.min(Number(req.query.limit) || 100, 1000)) });
}));
app.get('/api/queue', wrap(async (req, res) => {
  await queueReady;
  const q = activeQ(), recent = await q.store.listOps({ limit: 5000 });
  res.json({ ok: true, store: q.store.kind || 'pg', status: q.status(), local: qPg ? qLocal.status() : undefined, migrations: V22.migrations, migrationsError: V22.migrationsError, lastReconcile: V22.lastReconcile, lastCleanup: V22.lastCleanup,
    flagged: recent.filter(o => o.needsReconcile).slice(-20), recent: recent.slice(-Math.min(Number(req.query.limit) || 20, 200)).reverse().map(o => ({ id: o.id, idemKey: o.idemKey, state: o.state, kind: o.kind, attempts: o.attempts, needsReconcile: o.needsReconcile, reconcileNote: o.reconcileNote, error: o.error, createdAt: o.createdAt, finishedAt: o.finishedAt, result: o.result && { status: o.result.status, netProfit: o.result.netProfit } })) });
}));
// EXECUTIVE DASHBOARD: cada valor com etiqueta REAL / SIMULADO / INDISPONÍVEL (o lucro ESTIMADO nunca aparece como realizado)
const V = (value, label, note) => ({ value: value == null || (typeof value === 'number' && !Number.isFinite(value)) ? null : value, label: value == null ? 'INDISPONÍVEL' : label, note: note || null });
app.get('/api/executive', wrap(async (req, res) => {
  const mi = modeInfo(), today = new Date().toISOString().slice(0, 10), st = stats24h();
  if (EXCHANGES.some(hasKeys) && Date.now() - capCache.at > 5 * 60000) readRealBalances().catch(() => {});      // atualiza em segundo plano
  const book = capitalBook(capCache), hasReal = Object.keys(capCache.real || {}).length > 0;
  const vt = book.virtual || {}, rt = book.real || {};
  const capital = hasReal ? { total: V(r4(rt.totalUsd), 'REAL', 'saldos reais lidos das corretoras (' + (book.readAt || '—') + ')'), available: V(r4(rt.freeUsd), 'REAL', 'livre para operar') }
    : vt.totalUsd > 0 ? { total: V(r4(vt.totalUsd), 'SIMULADO', 'capital virtual LIVE-DEMO (sem chaves ou saldos reais ainda por ler)'), available: V(r4(vt.freeUsd), 'SIMULADO', 'capital virtual') }
      : { total: V(null), available: V(null) };
  const all = auditLog.list(), tdy = all.filter(e => String(e.at).startsWith(today));
  const realT = tdy.filter(e => e.mode === 'REAL'), simT = tdy.filter(e => e.mode === 'SIMULADO');
  const realized = r4(realT.reduce((s, e) => s + (e.pnlRealized || 0), 0)), simulated = r4(simT.reduce((s, e) => s + (e.pnlRealized || 0), 0)), estimated = r4(tdy.reduce((s, e) => s + (e.pnlEstimated || 0), 0));
  const capBase = hasReal ? rt.totalUsd : vt.totalUsd;
  const dailyRet = mi.realOrders ? (hasReal && rt.totalUsd > 0 ? V(r4(realized / rt.totalUsd * 100), 'REAL', '% do capital real, só lucro realizado') : V(null))
    : (capBase > 0 ? V(r4(simulated / capBase * 100), 'SIMULADO', '% sobre capital ' + (hasReal ? 'real' : 'virtual') + ' com P&L simulado de hoje') : V(null));
  const sc = scannerState.last, rs = riskStatus(), exs = exchangeStatus(), mem = memNow();
  const okEx = exs.filter(e => e.status === 'ok').length;
  res.json({ ok: true, version: VERSION, at: nowIso(), mode: { current: mi.mode, realOrders: mi.realOrders, label: mi.realOrders ? 'REAL' : 'SIMULADO', liveBlocked: !mi.realOrders },
    capital,
    profit: { realized: V(realized, 'REAL', mi.realOrders || realT.length ? 'ordens reais preenchidas hoje' : 'nenhuma ordem real hoje (DRY_RUN/LIVE-DEMO)'),
      estimated: { ...V(estimated, 'SIMULADO', 'ESTIMADO: lucro previsto antes de executar (hoje) — não é realizado'), kind: 'ESTIMADO' },
      simulated: V(simulated, 'SIMULADO', 'P&L das execuções simuladas de hoje (LIVE-DEMO / PAPEL)'), last24hSimulated: { ...V(st.totalProfit, 'SIMULADO', 'últimas 24 h: rotas simultâneas (stablecoins CEX + USDT/fiat), sem a simulação com transferência'), breakdown: { cex: st.cexProfit, fiat: st.fiat.profit, fiatSims: st.fiat.sims } },
      last24hFiatTransferSimulated: { ...V(st.fiatTransfer.profit, 'SIMULADO', 'últimas 24 h: USDT/fiat COM transferência (outro método, só simulação; não entra no total)'), sims: st.fiatTransfer.sims, method: 'fiat_transfer_sim' } },
    dailyReturnPct: dailyRet,
    opportunities: sc ? { total: V(sc.total, 'SIMULADO', 'ESTIMADO pelo Scanner'), executable: V(sc.executable, 'SIMULADO', 'passam todas as validações (ESTIMADO)'), at: sc.at, kind: 'ESTIMADO' } : { total: V(null), executable: V(null) },
    completed: { real: V(realT.filter(e => ['executed', 'executada'].includes(e.status)).length, 'REAL', 'hoje'), simulated: V(simT.filter(e => e.status === 'dry_run').length, 'SIMULADO', 'hoje') },
    risk: { level: V(rs.level, 'REAL', rs.killSwitch.active ? 'paragem de emergência ativa' : null), lossLimitUsedPct: V(rs.lossLimitUsedPct, mi.realOrders ? 'REAL' : 'SIMULADO'), killSwitch: rs.killSwitch.active, orphans: rs.state.orphans.length },
    exchanges: { ok: V(okEx, 'REAL'), total: exs.length, list: exs.map(e => ({ id: e.id, status: e.status, circuit: e.circuit, keys: e.keys, latencyMs: e.latencyMs, label: e.status === 'ok' ? 'REAL' : 'INDISPONÍVEL' })) },
    autobot: { enabled: autobot.enabled, paused: !!autobot.paused, stopped: STOPPED, label: mi.realOrders ? 'REAL' : 'SIMULADO', lastAction: autoState.lastAction, lastScanAt: autoState.lastScanAt },
    services: { database: { value: PG ? (db.state.ready && db.state.ok !== false ? 'postgres OK' : 'postgres indisponível') : 'ficheiros locais', label: PG ? (db.state.ready ? 'REAL' : 'INDISPONÍVEL') : 'REAL' },
      migrations: V(V22.migrations ? V22.migrations.version : null, 'REAL', V22.migrationsError), queue: V(activeQ().status().store, 'REAL'), ws: V(ws.status().enabled ? 'ligado' : 'desligado (REST)', 'REAL'),
      scanner: V(SCANNER_ENABLED ? (scannerState.at ? 'a correr' : 'a arrancar') : 'desligado', 'REAL', scannerState.at), stables: V(stableState.at ? 'a correr' : 'a arrancar', 'REAL', stableState.at),
      memoryMb: V(mem, 'REAL', 'pico ' + memState.peakMb + ' MB') } });
}));
function v22Health() {
  const w = ws.status(), q = activeQ().status();
  return { ws: { enabled: w.enabled, configured: w.configured, subscriptions: w.subscriptions, live: w.live, stats: { wsHits: w.stats.wsHits, restHits: w.stats.restHits, errors: w.stats.errors, reconnects: w.stats.reconnects, restarts: w.stats.restarts, memDisabledAt: w.stats.memDisabledAt, lastError: w.stats.lastError ? guard.redact(w.stats.lastError) : null } },
    queue: { store: q.store, ready: q.ready, stats: q.stats, flaggedAtBoot: V22.queueInit ? V22.queueInit.flagged : null },
    migrations: V22.migrations ? V22.migrations.version : null, migrationsError: V22.migrationsError,
    scanner: { enabled: SCANNER_ENABLED, at: scannerState.at, runs: scannerState.runs, ms: scannerState.ms },
    stables: { at: stableState.at, runs: stableState.runs },
    shield: { killSwitch: STOPPED, orphans: shieldOwn.orphans.length, consecutiveLosses: shieldOwn.consecutiveLosses } };
}
if (ws.config.enabled) jlog.info('ws', { msg: 'WebSocket ligado', exchanges: ws.config.exchanges, maxSymbols: ws.config.maxSymbols });
// =========================================== 2.4.0 ===========================================
// "Melhor rota agora" + oportunidades com risco e filtros (jet7-opps24.js / jet7-risklevel.js). Só leitura dos caches do scanner.
const o24 = { cex: { at: 0, list: [], pending: null }, fiatPending: null };
async function o24Cex(amount) {
  if (Date.now() - o24.cex.at < 10000 || memHigh()) return o24.cex;
  if (!o24.cex.pending) o24.cex.pending = scanOpps(amount, true).then(d => { o24.cex = { at: Date.now(), list: d.opportunities || [], pending: null }; return o24.cex; }).catch(() => { o24.cex.pending = null; return o24.cex; });
  return o24.cex.pending;
}
async function o24Fiat(amount) {
  if (!FIAT_ENABLED) return { at: 0, list: [] };
  if ((Date.now() - fiatCache.at < 30000 && fiatCache.amount === amount) || memHigh() || fiatBusy) return fiatCache;
  if (!o24.fiatPending) o24.fiatPending = scanFiat(amount).catch(() => fiatCache).finally(() => { o24.fiatPending = null; });
  return o24.fiatPending;
}
// saldo disponível para a rota: em REAL os saldos livres lidos das corretoras; em simulação o capital virtual LIVE-DEMO
// (corretora com chaves ainda não semeada = capital virtual inicial; moeda fiat por semear = desconhecido → nunca executável)
function o24Balance(ex, coin) {
  if (realOrdersAllowed()) { const r = capCache.real && capCache.real[ex]; if (!capCache.at || !r) return null; return Number(r[coin]?.free || 0); }
  if (ledger.seeded[ex + '|' + coin] != null) return ledger.get(ex, coin);
  if (!hasKeys(ex)) return 0;
  const ov = DEMO_CAPITAL[ex + '|' + coin]; if (ov != null) return ov;
  return FIAT_CODES.has(coin) ? null : DEMO_CAPITAL_USDT;
}
opps24.register(app, {
  wrap,
  collect: async () => {
    const amount = autobot.amount || DEFAULT_AMOUNT;
    const [c, f] = await Promise.all([o24Cex(amount), o24Fiat(amount)]);
    // 2.7.0: + ciclos triangulares já calculados pelo motor (nunca executáveis a partir da tabela)
    let tri = []; try { tri = TRI27_ON ? tri27.state.cycles.filter(x => x.ok).slice(0, 30).map(x => ({ ...x, scannedAt: tri27.state.at })) : []; } catch (e) { tri = []; }
    return { cex: c.list, fiat: (f.list || []).slice(0, 40), fiatTx: FIAT_TX_ENABLED ? fiatTx.last : {}, tri, at: new Date(Math.max(c.at || 0, f.at || 0) || Date.now()).toISOString() };
  },
  context: () => {
    const F = filters(), mi = modeInfo();
    return { simulated: !mi.realOrders, mode: mi.mode, transferSec: FIAT_TX_DELAY_SEC, latency: id => breaker.snapshot(id).latencyMs,
      assessCtx: { minNetPct: F.minNetPct, minProfitUsdt: Math.max(0, autobot.minProfitUsdt || 0), maxQuoteAgeMs: F.maxQuoteAgeMs, minDepthQuote: F.minDepthQuote, maxSlippagePct: F.maxSlippagePct,
        killSwitch: !!STOPPED, balance: o24Balance,
        health: id => ({ status: breaker.isOpen(id) ? 'indisponivel' : degraded(id) ? 'degradada' : 'ok', recentFailures: exHealth.recentFailures(id) }) } };
  }
});
app.get('/api/exchange-health', wrap(async (req, res) => res.json({ ok: true, config: { ...exHealth.config(), retry: READ_RETRY, breakerThreshold: breaker.threshold, breakerCooldownSec: Math.round(breaker.cooldownMs / 1000) },
  gateZeroFee: { pairs: [...GATE_ZERO_FEE_PAIRS], since: feesMod.GATE_ZERO_FEE_SINCE, source: feesMod.GATE_ZERO_FEE_SOURCE },
  exchanges: EXCHANGES.map(id => ({ id, circuit: breaker.state(id), ...hSnap(id), feeSource: feeSourceOf(id), feeSources: feeSourcesOf(id) })) })));
// =========================================== fim 2.4.0 ===========================================
// =========================================== 2.5.0 ===========================================
// Execução com etapas reais (jet7-exec25.js + jet7-exec25-adapters.js), janela de confirmação, Autobot com 3 modos
// (jet7-autobot25.js, por cima do Autobot existente) e botão de emergência persistente (reutiliza STOPPED + Risk Shield).
// Regra: nada aqui desbloqueia ordens reais. O adaptador real só é construído dentro de _executeRoute quando
// realOrdersAllowed() é true (DRY_RUN=false + LIVE_ARMED=true + modo LIVE) — com DRY_RUN=true nunca acontece.
const EXEC25_AUTOBOT = core.bool(ENV.EXEC25_AUTOBOT, true);   // Autobot automático executa pelo motor de etapas (false = caminho 2.4)
const execStore = {                                           // BD (pgExtras) quando existe, senão ficheiro local — mesma BD, nunca uma 2.ª
  insertExecOp: op => histStore().insertExecOp(op), updateExecOp: op => histStore().updateExecOp(op), getExecOp: id => histStore().getExecOp(id),
  getExecOpByKey: k => histStore().getExecOpByKey(k), listExecOps: o => histStore().listExecOps(o),
  putApproval: a => histStore().putApproval(a), listApprovals: o => histStore().listApprovals(o), addAutobotEvent: e => histStore().addAutobotEvent(e), listAutobotEvents: o => histStore().listAutobotEvents(o)
};
const exec25 = exec25Mod.createOpManager({
  store: execStore, log: { warn: m => jlog.warn('exec25', { msg: m }) }, maxMem: core.num(ENV.EXEC_MEM_OPS, 50),
  timeouts: { stepMs: core.num(ENV.EXEC_STEP_TIMEOUT_SEC, 20) * 1000, confirmMs: core.num(ENV.EXEC_CONFIRM_TIMEOUT_SEC, 15) * 1000, pollMs: core.num(ENV.EXEC_CONFIRM_POLL_MS, 1000) },
  emergency: () => !!STOPPED,
  // idempotência também contra a fila existente (jet7_sim_queue / ficheiro): a mesma chave não executa duas vezes
  externalKeyExists: async key => { await queueReady; const a = await activeQ().store.getOpByKey(key).catch(() => null); if (a) return true; if (qPg) return !!(await localStore.getOpByKey(key).catch(() => null)); return false; }
});
const ab25 = autobot25Mod.createAutobot25({ store: execStore, log: { warn: m => jlog.warn('autobot25', { msg: m }) } });
const V25 = { recover: null, loadedAt: null };
async function v25Init() {
  try { V25.recover = await exec25.recover(); await ab25.load(); V25.loadedAt = nowIso(); if (V25.recover.simInterrupted || V25.recover.realFlagged) jlog.warn('exec25_recover', V25.recover); }
  catch (e) { V25.recoverError = guard.redact(e.message).slice(0, 160); }
}

// ---------- adaptador e execução de uma operação 2.5 (chamado de dentro de _executeRoute, depois de todas as proteções) ----------
async function runOp25({ input, q, attempt, dry, mode, gx, rec, source }) {
  const opId = input._op25, { symbol, buyExchange, sellExchange } = q, [base, quoteCur] = symbol.split('/');
  let adapter;
  if (dry) {
    const live = mode === 'LIVE_DEMO' || mode === 'DEMO';
    if (live) { const mid = (q.buyPrice + q.sellPrice) / 2; seedCapital(buyExchange, quoteCur, quoteCur === 'USDT' ? 1 : 1 / mid); seedCapital(sellExchange, quoteCur, quoteCur === 'USDT' ? 1 : 1 / mid); seedCapital(buyExchange, base, base === 'USDT' ? 1 : mid); seedCapital(sellExchange, base, base === 'USDT' ? 1 : mid); }
    const minQty = Math.max(0, ...[buyExchange, sellExchange].map(ex => { try { return Number(client(ex).markets?.[symbol]?.limits?.amount?.min) || 0; } catch (e) { return 0; } }));
    adapter = execAdapters.createSimAdapter({ symbol, buyExchange, sellExchange, buyLimit: q.buyLimit, sellLimit: q.sellLimit, feeBuy: q.fees.buy, feeSell: q.fees.sell,
      ledger: live ? ledger : null, fetchBook: ex => bookOf(ex, symbol, true), simulateIoc: core.simulateIoc, rebalanceFee,
      amountPrec: (ex, v) => client(ex).amountToPrecision(symbol, v), minQty, onReconciled: () => saveLedger() });
  } else {
    // defesa extra: só chega aqui com realOrdersAllowed() (DRY_RUN=false + LIVE_ARMED=true + modo LIVE); o adaptador volta a verificar antes de cada ordem
    adapter = execAdapters.createRealAdapter({ realAllowed: () => realOrdersAllowed() && !input.getEx, bx: gx(buyExchange), sx: gx(sellExchange), symbol, buyExchange, sellExchange,
      buyLimit: q.buyLimit, sellLimit: q.sellLimit, feeBuy: q.fees.buy, feeSell: q.fees.sell,
      clientOrderId: leg => (input._qctx ? input._qctx.clientOrderId(leg) : null), recordOrder: ref => (input._qctx ? input._qctx.recordOrder(ref) : null) });
  }
  const op = await exec25.run(opId, adapter, { qty: Number(input.amount), startDetail: `rota validada (tentativa ${attempt}/${MAX_ATTEMPTS}): líquido previsto ${q.netProfit.toFixed(4)} ${quoteCur} (${q.netPct.toFixed(3)}%), cotação com ${Math.round(q.quoteAgeMs)} ms, Risk Shield ok` });
  const r = op.result || {}, filledBuy = Number(r.filledBuy) || 0, filledSell = Number(r.filledSell) || 0;
  const status = op.state === 'concluida' ? (dry ? 'dry_run' : 'executed') : op.state === 'parcial' ? (dry ? 'dry_run' : 'partial') : (r.reason === 'nao_preenchida' ? 'not_filled' : 'aborted');
  const pnl = Number(r.netProfit) || 0, inv = Number(r.invest) || filledBuy * (Number(r.buyAvg) || q.buyPrice);
  if (dry && (mode === 'LIVE_DEMO' || mode === 'DEMO')) {
    if (op.state === 'concluida') demoStats.trades++; else if (op.state === 'parcial') demoStats.partial++; else if (status === 'not_filled') demoStats.notFilled++; else demoStats.aborted++;
    demoStats.pnl += pnl; if (r.rebalanceCost) { demoStats.rebalanceCost += Number(r.rebalanceCost) || 0; demoStats.rebalances += (r.movements || []).length; } saveLedger();
  }
  if (!dry) {
    shieldRecordReal(r.realized ? pnl : NaN, { id: input.idempotencyKey || rid0(), type: 'cex', symbol, legs: [{ exchange: buyExchange, side: 'buy', symbol, qty: Number(input.amount), filled: filledBuy }, { exchange: sellExchange, side: 'sell', symbol, qty: Number(input.amount), filled: filledSell }] });
    if (filledBuy - filledSell > filledBuy * 0.01 && filledBuy > 0) { alerts.raise('critico', 'exec25_held', `Posição mantida após venda parcial (${(filledBuy - filledSell).toFixed(6)} ${base}) — bot parado até verificar`); setStopped(true, 'posição mantida após venda parcial (2.5)'); }
  }
  const t = { type: 'taker', mode: dry ? mode : 'LIVE', status, simFill: op.state, legs: 'sequencial', symbol, buyExchange, sellExchange, amount: Number(input.amount), filledBuy, filledSell,
    buyAvg: r.buyAvg ?? null, sellAvg: r.sellAvg ?? null, netProfit: +pnl.toFixed(6), netPct: inv > 0 ? +(pnl / inv * 100).toFixed(4) : 0, expectedNetProfit: +Number(q.netProfit || 0).toFixed(6),
    grossPct: q.grossPct != null ? +Number(q.grossPct).toFixed(4) : null, rebalanceCost: r.rebalanceCost != null ? +Number(r.rebalanceCost).toFixed(6) : 0, held: r.held || 0, opId25: op.id,
    netProfitLabel: dry ? 'SIMULADO' : (r.realized ? 'REALIZADO' : 'ESTIMADO'),
    steps: op.steps.map(s => `${s.n}. ${s.label}: ${exec25Mod.STEP_STATE_LABEL[s.state] || s.state}${s.detail ? ' — ' + s.detail : ''}`),
    message: `${dry ? 'SIMULADO (' + mode + ', nenhuma ordem real)' : 'REAL'}: operação ${op.state}${op.state === 'parcial' ? ` (comprado ${filledBuy.toFixed(6)}, vendido ${filledSell.toFixed(6)})` : ''} · líquido ${pnl.toFixed(4)} ${quoteCur}` };
  if (status !== 'aborted' || (r.movements || []).length || filledBuy > 0) rec({ source, ...t });
  return { ok: true, ...t, opId: op.id, opState: op.state, attempts: attempt, preview: q.preview, orders: [] };
}

// ---------- arranque de uma operação: devolve logo { opId } e corre em segundo plano ----------
function routeInputOk(b) {
  if (!EX_OK(b.buyExchange) || !EX_OK(b.sellExchange) || b.buyExchange === b.sellExchange) return 'Corretoras inválidas';
  if (!SYMBOLS.includes(b.symbol)) return 'Par não permitido';
  const a = Number(b.amount); if (!(a > 0) || a > 1e7) return 'Quantidade inválida';
  return null;
}
async function startOp25(body, { source = 'manual', rawKey = null, wait = false, approvalId = null } = {}) {
  const bad = routeInputOk(body); if (bad) return { code: 400, body: { ok: false, error: bad } };
  if (STOPPED) return { code: 423, body: { ok: false, status: 'blocked', reason: 'emergency', message: 'Paragem de emergência ativa — nenhuma operação nova' } };
  const route = { symbol: body.symbol, buyExchange: body.buyExchange, sellExchange: body.sellExchange, amount: Number(body.amount) };
  const key = rawKey ? String(rawKey).slice(0, 180) : exec25Mod.derivedKey(route);
  const c = await exec25.create({ key, route, simulated: SIM(), mode: modeInfo().mode, source });
  if (c.duplicate) return { code: 409, body: { ok: false, status: 'duplicate', message: 'Operação repetida (mesma chave de operação) — ignorada', opId: c.op && c.op.id, op: c.op } };
  const id = c.op.id;
  const go = (async () => {
    let r;
    try { r = await executeRoute({ ...route, idempotencyKey: key, source, _op25: id }); }
    catch (e) { r = { code: 500, body: { ok: false, error: guard.redact(e.message) } }; }
    const op = await exec25.get(id);
    if (op && !op.terminal) exec25.abort(id, String((r.body && (r.body.message || r.body.error)) || 'não executada').slice(0, 240), { result: { reason: r.body && (r.body.reason || r.body.status) || null } });
    const fin = await exec25.get(id);
    if (approvalId) ab25.attachOp(approvalId, id, fin && fin.state);
    if (source !== 'manual') ab25.event('execucao', `${source}: ${route.symbol} ${route.buyExchange}→${route.sellExchange} · ${fin ? fin.state : '?'} · líquido ${fin && fin.result ? Number(fin.result.netProfit || 0).toFixed(4) : '0'} USDT${SIM() ? ' (SIMULADO)' : ''}`, { opId: id });
    return { r, op: fin };
  })();
  if (wait) { const { r, op } = await go; return { code: r.code, body: { ...r.body, opId: id, op } }; }
  go.catch(() => {});
  return { code: 202, body: { ok: true, opId: id, op: c.op, simulated: SIM(), label: SIM() ? 'SIMULADO' : 'REAL', poll: `/api/ops/${id}`, stream: `/api/ops/${id}/stream` } };
}

// ---------- janela de confirmação: tudo o que se vai fazer, antes de executar ----------
function maxUsable25(buyExchange, sellExchange, symbol, price) {
  const [base, quoteCur] = symbol.split('/'), F = filters(), rs = riskMgr.state(), lim = [];
  lim.push({ id: 'max_por_operacao', label: 'Máximo por operação', value: Math.min(MAX_ORDER_QUOTE, F.maxPerTrade) });
  const capQ = o24Balance(buyExchange, quoteCur), capB = o24Balance(sellExchange, base);
  if (capQ != null) lim.push({ id: 'saldo_compra', label: `${SIM() ? 'Capital virtual' : 'Saldo'} ${quoteCur} na ${buyExchange}`, value: capQ });
  if (capB != null) lim.push({ id: 'saldo_venda', label: `${SIM() ? 'Capital virtual' : 'Saldo'} ${base} na ${sellExchange} (× preço)`, value: capB * (price || 1) });
  if (rs.maxExposurePerExchange > 0) for (const ex of [buyExchange, sellExchange]) lim.push({ id: 'exposicao_' + ex, label: `Exposição livre na ${ex} (limite ${rs.maxExposurePerExchange})`, value: Math.max(0, rs.maxExposurePerExchange - riskMgr.exposure(ex)) });
  const lossLeft = rs.dailyLossLimit > 0 ? Math.max(0, rs.dailyLossLimit + Math.min(0, rs.pnlToday)) : null;
  const valid = lim.filter(x => Number.isFinite(x.value));
  const max = lossLeft === 0 ? 0 : Math.max(0, Math.min(...valid.map(x => x.value)));
  return { maxInvest: +max.toFixed(6), limits: valid.map(x => ({ ...x, value: +Number(x.value).toFixed(6) })), lossLeftUsdt: lossLeft, bindingLimit: (valid.slice().sort((a, b) => a.value - b.value)[0] || {}).id || null };
}
app.get('/api/exec/confirm', wrap(async (req, res) => {
  const p = { buyExchange: String(req.query.buy || req.query.buyExchange || ''), sellExchange: String(req.query.sell || req.query.sellExchange || ''), symbol: String(req.query.symbol || ''), amount: Number(req.query.amount) || DEFAULT_AMOUNT };
  const bad = routeInputOk(p); if (bad) return res.status(400).json({ ok: false, error: bad });
  let q = await quote(p.buyExchange, p.sellExchange, p.symbol, p.amount);
  if (!q) return res.json({ ok: true, available: false, message: 'Livro sem profundidade suficiente ou cotação desatualizada — não executaria' });
  const lim = maxUsable25(p.buyExchange, p.sellExchange, p.symbol, q.buyPrice);
  const useMax = req.query.useMax === '1' || req.query.useMax === 'true';
  if (useMax && lim.maxInvest > 0) { const amt = lim.maxInvest / Math.max(q.buyLimit * (1 + q.fees.buy) * 1.002, 1e-12); const q2 = await quote(p.buyExchange, p.sellExchange, p.symbol, amt); if (q2) { q = q2; p.amount = amt; } }
  const mi = modeInfo(), F = filters();
  const r = opps24.fromCex({ ...q, id: `${q.symbol}:${q.buyExchange}>${q.sellExchange}` }, Date.now());
  const risk25 = riskLevel.assessRoute(r, { minNetPct: F.minNetPct, minProfitUsdt: Math.max(0, autobot.minProfitUsdt || 0), maxQuoteAgeMs: F.maxQuoteAgeMs, minDepthQuote: F.minDepthQuote, maxSlippagePct: F.maxSlippagePct,
    killSwitch: !!STOPPED, balance: o24Balance, health: id => ({ status: breaker.isOpen(id) ? 'indisponivel' : degraded(id) ? 'degradada' : 'ok', recentFailures: exHealth.recentFailures(id) }) });
  const [base, quoteCur] = p.symbol.split('/'), pv = q.preview;
  res.json({ ok: true, available: true, label: mi.realOrders ? 'REAL' : 'SIMULADO', mode: mi.mode, realOrders: mi.realOrders, emergency: !!STOPPED,
    capital: +pv.invest.toFixed(6), capitalCcy: quoteCur, origin: p.buyExchange, destination: p.sellExchange, asset: base, symbol: p.symbol, quantity: +Number(q.amount).toFixed(8),
    buyPriceEst: q.buyPrice, sellPriceEst: q.sellPrice, buyLimit: q.buyLimit, sellLimit: q.sellLimit, fees: { total: +pv.feesTotal.toFixed(6), buyRate: q.fees.buy, sellRate: q.fees.sell, slippageCost: +Number(pv.slippageCost || 0).toFixed(6), rebalanceCost: +Number(pv.rebalanceCost || 0).toFixed(6) },
    netExpected: +pv.netProfit.toFixed(6), netPct: +pv.netPct.toFixed(4), grossPct: q.grossPct, meetsMin: pv.meetsMin, minNetPct: F.minNetPct, rejected: pv.rejected,
    risks: { level: risk25.level, score: risk25.score, executable: risk25.executable, reason: risk25.reason, factors: risk25.factors },
    useMax: { requested: useMax, ...lim, note: 'limitado pelo máximo por operação, saldo/capital virtual por corretora, exposição livre e perda diária restante (limites do utilizador, não alterados)' },
    quoteAgeMs: q.quoteAgeMs, steps: exec25Mod.STEPS.map(s => s.label), legs: 'sequencial: compra → confirma → vende no máximo o que foi comprado',
    warning: 'O spread pode mudar até ao envio: o servidor recalcula com livros frescos e só executa se continuar acima do mínimo.' });
}));

// ---------- operações: POST devolve o id logo; GET para polling leve; SSE para tempo real ----------
const startHandler = wrap(async (req, res) => {
  const b = req.body || {};
  let amount = Number(b.amount);
  if (b.useMax === true) {
    const bad = routeInputOk({ ...b, amount: 1 }); if (bad) return res.status(400).json({ ok: false, error: bad });
    const q0 = await quote(b.buyExchange, b.sellExchange, b.symbol, Number(b.amount) || DEFAULT_AMOUNT);
    if (!q0) return res.status(409).json({ ok: false, status: 'held', message: 'Sem cotação fresca para calcular o saldo máximo — nada executado' });
    const lim = maxUsable25(b.buyExchange, b.sellExchange, b.symbol, q0.buyPrice);
    if (!(lim.maxInvest > 0)) return res.status(409).json({ ok: false, status: 'blocked', message: 'Saldo máximo utilizável é 0 (limites do utilizador)', limits: lim });
    amount = lim.maxInvest / Math.max(q0.buyLimit * (1 + q0.fees.buy) * 1.002, 1e-12);
  }
  const ik = String(req.headers['idempotency-key'] || b.idempotencyKey || '').slice(0, 120);
  const r = await startOp25({ buyExchange: b.buyExchange, sellExchange: b.sellExchange, symbol: b.symbol, amount }, { source: 'manual', rawKey: ik ? 'op25:' + ik : null, wait: b.wait === true });
  res.status(r.code).json(r.body);
});
app.post('/api/ops', startHandler);
app.get('/api/ops', wrap(async (req, res) => res.json({ ok: true, inFlight: exec25.inFlight(), ops: await exec25.list({ limit: Math.min(Math.max(Number(req.query.limit) || 20, 1), 100) }), steps: exec25Mod.STEPS })));
app.get('/api/ops/:id', wrap(async (req, res) => { const op = await exec25.get(String(req.params.id).slice(0, 60)); if (!op) return res.status(404).json({ ok: false, error: 'Operação não encontrada' }); res.json({ ok: true, op }); }));
app.post('/api/ops/:id/cancel', wrap(async (req, res) => { const r = exec25.requestCancel(String(req.params.id).slice(0, 60)); res.status(r.ok ? 200 : 409).json({ ok: r.ok, op: r.op, message: r.ok ? 'Pedido de cancelamento registado: antes da compra cancela; depois da compra termina com segurança (vende só o comprado)' : 'Operação inexistente ou já terminada' }); }));
app.get('/api/ops/:id/stream', wrap(async (req, res) => {
  const id = String(req.params.id).slice(0, 60), op = await exec25.get(id);
  if (!op) return res.status(404).json({ ok: false, error: 'Operação não encontrada' });
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  const send = o => { res.write(`event: op\ndata: ${JSON.stringify(o)}\n\n`); if (o.terminal) { stop(); res.end(); } };
  const ping = setInterval(() => res.write(': ping\n\n'), 15000); if (ping.unref) ping.unref();
  const unsub = exec25.subscribe(id, send), kill = setTimeout(() => { stop(); res.end(); }, 5 * 60000);
  function stop() { clearInterval(ping); clearTimeout(kill); unsub(); }
  req.on('close', stop);
  send(op);
}));

// ---------- botão de emergência (fixo no topo da página) ----------
function emergencyState() {
  const ks = shieldOwn.killSwitch || {};
  return { ok: true, active: !!STOPPED, since: STOPPED ? (ks.at || null) : null, reason: STOPPED ? (ks.reason || 'botão de emergência') : null, persisted: STORAGE === 'postgres' ? 'base de dados (settings shield/stopped) + ficheiro' : 'ficheiro local (shield.json + autobot.json)' + (GH_TOKEN ? ' + Gist' : ''),
    inFlight: exec25.inFlight().map(o => ({ id: o.id, route: o.route, state: o.state, step: (o.steps.find(s => s.state === 'em_curso') || {}).label || null, simulated: o.simulated })),
    pendingApprovals: ab25.list().length, autobot: { enabled: autobot.enabled, paused: !!autobot.paused, pausedReason: autobot.pausedReason || null, mode25: autobot.mode25 || null },
    rule: 'Ativa: nenhuma operação nova; as que já enviaram a compra terminam com segurança (vendem no máximo o comprado) ou cancelam. Persiste após reinício.' };
}
app.get('/api/emergency', wrap(async (req, res) => res.json(emergencyState())));
app.post('/api/emergency', wrap(async (req, res) => {
  const a = String(req.body?.action || '').toLowerCase(), reason = String(req.body?.reason || 'botão de emergência (painel)').slice(0, 120);
  if (['ativar', 'engage', 'on'].includes(a)) {
    setStopped(true, reason); ab25.cancelAll('paragem de emergência');
    alerts.raise('critico', 'emergency', 'Paragem de emergência ativa — nenhuma operação nova até retomar: ' + reason);
    ab25.event('emergencia', 'Emergência ATIVADA: ' + reason); jlog.warn('emergency', { action: 'ativar', reason });
    return res.json(emergencyState());
  }
  if (['desativar', 'release', 'off'].includes(a)) {
    if (String(req.body?.confirm || '') !== 'RETOMAR') return res.status(400).json({ ok: false, error: 'Para retomar envie confirm: "RETOMAR" (confirmação dupla)' });
    setStopped(false); alerts.resolve('emergency');
    // o Autobot NÃO volta sozinho: fica em pausa até o dono o retomar
    if (autobot.enabled && !autobot.paused) { autobot.paused = true; autobot.pausedReason = 'após emergência — retome o Autobot no painel'; await saveAutobot(); }
    ab25.event('emergencia', 'Emergência desativada (Autobot fica em pausa até ser retomado)'); jlog.warn('emergency', { action: 'desativar' });
    return res.json(emergencyState());
  }
  res.status(400).json({ ok: false, error: 'Ação inválida (ativar | desativar com confirm "RETOMAR")' });
}));

// ---------- Autobot 3 modos ----------
const AB_SAVED = { at: false };   // havia configuração guardada (ficheiro, Gist ou BD) antes do arranque?
function ensureMode25() {
  if (autobot.mode25 && autobot25Mod.normMode(autobot.mode25)) return;
  const r = autobot25Mod.resolveInitialMode(autobot, { hadSavedConfig: AB_SAVED.at });
  autobot.mode25 = r.mode; autobot.mode25MigratedFrom = r.migrated; autobot.mode25MigratedAt = nowIso();
  console.log('[autobot25] modo ' + r.mode + ' (' + r.migrated + ')');
  saveAutobot().catch(() => {});
}
const cfg25 = () => ({ ...autobot25Mod.DEFAULTS, ...autobot });
function usedTodayUsdt() {
  const d = new Date().toISOString().slice(0, 10);
  return histAll().filter(t => t.source && String(t.source).startsWith('autobot') && String(t.at || '').startsWith(d) && ['dry_run', 'executed', 'partial'].includes(t.status) && t.type !== 'rebalance')
    .reduce((s, t) => s + (Number(t.filledBuy) > 0 && Number(t.buyAvg) > 0 ? Number(t.filledBuy) * Number(t.buyAvg) : Number(t.amount) || 0), 0);
}
// saldo para o critério «saldo»: em simulação o capital virtual (com reequilíbrio virtual possível); em real não se aplica (o automático não executa em real)
function balanceOk25(o) {
  const [base, quoteCur] = String(o.symbol).split('/'), need = Number(o.invest) || 0;
  if (realOrdersAllowed()) return { ok: false, detail: 'modo real: o automático não executa' };
  if (o.type === 'triangular') {               // 2.7.0: triangular = tudo na mesma corretora; precisa do ativo inicial lá (sem reequilíbrio)
    const start = o.start || 'USDT', have = o24Balance(o.buyExchange, start);
    if (have == null) return { ok: false, detail: `saldo de ${start} na ${o.buyExchange} desconhecido` };
    return { ok: have >= need, detail: `${start} na ${o.buyExchange}: ${have.toFixed(2)} · precisa ${need.toFixed(2)} (capital virtual; triangular sem reequilíbrio)` };
  }
  const here = o24Balance(o.buyExchange, quoteCur);
  if (here == null) return { ok: false, detail: `saldo de ${quoteCur} na ${o.buyExchange} desconhecido` };
  const donors = Object.keys(ledger.bal).filter(x => x !== o.buyExchange).reduce((s, x) => s + ledger.get(x, quoteCur), 0);
  const ok = here >= need || (here > 0 && here + donors >= need);
  return { ok, detail: `${quoteCur} na ${o.buyExchange}: ${here.toFixed(2)}${donors ? ` (+${donors.toFixed(2)} reequilibrável)` : ''} · precisa ${need.toFixed(2)} (capital virtual)` };
}
const health25 = id => (breaker.isOpen(id) ? 'indisponivel' : degraded(id) ? 'degradada' : 'ok');
// rota do scanner → formato dos critérios (usa o tamanho que o Autobot executaria)
function o25From(o) {
  const pv = o.preview || {}, full = pv.meetsMin !== false && o.netProfit > 0;
  const useMaxAmt = !full && pv.maxAmount > 0 && pv.maxInvest > 0;
  const invest = useMaxAmt ? Math.min(pv.maxInvest, (autobot.amount || DEFAULT_AMOUNT)) : (pv.invest != null ? pv.invest : o.amount * o.buyPrice);
  const net = useMaxAmt ? pv.maxNetProfit : o.netProfit, netPct = useMaxAmt ? (pv.maxNetProfit / pv.maxInvest * 100) : o.netPct;
  return { id: o.id, symbol: o.symbol, buyExchange: o.buyExchange, sellExchange: o.sellExchange, amount: useMaxAmt ? pv.maxAmount : o.amount, invest, netProfit: net, netPct, grossPct: o.grossPct,
    slippagePct: o.slippagePct, depthQuote: o.depthQuote, quoteAgeMs: o.quoteAgeMs == null ? null : o.quoteAgeMs + Math.max(0, Date.now() - (o.computedAt || Date.now())), buyPrice: o.buyPrice, sellPrice: o.sellPrice, type: o.type || 'simultanea' };
}
function eval25(o) {
  const F = filters(), rs = riskMgr.state();
  return autobot25Mod.evaluate(o, { cfg: cfg25(), minNetPctServer: F.minNetPct, maxSlippageServer: F.maxSlippagePct, minDepthServer: F.minDepthQuote, maxAgeServer: F.maxQuoteAgeMs,
    balanceOk: balanceOk25, health: health25, openOps: rs.open + exec25.inFlight().length, riskMaxConcurrent: rs.maxConcurrent, usedTodayUsdt: usedTodayUsdt(), pnlToday: rs.pnlToday,
    riskDailyLoss: rs.dailyLossLimit, emergency: !!STOPPED, realOrders: realOrdersAllowed() });
}
const det25 = { sig: null, at: 0 };
function logDetection(kind, o, ev) {
  const sig = o ? `${o.id}|${Number(o.netPct).toFixed(3)}|${ev && ev.pass}` : 'none';
  if (sig === det25.sig && Date.now() - det25.at < 5 * 60000) return;
  det25.sig = sig; det25.at = Date.now();
  if (!o) { ab25.event(kind, 'Nenhuma rota acima do mínimo'); return; }
  ab25.event(kind, `${o.symbol} ${o.buyExchange}→${o.sellExchange} · líquido ${Number(o.netProfit).toFixed(4)} USDT (${Number(o.netPct).toFixed(3)}%) · critérios ${ev.pass ? 'todos ok' : 'falham: ' + ev.failed.join(', ')}`, { route: o, pass: ev.pass, failed: ev.failed });
  if (cfg25().alerts && ev.pass) alerts.raise('info', 'autobot_detect', `Autobot (${autobot.mode25}): oportunidade ${o.symbol} ${o.buyExchange}→${o.sellExchange} líquido ${Number(o.netProfit).toFixed(4)} USDT — ${autobot.mode25 === 'semiautomatico' ? 'aguarda aprovação' : 'só registada'}`);
}
// chamado por autobotTick com a pesquisa feita. Devolve true se o tick termina aqui (monitorização/semi ou recusa do automático)
function autobotTick25(data, cands) {
  ensureMode25();
  const m = autobot.mode25, list = (data.opportunities || []).filter(o => o.type !== 'transfer');
  const top = cands[0] ? o25From(cands[0]) : (list[0] ? o25From(list[0]) : null);
  if (m === 'monitorizacao') {
    const ev = top ? eval25(top) : null; logDetection('detecao', top, ev);
    autoState.lastAction = { at: nowIso(), status: 'monitor', message: top ? `Monitorização: ${top.symbol} ${top.buyExchange}→${top.sellExchange} líquido ${Number(top.netProfit).toFixed(4)} USDT (só registado)` : 'Monitorização: nenhuma rota' };
    return true;
  }
  if (m === 'semiautomatico') {
    const cur = rk => { const o = list.find(x => `${x.symbol}|${x.buyExchange}|${x.sellExchange}` === rk); return o ? o25From(o) : null; };
    ab25.expire({ current: cur, tolBps: cfg25().approvalPriceTolBps });
    if (top) {
      const ev = eval25(top);
      if (ev.pass) { const p = ab25.propose(top, { ttlSec: cfg25().approvalTtlSec, evaluation: ev, amount: top.amount }); autoState.lastAction = { at: nowIso(), status: 'approval', message: `Semiautomático: pedido ${p.approval.id} aguarda aprovação (${top.symbol} ${top.buyExchange}→${top.sellExchange})` }; }
      else { logDetection('detecao', top, ev); autoState.lastAction = { at: nowIso(), status: 'waiting', message: 'Semiautomático: melhor rota não passa os critérios (' + ev.failed.join(', ') + ')' }; }
    } else autoState.lastAction = { at: nowIso(), status: 'waiting', message: 'Semiautomático: nenhuma rota acima do mínimo' };
    return true;
  }
  // automático: só simulação / LIVE-DEMO
  if (realOrdersAllowed()) { ab25.event('recusa', 'Automático não executa em modo real (2.5.0): só simulação/LIVE-DEMO'); autoState.lastAction = { at: nowIso(), status: 'blocked', message: 'Automático não executa em modo real' }; return true; }
  return false;
}
// filtro do automático: só rotas que passam TODOS os critérios
function autoFilter25(cands) {
  const out = [];
  for (const o of cands) { const x = o25From(o), ev = eval25(x); if (ev.pass) out.push(o); else if (o === cands[0]) logDetection('recusa', x, ev); }
  return out;
}
function autobot25Status() {
  ensureMode25();
  const top = lastSharedScan.list && lastSharedScan.list[0] ? o25From(lastSharedScan.list[0]) : null;
  return { ok: true, mode: autobot.mode25, modes: autobot25Mod.MODES.map(id => ({ id, label: autobot25Mod.MODE_LABEL[id] })), migratedFrom: autobot.mode25MigratedFrom || null,
    enabled: autobot.enabled, paused: !!autobot.paused, pausedReason: autobot.pausedReason || null, emergency: !!STOPPED, label: SIM() ? 'SIMULADO' : 'REAL', systemMode: modeInfo().mode,
    config: { amount: autobot.amount, minProfitUsdt: autobot.minProfitUsdt, intervalSec: autobot.intervalSec, exchanges: autobot.exchanges, symbols: autobot.symbols, ...Object.fromEntries(Object.keys(autobot25Mod.DEFAULTS).map(k => [k, cfg25()[k]])) },
    effective: { minNetPct: cfg25().minNetPct != null ? Math.max(cfg25().minNetPct, filters().minNetPct) : filters().minNetPct, maxSlippagePct: cfg25().maxSlippagePct != null ? Math.min(cfg25().maxSlippagePct, filters().maxSlippagePct) : filters().maxSlippagePct,
      minLiquidityUsdt: cfg25().minLiquidityUsdt != null ? Math.max(cfg25().minLiquidityUsdt, filters().minDepthQuote) : filters().minDepthQuote, maxConcurrent: riskMgr.state().maxConcurrent, dailyLossLimit: riskMgr.state().dailyLossLimit, maxExposurePerExchange: riskMgr.state().maxExposurePerExchange, demoCapitalUsdt: DEMO_CAPITAL_USDT, usedTodayUsdt: +usedTodayUsdt().toFixed(4), pnlToday: riskMgr.state().pnlToday },
    exchangesAvailable: EXCHANGES, stablesAvailable: [...new Set(SYMBOLS.flatMap(s => s.split('/')))],
    topRoute: top ? { ...top, evaluation: eval25(top) } : null, approvals: ab25.list(), activity: ab25.activity(50), lastAction: autoState.lastAction, execEngine: EXEC25_AUTOBOT ? 'etapas 2.5' : 'caminho 2.4' };
}
app.get('/api/autobot25', wrap(async (req, res) => { const s = autobot25Status(); s.history = (await exec25.list({ limit: 50 })).filter(o => String(o.source || '').startsWith('autobot')).slice(0, 20); res.json(s); }));
app.post('/api/autobot25', wrap(async (req, res) => {
  const b = req.body || {}, was = autobot.enabled, prevMode = autobot.mode25;
  const base = sanitizeAutobot({ enabled: b.enabled, amount: b.amount, minProfitUsdt: b.minProfitUsdt, intervalSec: b.intervalSec, exchanges: b.exchanges, symbols: b.symbols });
  const rs = riskMgr.state();
  // sanitize25 parte da configuração já validada (base): antes partia da antiga e apagava enabled/amount/intervalSec enviados
  autobot = { ...base, ...autobot25Mod.sanitize25(b, base, { riskMaxConcurrent: rs.maxConcurrent, riskDailyLoss: rs.dailyLossLimit }) };
  if (autobot.enabled && !was) { autoState.startedAt = nowIso(); autoState.trades = 0; autoState.simulated = 0; autoState.profitUsdt = 0; }
  if (prevMode !== autobot.mode25) { ab25.event('modo', `Modo do Autobot: ${prevMode || '—'} → ${autobot.mode25}`); if (autobot.mode25 !== 'semiautomatico') ab25.cancelAll('modo mudou para ' + autobot.mode25); }
  await saveAutobot(); scheduleAutobot();
  const s = autobot25Status(); res.json(s);
}));
app.get('/api/autobot25/activity', wrap(async (req, res) => res.json({ ok: true, activity: ab25.activity(Math.min(Math.max(Number(req.query.limit) || 50, 1), 200)) })));
app.get('/api/autobot25/approvals', wrap(async (req, res) => res.json({ ok: true, approvals: ab25.list({ all: req.query.all === '1' }) })));
app.post('/api/autobot25/approvals/:id', wrap(async (req, res) => {
  const id = String(req.params.id).slice(0, 40), d = String(req.body?.decision || '').toLowerCase();
  if (!['aprovar', 'rejeitar'].includes(d)) return res.status(400).json({ ok: false, error: 'decision: aprovar | rejeitar' });
  if (d === 'aprovar' && STOPPED) return res.status(423).json({ ok: false, error: 'Paragem de emergência ativa — nada é aprovado' });
  const list = (lastSharedScan.list || []);
  const cur = rk => { const o = list.find(x => `${x.symbol}|${x.buyExchange}|${x.sellExchange}` === rk); return o ? o25From(o) : (Date.now() - lastSharedScan.at > 5 * 60000 ? undefined : null); };
  const r = ab25.decide(id, d, { current: cur, tolBps: cfg25().approvalPriceTolBps });
  if (!r.ok) return res.status(r.code || 409).json({ ok: false, error: r.error, approval: r.approval || null });
  if (!r.execute) return res.json({ ok: true, approval: r.approval });
  // aprovado: volta a avaliar os critérios com o que se sabe agora; o servidor recalcula com livros frescos dentro da execução
  const route = r.approval.route, latest = cur(r.approval.routeKey) || route, ev = eval25({ ...route, ...latest });
  if (!ev.pass) { ab25.attachOp(id, null, 'recusado'); ab25.event('recusa', `Aprovado mas recusado na reavaliação: ${ev.failed.join(', ')}`, { approvalId: id }); return res.status(409).json({ ok: false, status: 'blocked', approval: r.approval, evaluation: ev, message: 'Critérios deixaram de passar: ' + ev.reason }); }
  const out = await startOp25({ buyExchange: route.buyExchange, sellExchange: route.sellExchange, symbol: route.symbol, amount: Number(route.amount) || autobot.amount }, { source: 'autobot-semi', rawKey: 'semi:' + id, approvalId: id });
  res.status(out.code).json({ ...out.body, approval: r.approval });
}));
// =========================================== fim 2.5.0 ===========================================

// =========================================== 2.6.0 ===========================================
// Livro de ofertas e mercado spot SÓ DE LEITURA (jet7-market26.js), histórico/análise/CSV e dashboard (jet7-dash26.js + jet7-history26.js).
// Rotas novas: só GET (mais POST /api/market26/simulate, que só calcula e grava um registo SIMULADO). Nenhuma chama createOrder.
const market26Limiter = new guard.RateLimiter({ windowMs: 60000, max: core.num(ENV.MARKET26_RATE_PER_MIN, 120) });
const hist26Limiter = new guard.RateLimiter({ windowMs: 60000, max: core.num(ENV.HISTORY26_RATE_PER_MIN, 60) });
const csv26Limiter = new guard.RateLimiter({ windowMs: 60000, max: core.num(ENV.HISTORY26_CSV_PER_MIN, 6) });
const SIMS26_FILE = path.join(DATA_DIR, 'spot-sims-26.json');
let sims26Timer = null;
const market26 = market26Mod.register(app, {
  wrap, limiter: market26Limiter, ip: guard.clientIp, exchanges: EXCHANGES, symbols: [...new Set(SYMBOLS.concat(FIAT_ENABLED ? FIAT_SYMBOLS : []))],
  supports, client, readRetry, bookOf, redact: guard.redact,
  health: id => ({ status: breaker.isOpen(id) ? 'indisponivel' : degraded(id) ? 'degradada' : 'ok', circuit: breaker.state(id), recentFailures: exHealth.recentFailures(id) }),
  onSuccess: (id, ms) => breaker.success(id, ms), onFailure: (id, e) => breaker.failure(id, e),
  fee: (id, s) => { try { const ex = client(id); return { taker: takerFee(ex, s), maker: makerFee(ex, s), source: feeInfo(ex, s, 'taker').source }; } catch (e) { return {}; } },
  mode: () => modeInfo().mode,
  persist: {
    load: () => (PG ? [] : readJSON(SIMS26_FILE, [])),
    save: list => { clearTimeout(sims26Timer); sims26Timer = setTimeout(() => { try { if (PG) db.setSetting('spot_sims_26', list); else writeJSON(SIMS26_FILE, list); } catch (e) {} }, 1000); if (sims26Timer.unref) sims26Timer.unref(); }
  }
});
// histórico: Postgres (trades, colunas compactas, sem etapas/mensagens) + registos em memória ainda não gravados; sem BD: ficheiro (≤1000)
async function loadTrades26(f, cap) {
  if (!PG || !db || !db.state.ready) return histAll().slice(0, cap);
  const w = ["uid=''"], p = [];
  if (f.from != null) { p.push(new Date(f.from).toISOString()); w.push(`at >= $${p.length}`); }
  if (f.to != null) { p.push(new Date(f.to).toISOString()); w.push(`at <= $${p.length}`); }
  if (f.exchange) { p.push(f.exchange); w.push(`(buy_exchange = $${p.length} OR sell_exchange = $${p.length})`); }
  if (f.symbol) { p.push(f.symbol); w.push(`symbol = $${p.length}`); }
  if (f.type) { p.push(f.type); w.push(f.type === 'taker' ? `(type IS NULL OR type = $${p.length})` : `type = $${p.length}`); }
  p.push(cap);
  const r = await db.pool.query(`SELECT (data - 'steps' - 'message' - 'moves') AS data FROM trades WHERE ${w.join(' AND ')} ORDER BY at DESC, id DESC LIMIT $${p.length}`, p);
  const rows = r.rows.map(x => x.data), seen = new Set(rows.map(t => db.tradeKey(t)));
  for (const t of memHist) if (!seen.has(db.tradeKey(t))) rows.push(t);           // ainda na fila de escrita (DB_FLUSH_MS)
  return rows;
}
async function loadOps26(f, cap) {
  let ops = []; try { ops = await execStore.listExecOps({ limit: cap }); } catch (e) { ops = []; }
  return ops.filter(o => { const t = Date.parse(o.createdAt || o.updatedAt || 0); return (f.from == null || t >= f.from) && (f.to == null || t <= f.to); });
}
function dash26Data() {
  if (EXCHANGES.some(hasKeys) && Date.now() - capCache.at > 5 * 60000) readRealBalances().catch(() => {});   // atualiza em segundo plano (como o executive)
  const book = capitalBook(capCache), hasReal = Object.keys(capCache.real || {}).length > 0, vt = book.virtual || {};
  const inFlightUsd = exec25.inFlight().reduce((s, o) => { const r = o.route || {}; return s + (Number(r.amount) || 0) * (Number(r.buyPrice) || 1); }, 0);
  const sc = scannerState.last, top = sc && Array.isArray(sc.ranked) ? sc.ranked.find(o => o.executable) : null;
  const mi = modeInfo();
  return { version: VERSION, mode: { current: mi.mode, realOrders: mi.realOrders, label: mi.realOrders ? 'REAL' : 'SIMULADO' },
    real: book.real, hasReal, realErrors: capCache.errors || {}, readAt: book.readAt,
    virtual: { totalUsd: vt.totalUsd, freeUsd: vt.freeUsd, lockedUsd: vt.lockedUsd, startUsd: vt.totalUsd > 0 ? vt.totalUsd - (Number(demoStats.pnl) || 0) : null },
    inFlightUsd, unrealizedReal: mi.realOrders ? null : 0,
    exchanges: exchangeStatus().map(e => ({ id: e.id, keys: e.keys, status: e.status, circuit: e.circuit, health: e.health, latencyMs: e.latencyMs, lastQuoteAgeSec: e.lastQuoteAgeSec, feeSource: e.feeSource })),
    opportunities: sc ? { total: V(sc.total, 'SIMULADO', 'ESTIMADO pelo Scanner'), executable: V(sc.executable, 'SIMULADO', 'passam todas as validações (ESTIMADO)'), fiatPassing: (fiatCache.list || []).filter(o => o.meetsMin).length, at: sc.at, kind: 'ESTIMADO' } : { total: V(null), executable: V(null) },
    estimatedNow: top && Number.isFinite(Number(top.netProfit)) ? Number(top.netProfit) : null };
}
const dash26 = dash26Mod.register(app, { wrap, ip: guard.clientIp, limiter: hist26Limiter, csvLimiter: csv26Limiter, loadTrades: loadTrades26, loadOps: loadOps26, dashData: dash26Data, tzMin: core.num(ENV.TZ_OFFSET_MIN, 60),
  startCapital: () => { const vt = capitalBook(capCache).virtual || {}, rt = capitalBook(capCache).real || {}; return { real: rt.totalUsd > 0 ? rt.totalUsd : null, sim: vt.totalUsd > 0 ? vt.totalUsd - (Number(demoStats.pnl) || 0) : null }; } });
// =========================================== fim 2.6.0 ===========================================

// =========================================== 2.7.0 ===========================================
// Pares confirmados por loadMarkets (jet7-pairs27.js), motor triangular de 3 pernas na mesma corretora (jet7-tri27.js; só
// monitorização por omissão, simulação com TRI27_MODE=simular, NUNCA execução), indicadores BNA AOA/USD/EUR (jet7-fx27.js; só
// informativos, nenhuma CEX tem par AOA), custo bancário por moeda (jet7-fiat27.js) e avaliação Angola (jet7-angola27.js).
// Rotas novas: só GET. Nenhuma chama createOrder, cancelOrder, withdraw nem transfer.
const v27 = { triTimer: null, triFirst: null, cexFx: { at: 0, data: null, pending: null } };
const pairs27Api = pairs27.register(app, { wrap, exchanges: EXCHANGES, cfg: CFG27, redact: guard.redact, covered: coveredSymbol27,
  loadMarkets: id => ensureMarkets(client(id)), inUse: () => ({ symbols: SYMBOLS, fiatSymbols: FIAT_ENABLED ? FIAT_SYMBOLS : [] }) });
// deduplicação das simulações triangulares: o MESMO ciclo com os MESMOS preços só conta uma vez (TTL 10 min)
const tri27Seen = new Map();
function tri27Dedupe(key, sig) {
  const now = Date.now(), prev = tri27Seen.get(key);
  if (prev && prev.sig === sig && now - prev.at < 600000) return true;
  tri27Seen.set(key, { sig, at: now });
  if (tri27Seen.size > 500) for (const [k, v] of tri27Seen) if (now - v.at > 600000) tri27Seen.delete(k);
  return false;
}
const tri27 = tri27Mod.register(app, {
  wrap, cfg: CFG27, exchanges: CFG27.triExchanges,
  markets: async id => { if (breaker.isOpen(id)) throw new Error(id + ': disjuntor aberto'); await refreshFees(id).catch(() => {}); return ensureMarkets(client(id)); },
  book: (id, symbol) => bookOf(id, symbol),
  fee: (id, symbol) => { try { return takerFee(client(id), symbol); } catch (e) { return 0.001; } },
  amount: () => autobot.amount || DEFAULT_AMOUNT,
  minNetPct: () => (CFG27.triMinProfitPct != null ? CFG27.triMinProfitPct : minPct()),
  maxQuoteAgeMs: () => filters().maxQuoteAgeMs,
  bufferPct: () => filters().slippageBufferPct,
  evaluate: op => eval25(op),                  // os MESMOS critérios do Autobot 2.5 (inclui saldo do ativo inicial na corretora)
  record: t => record({ ...t, mode: modeInfo().mode }),
  dedupe: tri27Dedupe,
  canRun: () => TRI27_ON && !STOPPED && !memHigh(),
  health: health25
});
function tri27Tick() { tri27.tick().catch(e => { tri27.state.errors++; tri27.state.lastError = String(e.message || e).slice(0, 160); }); }
if (TRI27_ON) { v27.triFirst = setTimeout(tri27Tick, core.num(ENV.TRI27_FIRST_SEC, 45) * 1000); if (v27.triFirst.unref) v27.triFirst.unref(); v27.triTimer = setInterval(tri27Tick, CFG27.triScanSec * 1000); if (v27.triTimer.unref) v27.triTimer.unref(); }
// BNA: taxa de referência oficial (cache, timeout, sem valores quando falha)
const bna27 = fx27Mod.createBNA({ url: ENV.FX27_BNA_URL || fx27Mod.BNA_URL, tipo: String(ENV.FX27_BNA_TIPO || 'B').toUpperCase().slice(0, 1),
  ttlMs: Math.max(300, core.num(ENV.FX27_TTL_SEC, 3600)) * 1000, timeoutMs: Math.min(30000, Math.max(1000, core.num(ENV.FX27_TIMEOUT_MS, 8000))),
  staleMaxMs: Math.max(0, core.num(ENV.FX27_STALE_MAX_MIN, 360)) * 60000 });
const FX27_ENABLED = String(ENV.FX27_ENABLED ?? 'true').toLowerCase() !== 'false';
// preço implícito USDT/EUR e USDT/USD nas CEX: mediana do meio do livro das corretoras onde o par existe (cache 30 s)
async function cexFx27() {
  const c = v27.cexFx;
  if (c.data && Date.now() - c.at < 30000) return c.data;
  if (c.pending) return c.pending;
  c.pending = (async () => {
    const out = {};
    for (const symbol of ['USDT/EUR', 'USDT/USD']) {
      if (!FIAT_ENABLED || !FIAT_SYMBOLS.includes(symbol)) { out[symbol] = null; continue; }
      const ids = (fiatCache.support && fiatCache.support[symbol]) || [];
      const rows = [];
      for (const id of ids) {
        if (breaker.isOpen(id)) continue;
        try {
          const b = await bookOf(id, symbol), bid = Number(b.bids[0] && b.bids[0][0]), ask = Number(b.asks[0] && b.asks[0][0]);
          if (bid > 0 && ask > 0) rows.push({ id, mid: (bid + ask) / 2, spreadPct: (ask - bid) / ((bid + ask) / 2) * 100, fee: takerFee(client(id), symbol) });
        } catch (e) {}
      }
      out[symbol] = rows.length ? { mid: fx27Mod.median(rows.map(r => r.mid)), spreadPct: fx27Mod.median(rows.map(r => r.spreadPct)), fee: fx27Mod.median(rows.map(r => r.fee)), exchanges: rows.map(r => r.id), at: new Date().toISOString() } : null;
    }
    c.data = out; c.at = Date.now(); return out;
  })().finally(() => { c.pending = null; });
  return c.pending;
}
if (FX27_ENABLED) fx27Mod.register(app, { wrap, bna: bna27, cex: cexFx27, bank: () => BANK27,
  defaults: () => { const st = stats24h(); return { amountUsdt: autobot.amount || DEFAULT_AMOUNT, profitUsdt: Number.isFinite(Number(st.totalProfit)) ? Number(st.totalProfit) : null, profitLabel: 'SIMULADO — lucro simulado das últimas 24 h (rotas simultâneas), não realizado' }; } });
else app.get('/api/fx27', (req, res) => res.json({ ok: true, enabled: false, status: 'indisponivel', warnings: [fx27Mod.WARN_AOA, 'Indicadores BNA desligados (FX27_ENABLED=false).'] }));
angola27.register(app, { wrap, health: id => (EXCHANGES.includes(id) ? health25(id) : null) });
// custos fiat por moeda (para a página)
app.get('/api/fiat27', wrap(async (req, res) => res.json({ ok: true, readOnly: true, simulation: true, symbols: FIAT_ENABLED ? FIAT_SYMBOLS : [], support: fiatCache.support || {}, inventoryOps: SIM_INV_OPS,
  bank: BANK27, explain: 'Custo por operação = taxas das 2 corretoras + slippage (VWAP) + reequilíbrio do USDT (rede mais barata ÷ SIM_INV_OPS) + custo bancário da moeda (pct do valor + fixo ÷ SIM_INV_OPS). «por confirmar» = valor não definido: o custo real SEPA/USD é desconhecido e o resultado fica otimista.',
  usdtUsd: 'Conversão USDT→USD 1:1 só é usada como ESTIMATIVA marcada quando não há livro USDT/USD lido.' })));
function v27Health() {
  try {
    const ts = tri27.snapshot(), fx = bna27.view();
    return { readOnly: true, realOrders: false,
      pairs: { stable: CFG27.stableSymbols, fiat: CFG27.fiatSymbols, inUse: { symbols: SYMBOLS, fiatSymbols: FIAT_ENABLED ? FIAT_SYMBOLS : [] }, lastCheckAt: pairs27Api.cache.data ? pairs27Api.cache.data.at : null },
      triangular: { mode: CFG27.triMode, on: TRI27_ON, executable: false, exchanges: CFG27.triExchanges, scanSec: CFG27.triScanSec, runs: ts.runs, at: ts.at, ms: ts.ms, monitored: ts.monitored.length, opportunities: ts.opportunities.length, simulated: ts.simulated, errors: ts.errors, lastError: ts.lastError },
      fx: { enabled: FX27_ENABLED, status: fx.status, date: fx.usd ? fx.usd.date : null, usdAoa: fx.usd ? fx.usd.rate : null, eurAoa: fx.eur ? fx.eur.rate : null, error: fx.error || null, indicatorOnly: true },
      bank: Object.fromEntries(Object.entries(BANK27).map(([k, v]) => [k, { pct: v.pct, fixed: v.fixed, status: v.status }])) };
  } catch (e) { return { error: String(e.message || e).slice(0, 120) }; }
}
// =========================================== fim 2.7.0 ===========================================

// =========================================== fim 2.2.0 ===========================================

app.listen(PORT, () => console.log(`JET7 server ${VERSION} na porta ${PORT} — DRY_RUN=${DRY_RUN}`));
// manter acordado no Render Free (adormece após 15 min sem visitas): ping ao próprio endereço público a cada 10 min
const SELF_URL = process.env.RENDER_EXTERNAL_URL || process.env.SELF_URL;
if (SELF_URL) setInterval(() => fetch(SELF_URL + '/ping').catch(() => {}), 10 * 60000);
