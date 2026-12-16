// JET7 2.2 — RiskShield: barreira de risco independente e pura.
// check(op, state, cfg?) → { allowed, reasons[], codes[], compensation[] }. Não lê relógio global, não guarda estado,
// não fala com corretoras: o servidor passa o estado e aplica o resultado. Serve rotas cex, triangular, maker, fiat e transferência.
// O estado evolui com as funções puras record()/engageKillSwitch()/releaseKillSwitch()/registerLegs()/resolveOrphan(),
// que devolvem um NOVO estado (o original não é alterado).
'use strict';

const ROUTE_TYPES = ['cex', 'triangular', 'maker', 'fiat', 'transfer'];
const DEFAULTS = Object.freeze({
  dailyLossLimit: 10,            // USDT; ao atingir −10 no dia (UTC) bloqueia tudo
  maxCapitalPerOp: 200,          // USDT por operação
  maxExposurePerExchange: 500,   // USDT por corretora (aberto + esta operação)
  maxSlippagePct: 0.10,          // % estimado
  maxQuoteAgeMs: 5000,           // MAX_QUOTE_AGE_MS
  maxConsecutiveLosses: 3,       // perdas seguidas → pausa
  breakerThreshold: 5,           // erros seguidos por corretora → disjuntor aberto
  breakerCooldownMs: 5 * 60000,  // depois disto passa a meio-aberto (deixa passar 1 tentativa)
  partialTolerance: 0.01         // diferença entre pernas acima de 1% = perna órfã
});
const dayUTC = t => new Date(t).toISOString().slice(0, 10);

function defaultState(now = Date.now()) {
  return { day: dayUTC(now), dailyPnl: 0, consecutiveLosses: 0, exposure: {}, breakers: {}, orphans: [], killSwitch: { active: false, reason: null, at: null } };
}
const clone = s => JSON.parse(JSON.stringify(s || defaultState()));
// muda de dia: zera P&L do dia (perdas seguidas e órfãs mantêm-se)
function rollDay(state, now) { const s = clone(state); const d = dayUTC(now); if (s.day !== d) { s.day = d; s.dailyPnl = 0; } return s; }

// corretoras envolvidas numa operação, em qualquer tipo de rota
function exchangesOf(op) {
  const xs = [op.exchange, op.buyExchange, op.sellExchange, op.fromExchange, op.toExchange, ...(op.exchanges || []), ...((op.legs || []).map(l => l.exchange))];
  return [...new Set(xs.filter(Boolean))];
}

function breakerState(b, now, cfg) {
  if (!b || !b.openedAt) return 'fechado';
  return now - b.openedAt >= cfg.breakerCooldownMs ? 'meio-aberto' : 'aberto';
}

// pernas de uma operação já (parcialmente) executada: alguma ficou órfã?
// legs: [{ exchange, side:'buy'|'sell', symbol, qty, filled }]. Devolve [{ exchange, side, symbol, qty }] de compensação.
function detectOrphan(op, cfg = DEFAULTS) {
  const legs = (op && op.legs) || [];
  if (legs.length < 2 || !legs.some(l => Number(l.filled) > 0)) return [];
  const comp = [];
  if (op.type === 'triangular') {
    // sequencial: a primeira etapa incompleta deixa o ativo intermédio "preso"
    for (let i = 0; i < legs.length; i++) {
      const L = legs[i], f = Number(L.filled) || 0, q = Number(L.qty) || 0;
      if (q > 0 && f < q * (1 - cfg.partialTolerance) && i > 0 && (Number(legs[i - 1].filled) || 0) > 0) {
        comp.push({ exchange: L.exchange, symbol: L.symbol, side: L.side, qty: q - f, note: `etapa ${i + 1} incompleta: ativo intermédio por converter` });
        break;
      }
    }
    return comp;
  }
  const buy = legs.filter(l => l.side === 'buy').reduce((s, l) => s + (Number(l.filled) || 0), 0);
  const sell = legs.filter(l => l.side === 'sell').reduce((s, l) => s + (Number(l.filled) || 0), 0);
  const ref = Math.max(buy, sell);
  if (ref > 0 && Math.abs(buy - sell) > ref * cfg.partialTolerance) {
    const longSide = buy > sell;   // comprou mais do que vendeu → falta vender
    const leg = legs.find(l => l.side === (longSide ? 'sell' : 'buy')) || legs[0];
    comp.push({ exchange: leg.exchange, symbol: leg.symbol || op.symbol, side: longSide ? 'sell' : 'buy', qty: Math.abs(buy - sell), note: 'perna órfã: compensar (manual ou pelo módulo de execução)' });
  }
  return comp;
}

