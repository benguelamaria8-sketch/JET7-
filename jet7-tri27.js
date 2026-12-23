'use strict';
// JET7 2.7.0 — motor genérico de arbitragem triangular (3 pernas) DENTRO da mesma corretora.
// Só usa pares CONFIRMADOS pelo loadMarkets da corretora (spot, não inativos) entre os ativos de TRI27_ASSETS.
// Cada perna: taxa taker própria, profundidade real do livro (VWAP), slippage medido e reserva de slippage configurável.
// Só é "oportunidade" se o líquido final ≥ mínimo (%) e ≥ mínimo em USDT. Por omissão SÓ MONITORIZA (TRI27_MODE=monitorizar):
// com TRI27_MODE=simular regista uma simulação apenas quando TODOS os critérios do Autobot 2.5 passam.
// Este módulo NUNCA envia ordens (não chama createOrder, cancelOrder, withdraw nem transfer) — nem em modo real.

const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const r8 = x => (x == null || !Number.isFinite(x) ? null : Math.round(x * 1e8) / 1e8);

// mercados utilizáveis entre os ativos: [{ symbol, base, quote }]
function usableMarkets(markets, assets) {
  const set = new Set((assets || []).map(a => String(a).toUpperCase())), out = [];
  for (const m of Object.values(markets || {})) {
    if (!m || !m.symbol || m.spot === false || m.active === false) continue;
    const b = String(m.base || m.symbol.split('/')[0]).toUpperCase(), q = String(m.quote || m.symbol.split('/')[1]).toUpperCase();
    if (b === q || !set.has(b) || !set.has(q)) continue;
    out.push({ symbol: m.symbol, base: b, quote: q });
  }
  return out;
}
// perna from→to num mercado: comprar a base (gasta quote) ou vender a base (recebe quote)
function legOf(m, from, to) {
  if (m.quote === from && m.base === to) return { symbol: m.symbol, from, to, side: 'buy' };
  if (m.base === from && m.quote === to) return { symbol: m.symbol, from, to, side: 'sell' };
  return null;
}
// todos os ciclos fechados de 3 ativos distintos A→B→C→A (A ∈ start), com todas as combinações de mercados (ex.: KuCoin tem USDT/USDC e USDC/USDT)
function findCycles(markets, start) {
  const adj = new Map();
  const add = (a, b, m) => { const k = a + '>' + b; if (!adj.has(k)) adj.set(k, []); adj.get(k).push(legOf(m, a, b)); };
  const assets = new Set();
  for (const m of markets) { add(m.quote, m.base, m); add(m.base, m.quote, m); assets.add(m.base); assets.add(m.quote); }
  const out = [], seen = new Set();
  for (const A of start || []) {
    if (!assets.has(A)) continue;
    for (const B of assets) for (const C of assets) {
      if (B === A || C === A || B === C) continue;
      const l1 = adj.get(A + '>' + B), l2 = adj.get(B + '>' + C), l3 = adj.get(C + '>' + A);
      if (!l1 || !l2 || !l3) continue;
      for (const x of l1) for (const y of l2) for (const z of l3) {
        const id = [A, B, C, A].join('→') + '|' + [x.symbol, y.symbol, z.symbol].join(',');
        if (seen.has(id)) continue; seen.add(id);
        out.push({ id, start: A, path: [A, B, C, A], legs: [x, y, z] });
      }
    }
  }
  return out;
}
// ativos sem ciclo possível (ex.: EURC com um só mercado)
function isolatedAssets(markets, assets) {
  const deg = {}; for (const a of assets) deg[a] = new Set();
  for (const m of markets) { if (deg[m.base]) deg[m.base].add(m.quote); if (deg[m.quote]) deg[m.quote].add(m.base); }
  return Object.entries(deg).filter(([, s]) => s.size === 1).map(([a, s]) => ({ asset: a, onlyWith: [...s][0] }));
}

