'use strict';
// JET7 2.6.0 — histórico e análise das operações (só leitura).
// Fontes: tabela/ficheiro de operações existente (trades / history.json) + operações com etapas da 2.5 (jet7_exec_ops).
// Regras de honestidade:
//  - cada linha leva modo REAL ou SIMULADO; o lucro SIMULADO nunca é somado ao REALIZADO;
//  - realizado só conta operações REAIS com resultado confirmado pelas ordens (enquanto não houver, realizado = 0);
//  - bruto, taxas, outros custos e líquido são colunas separadas; bruto nunca é apresentado como líquido;
//    quando um valor não é conhecido fica null (vazio no CSV), nunca inventado.
const { csvCell } = require('./jet7-audit');
const num = (v, d = null) => { const n = Number(v); return v === null || v === undefined || v === '' || !Number.isFinite(n) ? d : n; };
const r8 = x => (x == null || !Number.isFinite(Number(x)) ? null : (Math.round(Number(x) * 1e8) / 1e8) || 0);
const r4 = x => (x == null || !Number.isFinite(Number(x)) ? null : (Math.round(Number(x) * 1e4) / 1e4) || 0);

const TYPE_LABEL = { taker: 'simultânea (taker)', maker: 'maker', transfer: 'com transferência', triangular: 'triangular', fiat_sim: 'USDT/fiat simultânea', fiat_transfer_sim: 'USDT/fiat com transferência', rebalance: 'reequilíbrio' };
const STATUS_LABEL = { concluida: 'concluída', parcial: 'parcial', cancelada: 'cancelada', falhou: 'falhou', interrompida: 'interrompida', mantida: 'mantida (nada enviado)', em_curso: 'em curso' };
const STATUSES = Object.keys(STATUS_LABEL);
const TYPES = Object.keys(TYPE_LABEL);
const FIATS = new Set(['BRL', 'EUR', 'TRY', 'USD', 'AOA']);

// estado normalizado a partir do estado da 1.x–2.5
function statusOf(t) {
  const s = String(t.status || '');
  if (s === 'dry_run') return t.simFill === 'partial' || t.simFill === 'parcial' ? 'parcial' : 'concluida';
  if (s === 'executed') return 'concluida';
  if (s === 'partial') return 'parcial';
  if (s === 'aborted' || s === 'not_filled' || s === 'blocked') return 'cancelada';
  if (s === 'held') return 'mantida';
  if (s === 'error') return 'falhou';
  if (s === 'waiting_deposit' || s === 'held_coin' || s === 'interrupted') return 'interrompida';
  return s ? 'falhou' : 'concluida';
}
// REAL só com modo LIVE e prova de ordens reais (ids) ou resultado REALIZADO; tudo o resto é SIMULADO
function isReal(t) {
  if (t.status === 'dry_run') return false;
  const m = String(t.mode || '');
  if (m.includes('DEMO') || m === 'PAPER') return false;
  if (t.netProfitLabel === 'REALIZADO' || t.realizedProfit != null) return true;
  return Array.isArray(t.orders) && t.orders.some(o => o && o.id && !o.error);
}
const originOf = src => (/^autobot|fiat-sim|fiat-transfer-sim|scanner/.test(String(src || '')) ? 'AUTO' : 'MANUAL');