// op: { id, type, notional (USDT), slippagePct?, quoteAgeMs? | quoteAt?, exchange|buyExchange|sellExchange|fromExchange|toExchange|exchanges, legs? }
// state: ver defaultState(). cfg: sobrepõe DEFAULTS. now: instante (para testes).
function check(op, state, cfg = {}, now = Date.now()) {
  const C = { ...DEFAULTS, ...(cfg || {}) };
  const s = rollDay(state || defaultState(now), now);
  const reasons = [], codes = [];
  const add = (code, msg) => { codes.push(code); reasons.push(msg); };
  let compensation = [];

  // 1) emergência global: bloqueia tudo, sem exceções
  if (s.killSwitch && s.killSwitch.active) add('kill_switch', `Paragem de emergência ativa${s.killSwitch.reason ? ': ' + s.killSwitch.reason : ''}`);
  if (!op || !ROUTE_TYPES.includes(op.type)) { add('route_type', `Tipo de rota desconhecido (${op && op.type})`); return { allowed: false, reasons, codes, compensation }; }

  // 2) pernas órfãs por resolver bloqueiam novas operações
  if ((s.orphans || []).length) { add('orphan_leg', `${s.orphans.length} perna(s) órfã(s) por compensar`); compensation = compensation.concat(s.orphans.map(o => o.compensation).flat()); }
  // e a própria operação, se vier com pernas executadas desequilibradas
  const own = detectOrphan(op, C);
  if (own.length) { add('partial_execution', 'Execução parcial: perna órfã nesta operação — compensar antes de continuar'); compensation = compensation.concat(own); }

  // 3) perda diária e perdas seguidas
  if (C.dailyLossLimit > 0 && s.dailyPnl <= -C.dailyLossLimit) add('daily_loss', `Perda diária ${s.dailyPnl.toFixed(4)} ≤ −${C.dailyLossLimit} USDT`);
  if (C.maxConsecutiveLosses > 0 && s.consecutiveLosses >= C.maxConsecutiveLosses) add('loss_streak', `${s.consecutiveLosses} perdas seguidas (máx. ${C.maxConsecutiveLosses})`);

  // 4) capital por operação
  const notional = Number(op.notional);
  if (!(notional > 0)) add('notional', 'Valor da operação em falta ou inválido');
  else if (notional > C.maxCapitalPerOp + 1e-9) add('capital_per_op', `Valor ${notional.toFixed(2)} > máximo por operação ${C.maxCapitalPerOp} USDT`);

  // 5) exposição e disjuntor por corretora
  const exs = exchangesOf(op);
  if (!exs.length) add('exchange', 'Operação sem corretora');
  for (const ex of exs) {
    const cur = Number((s.exposure || {})[ex]) || 0;
    if (C.maxExposurePerExchange > 0 && notional > 0 && cur + notional > C.maxExposurePerExchange + 1e-9) add('exposure', `Exposição na ${ex} passaria ${C.maxExposurePerExchange} USDT (${cur.toFixed(2)} + ${notional.toFixed(2)})`);
    if (breakerState((s.breakers || {})[ex], now, C) === 'aberto') add('circuit_breaker', `Disjuntor aberto na ${ex}`);
  }

  // 6) slippage e cotação antiga (não se aplicam a transferências entre corretoras, que não usam livro)
  if (op.type !== 'transfer') {
    const slip = Number(op.slippagePct);
    if (!Number.isFinite(slip)) add('slippage_unknown', 'Slippage estimado em falta');
    else if (Math.abs(slip) > C.maxSlippagePct) add('slippage', `Slippage ${slip.toFixed(4)}% > ${C.maxSlippagePct}%`);
    const age = op.quoteAgeMs != null ? Number(op.quoteAgeMs) : (op.quoteAt != null ? now - Number(op.quoteAt) : Infinity);
    if (!(age <= C.maxQuoteAgeMs)) add('stale_quote', `Cotação antiga (${Number.isFinite(age) ? Math.round(age) + ' ms' : 'sem hora'} > ${C.maxQuoteAgeMs} ms)`);
  }

  return { allowed: reasons.length === 0, reasons, codes: [...new Set(codes)], compensation, compensationRequired: compensation.length > 0, checkedAt: new Date(now).toISOString() };
}

