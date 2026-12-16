// JET7 2.1 — modos, limites de risco, idempotência, disjuntor por corretora, capital virtual e execução LIVE-DEMO.
// Nada aqui envia ordens: a execução LIVE-DEMO percorre o fluxo LIVE completo contra capital virtual e livros reais.
'use strict';
const { simulateIoc } = require('./jet7-core');

// ---------- modos ----------
// DEMO      capital virtual simples (regista a simulação e soma ao capital virtual)
// PAPER     cotações reais, sem ordens (o antigo DRY_RUN)
// LIVE_DEMO fluxo LIVE completo (saldo → preparação → IOC simulado no livro real com fills parciais → reconciliação) com capital virtual
// LIVE      ordens reais — só com DRY_RUN=false E LIVE_ARMED=true E modo escolhido LIVE
const MODES = ['DEMO', 'PAPER', 'LIVE_DEMO', 'LIVE'];
const MODE_LABEL = { DEMO: 'DEMO · capital virtual', PAPER: 'PAPEL · sem ordens', LIVE_DEMO: 'LIVE-DEMO · simulado com capital virtual', LIVE: 'LIVE · ordens reais' };
function normMode(m) { const u = String(m || '').toUpperCase().replace(/[-\s]/g, '_'); return MODES.includes(u) ? u : null; }
function liveAllowed({ dryRun, liveArmed }) { return dryRun === false && liveArmed === true; }
// devolve o modo efetivo e se pode enviar ordens reais
function resolveMode({ requested, dryRun = true, liveArmed = false, fallback = 'LIVE_DEMO' }) {
  const want = normMode(requested) || normMode(fallback) || 'PAPER';
  if (want === 'LIVE' && !liveAllowed({ dryRun, liveArmed })) {
    return { mode: normMode(fallback) === 'LIVE' ? 'LIVE_DEMO' : (normMode(fallback) || 'LIVE_DEMO'), requested: 'LIVE', realOrders: false,
      blocked: dryRun !== false ? 'LIVE bloqueado: DRY_RUN=true' : 'LIVE bloqueado: falta LIVE_ARMED=true' };
  }
  return { mode: want, requested: want, realOrders: want === 'LIVE' && liveAllowed({ dryRun, liveArmed }), blocked: null };
}

// ---------- idempotência ----------
class IdempotencyStore {
  constructor({ ttlMs = 10 * 60000, max = 5000 } = {}) { this.ttl = ttlMs; this.max = max; this.map = new Map(); }
  _gc(now) { for (const [k, v] of this.map) if (now - v.at > this.ttl) this.map.delete(k); else break; }
  // { ok: true } se a chave é nova; { ok: false, state, result } se já existe (em curso ou concluída)
  begin(key, now = Date.now()) {
    if (!key) return { ok: true, key: null };
    this._gc(now);
    const e = this.map.get(key);
    if (e) return { ok: false, state: e.state, result: e.result || null };
    this.map.set(key, { at: now, state: 'running' });
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
    return { ok: true, key };
  }
  finish(key, result) { if (!key) return; const e = this.map.get(key); if (e) { e.state = 'done'; e.result = result; } }
  release(key) { if (key) this.map.delete(key); }
  size() { return this.map.size; }
}

// ---------- limites de risco ----------
const dayUTC = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);
class RiskManager {
  constructor(cfg = {}) { this.cfg = { dailyLossLimit: 10, maxExposurePerExchange: 500, maxConcurrent: 1, ...cfg }; this.open = new Map(); this.day = dayUTC(); this.pnl = 0; this.lossHitAt = null; }
  setConfig(c) { Object.assign(this.cfg, c || {}); }
  _roll(now) { const d = dayUTC(now); if (d !== this.day) { this.day = d; this.pnl = 0; this.lossHitAt = null; } }
  exposure(ex) { let s = 0; for (const o of this.open.values()) { if (o.buyExchange === ex) s += o.notional; if (o.sellExchange === ex) s += o.notional; } return s; }
  lossLimitHit(now = Date.now()) { this._roll(now); return this.cfg.dailyLossLimit > 0 && this.pnl <= -this.cfg.dailyLossLimit; }
  canOpen(o, now = Date.now()) {
    this._roll(now);
    if (this.lossLimitHit(now)) return { ok: false, code: 'daily_loss', reason: `Limite de perda diária atingido (${this.pnl.toFixed(4)} ≤ −${this.cfg.dailyLossLimit})` };
    if (this.cfg.maxConcurrent > 0 && this.open.size >= this.cfg.maxConcurrent) return { ok: false, code: 'concurrency', reason: `Máximo de ${this.cfg.maxConcurrent} operação(ões) em simultâneo` };
    const lim = this.cfg.maxExposurePerExchange;
    if (lim > 0) for (const ex of [o.buyExchange, o.sellExchange]) if (ex && this.exposure(ex) + o.notional > lim + 1e-9) return { ok: false, code: 'exposure', reason: `Exposição na ${ex} passaria ${lim}` };
    return { ok: true };
  }
  begin(id, o) { this.open.set(id, { ...o, at: Date.now() }); }
  end(id, pnl = 0, now = Date.now()) { this.open.delete(id); this._roll(now); if (Number.isFinite(pnl)) this.pnl += pnl; if (this.lossLimitHit(now) && !this.lossHitAt) this.lossHitAt = new Date(now).toISOString(); }
  state() { this._roll(Date.now()); return { day: this.day, pnlToday: Math.round(this.pnl * 1e6) / 1e6, open: this.open.size, lossLimitHit: this.lossLimitHit(), ...this.cfg }; }
}

