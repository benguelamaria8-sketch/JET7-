'use strict';
// JET7 2.5.0 — Autobot com 3 modos (camada por cima do Autobot existente; não o substitui):
//   monitorizacao  — só deteta, regista e (opcional) alerta. Nunca executa.
//   semiautomatico — cria pedidos de aprovação na página; aprovar/rejeitar; expiram com a idade ou se o preço mudar.
//   automatico     — executa SÓ em simulação/LIVE-DEMO e SÓ quando todos os critérios passam.
// Funções puras + um gestor pequeno de aprovações e atividade (com armazenamento injetado). Nada aqui envia ordens.
const crypto = require('crypto');

const MODES = ['monitorizacao', 'semiautomatico', 'automatico'];
const MODE_LABEL = { monitorizacao: 'Monitorização (só deteta e regista)', semiautomatico: 'Semiautomático (pede aprovação)', automatico: 'Automático (só simulação/LIVE-DEMO)' };
const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const iso = (t = Date.now()) => new Date(t).toISOString();
const clamp = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(Math.max(n, lo), hi) : d; };
function normMode(m) {
  const k = String(m || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[-_\s]/g, '');
  if (['monitorizacao', 'monitor', 'sugestao', 'monitoring'].includes(k)) return 'monitorizacao';
  if (['semiautomatico', 'semi', 'semiauto'].includes(k)) return 'semiautomatico';
  if (['automatico', 'auto', 'automatic'].includes(k)) return 'automatico';
  return null;
}

// Modo por omissão / migração da 2.4: configuração guardada sem «mode25»:
//  - havia configuração guardada e o Autobot estava ligado → 'automatico' (era o que corria: LIVE-DEMO automático em simulação)
//  - nada configurado → 'monitorizacao'
function resolveInitialMode(saved, { hadSavedConfig }) {
  const m = normMode(saved && saved.mode25);
  if (m) return { mode: m, migrated: null };
  if (hadSavedConfig && saved && saved.enabled === true) return { mode: 'automatico', migrated: '2.4: Autobot ligado (LIVE-DEMO automático em simulação) → modo automático' };
  return { mode: 'monitorizacao', migrated: hadSavedConfig ? '2.4: Autobot desligado → monitorização' : 'sem configuração → monitorização' };
}

const DEFAULTS = {
  maxDailyUsdt: 0,          // capital máximo diário (0 = sem limite próprio; o limite de perdas e a exposição continuam)
  minSpreadPct: 0,          // spread bruto mínimo (%)
  minNetPct: null,          // null = mínimo do servidor (MIN_PROFIT_PCT / filtros)
  maxConcurrent: null,      // null = limite de risco (MAX_CONCURRENT_ORDERS, 1)
  lossLimitUsdt: null,      // null = limite de perda diária do risco (10 USDT). Só pode ser IGUAL ou MAIS apertado
  stables: [],              // [] = todas as do servidor
  maxSlippagePct: null,     // null = filtro do servidor
  minLiquidityUsdt: null,   // null = filtro do servidor (MIN_DEPTH_QUOTE)
  maxDataAgeMs: null,       // null = MAX_QUOTE_AGE_MS
  alerts: true,
  approvalTtlSec: 60,
  approvalPriceTolBps: 5
};
// valida a parte 2.5 da configuração (o resto continua em sanitizeAutobot do servidor)
function sanitize25(c = {}, prev = {}, ctx = {}) {
  const o = { ...DEFAULTS, ...prev };
  if (c.mode25 != null || c.mode != null) { const m = normMode(c.mode25 != null ? c.mode25 : c.mode); if (m) o.mode25 = m; }
  if (c.maxDailyUsdt != null) o.maxDailyUsdt = clamp(c.maxDailyUsdt, 0, 1e7, 0);
  if (c.minSpreadPct != null) o.minSpreadPct = clamp(c.minSpreadPct, 0, 10, 0);
  if ('minNetPct' in c) o.minNetPct = c.minNetPct === null || c.minNetPct === '' ? null : clamp(c.minNetPct, 0, 5, null);
  if ('maxConcurrent' in c) o.maxConcurrent = c.maxConcurrent === null || c.maxConcurrent === '' ? null : Math.round(clamp(c.maxConcurrent, 1, Math.max(1, num(ctx.riskMaxConcurrent, 1)), 1));
  if ('lossLimitUsdt' in c) o.lossLimitUsdt = c.lossLimitUsdt === null || c.lossLimitUsdt === '' ? null : clamp(c.lossLimitUsdt, 0, ctx.riskDailyLoss > 0 ? ctx.riskDailyLoss : 1e6, null);
  if (Array.isArray(c.stables)) o.stables = c.stables.map(x => String(x).toUpperCase()).filter(x => /^[A-Z0-9]{2,10}$/.test(x)).slice(0, 20);
  if ('maxSlippagePct' in c) o.maxSlippagePct = c.maxSlippagePct === null || c.maxSlippagePct === '' ? null : clamp(c.maxSlippagePct, 0, 5, null);
  if ('minLiquidityUsdt' in c) o.minLiquidityUsdt = c.minLiquidityUsdt === null || c.minLiquidityUsdt === '' ? null : clamp(c.minLiquidityUsdt, 0, 1e8, null);
  if ('maxDataAgeMs' in c) o.maxDataAgeMs = c.maxDataAgeMs === null || c.maxDataAgeMs === '' ? null : clamp(c.maxDataAgeMs, 500, 120000, null);
  if (typeof c.alerts === 'boolean') o.alerts = c.alerts;
  if (c.approvalTtlSec != null) o.approvalTtlSec = Math.round(clamp(c.approvalTtlSec, 15, 900, 60));
  if (c.approvalPriceTolBps != null) o.approvalPriceTolBps = clamp(c.approvalPriceTolBps, 0, 100, 5);
  return o;
}