// executa UMA perna sobre o livro (níveis [preço, quantidade em base]); amountIn na moeda "from".
// fee: taxa taker (fração); bufferPct: reserva de slippage (%) por perna. Devolve o que sai, VWAP, topo, slippage e profundidade.
function simulateLeg(book, leg, amountIn, fee, bufferPct = 0) {
  const levels = leg.side === 'buy' ? (book && book.asks) || [] : (book && book.bids) || [];
  if (!levels.length || !(amountIn > 0)) return { ok: false, reason: 'livro vazio' };
  const top = num(levels[0][0]);
  let remaining = amountIn, outGross = 0, used = 0, depthQuote = 0, depthFrom = 0;
  // profundidade visível: em moeda de cotação e na moeda que entra nesta perna (compra: quote; venda: base)
  for (const [p0, q0] of levels) { depthQuote += num(p0) * num(q0); depthFrom += leg.side === 'buy' ? num(p0) * num(q0) : num(q0); }
  for (const [p0, q0] of levels) {
    const p = num(p0), q = num(q0); if (!(p > 0) || !(q > 0)) continue;
    if (leg.side === 'buy') {                         // gasta quote, recebe base
      const cost = p * q;
      if (cost >= remaining) { outGross += remaining / p; remaining = 0; used++; break; }
      outGross += q; remaining -= cost; used++;
    } else {                                          // vende base, recebe quote
      if (q >= remaining) { outGross += remaining * p; remaining = 0; used++; break; }
      outGross += q * p; remaining -= q; used++;
    }
  }
  if (remaining > 1e-12) return { ok: false, reason: `profundidade insuficiente em ${leg.symbol} (${leg.side === 'buy' ? 'asks' : 'bids'})`, depthQuote, depthFrom };
  const vwap = leg.side === 'buy' ? amountIn / outGross : outGross / amountIn;     // preço médio em quote por base
  const slippagePct = Math.abs(vwap / top - 1) * 100;
  const afterFee = outGross * (1 - num(fee));
  const out = afterFee * (1 - Math.max(0, num(bufferPct)) / 100);
  // valor à cotação do topo (sem taxa nem slippage) para separar custos
  const atTop = leg.side === 'buy' ? amountIn / top : amountIn * top;
  return { ok: true, symbol: leg.symbol, side: leg.side, from: leg.from, to: leg.to, amountIn, outGross, out, top, vwap, slippagePct, levelsUsed: used, fee: num(fee),
    feeCost: outGross * num(fee), bufferCost: afterFee - out, slippageCost: atTop - outGross, atTop, depthQuote, depthFrom };
}

// avalia um ciclo: books {symbol: book}, fees {symbol: taker}; amount na moeda inicial (ex.: 125 USDT)
// opts: { bufferPct, minNetPct, minNetUsdt, maxQuoteAgeMs, now }
function evaluateCycle(cycle, books, fees, amount, opts = {}) {
  const legs = [], now = opts.now || Date.now();
  let amt = amount, gross = amount, ageMs = 0;
  for (const leg of cycle.legs) {
    const b = books[leg.symbol];
    if (!b) return { ...base(cycle, amount), ok: false, reason: 'livro indisponível: ' + leg.symbol };
    const at = num(b.fetchedAt || b.timestamp, now); ageMs = Math.max(ageMs, Math.max(0, now - at));
    const r = simulateLeg(b, leg, amt, fees[leg.symbol], opts.bufferPct);
    if (!r.ok) return { ...base(cycle, amount), ok: false, reason: r.reason, legs };
    legs.push(r); amt = r.out;
    gross = leg.side === 'buy' ? gross / r.top : gross * r.top;                     // só preços do topo, sem custos
  }
  const net = amt - amount, netPct = net / amount * 100, grossPct = (gross - amount) / amount * 100;
  // custos convertidos de volta para a moeda inicial com o preço do topo de cada perna seguinte (aproximação)
  const toStart = (i, v) => { let x = v; for (let k = i + 1; k < legs.length; k++) x = legs[k].side === 'buy' ? x / legs[k].top : x * legs[k].top; return x; };
  const feesTotal = legs.reduce((s, l, i) => s + toStart(i, l.feeCost), 0);
  const bufferTotal = legs.reduce((s, l, i) => s + toStart(i, l.bufferCost), 0);
  const slippageTotal = legs.reduce((s, l, i) => s + toStart(i, l.slippageCost), 0);
  // profundidade mínima expressa na moeda inicial: profundidade da perna (na moeda que entra) × (valor inicial / valor que entra na perna)
  const depthStart = Math.min(...legs.map(l => l.depthFrom * amount / l.amountIn));
  const minPct = num(opts.minNetPct, 0), minU = num(opts.minNetUsdt, 0), maxAge = num(opts.maxQuoteAgeMs, Infinity);
  const rejected = [];
  if (!(netPct >= minPct)) rejected.push(`líquido ${netPct.toFixed(4)}% abaixo do mínimo ${minPct}%`);
  if (!(net > 0) || net < minU) rejected.push(`lucro ${net.toFixed(6)} abaixo do mínimo ${minU}`);
  if (ageMs > maxAge) rejected.push(`dados com ${Math.round(ageMs)} ms (máx. ${maxAge})`);
  return { ...base(cycle, amount), ok: true, finalAmount: r8(amt), net: r8(net), netPct: r8(netPct), grossPct: r8(grossPct), feesTotal: r8(feesTotal), bufferTotal: r8(bufferTotal), slippageTotal: r8(slippageTotal),
    slippagePct: r8(Math.max(...legs.map(l => l.slippagePct))), depthStart: r8(depthStart), quoteAgeMs: Math.round(ageMs), meetsMin: rejected.length === 0, rejected,
    legs: legs.map(l => ({ symbol: l.symbol, side: l.side, from: l.from, to: l.to, amountIn: r8(l.amountIn), out: r8(l.out), top: r8(l.top), vwap: r8(l.vwap), fee: l.fee, slippagePct: r8(l.slippagePct), levelsUsed: l.levelsUsed, depthQuote: r8(l.depthQuote) })) };
}
const base = (c, amount) => ({ id: c.id, start: c.start, path: c.path, route: c.path.join('→'), symbols: c.legs.map(l => l.symbol), amount });