// ---------- disjuntor por corretora ----------
// fecha (bloqueia rotas) após `threshold` erros seguidos; tenta de novo (meio-aberto) depois de `cooldownMs`.
class CircuitBreaker {
  constructor({ threshold = 5, cooldownMs = 5 * 60000 } = {}) { this.threshold = threshold; this.cooldownMs = cooldownMs; this.s = new Map(); }
  _g(id) { let x = this.s.get(id); if (!x) { x = { fails: 0, errors: 0, ok: 0, openedAt: null, lastError: null, lastErrorAt: null, lastOkAt: null, latencyMs: null }; this.s.set(id, x); } return x; }
  success(id, latencyMs) { const x = this._g(id); x.fails = 0; x.ok++; x.openedAt = null; x.lastOkAt = Date.now(); if (latencyMs != null) x.latencyMs = Math.round(latencyMs); }
  failure(id, err) { const x = this._g(id); x.fails++; x.errors++; x.lastError = String((err && err.message) || err || 'erro').slice(0, 160); x.lastErrorAt = Date.now(); if (x.fails >= this.threshold && !x.openedAt) x.openedAt = Date.now(); }
  state(id, now = Date.now()) { const x = this._g(id); if (!x.openedAt) return 'fechado'; return now - x.openedAt >= this.cooldownMs ? 'meio-aberto' : 'aberto'; }
  isOpen(id, now = Date.now()) { return this.state(id, now) === 'aberto'; }
  snapshot(id) { const x = this._g(id); return { circuit: this.state(id), consecutiveErrors: x.fails, errorCount: x.errors, okCount: x.ok, lastOkAt: x.lastOkAt ? new Date(x.lastOkAt).toISOString() : null, lastErrorAt: x.lastErrorAt ? new Date(x.lastErrorAt).toISOString() : null, lastError: x.lastError, latencyMs: x.latencyMs }; }
}

// ---------- capital virtual (LIVE-DEMO / DEMO) ----------
class VirtualLedger {
  constructor(data) { this.bal = (data && data.bal) || {}; this.seeded = (data && data.seeded) || {}; this.events = 0; }
  get(ex, coin) { return Number((this.bal[ex] || {})[coin] || 0); }
  set(ex, coin, v) { this.bal[ex] = this.bal[ex] || {}; this.bal[ex][coin] = Math.max(Number(v) || 0, 0); }
  add(ex, coin, d) { this.set(ex, coin, this.get(ex, coin) + d); }
  // semeia uma vez por corretora/moeda (o valor inicial fica guardado em `seeded` para reequilíbrio e relatório)
  seed(ex, coin, amount) { const k = ex + '|' + coin; if (this.seeded[k] != null) return false; this.seeded[k] = amount; this.set(ex, coin, amount); return true; }
  target(ex, coin) { return Number(this.seeded[ex + '|' + coin] || 0); }
  // reequilíbrio simulado: traz `coin` de outra corretora até ao nível inicial. fee(coin, from, to, amount) -> custo na moeda
  rebalance(ex, coin, need, feeFn) {
    const want = Math.max(this.target(ex, coin), need) - this.get(ex, coin);
    if (want <= 0) return null;
    const donors = Object.keys(this.bal).filter(x => x !== ex && this.get(x, coin) > 0).sort((a, b) => this.get(b, coin) - this.get(a, coin));
    if (!donors.length) return null;
    const from = donors[0], move = Math.min(want, this.get(from, coin));
    const fee = Math.max(Number(feeFn ? feeFn(coin, from, ex, move) : 0) || 0, 0);
    if (move <= fee) return null;
    this.add(from, coin, -move); this.add(ex, coin, move - fee); this.events++;
    return { coin, from, to: ex, moved: move, fee, received: move - fee };
  }
  snapshot() { return { bal: JSON.parse(JSON.stringify(this.bal)), seeded: { ...this.seeded } }; }
  totals() { const t = {}; for (const ex of Object.keys(this.bal)) for (const [c, v] of Object.entries(this.bal[ex])) t[c] = (t[c] || 0) + Number(v || 0); return t; }
}

