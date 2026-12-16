// JET7 2.2 — Auditoria: registo por operação (previsto vs executado), exportação CSV e logger JSON estruturado sem segredos.
// O modo é REAL só quando a operação enviou ordens reais; tudo o resto é SIMULADO. O lucro previsto é sempre ESTIMADO.
// Puro em memória: a persistência (ficheiro/Postgres) fica para a integração, via snapshot()/load().
'use strict';
const crypto = require('crypto');
const guard = require('./jet7-guard');

const r8 = x => (x == null || !Number.isFinite(Number(x)) ? null : Math.round(Number(x) * 1e8) / 1e8);

// id determinístico (idempotente): a mesma operação (rota + livro + janela de tempo) dá sempre o mesmo id
// p: { idempotencyKey? } ou { type, symbol, buyExchange, sellExchange, exchange, qty, bookSig, at, bucketMs = 60000 }
function opId(p = {}) {
  if (p.idempotencyKey) return 'op_' + crypto.createHash('sha256').update(String(p.idempotencyKey)).digest('hex').slice(0, 20);
  const bucket = p.at != null ? Math.floor(Number(new Date(p.at)) / (p.bucketMs || 60000)) : '';
  const parts = [p.type || 'cex', p.symbol, p.buyExchange || p.exchange, p.sellExchange || '', r8(p.qty), p.bookSig || '', bucket];
  return 'op_' + crypto.createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 20);
}
// só é REAL com indicação explícita de ordens reais
const auditMode = e => ((String(e.mode || '').toUpperCase() === 'REAL' || String(e.mode || '').toUpperCase() === 'LIVE') && e.realOrders === true ? 'REAL' : 'SIMULADO');

const legOf = x => (x ? { buyPrice: r8(x.buyPrice), sellPrice: r8(x.sellPrice), qty: r8(x.qty), fees: r8(x.fees), slippagePct: r8(x.slippagePct), pnl: r8(x.pnl) } : null);
const orderOf = o => ({ exchange: o.exchange || null, side: o.side || null, type: o.type || null, price: r8(o.price), qty: r8(o.qty), filled: r8(o.filled), avg: r8(o.avg), fee: r8(o.fee), status: o.status || null, orderId: o.orderId != null ? String(o.orderId) : null, at: o.at || null });

// entrada: { id? | idempotencyKey?, at, mode, realOrders, type, symbol, buyExchange, sellExchange, exchange, predicted: {buyPrice,sellPrice,qty,fees,slippagePct,pnl},
//            executed?: {...}, orders?: [...], status?, note? }
function buildEntry(e = {}) {
  const mode = auditMode(e);
  const predicted = legOf(e.predicted) || legOf({});
  const executed = legOf(e.executed);
  const pnlEstimated = predicted.pnl;
  const pnlRealized = executed ? executed.pnl : null;
  return {
    id: e.id || opId({ ...e, idempotencyKey: e.idempotencyKey }), at: e.at ? new Date(e.at).toISOString() : new Date().toISOString(), mode,
    type: e.type || 'cex', symbol: e.symbol || null, exchanges: [...new Set([e.buyExchange, e.sellExchange, e.exchange, ...(e.exchanges || [])].filter(Boolean))],
    buyExchange: e.buyExchange || null, sellExchange: e.sellExchange || null,
    predicted, executed, orders: (e.orders || []).map(orderOf),
    pnlEstimated, pnlEstimatedLabel: 'ESTIMADO',
    pnlRealized, pnlRealizedLabel: pnlRealized == null ? null : (mode === 'REAL' ? 'REALIZADO' : 'SIMULADO'),
    pnlDeviation: pnlRealized != null && pnlEstimated != null ? r8(pnlRealized - pnlEstimated) : null,
    slippageDeviationPct: executed && executed.slippagePct != null && predicted.slippagePct != null ? r8(executed.slippagePct - predicted.slippagePct) : null,
    status: e.status || (executed ? 'executada' : 'prevista'), note: e.note || null
  };
}

class AuditLog {
  constructor({ max = 5000 } = {}) { this.max = max; this.map = new Map(); }
  // idempotente: o mesmo id não cria segunda entrada
  record(e) {
    const entry = buildEntry(e);
    const prev = this.map.get(entry.id);
    if (prev) return { created: false, entry: prev };
    this.map.set(entry.id, entry);
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
    return { created: true, entry };
  }
  // acrescenta o executado/ordens/estado; o modo nunca passa de SIMULADO a REAL por atualização
  update(id, patch = {}) {
    const prev = this.map.get(id); if (!prev) return null;
    const merged = buildEntry({ ...prev, mode: prev.mode, realOrders: prev.mode === 'REAL', predicted: prev.predicted, executed: patch.executed || prev.executed,
      orders: [...prev.orders, ...(patch.orders || [])], status: patch.status || null, note: patch.note || prev.note, id, at: prev.at });
    this.map.set(id, merged); return merged;
  }
  get(id) { return this.map.get(id) || null; }
  list(f = {}) { return [...this.map.values()].filter(e => (!f.mode || e.mode === f.mode) && (!f.from || e.at >= f.from) && (!f.to || e.at <= f.to)); }
  toCSV(f) { return toCSV(this.list(f)); }
  snapshot() { return [...this.map.values()]; }
  load(arr) { for (const e of arr || []) if (e && e.id && !this.map.has(e.id)) this.map.set(e.id, e); return this.map.size; }
}

