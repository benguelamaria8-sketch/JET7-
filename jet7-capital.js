// JET7 2.2 — Gestão de capital (só leitura e recomendações).
// Recebe saldos já lidos (reais: livre/bloqueado por corretora; virtuais: capital LIVE-DEMO) e NUNCA os soma entre si.
// Calcula distribuição %, capital subutilizado e recomendações de reequilíbrio com custo estimado (taxa de levantamento da rede,
// vinda dos dados de entrada — o mesmo formato de /api/withdraw-fees). Este módulo não tem acesso a corretoras e não move fundos:
// não importa ccxt, não recebe objetos de corretora e não chama levantamentos nem transferências.
'use strict';

const STABLES = ['USDT', 'USDC', 'FDUSD', 'DAI', 'PYUSD', 'USDE', 'TUSD', 'BUSD'];
const r6 = x => Math.round(x * 1e6) / 1e6;
const r2 = x => Math.round(x * 100) / 100;
const priceOf = (coin, prices) => { const p = prices && prices[coin]; if (Number(p) > 0) return Number(p); return STABLES.includes(String(coin).toUpperCase()) ? 1 : null; };

// normaliza um valor de saldo: número (= livre) ou { free, used|locked, total }
function normBal(v) {
  if (typeof v === 'number' || typeof v === 'string') { const n = Number(v) || 0; return { free: n, locked: 0 }; }
  const free = Number(v && v.free) || 0, locked = Number(v && (v.used != null ? v.used : v.locked)) || 0;
  if (v && v.total != null && v.free == null) return { free: Math.max(Number(v.total) - locked, 0), locked };
  return { free, locked };
}

// livro de saldos de UM modo (real ou virtual). balances: { ex: { coin: valor } }
function bookOf(balances, prices) {
  const out = { totalUsd: 0, freeUsd: 0, lockedUsd: 0, byExchange: {}, byCoin: {}, unpriced: [] };
  for (const [ex, coins] of Object.entries(balances || {})) {
    const e = out.byExchange[ex] = { totalUsd: 0, freeUsd: 0, lockedUsd: 0, pct: 0, coins: {} };
    for (const [coin, raw] of Object.entries(coins || {})) {
      const { free, locked } = normBal(raw); const total = free + locked;
      if (!(total > 0)) continue;
      const p = priceOf(coin, prices);
      e.coins[coin] = { free: r6(free), locked: r6(locked), total: r6(total), usd: p == null ? null : r2(total * p) };
      if (p == null) { out.unpriced.push(`${ex}:${coin}`); continue; }
      e.totalUsd += total * p; e.freeUsd += free * p; e.lockedUsd += locked * p;
      const c = out.byCoin[coin] = out.byCoin[coin] || { total: 0, usd: 0, pct: 0 }; c.total += total; c.usd += total * p;
    }
    out.totalUsd += e.totalUsd; out.freeUsd += e.freeUsd; out.lockedUsd += e.lockedUsd;
  }
  for (const e of Object.values(out.byExchange)) { e.pct = out.totalUsd > 0 ? r2(e.totalUsd / out.totalUsd * 100) : 0; e.totalUsd = r2(e.totalUsd); e.freeUsd = r2(e.freeUsd); e.lockedUsd = r2(e.lockedUsd); }
  for (const c of Object.values(out.byCoin)) { c.pct = out.totalUsd > 0 ? r2(c.usd / out.totalUsd * 100) : 0; c.total = r6(c.total); c.usd = r2(c.usd); }
  out.totalUsd = r2(out.totalUsd); out.freeUsd = r2(out.freeUsd); out.lockedUsd = r2(out.lockedUsd);
  return out;
}

// input: { real: { ex: { coin: {free, used} } }, virtual: { ex: { coin: n } }, prices?: { coin: usd } }
function summarize(input = {}) {
  return { real: { mode: 'REAL', ...bookOf(input.real, input.prices) }, virtual: { mode: 'VIRTUAL', ...bookOf(input.virtual, input.prices) }, note: 'Saldos reais e virtuais são contados em separado e nunca somados.' };
}

// distribuição % por corretora (lista ordenada)
function distribution(book) {
  return Object.entries((book && book.byExchange) || {}).map(([exchange, e]) => ({ exchange, pct: e.pct, totalUsd: e.totalUsd, freeUsd: e.freeUsd, lockedUsd: e.lockedUsd })).sort((a, b) => b.pct - a.pct);
}

