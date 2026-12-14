// JET7 2.1 — segurança (limite de pedidos, comparação de tokens em tempo constante, ocultação de segredos),
// alertas, pontuação de stablecoins e backtest sobre o histórico guardado.
'use strict';
const crypto = require('crypto');

// ---------- comparação em tempo constante (não revela o tamanho do token) ----------
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a == null ? '' : a)).digest();
  const hb = crypto.createHash('sha256').update(String(b == null ? '' : b)).digest();
  return crypto.timingSafeEqual(ha, hb) && String(a).length === String(b).length && String(b).length > 0;
}

// ---------- limite de pedidos (janela deslizante por chave) ----------
class RateLimiter {
  constructor({ windowMs = 60000, max = 60, maxKeys = 10000 } = {}) { this.windowMs = windowMs; this.max = max; this.maxKeys = maxKeys; this.hits = new Map(); }
  hit(key, now = Date.now()) {
    const h = (this.hits.get(key) || []).filter(t => now - t < this.windowMs); h.push(now); this.hits.set(key, h);
    if (this.hits.size > this.maxKeys) this.hits.delete(this.hits.keys().next().value);
    return { ok: h.length <= this.max, count: h.length, retryAfterSec: h.length <= this.max ? 0 : Math.ceil((this.windowMs - (now - h[0])) / 1000) };
  }
  count(key, now = Date.now()) { return (this.hits.get(key) || []).filter(t => now - t < this.windowMs).length; }
  reset(key) { this.hits.delete(key); }
}
const clientIp = req => String(req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || '').split(',')[0].trim() || 'desconhecido';
// middleware express
function limitMw(limiter, keyFn, msg) {
  return (req, res, next) => {
    const r = limiter.hit(keyFn ? keyFn(req) : clientIp(req));
    if (r.ok) return next();
    res.setHeader('Retry-After', String(r.retryAfterSec));
    res.status(429).json({ ok: false, error: msg || 'Demasiados pedidos. Tente mais tarde.' });
  };
}