// linha normalizada a partir de um registo de "trades"
function fromTrade(t, opIndex = null) {
  if (!t || !t.at) return null;
  const type = t.type || 'taker', real = isReal(t), [base, quote] = String(t.symbol || '').split('/');
  const pv = t.preview || {}, op = opIndex && t.opId25 ? opIndex.get(t.opId25) : null, opr = (op && op.result) || {};
  const net = real && t.realizedProfit != null ? num(t.realizedProfit) : num(t.netProfit, 0);
  let gross = null, fees = null, other = null, grossSource = null;
  if (op && opr.fees != null && opr.tradePnl != null) {          // motor 2.5: P&L antes de taxas = tradePnl + taxas
    fees = num(opr.fees); other = num(opr.rebalanceCost, 0); gross = num(opr.tradePnl) + fees; grossSource = 'execução (motor 2.5)';
  } else if (pv.grossProfit != null && t.status === 'dry_run' && (type === 'taker' || type === 'transfer') && !t.simFill) {   // simulação PAPEL = previsão
    gross = num(pv.grossProfit); fees = num(pv.feesTotal); other = num(pv.slippageCost, 0) + num(pv.rebalanceCost, 0) + num(t.withdrawFee, 0); grossSource = 'previsão (livro no momento)';
  } else if (num(t.grossPct) != null) {                          // spread bruto no topo do livro × valor (estimativa; não inclui custos)
    const inv0 = num(t.amount, 0) * (FIATS.has(quote) ? 1 : num(t.buyAvg, num(t.buyPrice, 1)));
    if (inv0 > 0) { gross = inv0 * num(t.grossPct) / 100; grossSource = 'spread bruto × valor (topo do livro)'; }
    other = num(t.rebalanceCost, null) != null ? num(t.rebalanceCost) : num(t.rebalanceUsdtPerOp, null);
  }
  if (real && fees == null && Array.isArray(t.orders)) {        // real: taxas das ordens confirmadas quando a corretora as devolve
    const fc = t.orders.map(o => num(o && o.feeCost)).filter(x => x != null); if (fc.length) fees = fc.reduce((a, b) => a + b, 0);
  }
  const filled = num(t.filledBuy, null);
  const qty = filled != null && filled > 0 ? filled : num(t.amount, 0);
  const invest = num(opr.invest) != null ? num(opr.invest) : (pv.invest != null && !t.simFill ? num(pv.invest) : FIATS.has(quote) ? qty : qty * num(t.buyAvg, num(t.buyPrice, 1)));
  const status = statusOf(t);
  return { id: t.opId25 || [t.at, type, t.symbol || '', t.buyExchange || t.exchange || '', t.sellExchange || '', t.status || ''].join('|'), at: new Date(t.at).toISOString(), src: 'trades',
    type, typeLabel: TYPE_LABEL[type] || type, status, statusLabel: STATUS_LABEL[status], statusRaw: t.status || null, mode: real ? 'REAL' : 'SIMULADO', origin: originOf(t.source), source: t.source || null,
    symbol: t.symbol || null, base: base || null, quote: quote || null, buyExchange: t.buyExchange || t.exchange || null, sellExchange: t.sellExchange || t.exchange || null,
    amount: r8(qty), invest: status === 'mantida' || status === 'cancelada' && !(filled > 0) ? 0 : r8(invest),
    gross: r8(gross), fees: r8(fees), otherCosts: r8(other), net: r8(status === 'mantida' ? 0 : net), netPct: r4(num(t.netPct)),
    realized: real && (t.netProfitLabel === 'REALIZADO' || t.realizedProfit != null), grossSource, feesKnown: fees != null, opId: t.opId25 || null, sysMode: t.mode || null };
}
// operação 2.5 sem registo em trades (ex.: cancelada antes de qualquer movimento, falhou, interrompida)
function fromExecOp(op) {
  if (!op || !op.id) return null;
  const r = op.route || {}, res = op.result || {}, [base, quote] = String(r.symbol || '').split('/'), real = op.simulated === false;
  const status = STATUSES.includes(op.state) ? op.state : 'falhou';
  const fees = num(res.fees), tp = num(res.tradePnl);
  return { id: op.id, at: new Date(op.createdAt || op.updatedAt || Date.now()).toISOString(), src: 'exec_ops', type: 'taker', typeLabel: TYPE_LABEL.taker, status, statusLabel: STATUS_LABEL[status], statusRaw: op.state,
    mode: real ? 'REAL' : 'SIMULADO', origin: originOf(op.source), source: op.source || null, symbol: r.symbol || null, base: base || null, quote: quote || null,
    buyExchange: r.buyExchange || null, sellExchange: r.sellExchange || null, amount: r8(num(res.filledBuy, num(r.amount, 0))), invest: r8(num(res.invest, 0)),
    gross: fees != null && tp != null ? r8(tp + fees) : null, fees: r8(fees), otherCosts: r8(num(res.rebalanceCost)), net: r8(num(res.netProfit, 0)), netPct: null,
    realized: real && !!res.realized, grossSource: fees != null && tp != null ? 'execução (motor 2.5)' : null, feesKnown: fees != null, opId: op.id, sysMode: op.mode || null };
}
// junta as duas fontes sem contar a mesma operação duas vezes (registo em trades com opId25 = operação 2.5)
function merge(trades, ops) {
  const opIndex = new Map((ops || []).filter(o => o && o.id).map(o => [o.id, o]));
  const rows = [], seenOps = new Set(), seen = new Set();
  for (const t of trades || []) {
    const row = fromTrade(t, opIndex); if (!row) continue;
    const k = row.id + (row.opId ? '' : '#' + row.amount); if (seen.has(k)) continue; seen.add(k);
    if (row.opId) seenOps.add(row.opId);
    rows.push(row);
  }
  for (const op of ops || []) { if (!op || seenOps.has(op.id) || op.state === 'em_curso') continue; const row = fromExecOp(op); if (row) rows.push(row); }
  rows.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  return rows;
}