// ---------- execução LIVE-DEMO ----------
// Percorre o fluxo LIVE: 1 validar saldo (virtual) → 2 preparar ordens (precisão da corretora, limites IOC)
// → 3 ler livros de novo e simular as 2 ordens IOC (fills parciais pelo livro real) → 4 completar perna (sem prejuízo)
// → 5 reconciliar no capital virtual → 6 resultado para o histórico.
// p: { symbol, buyExchange, sellExchange, qty, buyLimit, sellLimit, feeBuy, feeSell, ledger, fetchBooks: async () => ({buyBook, sellBook}),
//      amountPrec?(ex, q), pricePrec?(ex, p), rebalanceFee?(coin, from, to, amount), autoRebalance?: bool }
async function liveDemoExecute(p) {
  const [base, quote] = p.symbol.split('/');
  const steps = []; const step = (s, info) => steps.push({ at: new Date().toISOString(), step: s, info });
  const L = p.ledger, rebal = [];
  const aP = p.amountPrec || ((ex, q) => q), pP = p.pricePrec || ((ex, x) => x);
  // 1) saldo
  const needQuote = () => p.qty * p.buyLimit * (1 + p.feeBuy) * 1.002;
  step('VERIFICAR SALDO', `${quote} na ${p.buyExchange}: ${L.get(p.buyExchange, quote).toFixed(4)} · ${base} na ${p.sellExchange}: ${L.get(p.sellExchange, base).toFixed(4)}`);
  // dimensiona a ordem ao saldo disponível (como faria em LIVE); só reequilibra se couber menos de metade
  const afford = () => Math.min(L.get(p.buyExchange, quote) / (p.buyLimit * (1 + p.feeBuy) * 1.002), L.get(p.sellExchange, base));
  if (p.sizeToBalance !== false && afford() < p.qty && afford() >= p.qty * 0.5) { step('AJUSTAR TAMANHO', `${p.qty} → ${afford().toFixed(6)} ${base} (saldo virtual)`); p = { ...p, qty: afford() }; }
  if (p.autoRebalance !== false) {
    if (L.get(p.buyExchange, quote) < needQuote()) { const r = L.rebalance(p.buyExchange, quote, needQuote(), p.rebalanceFee); if (r) { rebal.push(r); step('REEQUILÍBRIO SIMULADO', `${r.moved.toFixed(4)} ${quote} ${r.from}→${r.to}, custo ${r.fee.toFixed(4)}`); } }
    if (L.get(p.sellExchange, base) < p.qty) { const r = L.rebalance(p.sellExchange, base, p.qty, p.rebalanceFee); if (r) { rebal.push(r); step('REEQUILÍBRIO SIMULADO', `${r.moved.toFixed(4)} ${base} ${r.from}→${r.to}, custo ${r.fee.toFixed(4)}`); } }
  }
  // 2.2.0: o reequilíbrio cobra taxa (p.ex. 0,01 → fica 124,99 e não 125). Em vez de cancelar, a operação é
  // dimensionada a min(tamanho pedido, saldo virtual disponível por perna com margem para taxas); só cancela abaixo
  // do mínimo útil (minQty da corretora ou minNotional na moeda de cotação, 1 por omissão). A taxa continua cobrada.
  const minUseful = Math.max(Number(p.minQty) || 0, (p.minNotional != null ? Number(p.minNotional) || 0 : 1) / Math.max(p.buyLimit, 1e-12), 1e-9);
  if (p.sizeToBalance !== false && afford() < p.qty && afford() >= minUseful) {
    const q2 = afford() * (1 - 1e-9);
    step('AJUSTAR TAMANHO', `${+p.qty.toFixed(6)} → ${q2.toFixed(6)} ${base} (saldo virtual disponível${rebal.length ? ' após reequilíbrio' : ''})`);
    p = { ...p, qty: q2 };
  }
  if (p.qty < minUseful || L.get(p.buyExchange, quote) < needQuote() || L.get(p.sellExchange, base) < p.qty) {
    step('CANCELADO', 'Saldo virtual insuficiente');
    return { status: 'aborted', reason: 'saldo virtual insuficiente', steps, rebalances: rebal, filledBuy: 0, filledSell: 0, netProfit: 0 };
  }
  // 2) preparar ordens
  const amt = Math.min(Number(aP(p.buyExchange, p.qty)), Number(aP(p.sellExchange, p.qty)));
  const bl = Number(pP(p.buyExchange, p.buyLimit)), sl = Number(pP(p.sellExchange, p.sellLimit));
  if (!(amt > 0)) { step('CANCELADO', 'Quantidade abaixo da precisão mínima'); return { status: 'aborted', reason: 'quantidade inválida', steps, rebalances: rebal, filledBuy: 0, filledSell: 0, netProfit: 0 }; }
  step('PREPARAR ORDENS', `compra LIMIT IOC ${amt} ${base} ≤ ${bl} na ${p.buyExchange} · venda LIMIT IOC ${amt} ${base} ≥ ${sl} na ${p.sellExchange}`);
  // 3) livros frescos e IOC simulado
  const { buyBook, sellBook } = await p.fetchBooks();
  const b = simulateIoc(buyBook.asks, 'buy', amt, bl), s = simulateIoc(sellBook.bids, 'sell', amt, sl);
  let fb = b.filled, fs = s.filled, buyCost = b.cost, sellRev = s.cost;
  step('EXECUTAR (SIMULADO)', `compra encheu ${fb.toFixed(6)} @ ${b.avg ? b.avg.toFixed(6) : '—'} · venda encheu ${fs.toFixed(6)} @ ${s.avg ? s.avg.toFixed(6) : '—'}`);
  // 4) perna incompleta: completa sem prejuízo nos níveis que sobraram
  const extra = [];
  if ((fb > 0 || fs > 0) && Math.abs(fb - fs) > amt * 0.01) {
    if (fb > fs) {
      const floor = (buyCost / fb) * (1 + p.feeBuy) / (1 - p.feeSell);
      const w = simulateIoc(s.rest, 'sell', fb - fs, floor); fs += w.filled; sellRev += w.cost; extra.push({ side: 'sell', fix: true, filled: w.filled, price: w.avg, floor });
    } else {
      const cap = (sellRev / fs) * (1 - p.feeSell) / (1 + p.feeBuy);
      const w = simulateIoc(b.rest, 'buy', fs - fb, cap); fb += w.filled; buyCost += w.cost; extra.push({ side: 'buy', fix: true, filled: w.filled, price: w.avg, cap });
    }
    step('COMPLETAR PERNA (SIMULADO)', extra.map(x => `${x.side} +${(x.filled || 0).toFixed(6)}`).join(', '));
  }
  // 5) reconciliar no capital virtual
  const feeB = buyCost * p.feeBuy, feeS = sellRev * p.feeSell;
  L.add(p.buyExchange, quote, -(buyCost + feeB)); L.add(p.buyExchange, base, fb);
  L.add(p.sellExchange, base, -fs); L.add(p.sellExchange, quote, sellRev - feeS);
  const matched = Math.min(fb, fs);
  const pnl = matched > 0 ? (sellRev / fs - p.feeSell * sellRev / fs) * matched - (buyCost / fb + p.feeBuy * buyCost / fb) * matched : 0;
  const rebalCost = rebal.reduce((x, r) => x + (r.coin === quote ? r.fee : r.fee * (buyCost / Math.max(fb, 1e-12) || 1)), 0);
  const imbalance = fb - fs;
  const status = fb <= 0 && fs <= 0 ? 'not_filled' : Math.abs(imbalance) > amt * 0.01 ? 'partial' : 'executed';
  step('RECONCILIAR', `P&L ${pnl.toFixed(6)} ${quote}` + (Math.abs(imbalance) > 1e-9 ? ` · desequilíbrio ${imbalance.toFixed(6)} ${base}` : '') + (rebalCost ? ` · reequilíbrio ${rebalCost.toFixed(6)} ${quote}` : ''));
  return { status, amount: amt, filledBuy: fb, filledSell: fs, buyAvg: fb ? buyCost / fb : null, sellAvg: fs ? sellRev / fs : null, fees: feeB + feeS,
    netProfit: pnl - rebalCost, tradePnl: pnl, rebalanceCost: rebalCost, imbalance, rebalances: rebal, extraOrders: extra, steps };
}

module.exports = { MODES, MODE_LABEL, normMode, liveAllowed, resolveMode, IdempotencyStore, RiskManager, CircuitBreaker, VirtualLedger, liveDemoExecute, dayUTC };
