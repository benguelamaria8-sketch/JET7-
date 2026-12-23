'use strict';
// JET7 2.4.0 — resumo das últimas 24 h (extraído do server.js para poder ser testado)
// Correção 2.4.0: o total simulado das 24 h passa a incluir as simulações USDT/BRL simultâneas (type fiat_sim).
// As simulações COM TRANSFERÊNCIA (fiat_transfer_sim) são outro método e ficam À PARTE (fiatTransfer), identificadas.
const r4 = x => Math.round((Number(x) || 0) * 10000) / 10000;

function summarize24h(trades, opts = {}) {
  const now = opts.now != null ? opts.now : Date.now();
  const hasKeys = opts.hasKeys || (() => true);
  const since = new Date(now - 86400000).toISOString();
  const st = { since, maker: { tries: 0, fills: 0, profit: 0 }, taker: { sims: 0, executed: 0, profit: 0 }, triangular: { sims: 0, profit: 0 }, transfer: { started: 0 },
    held: 0, rebalance: { count: 0, cost: 0 }, ignoredNoKeys: 0, fiat: { sims: 0, profit: 0, byPair: {} }, fiatTransfer: { sims: 0, profit: 0, positive: 0, method: 'transferência (só simulação)', includedInTotal: false } };
  for (const t of trades || []) {
    if (!t || String(t.at) < since || t.source === 'client') continue;
    if (t.status === 'held') { st.held++; continue; }
    if (t.type === 'fiat_transfer_sim') { st.fiatTransfer.sims++; st.fiatTransfer.profit += t.netProfit || 0; if ((t.netProfit || 0) > 0) st.fiatTransfer.positive++; continue; }
    if (t.type === 'fiat_sim') { st.fiat.sims++; st.fiat.profit += t.netProfit || 0; st.fiat.byPair[t.symbol] = (st.fiat.byPair[t.symbol] || 0) + 1; continue; }
    if (t.type === 'rebalance') { st.rebalance.count++; st.rebalance.cost += -(t.netProfit || 0); continue; }
    if ((t.buyExchange && !hasKeys(t.buyExchange)) || (t.sellExchange && !hasKeys(t.sellExchange))) { st.ignoredNoKeys++; continue; }
    if (t.type === 'maker') { st.maker.tries++; if ((t.filled || 0) > 0) { st.maker.fills++; st.maker.profit += t.netProfit || 0; } }
    else if (t.type === 'triangular') { if (t.status === 'dry_run' || t.status === 'executed') { st.triangular.sims++; st.triangular.profit += t.netProfit || 0; } }
    else if (t.type === 'transfer') st.transfer.started++;
    else if (t.status === 'dry_run') { st.taker.sims++; st.taker.profit += t.netProfit || 0; }
    else if (t.status === 'executed') { st.taker.executed++; st.taker.profit += t.netProfit || 0; }
  }
  for (const k of ['maker', 'taker', 'triangular', 'fiat', 'fiatTransfer']) st[k].profit = r4(st[k].profit);
  st.rebalance.cost = r4(st.rebalance.cost);
  // CEX stablecoin (como na 2.3) e total simultâneo (CEX + USDT/fiat). fiatTransfer NÃO entra no total.
  st.cexProfit = r4(st.maker.profit + st.taker.profit + st.triangular.profit - st.rebalance.cost);
  st.totalProfit = r4(st.cexProfit + st.fiat.profit);
  st.totalSims = st.maker.fills + st.taker.sims + st.taker.executed + st.triangular.sims + st.fiat.sims;
  return st;
}
module.exports = { summarize24h };