// filtros (validados); estado por omissão = todos exceto "mantida" (decisões sem envio, muito numerosas)
function parseFilters(q = {}) {
  const s = (v, n = 40) => (v == null ? '' : String(v).slice(0, n));
  const d = v => { const x = s(v, 30); if (!x) return null; const t = Date.parse(x.length === 10 ? x + 'T00:00:00Z' : x); return Number.isFinite(t) ? t : null; };
  const f = { from: d(q.from), to: d(q.to), exchange: s(q.exchange).toLowerCase() || null, symbol: s(q.symbol).toUpperCase() || null, stable: s(q.stable).toUpperCase() || null,
    status: s(q.status || q.estado).toLowerCase() || null, type: s(q.type || q.tipo) || null, mode: s(q.mode || q.modo).toUpperCase() || null, origin: s(q.origin).toUpperCase() || null };
  if (f.to != null && s(q.to).length === 10) f.to += 86400000 - 1;            // "até" um dia = fim desse dia
  if (f.exchange && !/^[a-z0-9]+$/.test(f.exchange)) f.exchange = null;
  if (f.symbol && !/^[A-Z0-9]+\/[A-Z0-9]+$/.test(f.symbol)) f.symbol = null;
  if (f.stable && !/^[A-Z0-9]+$/.test(f.stable)) f.stable = null;
  if (f.status && f.status !== 'todas' && !STATUSES.includes(f.status)) f.status = null;
  if (f.type && !TYPES.includes(f.type)) f.type = null;
  if (f.mode && !['REAL', 'SIMULADO'].includes(f.mode)) f.mode = null;
  if (f.origin && !['AUTO', 'MANUAL'].includes(f.origin)) f.origin = null;
  if (q.days != null && f.from == null) { const n = Number(q.days); if (n > 0 && n <= 3650) f.from = Math.floor((Date.now() - n * 86400000) / 60000) * 60000; }
  return f;
}
function applyFilters(rows, f) {
  return rows.filter(r => {
    const t = Date.parse(r.at);
    if (f.from != null && t < f.from) return false;
    if (f.to != null && t > f.to) return false;
    if (f.exchange && r.buyExchange !== f.exchange && r.sellExchange !== f.exchange) return false;
    if (f.symbol && r.symbol !== f.symbol) return false;
    if (f.stable && r.base !== f.stable && r.quote !== f.stable) return false;
    if (!f.status && r.status === 'mantida') return false;
    if (f.status && f.status !== 'todas' && r.status !== f.status) return false;
    if (f.type && r.type !== f.type) return false;
    if (f.mode && r.mode !== f.mode) return false;
    if (f.origin && r.origin !== f.origin) return false;
    return true;
  });
}
function paginate(rows, page, limit) {
  const L = Math.min(Math.max(Number(limit) || 25, 1), 100), total = rows.length, pages = Math.max(1, Math.ceil(total / L));
  const P = Math.min(Math.max(Number(page) || 1, 1), pages);
  return { page: P, limit: L, total, pages, rows: rows.slice((P - 1) * L, P * L) };
}