// motor com estado: corre por corretora, guarda a última leitura; regista simulação só se deps.evaluate(op).pass
// deps: { cfg, exchanges, markets: async id => markets, book: (id, symbol) => Promise<book>, fee: (id, symbol) => taker, amount: () => n,
//         minNetPct: () => %, maxQuoteAgeMs: () => ms, bufferPct: () => %, evaluate: op => {pass, failed, reason}, record: t => void,
//         dedupe: (key, sig) => bool (true = já registado), canRun: () => bool, health: id => 'ok'|'degradada'|'indisponivel' }
function createEngine(deps) {
  const state = { at: 0, ms: 0, runs: 0, perExchange: {}, cycles: [], errors: 0, lastError: null, simulated: 0, busy: false };
  async function scanExchange(id) {
    const cfg = deps.cfg, markets = await deps.markets(id);
    const mk = usableMarkets(markets, cfg.triAssets), cycles = findCycles(mk, cfg.triStart).slice(0, cfg.triMaxCycles);
    const pe = { id, status: 'ok', markets: mk.map(m => m.symbol).sort(), cycles: cycles.length, isolated: isolatedAssets(mk, cfg.triAssets.filter(a => mk.some(m => m.base === a || m.quote === a))) };
    if (!cycles.length) { pe.note = mk.length ? 'sem ciclo fechado de 3 pernas com os pares desta corretora' : 'nenhum par entre os ativos do triangular'; return { pe, evals: [] }; }
    const syms = [...new Set(cycles.flatMap(c => c.legs.map(l => l.symbol)))], books = {}, fees = {};
    await Promise.all(syms.map(async s => { try { books[s] = await deps.book(id, s); } catch (e) { books[s] = null; } fees[s] = num(deps.fee(id, s), 0.001); }));
    const amount = deps.amount(), evals = [];
    for (const c of cycles) {
      const ev = evaluateCycle(c, books, fees, amount, { bufferPct: deps.bufferPct(), minNetPct: deps.minNetPct(), minNetUsdt: num(cfg.triMinProfitUsdt, 0), maxQuoteAgeMs: deps.maxQuoteAgeMs() });
      evals.push({ exchange: id, ...ev });
    }
    return { pe, evals };
  }
  async function tick() {
    if (state.busy || (deps.canRun && !deps.canRun())) return state;
    state.busy = true; const t0 = Date.now();
    try {
      const all = [];
      for (const id of deps.cfg.triExchanges) {           // uma corretora de cada vez
        try { const { pe, evals } = await scanExchange(id); pe.health = deps.health ? deps.health(id) : 'ok'; state.perExchange[id] = pe; all.push(...evals); }
        catch (e) { state.errors++; state.lastError = String(e.message || e).slice(0, 160); state.perExchange[id] = { id, status: 'erro', error: state.lastError, markets: [], cycles: 0 }; }
      }
      all.sort((a, b) => num(b.netPct, -1e9) - num(a.netPct, -1e9));
      state.cycles = all; state.at = Date.now(); state.ms = Date.now() - t0; state.runs++;
      if (deps.cfg.triMode === 'simular') for (const o of all.filter(x => x.ok && x.meetsMin)) maybeSimulate(o);
    } finally { state.busy = false; }
    return state;
  }
  // op no formato dos critérios do Autobot 2.5 (mesma corretora nas duas "pontas")
  const toOp = o => ({ id: 'TRI27:' + o.exchange + ':' + o.id, type: 'triangular', symbol: o.path.slice(0, 3).join('/'), buyExchange: o.exchange, sellExchange: o.exchange,
    amount: o.amount, invest: o.amount, netProfit: o.net, netPct: o.netPct, grossPct: o.grossPct, slippagePct: o.slippagePct, depthQuote: o.depthStart, quoteAgeMs: o.quoteAgeMs, start: o.start });
  function maybeSimulate(o) {
    const op = toOp(o), ev = deps.evaluate ? deps.evaluate(op) : { pass: false, failed: ['sem critérios'] };
    o.autobot = { pass: !!ev.pass, failed: ev.failed || [] };
    if (!ev.pass) return false;
    const sig = o.legs.map(l => l.vwap).join('|');
    if (deps.dedupe && deps.dedupe(op.id, sig)) return false;
    state.simulated++;
    deps.record({ source: 'tri27-sim', type: 'triangular', engine: 'tri27', mode: 'SIMULADO', status: 'dry_run', symbol: op.symbol, route: o.route, buyExchange: o.exchange, sellExchange: o.exchange,
      amount: o.amount, netProfit: o.net, netPct: o.netPct, grossPct: o.grossPct, feesTotal: o.feesTotal, legs: o.legs.map(l => `${l.side} ${l.symbol} @${l.vwap}`),
      message: `Simulação TRIANGULAR ${o.route} na ${o.exchange}: líquido ${Number(o.netPct).toFixed(4)}% (${Number(o.net).toFixed(4)} ${o.start}) — nenhuma ordem enviada` });
    return true;
  }
  function snapshot() {
    return { at: state.at ? new Date(state.at).toISOString() : null, ms: state.ms, runs: state.runs, errors: state.errors, lastError: state.lastError, simulated: state.simulated,
      perExchange: state.perExchange, opportunities: state.cycles.filter(c => c.ok && c.meetsMin), monitored: state.cycles };
  }
  return { state, tick, snapshot, scanExchange, toOp, maybeSimulate };
}