// ---------- CSV ----------
const CSV_COLS = ['id', 'at', 'mode', 'type', 'symbol', 'buyExchange', 'sellExchange', 'status',
  'pred_qty', 'pred_buyPrice', 'pred_sellPrice', 'pred_fees', 'pred_slippagePct', 'pnlEstimated', 'pnlEstimatedLabel',
  'exec_qty', 'exec_buyPrice', 'exec_sellPrice', 'exec_fees', 'exec_slippagePct', 'pnlRealized', 'pnlRealizedLabel', 'pnlDeviation', 'orders'];
function csvCell(v) {
  if (v == null) return '';
  let s = typeof v === 'number' ? String(v) : String(v);
  if (typeof v === 'string' && /^[=+@\t\r]|^-(?![\d.])/.test(s)) s = "'" + s;      // evita injeção de fórmulas no Excel
  return /[",\n\r;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function toCSV(entries) {
  const rows = [CSV_COLS.join(',')];
  for (const e of entries || []) {
    const p = e.predicted || {}, x = e.executed || {};
    const orders = (e.orders || []).map(o => `${o.exchange}:${o.side}:${o.type || ''}:${o.qty == null ? '' : o.qty}@${o.price == null ? '' : o.price}:${o.filled == null ? '' : o.filled}:${o.status || ''}:${o.orderId || ''}`).join(' | ');
    const vals = [e.id, e.at, e.mode, e.type, e.symbol, e.buyExchange, e.sellExchange, e.status, p.qty, p.buyPrice, p.sellPrice, p.fees, p.slippagePct, e.pnlEstimated, e.pnlEstimatedLabel,
      x.qty, x.buyPrice, x.sellPrice, x.fees, x.slippagePct, e.pnlRealized, e.pnlRealizedLabel, e.pnlDeviation, orders];
    rows.push(vals.map(csvCell).join(','));
  }
  return rows.join('\n') + '\n';
}

// ---------- logger JSON estruturado sem segredos ----------
const SECRET_KEY = /(api[_-]?key|apisecret|secret|password|passwd|passphrase|token|signature|private[_-]?key|authorization|cookie|seed|mnemonic|database_url|master_key)/i;
// o: { secrets?: [valores conhecidos], maxDepth = 6 }
function mask(value, o = {}, depth = 0, seen = new WeakSet()) {
  const secrets = (o.secrets || []).filter(s => s && String(s).length >= 6).map(String).sort((a, b) => b.length - a.length);
  const str = s => { let x = guard.redact(String(s)); for (const v of secrets) if (x.includes(v)) x = x.split(v).join('***'); return x; };
  if (value == null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return str(value);
  if (value instanceof Error) return { name: value.name, message: str(value.message) };
  if (typeof value !== 'object') return str(String(value));
  if (seen.has(value)) return '[circular]';
  if (depth >= (o.maxDepth || 6)) return '[...]';
  seen.add(value);
  if (Array.isArray(value)) return value.map(v => mask(v, o, depth + 1, seen));
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEY.test(k) && v != null && v !== '' ? '***' : mask(v, o, depth + 1, seen);
  return out;
}
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
// o: { write?(linha), secrets?: [], level = 'info', base?: {}, now?() }
function createLogger(o = {}) {
  const write = o.write || (line => process.stdout.write(line + '\n'));
  const min = LEVELS[o.level || 'info'] || 20, now = o.now || (() => new Date().toISOString());
  const log = (level, event, data = {}) => {
    if ((LEVELS[level] || 20) < min) return null;
    const rec = { ts: now(), level, event: String(event), ...mask(o.base || {}, o), ...mask(data && typeof data === 'object' ? data : { msg: data }, o) };
    const line = JSON.stringify(rec); write(line); return rec;
  };
  return { log, debug: (e, d) => log('debug', e, d), info: (e, d) => log('info', e, d), warn: (e, d) => log('warn', e, d), error: (e, d) => log('error', e, d) };
}

module.exports = { opId, auditMode, buildEntry, AuditLog, CSV_COLS, csvCell, toCSV, mask, createLogger };
