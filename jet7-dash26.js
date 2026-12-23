'use strict';
// JET7 2.6.0 — rotas só de leitura do histórico (paginado, filtros, resumos, CSV) e do dashboard completo.
// Tudo atrás do token do dono (middleware /api do server.js) + limite de pedidos próprio.
// Reutiliza: histórico existente (trades/history.json), operações 2.5 (jet7_exec_ops), saldos reais (cache do servidor),
// capital virtual LIVE-DEMO, estado das ligações (/api/exchange-health) e o scanner. Não cria dados novos.
const H = require('./jet7-history26');
const num = (v, d = null) => { const n = Number(v); return v === null || v === undefined || v === '' || !Number.isFinite(n) ? d : n; };
const r4 = x => (x == null || !Number.isFinite(Number(x)) ? null : (Math.round(Number(x) * 1e4) / 1e4) || 0);
const V = (value, label, note) => ({ value: value == null || (typeof value === 'number' && !Number.isFinite(value)) ? null : value, label: value == null ? 'INDISPONÍVEL' : label, note: note || null });

function configFromEnv(env = process.env) {
  const n = (v, d, lo, hi) => { const x = Number(v); return Number.isFinite(x) ? Math.min(Math.max(x, lo), hi) : d; };
  return { scanMax: n(env.HISTORY26_SCAN_MAX, 20000, 500, 50000), opsMax: n(env.HISTORY26_OPS_MAX, 2000, 100, 10000), csvMax: n(env.HISTORY26_CSV_MAX, 20000, 100, 50000),
    cacheTtlMs: n(env.HISTORY26_CACHE_SEC, 15, 2, 300) * 1000, dashDays: n(env.DASH26_DAYS, 30, 1, 365) };
}

/**
 * deps: { wrap, ip(req), limiter, csvLimiter, loadTrades({from,to,exchange,symbol,type}, cap) -> [], loadOps({from,to}, cap) -> [],
 *         dashData() -> { balances, virtual, inFlight, exchanges, opportunities, mode, version } , tzMin }
 */
