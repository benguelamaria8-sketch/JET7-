// JET7 2.2 — armazenamento local em ficheiro (sem DATABASE_URL) com a MESMA interface de jet7-pg-migrations.createPgExtras.
// Serve a fila (jet7-queue), a auditoria, o histórico de oportunidades, os instantâneos de livros e as fotografias das stablecoins
// quando não há Postgres (ou enquanto o Postgres ainda não respondeu). O servidor arranca sempre, com ou sem BD.
// Escrita atómica (ficheiro temporário + rename). A fila é gravada de forma SÍNCRONA em cada mudança de estado:
// a passagem pending -> executing fica no disco ANTES de a execução começar (base da reconciliação depois de um reinício).
// O histórico (oportunidades/stablecoins/auditoria) é gravado em lote (debounce) e com limites de tamanho.
'use strict';
const fs = require('fs');
const path = require('path');

const QUEUE_STATES = ['pending', 'executing', 'done', 'failed', 'compensating'];
const TERMINAL = new Set(['done', 'failed']);
const clone = x => (x == null ? x : JSON.parse(JSON.stringify(x)));
const iso = (t = Date.now()) => new Date(t).toISOString();

function readJSON(f, def) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return def; } }
function writeAtomic(f, v) {
  const tmp = f + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(v), { mode: 0o600 });
  fs.renameSync(tmp, f);
}

/**
 * createLocalStore({ dir, flushMs = 2000, limits })
 *  dir: pasta de dados (DATA_DIR). Ficheiros: jet7-queue.json (fila + auditoria da fila) e jet7-history.json (resto).
 *  limits: { maxQueue, maxQueueAudit, maxAudit, maxOpp, maxStable } — tetos em memória/disco (o Render Free tem 512 MB).
 */