/**
 * Critérios do modo automático (e da validação do semiautomático). Todos têm de passar.
 * o: { id, symbol, buyExchange, sellExchange, invest, netProfit, netPct, grossPct, slippagePct, depthQuote, quoteAgeMs }
 * ctx: { cfg (autobot + 2.5), minNetPctServer, maxSlippageServer, minDepthServer, maxAgeServer,
 *        balanceOk(o) -> { ok, detail }, health(id) -> 'ok'|'degradada'|'indisponivel', openOps, riskMaxConcurrent,
 *        usedTodayUsdt, pnlToday, riskDailyLoss, emergency, realOrders }
 */
function evaluate(o, ctx) {
  const c = ctx.cfg || {}, checks = [];
  const add = (id, label, ok, detail) => checks.push({ id, label, ok: !!ok, detail });
  const invest = num(o.invest, num(o.amount, 0));
  const net = num(o.netProfit, NaN), netPct = num(o.netPct, NaN);
  const minPct = c.minNetPct != null ? Math.max(num(c.minNetPct), num(ctx.minNetPctServer)) : num(ctx.minNetPctServer);
  const minUsdt = Math.max(0, num(c.minProfitUsdt, 0));
  add('emergency', 'Emergência desligada', !ctx.emergency, ctx.emergency ? 'paragem de emergência ativa' : 'ok');
  add('net_positive', 'Líquido positivo', Number.isFinite(net) && net > 0, Number.isFinite(net) ? `${net.toFixed(6)} USDT` : 'sem valor');
  add('net_min', 'Líquido ≥ mínimo', Number.isFinite(netPct) && netPct >= minPct && (!(minUsdt > 0) || net >= minUsdt), `${Number.isFinite(netPct) ? netPct.toFixed(4) : '—'}% (mín. ${minPct}%)` + (minUsdt > 0 ? ` · ${Number.isFinite(net) ? net.toFixed(4) : '—'} USDT (mín. ${minUsdt})` : ''));
  add('spread_min', 'Spread ≥ mínimo', !(num(c.minSpreadPct) > 0) || num(o.grossPct, -1) >= num(c.minSpreadPct), `${o.grossPct != null ? Number(o.grossPct).toFixed(4) : '—'}% (mín. ${num(c.minSpreadPct)}%)`);
  const bal = ctx.balanceOk ? ctx.balanceOk(o) : { ok: false, detail: 'saldo desconhecido' };
  add('balance', 'Saldo suficiente', bal && bal.ok, (bal && bal.detail) || '');
  const maxAge = c.maxDataAgeMs != null ? Math.min(num(c.maxDataAgeMs), num(ctx.maxAgeServer, 5000)) : num(ctx.maxAgeServer, 5000);
  const age = o.quoteAgeMs == null ? null : num(o.quoteAgeMs, Infinity);
  add('fresh', 'Dados frescos', age != null && age <= maxAge, age == null ? 'idade desconhecida' : `${Math.round(age)} ms (máx. ${maxAge} ms)`);
  const hb = ctx.health ? ctx.health(o.buyExchange) : 'ok', hs = ctx.health ? ctx.health(o.sellExchange) : 'ok';
  add('exchange_ok', 'Corretoras não degradadas', hb === 'ok' && hs === 'ok', `${o.buyExchange}: ${hb} · ${o.sellExchange}: ${hs}`);
  const maxSlip = c.maxSlippagePct != null ? Math.min(num(c.maxSlippagePct), num(ctx.maxSlippageServer, 0.1)) : num(ctx.maxSlippageServer, 0.1);
  const slip = o.slippagePct == null ? null : Math.abs(num(o.slippagePct));
  add('slippage', 'Slippage ≤ limite', slip != null && slip <= maxSlip, slip == null ? 'desconhecido' : `${slip.toFixed(4)}% (máx. ${maxSlip}%)`);
  const minLiq = c.minLiquidityUsdt != null ? Math.max(num(c.minLiquidityUsdt), num(ctx.minDepthServer)) : num(ctx.minDepthServer);
  const depth = o.depthQuote == null ? null : num(o.depthQuote);
  add('liquidity', 'Liquidez ≥ filtro', depth != null && depth >= minLiq && depth >= invest, depth == null ? 'desconhecida' : `${depth.toFixed(0)} (mín. ${Math.max(minLiq, invest).toFixed(0)})`);
  const maxConc = c.maxConcurrent != null ? Math.min(num(c.maxConcurrent), num(ctx.riskMaxConcurrent, 1)) : num(ctx.riskMaxConcurrent, 1);
  add('concurrency', 'Simultâneas ≤ máximo', num(ctx.openOps) < maxConc, `${num(ctx.openOps)} em curso (máx. ${maxConc})`);
  const maxDaily = num(c.maxDailyUsdt, 0), used = num(ctx.usedTodayUsdt);
  add('daily_capital', 'Capital diário', !(maxDaily > 0) || used + invest <= maxDaily + 1e-9, maxDaily > 0 ? `${used.toFixed(2)} + ${invest.toFixed(2)} (máx. ${maxDaily})` : 'sem limite próprio');
  const lossLim = c.lossLimitUsdt != null ? Math.min(num(c.lossLimitUsdt), ctx.riskDailyLoss > 0 ? num(ctx.riskDailyLoss) : Infinity) : num(ctx.riskDailyLoss);
  add('loss_limit', 'Limite de perdas', !(lossLim > 0) || num(ctx.pnlToday) > -lossLim, `P&L hoje ${num(ctx.pnlToday).toFixed(4)} (limite −${lossLim})`);
  if (Array.isArray(c.stables) && c.stables.length) { const parts = String(o.symbol || '').split('/'); add('stables', 'Stablecoins selecionadas', parts.every(p => c.stables.includes(p)), `${o.symbol} (permitidas ${c.stables.join(', ')})`); }
  if (Array.isArray(c.exchanges) && c.exchanges.length) add('exchanges', 'Corretoras selecionadas', c.exchanges.includes(o.buyExchange) && c.exchanges.includes(o.sellExchange), `${o.buyExchange}→${o.sellExchange}`);
  const failed = checks.filter(x => !x.ok);
  return { pass: failed.length === 0, checks, failed: failed.map(x => x.id), reason: failed.length ? failed.map(x => x.label + ': ' + x.detail).join('; ') : null };
}

