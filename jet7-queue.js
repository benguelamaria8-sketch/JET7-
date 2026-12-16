// JET7 2.2 — fila persistente de operações simuladas.
// Estados: pending -> executing -> done | failed | compensating ; compensating -> done | failed ; pending -> failed (cancelada)
// Garantias:
//  - idempotência: a mesma chave nunca gera duas operações (Set em memória + UNIQUE na BD; a BD é a garantia final)
//  - a passagem pending->executing é gravada ANTES de executar e é condicional (UPDATE ... WHERE state='pending'):
//    só um processo/chamada consegue reclamar a operação
//  - no arranque, operações em executing/compensating ficam marcadas para reconciliação e NUNCA são re-executadas às cegas
//  - reconcileOrders(exchangeClient) decide o estado final com fetchOrder/fetchOpenOrders
'use strict';
const crypto = require('crypto');

const TRANSITIONS = {
  pending: ['executing', 'failed'],
  executing: ['done', 'failed', 'compensating'],
  compensating: ['done', 'failed'],
  done: [], failed: []
};
const TERMINAL = new Set(['done', 'failed']);
const short = e => String((e && e.message) || e || '').replace(/(apiKey|secret|signature|passphrase|token)=([^&\s"']+)/gi, '$1=***').replace(/postgres(ql)?:\/\/\S+/gi, 'postgres://***').slice(0, 300);

// clientOrderId determinístico a partir da chave: a corretora também rejeita a 2.ª ordem com o mesmo id
const clientOrderIdFor = (idemKey, leg = '') => 'j7' + crypto.createHash('sha256').update(String(idemKey) + '|' + leg).digest('hex').slice(0, 28);

// ---------- armazenamento em memória (sem DATABASE_URL) com a mesma interface que jet7-pg-migrations ----------
function createMemoryQueueStore() {
  const rows = new Map(), byKey = new Map(), audit = [];
  let seq = 0, aseq = 0;
  const clone = x => (x ? JSON.parse(JSON.stringify(x)) : null);
  const iso = () => new Date().toISOString();
  const addAudit = async ({ opId = null, idemKey = null, event, fromState = null, toState = null, data = {} }) => { audit.push({ id: ++aseq, at: iso(), opId, idemKey, event, from: fromState, to: toState, data }); };
  return {
    kind: 'memory',
    async migrate() { return { version: 'memory' }; },
    async insertOp({ idemKey, uid = '', kind = 'route', payload = {} }) {
      if (byKey.has(idemKey)) return null;
      const r = { id: ++seq, idemKey, uid, kind, state: 'pending', payload: clone(payload), result: null, error: null, attempts: 0, orderRefs: [], needsReconcile: false, reconcileNote: null, createdAt: iso(), updatedAt: iso(), startedAt: null, finishedAt: null };
      rows.set(r.id, r); byKey.set(idemKey, r.id);
      await addAudit({ opId: r.id, idemKey, event: 'enqueue', toState: 'pending' });
      return clone(r);
    },
    async getOp(id) { return clone(rows.get(Number(id))); },
    async getOpByKey(k) { return byKey.has(k) ? clone(rows.get(byKey.get(k))) : null; },
    async transition(id, from, to, patch = {}) {
      const r = rows.get(Number(id)); if (!r || !from.includes(r.state)) return null;
      const prev = r.state; r.state = to;
      if (patch.result !== undefined) r.result = clone(patch.result);
      if (patch.error != null) r.error = patch.error;
      if (patch.attemptsInc) r.attempts++;
      if (patch.needsReconcile != null) r.needsReconcile = patch.needsReconcile;
      if (patch.reconcileNote != null) r.reconcileNote = patch.reconcileNote;
      if (to === 'executing' && !r.startedAt) r.startedAt = iso();
      if (TERMINAL.has(to)) r.finishedAt = iso();
      r.updatedAt = iso();
      await addAudit({ opId: r.id, idemKey: r.idemKey, event: patch.event || 'transition', fromState: prev, toState: to, data: patch.audit || {} });
      return clone(r);
    },
    async setReconcile(id, needs, note, a = {}) {
      const r = rows.get(Number(id)); if (!r) return null;
      r.needsReconcile = !!needs; r.reconcileNote = note ?? null; r.updatedAt = iso();
      await addAudit({ opId: r.id, idemKey: r.idemKey, event: needs ? 'reconcile_flag' : 'reconcile_clear', fromState: r.state, toState: r.state, data: a });
      return clone(r);
    },
    async addOrderRef(id, ref) { const r = rows.get(Number(id)); if (!r) return null; r.orderRefs.push(clone(ref)); r.updatedAt = iso(); return clone(r); },
    async listOps({ states = null, needsReconcile = null, limit = 500 } = {}) {
      return [...rows.values()].filter(r => (!states || states.includes(r.state)) && (needsReconcile == null || r.needsReconcile === needsReconcile)).slice(0, limit).map(clone);
    },
    async recentKeys(limit = 5000) { return [...byKey.keys()].slice(-limit); },
    addAudit,
    async listAudit({ opId = null, limit = 200 } = {}) { return audit.filter(a => opId == null || a.opId === opId).slice(0, limit).map(clone); },
    async close() {}
  };
}

/**
 * createSimQueue({ store, log, maxKeysInMemory })
 *  store: createPgExtras(...) ou createMemoryQueueStore()
 */
function createSimQueue({ store, log = console, maxKeysInMemory = 20000 } = {}) {
  if (!store) store = createMemoryQueueStore();
  const keys = new Set();        // verificação rápida em memória (1.ª barreira)
  const inflight = new Set();    // ids a executar neste processo
  const stats = { enqueued: 0, duplicates: 0, done: 0, failed: 0, compensated: 0, recovered: 0, reconciled: 0 };
  let ready = false;

  const remember = k => { keys.add(k); if (keys.size > maxKeysInMemory) keys.delete(keys.values().next().value); };

  // chamar no arranque: carrega as chaves recentes e trata das operações interrompidas
  async function init() {
    for (const k of await store.recentKeys(maxKeysInMemory)) remember(k);
    const rec = await recoverOnStartup();
    ready = true;
    return rec;
  }

  // operações que estavam a meio quando o processo caiu: marcar, não executar
  async function recoverOnStartup() {
    const stuck = await store.listOps({ states: ['executing', 'compensating'], limit: 5000 });
    const out = { flagged: 0, pendingKept: 0, ids: [] };
    for (const op of stuck) {
      if (op.needsReconcile) { out.ids.push(op.id); continue; }
      await store.setReconcile(op.id, true, `interrompida em ${op.state} (reinício) — aguarda reconciliação; não re-executar`, { reason: 'startup' });
      out.flagged++; out.ids.push(op.id); stats.recovered++;
    }
    // pending = a transição para executing nunca foi gravada, logo a execução nunca começou: seguro manter na fila
    out.pendingKept = (await store.listOps({ states: ['pending'], limit: 5000 })).length;
    if (out.flagged) log.warn && log.warn(`[fila] ${out.flagged} operação(ões) interrompida(s) marcada(s) para reconciliação`);
    return out;
  }

  // { ok:true, op } | { ok:false, duplicate:true, op }
  async function enqueue({ idemKey, uid = '', kind = 'route', payload = {} }) {
    if (!idemKey || typeof idemKey !== 'string') throw new Error('idemKey obrigatória');
    if (idemKey.length > 200) throw new Error('idemKey demasiado longa');
    if (keys.has(idemKey)) { stats.duplicates++; return { ok: false, duplicate: true, layer: 'memory', op: await store.getOpByKey(idemKey) }; }
    remember(idemKey);                                   // reserva antes do await: 2 chamadas simultâneas não passam ambas
    let op;
    try { op = await store.insertOp({ idemKey, uid, kind, payload }); }
    catch (e) { keys.delete(idemKey); throw e; }
    if (!op) { stats.duplicates++; return { ok: false, duplicate: true, layer: 'db', op: await store.getOpByKey(idemKey) }; }
    stats.enqueued++;
    return { ok: true, op };
  }

  // grava uma ordem enviada à corretora (ANTES/logo após o envio) para a reconciliação a poder encontrar
  async function recordOrder(opId, ref) { return store.addOrderRef(opId, { at: new Date().toISOString(), ...ref }); }

  /**
   * run(opId, executor, { compensate })
   *  executor(op, ctx) -> resultado. ctx.recordOrder(ref), ctx.clientOrderId(leg)
   *  Erro com err.partial=true (ex.: 1.ª perna feita, 2.ª falhou) -> compensating -> compensate(op, err, ctx) -> done/failed
   */
  async function run(opId, executor, { compensate = null } = {}) {
    if (inflight.has(opId)) return { ok: false, reason: 'in_flight' };
    inflight.add(opId);
    try {
      const op = await store.transition(opId, ['pending'], 'executing', { attemptsInc: true, event: 'claim' });
      if (!op) { const cur = await store.getOp(opId); return { ok: false, reason: 'not_pending', state: cur ? cur.state : null, op: cur }; }
      const ctx = { recordOrder: ref => recordOrder(opId, ref), clientOrderId: leg => clientOrderIdFor(op.idemKey, leg) };
      let result;
      try { result = await executor(op, ctx); }
      catch (e) {
        if (e && e.partial) {
          await store.transition(opId, ['executing'], 'compensating', { error: short(e), event: 'partial_failure' });
          if (!compensate) {
            const r = await store.setReconcile(opId, true, 'falha parcial sem compensador — rever manualmente', { reason: 'partial' });
            return { ok: false, state: 'compensating', op: r };
          }
          try {
            const c = await compensate(op, e, ctx);
            const r = await store.transition(opId, ['compensating'], 'failed', { result: { compensated: true, compensation: c ?? null }, event: 'compensated' });
            stats.compensated++; stats.failed++;
            return { ok: false, state: 'failed', compensated: true, op: r };
          } catch (e2) {
            const r = await store.setReconcile(opId, true, 'compensação falhou: ' + short(e2), { reason: 'compensation_failed' });
            return { ok: false, state: 'compensating', op: r };
          }
        }
        const r = await store.transition(opId, ['executing'], 'failed', { error: short(e), event: 'fail' });
        stats.failed++;
        return { ok: false, state: 'failed', op: r };
      }
      const r = await store.transition(opId, ['executing'], 'done', { result: result ?? null, event: 'done' });
      stats.done++;
      return { ok: true, state: 'done', op: r };
    } finally { inflight.delete(opId); }
  }

  // executa as pendentes por ordem (uma de cada vez)
  async function processPending(executor, { limit = 10, compensate = null } = {}) {
    const ops = await store.listOps({ states: ['pending'], limit });
    const out = [];
    for (const op of ops) out.push(await run(op.id, executor, { compensate }));
    return out;
  }
  async function cancel(opId, why = 'cancelada') { return store.transition(opId, ['pending'], 'failed', { error: why, event: 'cancel' }); }

  /**
   * reconcileOrders(exchangeClient)
   *  exchangeClient: cliente ccxt (fetchOrder/fetchOpenOrders) ou função (exchangeId) => cliente
   *  Para cada operação marcada: consulta as ordens gravadas (fetchOrder) e procura por clientOrderId nas abertas (fetchOpenOrders).
   *  Decisão (nunca re-executa):
   *   - todas as ordens fechadas e preenchidas -> done
   *   - nenhuma preenchida (canceladas/rejeitadas/inexistentes) -> failed
   *   - preenchimento parcial ou mistura de pernas -> compensating (fica marcada, revisão manual)
   *   - alguma ainda aberta -> mantém marcada (tentar de novo mais tarde)
   *   - erro a consultar a corretora -> mantém marcada
   */
  async function reconcileOrders(exchangeClient, { limit = 200 } = {}) {
    const resolve = typeof exchangeClient === 'function' && typeof exchangeClient.fetchOrder !== 'function' ? exchangeClient : () => exchangeClient;
    const ops = await store.listOps({ needsReconcile: true, limit });
    const report = [];
    for (const op of ops) {
      const legs = [];
      let unknown = false;
      try {
        const refs = op.orderRefs || [];
        const symbols = new Set(refs.map(r => r.symbol).concat(op.payload && op.payload.symbol ? [op.payload.symbol] : []));
        const exchanges = new Set(refs.map(r => r.exchange).concat(op.payload ? [op.payload.buyExchange, op.payload.sellExchange] : []).filter(Boolean));
        for (const ref of refs) {
          const cli = resolve(ref.exchange);
          let o = null;
          if (ref.id) { try { o = await cli.fetchOrder(ref.id, ref.symbol); } catch (e) { if (!/not ?found|does not exist|unknown order|OrderNotFound/i.test(String(e && (e.name + ' ' + e.message)))) throw e; } }
          if (!o && ref.clientOrderId) {
            const open = await cli.fetchOpenOrders(ref.symbol);
            o = (open || []).find(x => x.clientOrderId === ref.clientOrderId) || null;
          }
          legs.push({ ref, order: o ? { id: o.id, status: o.status, filled: Number(o.filled) || 0, amount: Number(o.amount) || 0 } : null });
        }
        // sem ordens gravadas: procura ordens abertas com o clientOrderId determinístico (pode ter sido enviada sem chegar a ser gravada)
        if (!refs.length) {
          for (const ex of exchanges) for (const sym of symbols) {
            const open = await resolve(ex).fetchOpenOrders(sym);
            const mine = (open || []).filter(x => String(x.clientOrderId || '').startsWith('j7') && ['buy', 'sell', ''].some(l => x.clientOrderId === clientOrderIdFor(op.idemKey, l)));
            for (const o of mine) legs.push({ ref: { exchange: ex, symbol: sym, clientOrderId: o.clientOrderId }, order: { id: o.id, status: o.status, filled: Number(o.filled) || 0, amount: Number(o.amount) || 0 } });
          }
        }
      } catch (e) { unknown = true; report.push({ id: op.id, idemKey: op.idemKey, decision: 'retry_later', error: short(e) }); }
      if (unknown) continue;

      const isOpen = l => l.order && l.order.status === 'open';
      const isFull = l => l.order && l.order.status === 'closed' && l.order.amount > 0 && l.order.filled >= l.order.amount * 0.999;
      const filledSome = l => l.order && l.order.filled > 0;
      let decision, to = null, note;
      if (legs.some(isOpen)) { decision = 'open_orders'; note = 'ordens ainda abertas na corretora — reconciliar mais tarde'; }
      else if (legs.length && legs.every(isFull)) { decision = 'done'; to = 'done'; note = 'reconciliada: todas as ordens preenchidas'; }
      else if (!legs.some(filledSome)) { decision = 'failed'; to = 'failed'; note = legs.length ? 'reconciliada: nenhuma ordem preenchida' : 'reconciliada: nenhuma ordem encontrada na corretora'; }
      else { decision = 'compensating'; to = 'compensating'; note = 'reconciliada: preenchimento parcial/pernas desiguais — compensação manual necessária'; }

      const audit = { reason: 'reconcile', legs: legs.map(l => ({ exchange: l.ref.exchange, symbol: l.ref.symbol, id: l.ref.id || null, status: l.order ? l.order.status : 'not_found', filled: l.order ? l.order.filled : 0 })) };
      let updated = op;
      if (to === 'done' || to === 'failed') {
        updated = await store.transition(op.id, ['executing', 'compensating'], to, { needsReconcile: false, reconcileNote: note, event: 'reconcile', audit,
          result: to === 'done' ? { reconciled: true, legs: audit.legs } : undefined, error: to === 'failed' ? note : null });
        stats.reconciled++;
        if (to === 'done') keys.add(op.idemKey);
      } else if (to === 'compensating') {
        if (op.state !== 'compensating') await store.transition(op.id, ['executing'], 'compensating', { event: 'reconcile', audit });
        updated = await store.setReconcile(op.id, true, note, audit);
      } else {
        updated = await store.setReconcile(op.id, true, note, audit);
      }
      report.push({ id: op.id, idemKey: op.idemKey, decision, state: updated ? updated.state : op.state, legs: audit.legs });
    }
    return report;
  }

  function status() { return { ready, store: store.kind || 'pg', keysInMemory: keys.size, inflight: inflight.size, stats: { ...stats } }; }

  return { init, recoverOnStartup, enqueue, run, processPending, cancel, recordOrder, reconcileOrders, status, store, clientOrderIdFor };
}

module.exports = { createSimQueue, createMemoryQueueStore, clientOrderIdFor, TRANSITIONS };