// ---------- ocultar segredos em logs e respostas ----------
const SECRET_ENV = /(_API_KEY|_SECRET|_PASSWORD|_CREDS|ACCESS_TOKEN|MASTER_KEY|DATABASE_URL|GITHUB_TOKEN|_PASSPHRASE)$/i;
function secretValues(env = process.env) {
  const out = [];
  for (const [k, v] of Object.entries(env)) if (SECRET_ENV.test(k) && v && String(v).trim().length >= 6) out.push(String(v).trim());
  return out.sort((a, b) => b.length - a.length);
}
let SECRETS = secretValues();
function addSecret(v) { if (v && String(v).length >= 6 && !SECRETS.includes(String(v))) { SECRETS.push(String(v)); SECRETS.sort((a, b) => b.length - a.length); } }
function refreshSecrets(env) { SECRETS = secretValues(env); }
function redact(input) {
  let s = typeof input === 'string' ? input : (input && input.message) ? String(input.message) : String(input);
  for (const v of SECRETS) if (v && s.includes(v)) s = s.split(v).join('***');
  return s
    .replace(/postgres(ql)?:\/\/\S+/gi, 'postgres://***')
    .replace(/(signature|sign|apiKey|api_key|access_key|passphrase|secret|token)=([^&\s"']+)/gi, '$1=***')
    .replace(/Bearer\s+[A-Za-z0-9._~+\/=-]{8,}/g, 'Bearer ***')
    .replace(/("?(?:apiKey|secret|password|passphrase)"?\s*:\s*")([^"]+)(")/gi, '$1***$3');
}
let consolePatched = false;
function patchConsole() {
  if (consolePatched) return; consolePatched = true;
  for (const m of ['log', 'warn', 'error', 'info']) {
    const orig = console[m].bind(console);
    console[m] = (...a) => orig(...a.map(x => (typeof x === 'string' ? redact(x) : x instanceof Error ? redact(x.stack || x.message) : x)));
  }
}

// ---------- alertas ----------
class AlertCenter {
  constructor({ max = 100, dedupeMs = 10 * 60000 } = {}) { this.max = max; this.dedupeMs = dedupeMs; this.list = []; this.seq = 0; }
  // nível: info | aviso | critico. code agrupa alertas iguais (não repete dentro de dedupeMs; atualiza a contagem)
  raise(level, code, message, meta = {}) {
    const now = Date.now();
    const same = this.list.find(a => a.code === code && !a.resolvedAt && now - Date.parse(a.lastAt) < this.dedupeMs);
    if (same) { same.count++; same.lastAt = new Date(now).toISOString(); same.message = message; same.meta = meta; return same; }
    const a = { id: ++this.seq, level, code, message, meta, count: 1, at: new Date(now).toISOString(), lastAt: new Date(now).toISOString(), resolvedAt: null };
    this.list.unshift(a); if (this.list.length > this.max) this.list.length = this.max;
    return a;
  }
  resolve(code) { const now = new Date().toISOString(); for (const a of this.list) if (a.code === code && !a.resolvedAt) a.resolvedAt = now; }
  active() { return this.list.filter(a => !a.resolvedAt); }
  all(n = 50) { return this.list.slice(0, n); }
}

// ---------- stablecoins: lista configurável e pontuação ----------
const STABLE_DEFAULT = ['USDT', 'USDC', 'FDUSD', 'DAI', 'USDE', 'PYUSD'];
// pairs: { 'USDC/USDT': { exchanges: { binance: { bid, ask, depthQuote } } } }
function scoreStable(symbol, data, { depegPct = 0.5 } = {}) {
  const ex = Object.entries((data && data.exchanges) || {}).filter(([, v]) => v && v.bid > 0 && v.ask > 0);
  const mids = ex.map(([, v]) => (v.bid + v.ask) / 2);
  const mid = mids.length ? mids.reduce((a, b) => a + b, 0) / mids.length : null;
  const depth = ex.reduce((s, [, v]) => s + (v.depthQuote || 0), 0);
  const devPct = mid == null ? null : Math.abs(mid - 1) * 100;
  const n = ex.length;
  // 0–100: corretoras (até 40), profundidade (até 40, log), proximidade de 1,00 (até 20)
  const score = mid == null ? 0 : Math.round(Math.min(n, 5) * 8 + Math.min(40, Math.max(0, Math.log10(Math.max(depth, 1)) - 3) * 10) + Math.max(0, 20 - devPct * 40));
  return { symbol, exchanges: n, depthQuote: Math.round(depth), mid, deviationPct: devPct, depeg: devPct != null && devPct > depegPct, score };
}

// ---------- backtest sobre o histórico (sem olhar para o futuro) ----------
// records: registos de simulação com { at, id/route, symbol, buyExchange, sellExchange, amount, grossPct, netPct, fees? }
// Cada decisão usa só o registo no seu instante; custos aplicados: taxas (do registo ou feePct), slippage, fill parcial e reequilíbrio.
function backtest(records, o = {}) {
  const opt = { minNetPct: 0.10, slippagePct: 0.02, fillRatio: 0.8, feePct: 0.2, rebalancePerTrade: 0, cooldownSec: 300, priceTolBps: 2, capital: 1000, ...o };
  const rows = (records || []).filter(r => r && r.at && Number.isFinite(Number(r.grossPct)) && Number(r.amount) > 0)
    .map(r => ({ ...r, t: Date.parse(r.at) })).filter(r => Number.isFinite(r.t)).sort((a, b) => a.t - b.t);   // ordem cronológica
  const last = new Map();
  let equity = 0, peak = 0, maxDD = 0, wins = 0, losses = 0, sumW = 0, sumL = 0, costs = 0, trades = 0, skippedDup = 0, skippedMin = 0;
  const curve = [];
  for (const r of rows) {
    const key = r.route || r.id || `${r.symbol}|${r.buyExchange}>${r.sellExchange}`;
    const gross = Number(r.grossPct);
    // custo de taxas: usa o que o registo diz (gross − net − reequilíbrio registado) ou o valor por omissão
    const recFee = Number.isFinite(Number(r.netPct)) ? Math.max(gross - Number(r.netPct) - (Number(r.rebalancePct) || 0), 0) : null;
    const feePct = recFee != null ? recFee : opt.feePct;
    const expNet = gross - feePct - opt.slippagePct;                 // decisão com a informação do instante t
    if (expNet < opt.minNetPct) { skippedMin++; continue; }
    const prev = last.get(key);
    if (prev && Math.abs(gross - prev.gross) < opt.priceTolBps / 100 && r.t - prev.t < opt.cooldownSec * 1000) { skippedDup++; continue; }
    last.set(key, { gross, t: r.t });
    const amt = Number(r.amount) * opt.fillRatio;
    const pnl = amt * expNet / 100 - opt.rebalancePerTrade;
    costs += amt * (feePct + opt.slippagePct) / 100 + opt.rebalancePerTrade;
    trades++; equity += pnl;
    if (pnl > 0) { wins++; sumW += pnl; } else { losses++; sumL += pnl; }
    peak = Math.max(peak, equity); maxDD = Math.max(maxDD, peak - equity);
    curve.push({ at: r.at, equity: Math.round(equity * 1e4) / 1e4 });
  }
  const r4 = x => Math.round(x * 1e4) / 1e4;
  return { params: opt, records: rows.length, trades, skippedDuplicates: skippedDup, skippedBelowMin: skippedMin,
    netReturn: r4(equity), netReturnPct: r4(equity / opt.capital * 100), winRatePct: trades ? r4(wins / trades * 100) : 0,
    maxDrawdown: r4(maxDD), avgWin: wins ? r4(sumW / wins) : 0, avgLoss: losses ? r4(sumL / losses) : 0, totalCosts: r4(costs),
    from: rows[0] ? rows[0].at : null, to: rows.length ? rows[rows.length - 1].at : null, curve: curve.slice(-200) };
}

module.exports = { safeEqual, RateLimiter, limitMw, clientIp, redact, addSecret, refreshSecrets, patchConsole, AlertCenter, STABLE_DEFAULT, scoreStable, backtest };
