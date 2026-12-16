// JET7 2.2 — Simulador de execução sobre livros reais (já lidos pelo servidor). Nada aqui envia ordens.
// Tudo o que devolve é SIMULADO: "previsto" = livro no instante da leitura, sem latência; "possível" = com latência,
// pernas não simultâneas, deriva adversa do preço e enchimentos parciais.
//
// Modelo da ordem limitada (simples e documentado):
//  · a parte "marcável" (cruza o livro) enche já, nível a nível, até ao preço-limite (como IOC);
//  · o resto fica no livro, no FIM da fila do seu preço. queueAhead = quantidade já no mesmo lado a preço igual ou melhor;
//  · V = volume que se espera negociar ao nosso preço (ou através dele) no horizonte = tradeVolumePerSec × horizonte (dado de entrada,
//    p.ex. média dos trades recentes; sem esse dado V = 0 e a parte passiva não enche);
//  · enchimento esperado = clamp(V − queueAhead, 0, resto); fração = esse valor / resto;
//  · probabilidades assumindo volume ~ Exponencial(média V): P(algum enchimento) = e^(−queueAhead/V), P(total) = e^(−(queueAhead+resto)/V).
'use strict';
const core = require('./jet7-core');

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const sideLevels = (book, side) => (side === 'buy' ? (book && book.asks) : (book && book.bids)) || [];

// desloca os preços contra nós em `bps` (compra paga mais, venda recebe menos)
function shiftLevels(levels, side, bps) {
  const k = side === 'buy' ? 1 + bps / 1e4 : 1 - bps / 1e4;
  return (levels || []).map(([p, q]) => [Number(p) * k, Number(q)]);
}

// Ordem de mercado: consome o livro. o: { qty } (quantidade base) ou { quoteAmount } (só compra: gastar valor em cotação)
function simulateMarket(levels, side, o = {}) {
  const lv = (levels || []).map(([p, q]) => [Number(p), Number(q)]).filter(([p, q]) => p > 0 && q > 0);
  const byQuote = side === 'buy' && Number(o.quoteAmount) > 0 && !(Number(o.qty) > 0);
  const want = byQuote ? Number(o.quoteAmount) : Number(o.qty) || 0;
  let left = want, filledQty = 0, filledQuote = 0, used = 0, worst = null;
  for (const [p, q] of lv) {
    if (left <= want * 1e-12) break;
    const takeQty = byQuote ? Math.min(left / p, q) : Math.min(left, q);
    filledQty += takeQty; filledQuote += takeQty * p; left -= byQuote ? takeQty * p : takeQty; used++; worst = p;
  }
  if (left <= want * 1e-12) left = 0;
  const best = lv.length ? lv[0][0] : null, avg = filledQty > 0 ? filledQuote / filledQty : null;
  const bookQuote = lv.reduce((s, [p, q]) => s + p * q, 0);
  const slip = avg && best ? (side === 'buy' ? avg / best - 1 : 1 - avg / best) * 100 : null;
  return { type: 'market', side, requestedQty: byQuote ? null : want, requestedQuote: byQuote ? want : null, filledQty, filledQuote, partial: left > 0, fillRatio: want > 0 ? (want - left) / want : 0,
    unfilledQty: byQuote ? null : left, unfilledQuote: byQuote ? left : null, avg, best, worst, levelsConsumed: used, depthConsumedPct: bookQuote > 0 ? filledQuote / bookQuote * 100 : 0,
    slippagePct: slip, slippageBps: slip == null ? null : slip * 100, label: 'SIMULADO' };
}

// Ordem limitada. o: { tradeVolumePerSec = 0, horizonMs = 60000 }
function simulateLimit(book, side, qty, price, o = {}) {
  qty = Number(qty); price = Number(price);
  const ioc = core.simulateIoc(sideLevels(book, side), side, qty, price);
  const rest = Math.max(qty - ioc.filled, 0);
  const own = side === 'buy' ? (book && book.bids) || [] : (book && book.asks) || [];
  const queueAhead = own.reduce((s, [p, q]) => s + ((side === 'buy' ? Number(p) >= price - 1e-12 : Number(p) <= price + 1e-12) ? Number(q) : 0), 0);
  const V = Math.max(0, Number(o.tradeVolumePerSec) || 0) * Math.max(0, Number(o.horizonMs != null ? o.horizonMs : 60000)) / 1000;
  const expectedPassive = rest > 0 ? clamp(V - queueAhead, 0, rest) : 0;
  const pAny = rest > 0 ? (V > 0 ? Math.exp(-queueAhead / V) : 0) : 1;
  const pFull = rest > 0 ? (V > 0 ? Math.exp(-(queueAhead + rest) / V) : 0) : 1;
  const expectedTotal = ioc.filled + expectedPassive;
  return { type: 'limit', side, qty, price, immediate: { filled: ioc.filled, avg: ioc.avg, cost: ioc.cost },
    resting: { qty: rest, queueAhead, expectedVolume: V, expectedFill: expectedPassive, fillFraction: rest > 0 ? expectedPassive / rest : 1, probAnyFill: pAny, probFullFill: pFull },
    expectedFilled: expectedTotal, fillFraction: qty > 0 ? expectedTotal / qty : 0, model: 'fila FIFO + volume Exponencial(V)', label: 'SIMULADO' };
}

