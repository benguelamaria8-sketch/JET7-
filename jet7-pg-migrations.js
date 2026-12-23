// JET7 2.2 — migrações ADITIVAS (só CREATE TABLE/INDEX IF NOT EXISTS) e acesso às tabelas novas.
// Não altera nada de storage-pg.js nem das tabelas existentes. Todas as queries são parametrizadas.
// Tabelas: jet7_sim_queue, jet7_trade_audit, jet7_opp_history, jet7_stable_snapshots (+ jet7_schema_migrations, registo).
'use strict';
const { Pool } = require('pg');

const QUEUE_STATES = ['pending', 'executing', 'done', 'failed', 'compensating'];
const SCHEMA_VERSION = '2.5.0-a1';   // 2.5.0: + jet7_exec_ops, jet7_autobot_approvals, jet7_autobot_events (só CREATE ... IF NOT EXISTS)

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS jet7_schema_migrations (
     version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`,
  // fila de operações simuladas. idem_key UNIQUE = impossível duplicar a mesma operação, mesmo com 2 processos
  `CREATE TABLE IF NOT EXISTS jet7_sim_queue (
     id bigserial PRIMARY KEY,
     idem_key text NOT NULL,
     uid text NOT NULL DEFAULT '',
     kind text NOT NULL DEFAULT 'route',
     state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','executing','done','failed','compensating')),
     payload jsonb NOT NULL DEFAULT '{}'::jsonb,
     result jsonb,
     error text,
     attempts integer NOT NULL DEFAULT 0,
     order_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
     needs_reconcile boolean NOT NULL DEFAULT false,
     reconcile_note text,
     created_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now(),
     started_at timestamptz,
     finished_at timestamptz)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS jet7_sim_queue_idem ON jet7_sim_queue (idem_key)`,
  `CREATE INDEX IF NOT EXISTS jet7_sim_queue_state ON jet7_sim_queue (state, created_at)`,
  `CREATE INDEX IF NOT EXISTS jet7_sim_queue_reconcile ON jet7_sim_queue (needs_reconcile) WHERE needs_reconcile`,
  // auditoria de cada mudança de estado (e eventos de reconciliação)
  `CREATE TABLE IF NOT EXISTS jet7_trade_audit (
     id bigserial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(),
     op_id bigint, idem_key text, event text NOT NULL, from_state text, to_state text,
     data jsonb NOT NULL DEFAULT '{}'::jsonb)`,
  `CREATE INDEX IF NOT EXISTS jet7_trade_audit_at ON jet7_trade_audit (at DESC)`,
  `CREATE INDEX IF NOT EXISTS jet7_trade_audit_op ON jet7_trade_audit (op_id, id)`,
  // histórico de oportunidades vistas pelo scanner
  `CREATE TABLE IF NOT EXISTS jet7_opp_history (
     id bigserial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(),
     symbol text, buy_exchange text, sell_exchange text,
     gross_pct double precision, net_pct double precision, amount double precision, source text,
     data jsonb NOT NULL DEFAULT '{}'::jsonb)`,
  `CREATE INDEX IF NOT EXISTS jet7_opp_history_at ON jet7_opp_history (at DESC)`,
  `CREATE INDEX IF NOT EXISTS jet7_opp_history_sym ON jet7_opp_history (symbol, at DESC)`,
  // fotografias periódicas das stablecoins (pontuação, desvio, profundidade)
  `CREATE TABLE IF NOT EXISTS jet7_stable_snapshots (
     id bigserial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(),
     symbol text NOT NULL, exchanges integer, mid double precision, deviation_pct double precision,
     depth_quote double precision, score integer, depeg boolean NOT NULL DEFAULT false,
     data jsonb NOT NULL DEFAULT '{}'::jsonb)`,
  `CREATE INDEX IF NOT EXISTS jet7_stable_snapshots_at ON jet7_stable_snapshots (at DESC)`,
  `CREATE INDEX IF NOT EXISTS jet7_stable_snapshots_sym ON jet7_stable_snapshots (symbol, at DESC)`,
  // ---------- 2.5.0 (aditivas) ----------
  // operações com etapas (execução 2.5): o documento completo (rota, 10 etapas, resultado) em data; op_key UNIQUE = idempotência
  `CREATE TABLE IF NOT EXISTS jet7_exec_ops (
     id text PRIMARY KEY, op_key text, state text NOT NULL, simulated boolean NOT NULL DEFAULT true, source text,
     data jsonb NOT NULL DEFAULT '{}'::jsonb, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE UNIQUE INDEX IF NOT EXISTS jet7_exec_ops_key ON jet7_exec_ops (op_key) WHERE op_key IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS jet7_exec_ops_state ON jet7_exec_ops (state, created_at DESC)`,
  // pedidos de aprovação do Autobot semiautomático
  `CREATE TABLE IF NOT EXISTS jet7_autobot_approvals (
     id text PRIMARY KEY, state text NOT NULL, data jsonb NOT NULL DEFAULT '{}'::jsonb,
     created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE INDEX IF NOT EXISTS jet7_autobot_approvals_state ON jet7_autobot_approvals (state, created_at DESC)`,
  // atividade do Autobot (deteções, aprovações, execuções, recusas, emergência)
  `CREATE TABLE IF NOT EXISTS jet7_autobot_events (
     id text PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), kind text NOT NULL, data jsonb NOT NULL DEFAULT '{}'::jsonb)`,
  `CREATE INDEX IF NOT EXISTS jet7_autobot_events_at ON jet7_autobot_events (at DESC)`
];

const safeMsg = m => String(m || '').replace(/postgres(ql)?:\/\/\S+/gi, 'postgres://***').slice(0, 200);
const num = v => (typeof v === 'number' && isFinite(v) ? v : (v != null && v !== '' && isFinite(Number(v)) ? Number(v) : null));
function cleanUrl(u) {
  try { const x = new URL(u); for (const p of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'uselibpqcompat']) x.searchParams.delete(p); return x.toString(); }
  catch { return u; }
}
const rowOp = r => r && ({
  id: Number(r.id), idemKey: r.idem_key, uid: r.uid, kind: r.kind, state: r.state, payload: r.payload, result: r.result, error: r.error,
  attempts: r.attempts, orderRefs: r.order_refs || [], needsReconcile: r.needs_reconcile, reconcileNote: r.reconcile_note,
  createdAt: r.created_at && new Date(r.created_at).toISOString(), updatedAt: r.updated_at && new Date(r.updated_at).toISOString(),
  startedAt: r.started_at ? new Date(r.started_at).toISOString() : null, finishedAt: r.finished_at ? new Date(r.finished_at).toISOString() : null
});

/**
 * createPgExtras({ pool } | { url, ssl })
 * Pode partilhar um Pool existente (recomendado no Render Free) ou criar o seu (max 2).
 */
function createPgExtras({ pool, url, ssl = true, max = 2, log = console } = {}) {
  const own = !pool;
  if (!pool) {
    if (!url) throw new Error('createPgExtras: falta pool ou url');
    pool = new Pool({ connectionString: cleanUrl(url), ssl: ssl ? { rejectUnauthorized: false } : false, max, idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000, statement_timeout: 30000, application_name: 'jet7-extras' });
    pool.on('error', e => { log.warn && log.warn('[db-extras] pool: ' + safeMsg(e.message)); });
  }
  const q = (text, params) => pool.query(text, params);

  // migração idempotente: pode correr N vezes. Um advisory lock evita 2 instâncias a migrar em simultâneo.
  async function migrate() {
    const c = await pool.connect();
    try {
      await c.query('SELECT pg_advisory_lock($1)', [727207]);
      for (const s of MIGRATIONS) await c.query(s);
      await c.query('INSERT INTO jet7_schema_migrations (version) VALUES ($1) ON CONFLICT (version) DO NOTHING', [SCHEMA_VERSION]);
    } finally {
      try { await c.query('SELECT pg_advisory_unlock($1)', [727207]); } catch (e) {}
      c.release();
    }
    return { version: SCHEMA_VERSION, statements: MIGRATIONS.length };
  }

  // ---------- fila ----------
  // devolve a linha criada, ou null se a chave já existe (o UNIQUE da BD é a garantia final)
  async function insertOp({ idemKey, uid = '', kind = 'route', payload = {} }) {
    const r = await q(`WITH ins AS (
        INSERT INTO jet7_sim_queue (idem_key, uid, kind, payload) VALUES ($1,$2,$3,$4)
        ON CONFLICT (idem_key) DO NOTHING RETURNING *),
      a AS (INSERT INTO jet7_trade_audit (op_id, idem_key, event, from_state, to_state, data)
        SELECT id, idem_key, 'enqueue', NULL, state, '{}'::jsonb FROM ins)
      SELECT * FROM ins`, [idemKey, uid, kind, JSON.stringify(payload ?? {})]);
    return rowOp(r.rows[0]) || null;
  }
  // INSERT simples (sem ON CONFLICT): usado nos testes para provar que a BD rejeita duplicados
  async function insertOpStrict({ idemKey, uid = '', kind = 'route', payload = {} }) {
    const r = await q(`INSERT INTO jet7_sim_queue (idem_key, uid, kind, payload) VALUES ($1,$2,$3,$4) RETURNING *`, [idemKey, uid, kind, JSON.stringify(payload ?? {})]);
    return rowOp(r.rows[0]);
  }
  const getOp = async id => rowOp((await q('SELECT * FROM jet7_sim_queue WHERE id=$1', [id])).rows[0]) || null;
  const getOpByKey = async k => rowOp((await q('SELECT * FROM jet7_sim_queue WHERE idem_key=$1', [k])).rows[0]) || null;
  // mudança de estado atómica e condicional (só se o estado atual estiver em `from`), com registo de auditoria na mesma instrução
  async function transition(id, from, to, patch = {}) {
    if (!QUEUE_STATES.includes(to)) throw new Error('estado inválido: ' + to);
    const r = await q(`WITH prev AS (SELECT id, state FROM jet7_sim_queue WHERE id=$1 AND state = ANY($2::text[]) FOR UPDATE),
      u AS (UPDATE jet7_sim_queue s SET state=$3,
          result = COALESCE($4::jsonb, s.result), error = COALESCE($5, s.error),
          attempts = s.attempts + $6,
          needs_reconcile = COALESCE($7, s.needs_reconcile), reconcile_note = COALESCE($8, s.reconcile_note),
          started_at = CASE WHEN $3='executing' AND s.started_at IS NULL THEN now() ELSE s.started_at END,
          finished_at = CASE WHEN $3 IN ('done','failed') THEN now() ELSE s.finished_at END,
          updated_at = now()
        FROM prev WHERE s.id = prev.id RETURNING s.*, prev.state AS prev_state),
      a AS (INSERT INTO jet7_trade_audit (op_id, idem_key, event, from_state, to_state, data)
        SELECT id, idem_key, $9, prev_state, state, $10::jsonb FROM u)
      SELECT * FROM u`,
      [id, from, to, patch.result === undefined ? null : JSON.stringify(patch.result), patch.error ?? null, patch.attemptsInc ? 1 : 0,
        patch.needsReconcile ?? null, patch.reconcileNote ?? null, patch.event || 'transition', JSON.stringify(patch.audit || {})]);
    return rowOp(r.rows[0]) || null;
  }
  // marca/desmarca reconciliação sem mudar o estado
  async function setReconcile(id, needs, note, audit = {}) {
    const r = await q(`WITH u AS (UPDATE jet7_sim_queue SET needs_reconcile=$2, reconcile_note=$3, updated_at=now() WHERE id=$1 RETURNING *),
      a AS (INSERT INTO jet7_trade_audit (op_id, idem_key, event, from_state, to_state, data) SELECT id, idem_key, $4, state, state, $5::jsonb FROM u)
      SELECT * FROM u`, [id, !!needs, note ?? null, needs ? 'reconcile_flag' : 'reconcile_clear', JSON.stringify(audit)]);
    return rowOp(r.rows[0]) || null;
  }
  async function addOrderRef(id, ref) {
    const r = await q(`UPDATE jet7_sim_queue SET order_refs = order_refs || $2::jsonb, updated_at=now() WHERE id=$1 RETURNING *`, [id, JSON.stringify([ref])]);
    return rowOp(r.rows[0]) || null;
  }
  async function listOps({ states = null, needsReconcile = null, limit = 500 } = {}) {
    const r = await q(`SELECT * FROM jet7_sim_queue WHERE ($1::text[] IS NULL OR state = ANY($1::text[])) AND ($2::boolean IS NULL OR needs_reconcile = $2)
      ORDER BY id ASC LIMIT $3`, [states, needsReconcile, Math.min(Math.max(Number(limit) || 500, 1), 5000)]);
    return r.rows.map(rowOp);
  }
  async function recentKeys(limit = 5000) {
    return (await q(`SELECT idem_key FROM jet7_sim_queue ORDER BY id DESC LIMIT $1`, [limit])).rows.map(r => r.idem_key);
  }
  async function addAudit({ opId = null, idemKey = null, event, fromState = null, toState = null, data = {} }) {
    await q(`INSERT INTO jet7_trade_audit (op_id, idem_key, event, from_state, to_state, data) VALUES ($1,$2,$3,$4,$5,$6)`,
      [opId, idemKey, event, fromState, toState, JSON.stringify(data ?? {})]);
  }
  async function listAudit({ opId = null, limit = 200 } = {}) {
    const r = await q(`SELECT id, at, op_id, idem_key, event, from_state, to_state, data FROM jet7_trade_audit WHERE ($1::bigint IS NULL OR op_id=$1)
      ORDER BY id ASC LIMIT $2`, [opId, Math.min(Math.max(Number(limit) || 200, 1), 5000)]);
    return r.rows.map(x => ({ id: Number(x.id), at: new Date(x.at).toISOString(), opId: x.op_id == null ? null : Number(x.op_id), idemKey: x.idem_key, event: x.event, from: x.from_state, to: x.to_state, data: x.data }));
  }

  // 2.2-C: entradas de auditoria por operação (jet7-audit, event='audit_entry'), mais recentes primeiro
  async function recentAuditEntries(limit = 2000) {
    const r = await q(`SELECT data FROM jet7_trade_audit WHERE event='audit_entry' ORDER BY id DESC LIMIT $1`, [Math.min(Math.max(Number(limit) || 2000, 1), 20000)]);
    return r.rows.map(x => x.data);
  }

  // ---------- oportunidades e stablecoins ----------
  async function addOpportunities(list) {
    list = (list || []).filter(Boolean); if (!list.length) return 0;
    let n = 0;
    for (let i = 0; i < list.length; i += 200) {
      const part = list.slice(i, i + 200), vals = [], params = [];
      for (const o of part) {
        const b = params.length;
        params.push(o.at ? new Date(o.at).toISOString() : new Date().toISOString(), o.symbol || null, o.buyExchange || null, o.sellExchange || null,
          num(o.grossPct), num(o.netPct), num(o.amount), o.source || null, JSON.stringify(o));
        vals.push('(' + Array.from({ length: 9 }, (_, j) => '$' + (b + j + 1)).join(',') + ')');
      }
      const r = await q(`INSERT INTO jet7_opp_history (at, symbol, buy_exchange, sell_exchange, gross_pct, net_pct, amount, source, data) VALUES ${vals.join(',')}`, params);
      n += r.rowCount || 0;
    }
    return n;
  }
  async function recentOpportunities({ symbol = null, limit = 200, sinceMs = null } = {}) {
    const r = await q(`SELECT data FROM jet7_opp_history WHERE ($1::text IS NULL OR symbol=$1) AND ($2::timestamptz IS NULL OR at >= $2)
      ORDER BY at DESC, id DESC LIMIT $3`, [symbol, sinceMs ? new Date(sinceMs).toISOString() : null, Math.min(Math.max(Number(limit) || 200, 1), 5000)]);
    return r.rows.map(x => x.data);
  }
  async function addStableSnapshots(list) {
    list = (list || []).filter(x => x && x.symbol); if (!list.length) return 0;
    const vals = [], params = [];
    for (const s of list) {
      const b = params.length;
      params.push(s.at ? new Date(s.at).toISOString() : new Date().toISOString(), s.symbol, num(s.exchanges), num(s.mid), num(s.deviationPct), num(s.depthQuote),
        num(s.score) == null ? null : Math.round(num(s.score)), !!s.depeg, JSON.stringify(s));
      vals.push('(' + Array.from({ length: 9 }, (_, j) => '$' + (b + j + 1)).join(',') + ')');
    }
    const r = await q(`INSERT INTO jet7_stable_snapshots (at, symbol, exchanges, mid, deviation_pct, depth_quote, score, depeg, data) VALUES ${vals.join(',')}`, params);
    return r.rowCount || 0;
  }
  async function recentStableSnapshots({ symbol = null, limit = 200 } = {}) {
    const r = await q(`SELECT data FROM jet7_stable_snapshots WHERE ($1::text IS NULL OR symbol=$1) ORDER BY at DESC, id DESC LIMIT $2`,
      [symbol, Math.min(Math.max(Number(limit) || 200, 1), 5000)]);
    return r.rows.map(x => x.data);
  }

  // ---------- retenção ----------
  // apaga por idade e por número máximo de linhas. Na fila só apaga operações terminadas (done/failed) e sem reconciliação pendente.
  async function cleanup({ auditDays = 30, oppDays = 7, stableDays = 30, queueDays = 30, maxAudit = 50000, maxOpp = 20000, maxStable = 20000, maxQueue = 20000 } = {}) {
    const out = {};
    const byAge = async (table, days, extra = '') => (days > 0 ? (await q(`DELETE FROM ${table} WHERE at < now() - ($1::int * interval '1 day') ${extra}`, [Math.round(days)])).rowCount : 0);
    const byCount = async (table, maxRows, extra = '') => (maxRows > 0 ? (await q(`DELETE FROM ${table} WHERE id < (SELECT id FROM ${table} ORDER BY id DESC OFFSET $1 LIMIT 1) ${extra}`, [Math.round(maxRows) - 1])).rowCount : 0);
    out.jet7_trade_audit = await byAge('jet7_trade_audit', auditDays) + await byCount('jet7_trade_audit', maxAudit);
    out.jet7_opp_history = await byAge('jet7_opp_history', oppDays) + await byCount('jet7_opp_history', maxOpp);
    out.jet7_stable_snapshots = await byAge('jet7_stable_snapshots', stableDays) + await byCount('jet7_stable_snapshots', maxStable);
    const qTerm = `AND state IN ('done','failed') AND NOT needs_reconcile`;
    out.jet7_sim_queue = (queueDays > 0 ? (await q(`DELETE FROM jet7_sim_queue WHERE created_at < now() - ($1::int * interval '1 day') ${qTerm}`, [Math.round(queueDays)])).rowCount : 0)
      + await byCount('jet7_sim_queue', maxQueue, qTerm);
    return out;
  }
  async function counts() {
    const r = await q(`SELECT (SELECT count(*) FROM jet7_sim_queue) q, (SELECT count(*) FROM jet7_trade_audit) a, (SELECT count(*) FROM jet7_opp_history) o, (SELECT count(*) FROM jet7_stable_snapshots) s`);
    const x = r.rows[0];
    return { jet7_sim_queue: +x.q, jet7_trade_audit: +x.a, jet7_opp_history: +x.o, jet7_stable_snapshots: +x.s };
  }
  // ---------- 2.5.0: operações com etapas, aprovações e atividade do Autobot ----------
  async function insertExecOp(op) {
    const r = await q(`INSERT INTO jet7_exec_ops (id, op_key, state, simulated, source, data) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING id`,
      [op.id, op.key || null, op.state, op.simulated !== false, op.source || null, JSON.stringify(op)]);
    return r.rows[0] ? op : null;
  }
  async function updateExecOp(op) {
    await q(`INSERT INTO jet7_exec_ops (id, op_key, state, simulated, source, data) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (id) DO UPDATE SET state=EXCLUDED.state, data=EXCLUDED.data, updated_at=now()`, [op.id, op.key || null, op.state, op.simulated !== false, op.source || null, JSON.stringify(op)]);
  }
  const getExecOp = async id => { const r = await q('SELECT data FROM jet7_exec_ops WHERE id=$1', [String(id)]); return r.rows[0] ? r.rows[0].data : null; };
  const getExecOpByKey = async k => { const r = await q('SELECT data FROM jet7_exec_ops WHERE op_key=$1', [String(k)]); return r.rows[0] ? r.rows[0].data : null; };
  async function listExecOps({ states = null, limit = 50 } = {}) {
    const r = await q(`SELECT data FROM jet7_exec_ops WHERE ($1::text[] IS NULL OR state = ANY($1::text[])) ORDER BY created_at DESC LIMIT $2`, [states, Math.min(Math.max(Number(limit) || 50, 1), 1000)]);
    return r.rows.map(x => x.data);
  }
  async function putApproval(a) {
    await q(`INSERT INTO jet7_autobot_approvals (id, state, data) VALUES ($1,$2,$3) ON CONFLICT (id) DO UPDATE SET state=EXCLUDED.state, data=EXCLUDED.data, updated_at=now()`, [a.id, a.state, JSON.stringify(a)]);
  }
  async function listApprovals({ states = null, limit = 100 } = {}) {
    const r = await q(`SELECT data FROM jet7_autobot_approvals WHERE ($1::text[] IS NULL OR state = ANY($1::text[])) ORDER BY created_at DESC LIMIT $2`, [states, Math.min(Math.max(Number(limit) || 100, 1), 1000)]);
    return r.rows.map(x => x.data);
  }
  async function addAutobotEvent(e) { await q(`INSERT INTO jet7_autobot_events (id, at, kind, data) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [e.id, e.at || new Date().toISOString(), e.kind, JSON.stringify(e)]); }
  async function listAutobotEvents({ limit = 200 } = {}) { const r = await q(`SELECT data FROM jet7_autobot_events ORDER BY at DESC LIMIT $1`, [Math.min(Math.max(Number(limit) || 200, 1), 2000)]); return r.rows.map(x => x.data); }
  // retenção 2.5: operações terminadas e atividade mais antigas que N dias; aprovações decididas > 7 dias
  async function cleanup25({ opsDays = 30, eventsDays = 7 } = {}) {
    const a = (await q(`DELETE FROM jet7_exec_ops WHERE created_at < now() - ($1::int * interval '1 day') AND state <> 'em_curso' AND NOT (data ? 'needsReconcile' AND (data->>'needsReconcile')::boolean)`, [Math.round(opsDays)])).rowCount;
    const b = (await q(`DELETE FROM jet7_autobot_events WHERE at < now() - ($1::int * interval '1 day')`, [Math.round(eventsDays)])).rowCount;
    const c = (await q(`DELETE FROM jet7_autobot_approvals WHERE state <> 'pendente' AND updated_at < now() - interval '7 days'`)).rowCount;
    return { jet7_exec_ops: a, jet7_autobot_events: b, jet7_autobot_approvals: c };
  }
  async function close() { if (own) await pool.end(); }

  return {
    kind: 'pg', migrate, insertOp, insertOpStrict, getOp, getOpByKey, transition, setReconcile, addOrderRef, listOps, recentKeys, addAudit, listAudit, recentAuditEntries,
    addOpportunities, recentOpportunities, addStableSnapshots, recentStableSnapshots, cleanup, counts, close, pool, query: q,
    insertExecOp, updateExecOp, getExecOp, getExecOpByKey, listExecOps, putApproval, listApprovals, addAutobotEvent, listAutobotEvents, cleanup25
  };
}

module.exports = { createPgExtras, MIGRATIONS, QUEUE_STATES, SCHEMA_VERSION };