// ---------- análise ----------
const counted = r => (r.status === 'concluida' || r.status === 'parcial') && r.type !== 'rebalance';
function bucketKeys(at, tzMin) {
  const d = new Date(Date.parse(at) + tzMin * 60000), day = d.toISOString().slice(0, 10), month = day.slice(0, 7);
  const dow = (d.getUTCDay() + 6) % 7, mon = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - dow));   // semana começa à segunda
  return { day, week: mon.toISOString().slice(0, 10), month };
}
const emptyAgg = () => ({ n: 0, net: 0, gross: 0, grossKnownN: 0, fees: 0, feesKnownN: 0, other: 0, volume: 0, wins: 0, losses: 0 });
function add(a, r) {
  a.n++; a.net += r.net || 0; a.volume += r.invest || 0;
  if (r.gross != null) { a.gross += r.gross; a.grossKnownN++; }
  if (r.fees != null) { a.fees += r.fees; a.feesKnownN++; }
  if (r.otherCosts != null) a.other += r.otherCosts;
  if ((r.net || 0) > 0) a.wins++; else if ((r.net || 0) < 0) a.losses++;
}
function fin(a, label) {
  return { label, n: a.n, net: r8(a.net), gross: a.grossKnownN ? r8(a.gross) : null, grossKnownN: a.grossKnownN, fees: a.feesKnownN ? r8(a.fees) : null, feesKnownN: a.feesKnownN, feesUnknownN: a.n - a.feesKnownN,
    otherCosts: r8(a.other), volume: r8(a.volume), returnPct: a.volume > 0 ? r4(a.net / a.volume * 100) : null, wins: a.wins, losses: a.losses };
}
function downsample(points, max) {
  if (points.length <= max) return points;
  const out = [], step = points.length / max;
  for (let i = 0; i < max; i++) out.push(points[Math.min(points.length - 1, Math.floor((i + 1) * step) - 1)]);
  return out;
}
/**
 * summarize(rows, { tzMin=60 (WAT), curveMax=300, startCapital:{ real, sim } })
 * Devolve REAL e SIMULADO SEMPRE separados. realized.net = só operações REAIS confirmadas (0 se não houver).
 */