// Arbitragem CEX–CEX: previsto (livro do instante, pernas simultâneas) vs possível (cada perna com a sua latência, deriva adversa, parciais).
// p: { buyBook, sellBook, qty, feeBuy, feeSell, latencyBuyMs=0, latencySellMs=0, driftBpsPerSec=0 }
function simulateCex(p) {
  const fb = core.num(p.feeBuy, 0.001), fs = core.num(p.feeSell, 0.001), drift = Number(p.driftBpsPerSec) || 0;
  const lb = Number(p.latencyBuyMs) || 0, ls = Number(p.latencySellMs) || 0;
  const pnl = (b, s) => {
    const matched = Math.min(b.filledQty, s.filledQty);
    if (!(matched > 0)) return { matched: 0, pnl: 0 };
    const cost = b.avg * matched * (1 + fb), rev = s.avg * matched * (1 - fs);
    return { matched, cost, revenue: rev, pnl: rev - cost, pnlPct: (rev - cost) / cost * 100 };
  };
  const pb = simulateMarket(p.buyBook && p.buyBook.asks, 'buy', { qty: p.qty }), ps = simulateMarket(p.sellBook && p.sellBook.bids, 'sell', { qty: p.qty });
  const xb = simulateMarket(shiftLevels(p.buyBook && p.buyBook.asks, 'buy', drift * lb / 1000), 'buy', { qty: p.qty });
  // a venda só pode usar o que a compra efetivamente encheu (sem saldo prévio) — se p.preFunded, vende a quantidade pedida
  const sellQty = p.preFunded ? p.qty : xb.filledQty;
  const xs = simulateMarket(shiftLevels(p.sellBook && p.sellBook.bids, 'sell', drift * ls / 1000), 'sell', { qty: sellQty });
  const predicted = { ...pnl(pb, ps), buy: pb, sell: ps, partial: pb.partial || ps.partial };
  const possible = { ...pnl(xb, xs), buy: xb, sell: xs, partial: xb.partial || xs.partial, orphanQty: Math.abs(xb.filledQty - xs.filledQty), legGapMs: Math.abs(lb - ls), latencyMs: Math.max(lb, ls) };
  return { type: 'cex', predicted, possible, difference: possible.pnl - predicted.pnl, label: 'SIMULADO' };
}

// Cadeia sequencial (triangular): cada etapa só começa depois da anterior; latências somam-se.
// p: { amount, legs: [{ side:'buy'|'sell', book, fee, latencyMs, from?, to? }], driftBpsPerSec=0 }
//  · etapa 'buy' gasta o valor recebido (cotação) e recebe base; etapa 'sell' vende a base recebida.
function simulateChain(p) {
  const drift = Number(p.driftBpsPerSec) || 0;
  const run = withLatency => {
    let carry = Number(p.amount) || 0, t = 0; const legs = [], stuck = [];
    for (const [i, L] of (p.legs || []).entries()) {
      t += withLatency ? Number(L.latencyMs) || 0 : 0;
      const lv = shiftLevels(sideLevels(L.book, L.side), L.side, withLatency ? drift * t / 1000 : 0);
      const m = L.side === 'buy' ? simulateMarket(lv, 'buy', { quoteAmount: carry }) : simulateMarket(lv, 'sell', { qty: carry });
      const f = Number(L.fee) || 0;
      const out = (L.side === 'buy' ? m.filledQty : m.filledQuote) * (1 - f);
      const leftover = L.side === 'buy' ? m.unfilledQuote : m.unfilledQty;
      if (leftover > 1e-12) stuck.push({ etapa: i + 1, asset: L.from || null, amount: leftover });
      legs.push({ n: i + 1, side: L.side, atMs: t, amountIn: carry, amountOut: out, avg: m.avg, partial: m.partial, slippagePct: m.slippagePct });
      carry = out;
    }
    const amt = Number(p.amount) || 0;
    return { back: carry, net: carry - amt, netPct: amt > 0 ? (carry - amt) / amt * 100 : 0, legs, stuck, complete: stuck.length === 0, totalLatencyMs: t };
  };
  const predicted = run(false), possible = run(true);
  return { type: 'chain', predicted, possible, difference: possible.net - predicted.net, label: 'SIMULADO' };
}

module.exports = { shiftLevels, simulateMarket, simulateLimit, simulateCex, simulateChain };