function createLocalStore({ dir, flushMs = 2000, limits = {} } = {}) {
  if (!dir) throw new Error('createLocalStore: falta dir');
  fs.mkdirSync(dir, { recursive: true });
  const L = { maxQueue: 5000, maxQueueAudit: 20000, maxAudit: 5000, maxOpp: 3000, maxStable: 3000, ...limits };
  const QF = path.join(dir, 'jet7-queue.json'), HF = path.join(dir, 'jet7-history.json');
  const q = readJSON(QF, null) || { seq: 0, aseq: 0, ops: [], audit: [] };
  const h = readJSON(HF, null) || { oseq: 0, sseq: 0, opp: [], stable: [], entries: [] };
  for (const k of ['ops', 'audit']) if (!Array.isArray(q[k])) q[k] = [];
  for (const k of ['opp', 'stable', 'entries']) if (!Array.isArray(h[k])) h[k] = [];
  const byId = new Map(q.ops.map(o => [o.id, o])), byKey = new Map(q.ops.map(o => [o.idemKey, o.id]));
  // 2.5.0: operações com etapas, aprovações e atividade do Autobot (ficheiro próprio, gravação síncrona nas operações)
  const XF = path.join(dir, 'jet7-ops25.json');
  const x = readJSON(XF, null) || { ops: [], approvals: [], events: [] };
  for (const k of ['ops', 'approvals', 'events']) if (!Array.isArray(x[k])) x[k] = [];
  L.maxOps25 = L.maxOps25 || 500; L.maxEvents25 = L.maxEvents25 || 500;
  const saveX = () => { if (!closed) { try { writeAtomic(XF, x); } catch (e) {} } };
  let hTimer = null, closed = false;
  const saveQ = () => { if (!closed) writeAtomic(QF, q); };
  const saveH = () => { clearTimeout(hTimer); hTimer = null; try { writeAtomic(HF, h); } catch (e) {} };
  const schedH = () => { if (!hTimer && !closed) { hTimer = setTimeout(saveH, flushMs); if (hTimer.unref) hTimer.unref(); } };

  const auditQ = (op, event, fromState, toState, data = {}) => {
    q.audit.push({ id: ++q.aseq, at: iso(), opId: op ? op.id : null, idemKey: op ? op.idemKey : null, event, from: fromState, to: toState, data: clone(data) || {} });
    if (q.audit.length > L.maxQueueAudit) q.audit.splice(0, q.audit.length - L.maxQueueAudit);
  };

  const api = {
    kind: 'file',
    async migrate() { return { version: 'file', file: path.basename(QF) }; },
    // ---------- fila ----------
    async insertOp({ idemKey, uid = '', kind = 'route', payload = {} }) {
      if (byKey.has(idemKey)) return null;
      const r = { id: ++q.seq, idemKey, uid, kind, state: 'pending', payload: clone(payload) || {}, result: null, error: null, attempts: 0, orderRefs: [], needsReconcile: false, reconcileNote: null, createdAt: iso(), updatedAt: iso(), startedAt: null, finishedAt: null };
      q.ops.push(r); byId.set(r.id, r); byKey.set(idemKey, r.id);
      auditQ(r, 'enqueue', null, 'pending');
      saveQ();
      return clone(r);
    },
    async getOp(id) { return clone(byId.get(Number(id)) || null); },
    async getOpByKey(k) { return byKey.has(k) ? clone(byId.get(byKey.get(k))) : null; },
    async transition(id, from, to, patch = {}) {
      if (!QUEUE_STATES.includes(to)) throw new Error('estado inválido: ' + to);
      const r = byId.get(Number(id)); if (!r || !from.includes(r.state)) return null;
      const prev = r.state; r.state = to;
      if (patch.result !== undefined) r.result = clone(patch.result);
      if (patch.error != null) r.error = patch.error;
      if (patch.attemptsInc) r.attempts++;
      if (patch.needsReconcile != null) r.needsReconcile = patch.needsReconcile;
      if (patch.reconcileNote != null) r.reconcileNote = patch.reconcileNote;
      if (to === 'executing' && !r.startedAt) r.startedAt = iso();
      if (TERMINAL.has(to)) r.finishedAt = iso();
      r.updatedAt = iso();
      auditQ(r, patch.event || 'transition', prev, to, patch.audit || {});
      saveQ();                                   // síncrono: o estado fica no disco antes de continuar
      return clone(r);
    },
    async setReconcile(id, needs, note, a = {}) {
      const r = byId.get(Number(id)); if (!r) return null;
      r.needsReconcile = !!needs; r.reconcileNote = note ?? null; r.updatedAt = iso();
      auditQ(r, needs ? 'reconcile_flag' : 'reconcile_clear', r.state, r.state, a);
      saveQ();
      return clone(r);
    },
    async addOrderRef(id, ref) { const r = byId.get(Number(id)); if (!r) return null; r.orderRefs.push(clone(ref)); r.updatedAt = iso(); saveQ(); return clone(r); },
    async listOps({ states = null, needsReconcile = null, limit = 500 } = {}) {
      return q.ops.filter(r => (!states || states.includes(r.state)) && (needsReconcile == null || r.needsReconcile === needsReconcile)).slice(0, limit).map(clone);
    },
    async recentKeys(limit = 5000) { return q.ops.slice(-limit).map(r => r.idemKey); },
    async addAudit({ opId = null, idemKey = null, event, fromState = null, toState = null, data = {} }) {
      if (event === 'audit_entry') { h.entries.push({ at: iso(), opId, idemKey, data: clone(data) }); if (h.entries.length > L.maxAudit) h.entries.splice(0, h.entries.length - L.maxAudit); schedH(); return; }
      q.audit.push({ id: ++q.aseq, at: iso(), opId, idemKey, event, from: fromState, to: toState, data: clone(data) || {} }); saveQ();
    },
    async listAudit({ opId = null, limit = 200 } = {}) { return q.audit.filter(a => opId == null || a.opId === opId).slice(0, limit).map(clone); },
    // entradas de auditoria por operação (jet7-audit), mais recentes primeiro
    async recentAuditEntries(limit = 2000) { return h.entries.slice(-limit).reverse().map(e => clone(e.data)); },
    // ---------- oportunidades / instantâneos / stablecoins ----------
    async addOpportunities(list) {
      list = (list || []).filter(Boolean); if (!list.length) return 0;
      for (const o of list) h.opp.push({ id: ++h.oseq, at: o.at ? iso(Date.parse(o.at)) : iso(), symbol: o.symbol || null, source: o.source || null, data: clone(o) });
      if (h.opp.length > L.maxOpp) h.opp.splice(0, h.opp.length - L.maxOpp);
      schedH(); return list.length;
    },
    async recentOpportunities({ symbol = null, limit = 200, sinceMs = null } = {}) {
      const out = [];
      for (let i = h.opp.length - 1; i >= 0 && out.length < limit; i--) { const o = h.opp[i]; if ((symbol == null || o.symbol === symbol) && (!sinceMs || Date.parse(o.at) >= sinceMs)) out.push(clone(o.data)); }
      return out;
    },
    async addStableSnapshots(list) {
      list = (list || []).filter(x => x && x.symbol); if (!list.length) return 0;
      for (const s of list) h.stable.push({ id: ++h.sseq, at: s.at ? iso(Date.parse(s.at)) : iso(), symbol: s.symbol, data: clone(s) });
      if (h.stable.length > L.maxStable) h.stable.splice(0, h.stable.length - L.maxStable);
      schedH(); return list.length;
    },
    async recentStableSnapshots({ symbol = null, limit = 200 } = {}) {
      const out = [];
      for (let i = h.stable.length - 1; i >= 0 && out.length < limit; i--) { const s = h.stable[i]; if (symbol == null || s.symbol === symbol) out.push(clone(s.data)); }
      return out;
    },
    // ---------- retenção (mesmas regras do Postgres: na fila só sai done/failed sem reconciliação pendente) ----------
    async cleanup({ auditDays = 30, oppDays = 7, stableDays = 30, queueDays = 30, maxAudit = L.maxAudit, maxOpp = L.maxOpp, maxStable = L.maxStable, maxQueue = L.maxQueue } = {}) {
      const now = Date.now(), old = (at, d) => d > 0 && Date.parse(at) < now - d * 86400000;
      const out = {};
      const cut = (arr, days, max, keep = () => false) => { const before = arr.length; let res = arr.filter(x => keep(x) || !old(x.at || x.createdAt, days)); if (max > 0 && res.length > max) { const extra = res.length - max; let n = 0; res = res.filter(x => keep(x) || n++ >= extra); } return { res, removed: before - res.length }; };
      let r = cut(h.entries, auditDays, maxAudit); h.entries = r.res; out.jet7_trade_audit = r.removed;
      r = cut(q.audit, auditDays, L.maxQueueAudit); q.audit = r.res; out.jet7_trade_audit += r.removed;
      r = cut(h.opp, oppDays, maxOpp); h.opp = r.res; out.jet7_opp_history = r.removed;
      r = cut(h.stable, stableDays, maxStable); h.stable = r.res; out.jet7_stable_snapshots = r.removed;
      const keepOp = o => !TERMINAL.has(o.state) || o.needsReconcile;
      r = cut(q.ops, queueDays, maxQueue, keepOp); q.ops = r.res; out.jet7_sim_queue = r.removed;
      byId.clear(); byKey.clear(); for (const o of q.ops) { byId.set(o.id, o); byKey.set(o.idemKey, o.id); }
      saveQ(); saveH();
      return out;
    },
    // ---------- 2.5.0 ----------
    async insertExecOp(op) {
      if (op.key && x.ops.some(o => o.key === op.key)) return null;
      if (x.ops.some(o => o.id === op.id)) return null;
      x.ops.push(clone(op)); if (x.ops.length > L.maxOps25) { const keep = x.ops.filter(o => o.state === 'em_curso' || o.needsReconcile); const rest = x.ops.filter(o => !(o.state === 'em_curso' || o.needsReconcile)); x.ops = [...rest.slice(-(L.maxOps25 - keep.length)), ...keep].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))); }
      saveX(); return clone(op);
    },
    async updateExecOp(op) { const i = x.ops.findIndex(o => o.id === op.id); if (i >= 0) x.ops[i] = clone(op); else x.ops.push(clone(op)); saveX(); },
    async getExecOp(id) { return clone(x.ops.find(o => o.id === String(id)) || null); },
    async getExecOpByKey(k) { return clone(x.ops.find(o => o.key === k) || null); },
    async listExecOps({ states = null, limit = 50 } = {}) { return x.ops.filter(o => !states || states.includes(o.state)).slice(-limit).reverse().map(clone); },
    async putApproval(a) { const i = x.approvals.findIndex(o => o.id === a.id); if (i >= 0) x.approvals[i] = clone(a); else x.approvals.push(clone(a)); if (x.approvals.length > 300) x.approvals = x.approvals.filter(o => o.state === 'pendente').concat(x.approvals.filter(o => o.state !== 'pendente').slice(-200)); saveX(); },
    async listApprovals({ states = null, limit = 100 } = {}) { return x.approvals.filter(o => !states || states.includes(o.state)).slice(-limit).reverse().map(clone); },
    async addAutobotEvent(e) { x.events.push(clone(e)); if (x.events.length > L.maxEvents25) x.events.splice(0, x.events.length - L.maxEvents25); saveX(); },
    async listAutobotEvents({ limit = 200 } = {}) { return x.events.slice(-limit).reverse().map(clone); },
    async cleanup25({ opsDays = 30, eventsDays = 7 } = {}) {
      const now = Date.now(), b = [x.ops.length, x.events.length, x.approvals.length];
      x.ops = x.ops.filter(o => o.state === 'em_curso' || o.needsReconcile || Date.parse(o.createdAt) >= now - opsDays * 86400000);
      x.events = x.events.filter(e => Date.parse(e.at) >= now - eventsDays * 86400000);
      x.approvals = x.approvals.filter(a => a.state === 'pendente' || Date.parse(a.decidedAt || a.createdAt) >= now - 7 * 86400000);
      saveX(); return { jet7_exec_ops: b[0] - x.ops.length, jet7_autobot_events: b[1] - x.events.length, jet7_autobot_approvals: b[2] - x.approvals.length };
    },
    async counts() { return { jet7_sim_queue: q.ops.length, jet7_trade_audit: q.audit.length + h.entries.length, jet7_opp_history: h.opp.length, jet7_stable_snapshots: h.stable.length }; },
    flush() { saveH(); },
    async close() { saveH(); closed = true; }
  };
  return api;
}

module.exports = { createLocalStore };