// assinatura de preço para expirar aprovações quando o livro muda
const priceSig = o => ({ buy: num(o.buyPrice, null), sell: num(o.sellPrice, null), netPct: num(o.netPct, null) });
function priceMoved(a, b, tolBps) {
  if (!a || !b) return true;
  const d = (x, y) => (x && y ? Math.abs(x / y - 1) * 1e4 : Infinity);
  return d(a.buy, b.buy) > tolBps || d(a.sell, b.sell) > tolBps;
}

/**
 * createAutobot25({ store, log, maxEvents })
 *  store: { putApproval(a), listApprovals({ states, limit }), addAutobotEvent(e), listAutobotEvents({ limit }) } (opcional)
 */
function createAutobot25({ store = null, log = console, maxEvents = 200 } = {}) {
  const approvals = new Map(), events = [];
  const save = a => { if (store && store.putApproval) Promise.resolve(store.putApproval(JSON.parse(JSON.stringify(a)))).catch(e => log.warn && log.warn('autobot25 aprovação: ' + e.message)); };
  function event(kind, msg, data = {}) {
    const e = { id: 'ev-' + crypto.randomBytes(5).toString('hex'), at: iso(), kind, msg: String(msg).slice(0, 300), data };
    events.unshift(e); if (events.length > maxEvents) events.length = maxEvents;
    if (store && store.addAutobotEvent) Promise.resolve(store.addAutobotEvent(e)).catch(() => {});
    return e;
  }
  async function load() {
    if (!store) return;
    try { for (const a of await store.listApprovals({ states: ['pendente'], limit: 100 })) approvals.set(a.id, a); } catch (e) {}
    try { const ev = await store.listAutobotEvents({ limit: maxEvents }); for (const e of ev) if (!events.some(x => x.id === e.id)) events.push(e); events.sort((a, b) => String(b.at).localeCompare(String(a.at))); events.length = Math.min(events.length, maxEvents); } catch (e) {}
  }
  const routeKey = o => `${o.symbol}|${o.buyExchange}|${o.sellExchange}`;
  // cria pedido (um pendente por rota); devolve o pedido criado ou o existente
  function propose(o, { ttlSec = 60, evaluation = null, amount = null } = {}) {
    for (const a of approvals.values()) if (a.state === 'pendente' && a.routeKey === routeKey(o)) return { created: false, approval: a };
    const now = Date.now();
    const a = { id: 'ap-' + crypto.randomBytes(5).toString('hex'), routeKey: routeKey(o), state: 'pendente', createdAt: iso(now), expiresAt: iso(now + ttlSec * 1000),
      route: { id: o.id, symbol: o.symbol, buyExchange: o.buyExchange, sellExchange: o.sellExchange, amount: amount != null ? amount : o.amount, invest: o.invest, netProfit: o.netProfit, netPct: o.netPct, grossPct: o.grossPct, buyPrice: o.buyPrice, sellPrice: o.sellPrice, quoteAgeMs: o.quoteAgeMs },
      sig: priceSig(o), evaluation: evaluation ? { pass: evaluation.pass, failed: evaluation.failed, checks: evaluation.checks } : null, decidedAt: null, decision: null, reason: null, opId: null };
    approvals.set(a.id, a); save(a);
    event('aprovacao_criada', `Pedido de aprovação: ${o.symbol} ${o.buyExchange}→${o.sellExchange} · líquido ${num(o.netProfit).toFixed(4)} USDT`, { approvalId: a.id });
    return { created: true, approval: a };
  }
  // expira pedidos velhos ou cujo preço mudou (current(routeKey) devolve a rota atual do scanner ou null)
  function expire({ now = Date.now(), current = null, tolBps = 5 } = {}) {
    const out = [];
    for (const a of approvals.values()) {
      if (a.state !== 'pendente') continue;
      let why = null;
      if (Date.parse(a.expiresAt) <= now) why = 'expirou (idade dos dados)';
      else if (current) { const c = current(a.routeKey); if (c === null) why = 'rota deixou de aparecer no scanner'; else if (c && priceMoved(a.sig, priceSig(c), tolBps)) why = `preço mudou mais de ${tolBps} bps`; }
      if (why) { a.state = 'expirado'; a.decidedAt = iso(now); a.reason = why; save(a); out.push(a); event('aprovacao_expirada', `Pedido ${a.id} ${why}`, { approvalId: a.id }); }
    }
    for (const [id, a] of approvals) if (a.state !== 'pendente' && now - Date.parse(a.decidedAt || a.createdAt) > 3600000) approvals.delete(id);
    return out;
  }
  // decide: 'aprovar' devolve o pedido (o servidor recalcula e executa); 'rejeitar' fecha-o
  function decide(id, decision, { now = Date.now(), current = null, tolBps = 5 } = {}) {
    const a = approvals.get(id);
    if (!a) return { ok: false, code: 404, error: 'pedido não encontrado' };
    if (a.state !== 'pendente') return { ok: false, code: 409, error: 'pedido já ' + a.state, approval: a };
    expire({ now, current, tolBps });
    if (a.state !== 'pendente') return { ok: false, code: 410, error: 'pedido ' + a.reason, approval: a };
    a.decidedAt = iso(now);
    if (decision === 'rejeitar') { a.state = 'rejeitado'; a.decision = 'rejeitar'; save(a); event('aprovacao_rejeitada', `Pedido ${a.id} rejeitado`, { approvalId: a.id }); return { ok: true, approval: a }; }
    a.state = 'aprovado'; a.decision = 'aprovar'; save(a); event('aprovacao_aprovada', `Pedido ${a.id} aprovado — a recalcular e executar`, { approvalId: a.id });
    return { ok: true, approval: a, execute: true };
  }
  function attachOp(id, opId, state) { const a = approvals.get(id); if (a) { a.opId = opId; if (state) a.execState = state; save(a); } }
  function cancelAll(reason) { let n = 0; for (const a of approvals.values()) if (a.state === 'pendente') { a.state = 'cancelado'; a.decidedAt = iso(); a.reason = reason; save(a); n++; } if (n) event('aprovacoes_canceladas', `${n} pedido(s) cancelado(s): ${reason}`); return n; }
  const list = ({ all = false } = {}) => [...approvals.values()].filter(a => all || a.state === 'pendente').sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const activity = (limit = 50) => events.slice(0, Math.min(limit, maxEvents));
  return { propose, expire, decide, attachOp, cancelAll, list, activity, event, load, _approvals: approvals };
}

module.exports = { MODES, MODE_LABEL, DEFAULTS, normMode, resolveInitialMode, sanitize25, evaluate, priceSig, priceMoved, createAutobot25 };