// ---------- evolução do estado (puras) ----------
// resultado de uma operação: { pnl, exchanges?, notional?, closed?: true } (fecha a exposição se closed)
function record(state, result, now = Date.now()) {
  const s = rollDay(state, now);
  const pnl = Number(result && result.pnl);
  if (Number.isFinite(pnl)) { s.dailyPnl += pnl; s.consecutiveLosses = pnl < 0 ? s.consecutiveLosses + 1 : 0; }
  return s;
}
function openExposure(state, op) { const s = clone(state); for (const ex of exchangesOf(op)) s.exposure[ex] = (Number(s.exposure[ex]) || 0) + (Number(op.notional) || 0); return s; }
function closeExposure(state, op) { const s = clone(state); for (const ex of exchangesOf(op)) s.exposure[ex] = Math.max(0, (Number(s.exposure[ex]) || 0) - (Number(op.notional) || 0)); return s; }
function exchangeError(state, ex, now = Date.now(), cfg = {}) {
  const C = { ...DEFAULTS, ...cfg }, s = clone(state);
  const b = s.breakers[ex] || { fails: 0, openedAt: null };
  b.fails++; if (b.fails >= C.breakerThreshold && !b.openedAt) b.openedAt = now;
  s.breakers[ex] = b; return s;
}
function exchangeOk(state, ex) { const s = clone(state); s.breakers[ex] = { fails: 0, openedAt: null }; return s; }
function engageKillSwitch(state, reason = 'manual', now = Date.now()) { const s = clone(state); s.killSwitch = { active: true, reason, at: new Date(now).toISOString() }; return s; }
function releaseKillSwitch(state) { const s = clone(state); s.killSwitch = { active: false, reason: null, at: null }; return s; }
// regista as pernas executadas; se ficar perna órfã, guarda-a no estado (bloqueia até resolveOrphan)
function registerLegs(state, op, cfg = {}) {
  const C = { ...DEFAULTS, ...cfg }, s = clone(state);
  const comp = detectOrphan(op, C);
  if (comp.length) s.orphans.push({ opId: op.id, type: op.type, compensation: comp });
  return { state: s, orphan: comp.length > 0, compensation: comp };
}
function resolveOrphan(state, opId) { const s = clone(state); s.orphans = s.orphans.filter(o => o.opId !== opId); return s; }
function resetLossStreak(state) { const s = clone(state); s.consecutiveLosses = 0; return s; }

module.exports = { ROUTE_TYPES, DEFAULTS, defaultState, check, detectOrphan, exchangesOf, record, openExposure, closeExposure, exchangeError, exchangeOk,
  engageKillSwitch, releaseKillSwitch, registerLegs, resolveOrphan, resetLossStreak, breakerState };
