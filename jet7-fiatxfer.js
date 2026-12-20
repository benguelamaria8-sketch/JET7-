// JET7 2.3 — método "com transferência" no USDT/fiat (SÓ SIMULAÇÃO). Nada aqui envia ordens nem levantamentos.
// Compara com o método simultâneo (saldo nos dois lados). Fluxo simulado, como no vídeo de referência:
//  1) compra USDT com BRL na corretora A (livro real, taxa taker cobrada em USDT);
//  2) "saca" o USDT por uma rede (BEP20 por omissão) — desconta a taxa real de levantamento;
//  3) espera o tempo da transferência (FIAT_TX_DELAY_SEC) e só então lê o livro da corretora B;
//  4) vende o USDT recebido nesse livro (preço da CHEGADA, não do início) e desconta o PIX de regresso (bankFeePct).
'use strict';
const sim = require('./jet7-sim');

// p: { buyBook, sellBook, usdt, feeBuy, feeSell, withdrawFee, bankFeePct }
function calcFiatTransfer(p) {
  const usdt = Number(p.usdt) || 0, fb = Number(p.feeBuy) || 0, fs = Number(p.feeSell) || 0, wf = Math.max(Number(p.withdrawFee) || 0, 0), bank = Math.max(Number(p.bankFeePct) || 0, 0);
  if (!(usdt > 0)) return null;
  const buy = sim.simulateMarket(p.buyBook && p.buyBook.asks, 'buy', { qty: usdt });
  if (!(buy.filledQty > 0) || buy.partial) return null;
  const costFiat = buy.filledQuote;                       // BRL gasto
  const sent = buy.filledQty * (1 - fb);                  // USDT depois da taxa de compra
  const received = sent - wf;                             // USDT que chega à corretora B
  if (!(received > 0)) return null;
  const sell = sim.simulateMarket(p.sellBook && p.sellBook.bids, 'sell', { qty: received });
  if (!(sell.filledQty > 0) || sell.partial) return null;
  const revenueFiat = sell.filledQuote * (1 - fs);
  const bankFiat = revenueFiat * bank / 100;
  const backFiat = revenueFiat - bankFiat;               // BRL que volta à corretora A por PIX
  const netFiat = backFiat - costFiat;
  const mid = (buy.avg + sell.avg) / 2;
  return { usdt, costFiat, sent, withdrawFee: wf, received, buyAvg: buy.avg, sellAvg: sell.avg, revenueFiat, bankFiat, backFiat,
    netFiat, netPct: netFiat / costFiat * 100, netUsdt: netFiat / mid, grossPct: (sell.avg / buy.avg - 1) * 100,
    feesFiat: buy.filledQty * fb * buy.avg + wf * buy.avg + sell.filledQuote * fs + bankFiat, label: 'SIMULADO' };
}

// escolhe a rede: a preferida (BEP20) se existir em comum, senão a mais barata
function pickNetwork(nets, prefer = 'BEP20') {
  if (!Array.isArray(nets) || !nets.length) return null;
  return nets.find(n => String(n.network).toUpperCase() === String(prefer).toUpperCase()) || nets[0];
}

// resumo de comparação entre os dois métodos (registos das últimas 24h)
function compareMethods(rows, since) {
  const r = (rows || []).filter(t => !since || String(t.at) >= since);
  const agg = type => { const xs = r.filter(t => t.type === type && t.status === 'dry_run'); const n = xs.length, profit = xs.reduce((s, t) => s + (Number(t.netProfit) || 0), 0);
    const pct = n ? xs.reduce((s, t) => s + (Number(t.netPct) || 0), 0) / n : null; return { sims: n, profitUsdt: Math.round(profit * 1e4) / 1e4, avgNetPct: pct == null ? null : Math.round(pct * 1e4) / 1e4, positive: xs.filter(t => (t.netProfit || 0) > 0).length }; };
  const tx = r.filter(t => t.type === 'fiat_transfer_sim' && t.status === 'dry_run');
  const drift = tx.length ? tx.reduce((s, t) => s + ((Number(t.netPct) || 0) - (Number(t.predictedNetPct) || 0)), 0) / tx.length : null;
  return { simultaneous: agg('fiat_sim'), transfer: { ...agg('fiat_transfer_sim'), avgDriftPct: drift == null ? null : Math.round(drift * 1e4) / 1e4 }, label: 'SIMULADO' };
}

module.exports = { calcFiatTransfer, pickNetwork, compareMethods };