function register(app, deps) {
  const cfg = { ...configFromEnv(deps.env || process.env), ...(deps.config || {}) };
  let cache = { key: '', at: 0, rows: null, truncated: false, p: null };
  const lim = (l, req, res) => {
    if (!l) return true; const r = l.hit(deps.ip(req));
    if (!r.ok) { res.setHeader('Retry-After', String(r.retryAfterSec)); res.status(429).json({ ok: false, error: 'Demasiados pedidos ao histórico. Tente daqui a pouco.' }); return false; }
    return true;
  };
  // carrega as linhas normalizadas para a janela/filtros "de base" (o resto filtra-se em memória); 1 só entrada em cache
  async function rowsFor(f) {
    const base = { from: f.from, to: f.to, exchange: f.exchange, symbol: f.symbol, type: f.type };
    const key = JSON.stringify(base);
    if (cache.key === key && cache.rows && Date.now() - cache.at < cfg.cacheTtlMs) return cache;
    if (cache.key === key && cache.p) return cache.p;
    const p = (async () => {
      const [trades, ops] = await Promise.all([deps.loadTrades(base, cfg.scanMax), deps.loadOps(base, cfg.opsMax)]);
      const rows = H.merge(trades, ops);
      return { key, at: Date.now(), rows, truncated: trades.length >= cfg.scanMax || ops.length >= cfg.opsMax, p: null };
    })();
    cache = { key, at: 0, rows: null, truncated: false, p };
    try { cache = await p; } catch (e) { cache = { key: '', at: 0, rows: null, truncated: false, p: null }; throw e; }
    return cache;
  }
  const tzOf = req => { const t = Number(req.query.tz); return Number.isFinite(t) && Math.abs(t) <= 840 ? t : (deps.tzMin != null ? deps.tzMin : 60); };
  const filtersEcho = f => ({ ...f, from: f.from != null ? new Date(f.from).toISOString() : null, to: f.to != null ? new Date(f.to).toISOString() : null });

  // GET /api/history26?from=&to=&exchange=&symbol=&stable=&status=&type=&mode=&origin=&page=&limit=
  app.get('/api/history26', deps.wrap(async (req, res) => {
    if (!lim(deps.limiter, req, res)) return;
    const f = H.parseFilters(req.query), c = await rowsFor(f), rows = H.applyFilters(c.rows, f), pg = H.paginate(rows, req.query.page, req.query.limit);
    const facets = { exchanges: [...new Set(c.rows.flatMap(r => [r.buyExchange, r.sellExchange]).filter(Boolean))].sort(), symbols: [...new Set(c.rows.map(r => r.symbol).filter(Boolean))].sort(),
      stables: [...new Set(c.rows.flatMap(r => [r.base, r.quote]).filter(x => x && !['BRL', 'EUR', 'TRY', 'USD', 'AOA'].includes(x)))].sort(), types: H.TYPES, statuses: H.STATUSES, modes: ['REAL', 'SIMULADO'] };
    const realN = rows.filter(r => r.mode === 'REAL').length;
    res.json({ ok: true, version: '2.6.0', note: 'Cada linha: REAL ou SIMULADO. Bruto, taxas, outros custos e líquido separados (null = desconhecido).', filters: filtersEcho(f), truncated: c.truncated,
      counts: { real: realN, simulated: rows.length - realN }, ...pg, facets, labels: { type: H.TYPE_LABEL, status: H.STATUS_LABEL } });
  }));
  // GET /api/history26/summary (mesmos filtros) — resumos diário/semanal/mensal, por corretora, por stablecoin, taxas, volume e curva
  app.get('/api/history26/summary', deps.wrap(async (req, res) => {
    if (!lim(deps.limiter, req, res)) return;
    const f = H.parseFilters(req.query), c = await rowsFor(f), rows = H.applyFilters(c.rows, f);
    const sc = deps.startCapital ? deps.startCapital() : {};
    res.json({ ok: true, version: '2.6.0', filters: filtersEcho(f), truncated: c.truncated, rows: rows.length, ...H.summarize(rows, { tzMin: tzOf(req), startCapital: sc }) });
  }));
  // GET /api/history26.csv (mesmos filtros) — escrito aos bocados; coluna "modo" REAL/SIMULADO; bruto/taxas/líquido separados
  app.get('/api/history26.csv', deps.wrap(async (req, res) => {
    if (!lim(deps.csvLimiter, req, res)) return;
    const f = H.parseFilters(req.query), c = await rowsFor(f), rows = H.applyFilters(c.rows, f), n = Math.min(rows.length, cfg.csvMax);
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', `attachment; filename="jet7-historico-${stamp}.csv"`);
    res.setHeader('X-JET7-Rows', String(n)); if (rows.length > n || c.truncated) res.setHeader('X-JET7-Truncated', '1');
    res.write(H.csvHeader());
    for (let i = 0; i < n; i += 500) {
      const chunk = rows.slice(i, Math.min(i + 500, n)).map(H.csvRow).join('\n') + '\n';
      if (!res.write(chunk)) await new Promise(r => res.once('drain', r));
    }
    res.end();
  }));

  // GET /api/dash26 — cartões do dashboard com dados do servidor (cada valor com etiqueta)
  app.get('/api/dash26', deps.wrap(async (req, res) => {
    if (!lim(deps.limiter, req, res)) return;
    const days = Math.min(Math.max(Number(req.query.days) || cfg.dashDays, 1), 365);
    const f = H.parseFilters({ days, status: 'todas' }), c = await rowsFor({ ...f, exchange: null, symbol: null, type: null });
    const all = H.applyFilters(c.rows, f);
    const d = await deps.dashData();
    const sc = { real: d.real && d.real.totalUsd > 0 ? d.real.totalUsd : null, sim: d.virtual && d.virtual.startUsd > 0 ? d.virtual.startUsd : (d.virtual ? d.virtual.totalUsd : null) };
    const S = H.summarize(all, { tzMin: tzOf(req), startCapital: sc, curveMax: 200 });
    const tz = tzOf(req), today = H.bucketKeys(new Date().toISOString(), tz).day;
    const todayRows = all.filter(r => H.bucketKeys(r.at, tz).day === today), T = H.summarize(todayRows, { tzMin: tz });
    const realTot = S.totals.real, simTot = S.totals.simulated;
    // saldo por corretora: real lido das corretoras (0 se 0); corretora sem chave = sem leitura
    const balances = (d.exchanges || []).map(e => {
      const b = d.real && d.real.byExchange ? d.real.byExchange[e.id] : null, err = d.realErrors ? d.realErrors[e.id] : null;
      const ok = e.keys && !err && !!d.readAt;              // só mostra 0 depois de uma leitura real com sucesso
      return { exchange: e.id, keys: !!e.keys, label: !e.keys ? 'SEM CHAVE' : err ? 'INDISPONÍVEL' : !d.readAt ? 'A LER' : 'REAL', totalUsd: ok ? r4(b ? b.totalUsd : 0) : null, freeUsd: ok ? r4(b ? b.freeUsd : 0) : null, lockedUsd: ok ? r4(b ? b.lockedUsd : 0) : null, error: err || null };
    });
    const v = d.virtual || {}, inflight = num(d.inFlightUsd, 0);
    const realCap = d.real && d.hasReal ? d.real : null;
    const perEx = S.byExchange.map(x => ({ exchange: x.exchange, real: { n: x.real.n, net: x.real.net, volume: x.real.volume, returnPct: x.real.returnPct }, simulated: { n: x.simulated.n, net: x.simulated.net, volume: x.simulated.volume, returnPct: x.simulated.returnPct }, asBuy: x.asBuy, asSell: x.asSell }));
    res.json({ ok: true, version: d.version, at: new Date().toISOString(), days, mode: d.mode, truncated: c.truncated,
      note: 'Valores REAIS e SIMULADOS são mostrados separados e nunca somados. Capital virtual = LIVE-DEMO.',
      balances: { label: 'REAL', list: balances, totalUsd: V(realCap ? r4(realCap.totalUsd) : (balances.some(b => b.label === 'REAL') ? 0 : null), 'REAL', d.readAt ? 'lido às ' + d.readAt : 'sem leitura ainda'), readAt: d.readAt || null },
      capital: {
        real: { available: V(realCap ? r4(realCap.freeUsd) : (balances.some(b => b.label === 'REAL') ? 0 : null), 'REAL', 'livre nas corretoras'), committed: V(realCap ? r4(realCap.lockedUsd) : (balances.some(b => b.label === 'REAL') ? 0 : null), 'REAL', 'em ordens abertas nas corretoras') },
        virtual: { label: 'SIMULADO', tag: 'LIVE-DEMO', total: V(r4(v.totalUsd), 'SIMULADO', 'capital virtual LIVE-DEMO'), available: V(r4(Math.max(0, num(v.freeUsd, 0) - inflight)), 'SIMULADO', 'virtual livre'), committed: V(r4(num(v.lockedUsd, 0) + inflight), 'SIMULADO', 'virtual em operações em curso') } },
      profit: {
        realized: { ...V(r4(S.realized.net || 0), 'REAL', S.realized.note), today: r4(T.realized.net || 0), n: S.realized.n },
        unrealized: { ...V(r4(num(d.unrealizedReal, 0)), 'REAL', 'posições reais abertas (0 sem operações reais)') },
        simulated: { ...V(r4(simTot.net), 'SIMULADO', `operações simuladas (${days} d) — não é lucro realizado`), today: r4(T.totals.simulated.net), n: simTot.n, gross: simTot.gross, fees: simTot.fees },
        estimated: d.estimatedNow != null ? { ...V(r4(d.estimatedNow), 'SIMULADO', 'ESTIMADO: melhor rota agora (antes de executar)') } : V(null) },
      returnPct: { real: V(realCap && realCap.totalUsd > 0 ? r4((S.realized.net || 0) / realCap.totalUsd * 100) : (S.realized.n ? null : 0), 'REAL', 'lucro realizado / capital real'),
        simulated: V(sc.sim > 0 ? r4(simTot.net / sc.sim * 100) : null, 'SIMULADO', 'lucro simulado / capital virtual LIVE-DEMO'), simulatedOnVolume: V(simTot.returnPct, 'SIMULADO', 'lucro simulado / volume simulado') },
      opportunities: d.opportunities || { total: V(null), executable: V(null) },
      operations: { real: V(realTot.n, 'REAL', `${days} d`), simulated: V(simTot.n, 'SIMULADO', `${days} d`), today: { real: T.totals.real.n, simulated: T.totals.simulated.n }, cancelled: S.cancelled, statusCount: S.statusCount },
      volume: { real: V(realTot.volume, 'REAL', 'USDT'), simulated: V(simTot.volume, 'SIMULADO', 'USDT') },
      fees: { real: V(realTot.fees != null ? realTot.fees : 0, 'REAL'), simulated: V(simTot.fees, 'SIMULADO', simTot.feesUnknownN ? `${simTot.feesUnknownN} operações sem taxa conhecida` : null) },
      connections: { label: 'REAL', source: '/api/exchange-health', list: (d.exchanges || []).map(e => ({ id: e.id, status: e.status, circuit: e.circuit, health: e.health, keys: !!e.keys, latencyMs: e.latencyMs ?? null, lastQuoteAgeSec: e.lastQuoteAgeSec ?? null, feeSource: e.feeSource || null })) },
      perExchange: perEx, daily: S.daily.slice(0, 31),
      capitalCurve: { simulated: S.curve.simulated, real: S.curve.real, simStartCapital: sc.sim, realStartCapital: sc.real, note: 'Simulado: capital virtual inicial + lucro simulado acumulado. Real: só com operações reais (vazio enquanto não houver).' } });
  }));
  return { config: cfg, invalidate: () => { cache = { key: '', at: 0, rows: null, truncated: false, p: null }; } };
}
module.exports = { register, configFromEnv };
