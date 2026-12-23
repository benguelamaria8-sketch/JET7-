'use strict';
// JET7 2.4.0 — resiliência por corretora (só leituras de mercado)
//  1) retry(): repete chamadas de LEITURA com backoff curto quando o erro é transitório
//     (timeout, rede, 403 Akamai intermitente da MEXC, 429/5xx). NUNCA usar para criar/cancelar ordens
//     nem levantamentos: repetir uma ordem pode duplicá-la.
//  2) ExchangeHealth: marca a corretora como "degradada" após N falhas dentro de uma janela de tempo
//     e volta sozinha a "ok" depois de um período sem falhas. Memória limitada (no máximo N carimbos por corretora).
//     Complementa o CircuitBreaker da 2.1 (jet7-risk), que continua a abrir com falhas SEGUIDAS.

const RETRY_NAMES = new Set(['NetworkError', 'RequestTimeout', 'DDoSProtection', 'ExchangeNotAvailable', 'RateLimitExceeded', 'OnMaintenance', 'FetchError', 'AbortError']);
const NO_RETRY_NAMES = new Set(['InvalidOrder', 'InsufficientFunds', 'BadSymbol', 'BadRequest', 'ArgumentsRequired', 'NotSupported', 'OrderNotFound', 'InvalidNonce']);
const TRANSIENT_RE = /\b(429|502|503|504|520|522|524)\b|timed?\s?out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up|network/i;
const AKAMAI_403_RE = /\b403\b[\s\S]*(akamai|access denied|forbidden|<html|cloudfront|reference\s?#)|(akamai|access denied)[\s\S]*\b403\b/i;

function errorNames(e) {
  const out = [];
  let p = e && Object.getPrototypeOf(e);
  for (let i = 0; p && i < 12; i++) { if (p.constructor && p.constructor.name) out.push(p.constructor.name); p = Object.getPrototypeOf(p); }
  if (e && e.name) out.push(e.name);
  return out;
}
function isRetryableError(e) {
  if (!e) return false;
  const names = errorNames(e), msg = String((e && e.message) || e);
  if (names.some(n => NO_RETRY_NAMES.has(n))) return false;
  if (AKAMAI_403_RE.test(msg)) return true;                         // MEXC/Bybit: bloqueio intermitente do CDN
  if (names.includes('AuthenticationError') || names.includes('PermissionDenied')) return false;   // chave errada: repetir não ajuda
  if (names.some(n => RETRY_NAMES.has(n))) return true;
  return TRANSIENT_RE.test(msg);
}
const realSleep = ms => new Promise(r => { const t = setTimeout(r, ms); if (t && t.unref) t.unref(); });
function backoffMs(attempt, baseMs, maxMs, rnd = Math.random) {
  const exp = Math.min(maxMs, baseMs * Math.pow(2, attempt));
  return Math.round(exp * (0.75 + 0.5 * rnd()));                    // ±25 % de variação para não sincronizar pedidos
}
// fn(attempt) -> Promise. Devolve o resultado ou lança o ÚLTIMO erro.
async function retry(fn, opts = {}) {
  const retries = Math.max(0, Math.min(Number(opts.retries ?? 2), 5));
  const baseMs = Math.max(0, Number(opts.baseMs ?? 250)), maxMs = Math.max(baseMs, Number(opts.maxMs ?? 1500));
  const isRetryable = opts.isRetryable || isRetryableError, sleep = opts.sleep || realSleep;
  let last;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try { return await fn(attempt); }
    catch (e) {
      last = e;
      if (attempt >= retries || !isRetryable(e)) throw e;
      if (opts.onRetry) { try { opts.onRetry(e, attempt + 1); } catch (_) {} }
      await sleep(backoffMs(attempt, baseMs, maxMs, opts.random));
    }
  }
  throw last;
}

class ExchangeHealth {
  constructor({ degradeAfter = 3, windowMs = 120000, recoverMs = 180000, now = () => Date.now() } = {}) {
    this.degradeAfter = Math.max(1, Number(degradeAfter) || 3);
    this.windowMs = Math.max(1000, Number(windowMs) || 120000);
    this.recoverMs = Math.max(1000, Number(recoverMs) || 180000);
    this.now = now; this.s = new Map(); this.retries = 0;
  }
  _g(id) { let x = this.s.get(id); if (!x) { x = { fails: [], degradedUntil: 0, degradedAt: null, lastError: null, lastErrorAt: null, okAt: null, degradations: 0, retries: 0 }; this.s.set(id, x); } return x; }
  _prune(x, t) { while (x.fails.length && t - x.fails[0] > this.windowMs) x.fails.shift(); }
  failure(id, err) {
    const x = this._g(id), t = this.now();
    x.fails.push(t); if (x.fails.length > this.degradeAfter * 2) x.fails.splice(0, x.fails.length - this.degradeAfter * 2);
    this._prune(x, t);
    x.lastError = String((err && err.message) || err || 'erro').slice(0, 160); x.lastErrorAt = t;
    if (x.fails.length >= this.degradeAfter) {
      if (!(x.degradedUntil > t)) { x.degradedAt = t; x.degradations++; }
      x.degradedUntil = t + this.recoverMs;                       // cada falha enquanto degradada prolonga o período
    }
  }
  success(id) { const x = this._g(id); x.okAt = this.now(); }
  retried(id) { this._g(id).retries++; this.retries++; }
  isDegraded(id) { const x = this.s.get(id); return !!x && x.degradedUntil > this.now(); }
  status(id) { return this.isDegraded(id) ? 'degradada' : 'ok'; }
  recentFailures(id) { const x = this.s.get(id); if (!x) return 0; this._prune(x, this.now()); return x.fails.length; }
  snapshot(id) {
    const x = this._g(id), t = this.now(); this._prune(x, t);
    const deg = x.degradedUntil > t;
    return { health: deg ? 'degradada' : 'ok', recentFailures: x.fails.length, degradedSince: deg && x.degradedAt ? new Date(x.degradedAt).toISOString() : null,
      degradedUntil: deg ? new Date(x.degradedUntil).toISOString() : null, degradations: x.degradations, retries: x.retries, lastHealthError: x.lastError };
  }
  config() { return { degradeAfter: this.degradeAfter, windowSec: Math.round(this.windowMs / 1000), recoverSec: Math.round(this.recoverMs / 1000) }; }
}
function healthFromEnv(env = process.env, now) {
  const n = (v, d) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? x : d; };
  return new ExchangeHealth({ degradeAfter: n(env.DEGRADE_AFTER, 3), windowMs: n(env.DEGRADE_WINDOW_SEC, 120) * 1000, recoverMs: n(env.DEGRADE_RECOVER_SEC, 180) * 1000, now });
}
function retryOptsFromEnv(env = process.env) {
  const n = (v, d) => { const x = Number(v); return Number.isFinite(x) && x >= 0 ? x : d; };
  return { retries: Math.min(n(env.READ_RETRIES, 2), 5), baseMs: n(env.READ_RETRY_BASE_MS, 250), maxMs: n(env.READ_RETRY_MAX_MS, 1500) };
}

module.exports = { retry, isRetryableError, backoffMs, errorNames, ExchangeHealth, healthFromEnv, retryOptsFromEnv };