function summarize(rows, opts = {}) {
  const tz = num(opts.tzMin, 60), curveMax = Math.min(Math.max(num(opts.curveMax, 300), 20), 1000);
  const T = { REAL: emptyAgg(), SIMULADO: emptyAgg() }, realized = emptyAgg();
  const per = { day: new Map(), week: new Map(), month: new Map() }, byEx = new Map(), bySt = new Map(), byRoute = new Map(), byType = new Map();
  const status = {}; let cancelled = 0;
  const asc = rows.slice().sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const curve = { REAL: [], SIMULADO: [] }, cum = { REAL: 0, SIMULADO: 0 };
  for (const r of asc) {
    status[r.status] = (status[r.status] || 0) + 1;
    if (r.status === 'cancelada') cancelled++;
    if (!counted(r)) continue;
    const m = r.mode; add(T[m], r);
    if (m === 'REAL' && r.realized) add(realized, r);
    const k = bucketKeys(r.at, tz);
    for (const p of ['day', 'week', 'month']) { const key = k[p]; if (!per[p].has(key)) per[p].set(key, { REAL: emptyAgg(), SIMULADO: emptyAgg() }); add(per[p].get(key)[m], r); }
    const g = (map, key) => { if (!map.has(key)) map.set(key, { REAL: emptyAgg(), SIMULADO: emptyAgg(), asBuy: 0, asSell: 0 }); return map.get(key); };
    for (const ex of new Set([r.buyExchange, r.sellExchange].filter(Boolean))) { const e = g(byEx, ex); add(e[m], r); if (ex === r.buyExchange) e.asBuy++; if (ex === r.sellExchange) e.asSell++; }
    if (r.base || r.quote) { const coin = r.base && !FIATS.has(r.base) ? r.base : r.quote; add(g(bySt, coin)[m], r); }
    add(g(byRoute, `${r.symbol} ${r.buyExchange}→${r.sellExchange}`)[m], r);
    add(g(byType, r.type)[m], r);
    cum[m] += r.net || 0; curve[m].push([Date.parse(r.at), r8(cum[m])]);
  }
  const both = (x) => ({ real: fin(x.REAL, 'REAL'), simulated: fin(x.SIMULADO, 'SIMULADO') });
  const periods = p => [...per[p].entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1)).map(([key, v]) => ({ period: key, ...both(v) }));
  const listOf = (map, keyName) => [...map.entries()].map(([key, v]) => ({ [keyName]: key, ...both(v), ...(v.asBuy != null ? { asBuy: v.asBuy, asSell: v.asSell } : {}) }))
    .sort((a, b) => (Math.abs(b.real.net) + b.simulated.n) - (Math.abs(a.real.net) + a.simulated.n));
  const sc = opts.startCapital || {};
  const capCurve = (m, base) => downsample(curve[m], curveMax).map(([t, v]) => ({ t: new Date(t).toISOString(), cumNet: v, capital: base != null ? r8(base + v) : null }));
  return {
    note: 'REAL e SIMULADO nunca são somados. Realizado = só operações reais confirmadas pelas ordens. Bruto ≠ líquido: taxas e custos em colunas próprias.',
    totals: both(T), realized: { ...fin(realized, 'REAL'), note: realized.n ? 'lucro de ordens reais confirmadas' : 'nenhuma operação real — realizado = 0' },
    statusCount: status, cancelled,
    daily: periods('day').slice(0, 120), weekly: periods('week').slice(0, 60), monthly: periods('month').slice(0, 36),
    byExchange: listOf(byEx, 'exchange'), byStable: listOf(bySt, 'stable'), byRoute: listOf(byRoute, 'route').slice(0, 30), byType: listOf(byType, 'type'),
    curve: { real: capCurve('REAL', num(sc.real)), simulated: capCurve('SIMULADO', num(sc.sim)), realStartCapital: num(sc.real), simStartCapital: num(sc.sim),
      note: 'Lucro acumulado ao longo do tempo; "capital" = capital de partida + lucro acumulado (simulado sobre capital virtual LIVE-DEMO)' }
  };
}

// ---------- CSV ----------
const CSV_COLS = ['data_hora_utc', 'modo', 'tipo', 'origem', 'estado', 'par', 'corretora_compra', 'corretora_venda', 'quantidade', 'valor_usdt',
  'bruto', 'taxas', 'outros_custos', 'liquido', 'liquido_pct', 'realizado', 'bruto_origem', 'taxas_conhecidas', 'id_operacao', 'fonte'];
function csvRow(r) {
  return [r.at, r.mode, r.type, r.origin, r.status, r.symbol, r.buyExchange, r.sellExchange, r.amount, r.invest, r.gross, r.fees, r.otherCosts, r.net, r.netPct,
    r.mode === 'REAL' && r.realized ? 'sim' : 'não', r.grossSource, r.feesKnown ? 'sim' : 'não', r.opId, r.src].map(csvCell).join(',');
}
function csvHeader() { return '\ufeff' + CSV_COLS.join(',') + '\n'; }
function toCSV(rows) { return csvHeader() + rows.map(csvRow).join('\n') + (rows.length ? '\n' : ''); }

module.exports = { statusOf, isReal, fromTrade, fromExecOp, merge, parseFilters, applyFilters, paginate, summarize, bucketKeys, csvRow, csvHeader, toCSV, CSV_COLS, TYPE_LABEL, STATUS_LABEL, STATUSES, TYPES, downsample };