// capital subutilizado: corretoras acima do alvo, ou com capital livre parado sem oportunidades (activity = nº de oportunidades/operações recentes)
// o: { targets?: { ex: pct }, tolerancePct = 10, activity?: { ex: n }, minIdleUsd = 50 }
function underutilized(book, o = {}) {
  const exs = Object.keys((book && book.byExchange) || {}); if (!exs.length) return [];
  const tol = o.tolerancePct != null ? Number(o.tolerancePct) : 10, minIdle = o.minIdleUsd != null ? Number(o.minIdleUsd) : 50;
  const targets = o.targets || Object.fromEntries(exs.map(x => [x, 100 / exs.length]));
  const out = [];
  for (const ex of exs) {
    const e = book.byExchange[ex], t = Number(targets[ex]) || 0, reasons = [];
    if (e.pct > t + tol) reasons.push(`${e.pct}% do capital, alvo ${r2(t)}%`);
    if (o.activity && Number(o.activity[ex] || 0) === 0 && e.freeUsd >= minIdle) reasons.push(`${e.freeUsd} USD livres sem oportunidades recentes`);
    if (reasons.length) out.push({ exchange: ex, freeUsd: e.freeUsd, pct: e.pct, targetPct: r2(t), excessUsd: r2(Math.max(e.totalUsd - book.totalUsd * t / 100, 0)), reasons });
  }
  return out.sort((a, b) => b.excessUsd - a.excessUsd);
}

// rede mais barata para levantar `coin` de `from` e depositar em `to`. fees: { ex: { coin: [{ network, fee, withdraw, deposit, min }] } }
function cheapestNetwork(fees, coin, from, to) {
  const out = ((fees && fees[from] && fees[from][coin]) || []).filter(n => n && n.withdraw !== false && typeof n.fee === 'number');
  const dest = (fees && fees[to] && fees[to][coin]) || null;
  const ok = out.filter(n => !dest || dest.some(d => d.network === n.network && d.deposit !== false));
  return ok.sort((a, b) => a.fee - b.fee)[0] || null;
}

// Recomendações de reequilíbrio de UMA moeda, num modo (real OU virtual).
// p: { balances: { ex: { coin: valor } }, coin = 'USDT', targets?: { ex: pct }, withdrawFees, prices?, minMoveUsd = 20, maxCostPct = 1, mode = 'REAL' }
function rebalancePlan(p = {}) {
  const coin = p.coin || 'USDT', price = priceOf(coin, p.prices) || 0;
  const exs = Object.keys(p.balances || {});
  const held = Object.fromEntries(exs.map(x => { const b = normBal((p.balances[x] || {})[coin] || 0); return [x, b]; }));
  const total = exs.reduce((s, x) => s + held[x].free + held[x].locked, 0);
  const targets = p.targets || Object.fromEntries(exs.map(x => [x, 100 / Math.max(exs.length, 1)]));
  const minMove = p.minMoveUsd != null ? Number(p.minMoveUsd) : 20, maxCost = p.maxCostPct != null ? Number(p.maxCostPct) : 1;
  // excedente só do saldo LIVRE (o bloqueado não se move); défice face ao alvo
  const surplus = [], deficit = [];
  for (const x of exs) {
    const want = total * (Number(targets[x]) || 0) / 100, have = held[x].free + held[x].locked;
    if (have > want) surplus.push({ ex: x, amt: Math.min(have - want, held[x].free) });
    else if (want > have) deficit.push({ ex: x, amt: want - have });
  }
  surplus.sort((a, b) => b.amt - a.amt); deficit.sort((a, b) => b.amt - a.amt);
  const recs = [];
  for (const d of deficit) for (const s of surplus) {
    if (d.amt * price < minMove) break;
    if (s.amt * price < minMove) continue;
    const amount = Math.min(d.amt, s.amt);
    const net = cheapestNetwork(p.withdrawFees, coin, s.ex, d.ex);
    const reasons = []; let feasible = true;
    if (!net) { feasible = false; reasons.push('sem rede com levantamento/depósito ativos e taxa conhecida'); }
    else if (net.min != null && amount < Number(net.min)) { feasible = false; reasons.push(`abaixo do mínimo de levantamento (${net.min})`); }
    const fee = net ? net.fee : null, feeUsd = fee == null ? null : r6(fee * price);
    const costPct = fee == null || !(amount > 0) ? null : r6(fee / amount * 100);
    if (costPct != null && costPct > maxCost) { feasible = false; reasons.push(`custo ${costPct.toFixed(3)}% > ${maxCost}%`); }
    recs.push({ action: 'RECOMENDAÇÃO', executed: false, mode: p.mode || 'REAL', coin, from: s.ex, to: d.ex, amount: r6(amount), network: net ? net.network : null, fee, feeUsd, costPct, received: fee == null ? null : r6(amount - fee), feasible, reasons });
    s.amt -= amount; d.amt -= amount;
    if (d.amt * price < minMove) break;
  }
  const totalCostUsd = r6(recs.filter(r => r.feasible).reduce((a, r) => a + (r.feeUsd || 0), 0));
  return { mode: p.mode || 'REAL', coin, total: r6(total), recommendations: recs, totalCostUsd, estimated: true, note: 'Recomendações apenas (custo ESTIMADO). Este módulo não move fundos.' };
}

module.exports = { STABLES, normBal, bookOf, summarize, distribution, underutilized, cheapestNetwork, rebalancePlan };