// GET /api/tri27 — só leitura
function register(app, deps) {
  const eng = createEngine(deps);
  app.get('/api/tri27', deps.wrap(async (req, res) => {
    if (req.query.refresh === '1' && Date.now() - eng.state.at > 15000) await eng.tick();
    const s = eng.snapshot(), lim = Math.min(Math.max(Number(req.query.limit) || 30, 1), 100);
    res.json({ ok: true, readOnly: true, realOrders: false, mode: deps.cfg.triMode, label: 'SIMULADO',
      explain: deps.cfg.triMode === 'simular' ? 'Regista simulação só quando todos os critérios do Autobot 2.5 passam. Nunca envia ordens.' : deps.cfg.triMode === 'desligado' ? 'Motor triangular desligado (TRI27_MODE=desligado).' : 'Só monitorização: mostra ciclos com líquido ≥ mínimo, não executa nem regista operações.',
      config: { exchanges: deps.cfg.triExchanges, assets: deps.cfg.triAssets, start: deps.cfg.triStart, amount: deps.amount(), minNetPct: deps.minNetPct(), minNetUsdt: deps.cfg.triMinProfitUsdt, bufferPct: deps.bufferPct(), scanSec: deps.cfg.triScanSec },
      ...s, opportunities: s.opportunities.slice(0, lim), monitored: s.monitored.slice(0, lim).map(c => ({ exchange: c.exchange, route: c.route, symbols: c.symbols, ok: c.ok, netPct: c.netPct, net: c.net, grossPct: c.grossPct, meetsMin: !!c.meetsMin, reason: c.ok ? (c.rejected || [])[0] || null : c.reason })) });
  }));
  return eng;
}

module.exports = { usableMarkets, legOf, findCycles, isolatedAssets, simulateLeg, evaluateCycle, createEngine, register };
