'use strict';
// JET7 2.5.0 — adaptadores de execução para o motor de etapas (jet7-exec25.js).
//  createSimAdapter  — LIVE-DEMO: livros reais, IOC simulado no livro (fills parciais), capital virtual (VirtualLedger). Nenhuma ordem.
//  createRealAdapter — LIVE real: ordens LIMIT IOC com clientOrderId, confirmação SÓ por fetchOrder, cancelamento seguro,
//                      reconciliação de saldos. Recusa-se a existir (e a enviar cada ordem) se realAllowed() não for true.
//                      Com DRY_RUN=true (omissão) nunca é construído. Sem levantamentos nem transferências (inventário).
const crypto = require('crypto');
const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const r8 = x => (x == null || !Number.isFinite(Number(x)) ? null : Math.round(Number(x) * 1e8) / 1e8);
const fx = (x, d = 6) => (x == null || !Number.isFinite(Number(x)) ? '—' : Number(x).toFixed(d));
const rid = p => p + '-' + crypto.randomBytes(4).toString('hex');

/**
 * d: { symbol, buyExchange, sellExchange, buyLimit, sellLimit, feeBuy, feeSell, ledger (VirtualLedger | null = PAPER),
 *      fetchBook(ex) -> { bids, asks } (fresco), simulateIoc(levels, side, qty, limit) -> { filled, cost, avg },
 *      rebalanceFee(coin, from, to, amount), amountPrec(ex, qty), minQty, minNotional, onReconciled(info) }
 */
function createSimAdapter(d) {
  const [base, quote] = String(d.symbol).split('/');
  const B = d.buyExchange, S = d.sellExchange, L = d.ledger || null;
  const st = { buy: null, sell: null, rebalCost: 0, before: null, movements: [] };
  const snap = () => (L ? { buyQuote: L.get(B, quote), buyBase: L.get(B, base), sellBase: L.get(S, base), sellQuote: L.get(S, quote) } : null);
  const unitCost = () => d.buyLimit * (1 + d.feeBuy) * 1.002;
  const prec = (ex, q) => { try { const v = Number(d.amountPrec ? d.amountPrec(ex, q) : q); return Number.isFinite(v) && v > 0 ? Math.min(v, q) : q; } catch (e) { return q; } };
  const minUseful = () => Math.max(num(d.minQty, 0), (d.minNotional != null ? num(d.minNotional, 0) : 1) / Math.max(d.buyLimit, 1e-12), 1e-9);
  const apply = side => {
    const o = st[side]; if (!o || o.applied || !L) { if (o) o.applied = true; return; }
    if (side === 'buy') { L.add(B, quote, -(o.cost + o.cost * d.feeBuy)); L.add(B, base, o.filled); }
    else { L.add(S, base, -o.filled); L.add(S, quote, o.cost - o.cost * d.feeSell); }
    o.applied = true;
  };
  return {
    simulated: true,
    clientOrderId: leg => 'sim-' + leg,
    async checkBalance(qty) {
      if (!L) return { ok: true, qty, detail: 'modo sem capital virtual (PAPER) — saldo não aplicável' };
      st.before = snap();
      const mv = [];
      if (L.get(B, quote) < qty * unitCost()) {
        const r = L.rebalance(B, quote, qty * unitCost(), d.rebalanceFee);
        if (r) { mv.push(r); st.rebalCost += r.fee; }
      }
      let q = qty;
      const afford = L.get(B, quote) / unitCost();
      if (afford < q) q = afford * (1 - 1e-9);
      if (q < minUseful()) return { ok: false, detail: `saldo virtual insuficiente: ${quote} na ${B} = ${fx(L.get(B, quote), 4)} (precisa ${fx(qty * unitCost(), 4)})` };
      st.movements.push(...mv);
      return { ok: true, qty: q, movements: mv,
        detail: `${quote} na ${B}: ${fx(L.get(B, quote), 4)} (precisa ${fx(q * unitCost(), 4)}) · ${base} na ${S}: ${fx(L.get(S, base), 4)}` +
          (q < qty ? ` · tamanho ajustado ${fx(qty)} → ${fx(q)} (capital virtual)` : '') +
          (mv.length ? ` · reequilíbrio virtual ${fx(mv[0].moved, 4)} ${quote} ${mv[0].from}→${mv[0].to} (custo ${fx(mv[0].fee, 4)})` : '') };
    },
    async sendBuy(qty) {
      const amt = prec(B, qty), book = await d.fetchBook(B);
      const r = d.simulateIoc(book.asks || [], 'buy', amt, d.buyLimit);
      st.buy = { id: rid('sim-buy'), amt, filled: num(r.filled), cost: num(r.cost), avg: r.avg || null, applied: false };
      return { order: { id: st.buy.id, clientOrderId: 'sim-buy', amount: amt }, detail: `ordem LIMIT IOC de compra ${fx(amt)} ${base} ≤ ${fx(d.buyLimit)} na ${B} (livro real lido agora)` };
    },
    async sendSell(qty) {
      const amt = Math.min(prec(S, qty), qty), book = await d.fetchBook(S);
      const r = d.simulateIoc(book.bids || [], 'sell', amt, d.sellLimit);
      st.sell = { id: rid('sim-sell'), amt, filled: num(r.filled), cost: num(r.cost), avg: r.avg || null, applied: false };
      return { order: { id: st.sell.id, clientOrderId: 'sim-sell', amount: amt }, detail: `ordem LIMIT IOC de venda ${fx(amt)} ${base} ≥ ${fx(d.sellLimit)} na ${S} (livro real lido agora)` };
    },
    // IOC: fica fechada logo; o que não encheu é cancelado pela própria corretora (aqui, pelo simulador)
    async confirm(side) { const o = st[side]; if (!o) return { status: 'canceled', filled: 0, confirmedBy: 'simulacao' }; apply(side); return { status: 'closed', filled: o.filled, average: o.avg, confirmedBy: 'simulacao' }; },
    async cancel(side) { const o = st[side]; if (o) apply(side); return { status: 'canceled', filled: o ? o.filled : 0, average: o ? o.avg : null, confirmedBy: 'simulacao' }; },
    transferNaDetail: () => `não aplicável — rota simultânea (inventário): o ${base} já está na ${S}, sem transferência entre corretoras`,
    async transferNeeded(filled) {
      if (!L) return null;
      const need = filled;
      return L.get(S, base) + 1e-12 >= need ? null : { coin: base, need, detail: `faltam ${fx(need - L.get(S, base), 4)} ${base} na ${S}: reequilíbrio virtual` };
    },
    async doTransfer(plan) {
      // pede a necessidade + a taxa estimada do reequilíbrio, para que chegue ao destino o suficiente para vender tudo o que foi comprado
      let estFee = 0; try { estFee = Math.max(Number(d.rebalanceFee ? d.rebalanceFee(base, null, S, plan.need) : 0) || 0, 0); } catch (e) { estFee = 0; }
      const r = L.rebalance(S, base, plan.need + estFee, d.rebalanceFee);
      if (!r) return { ok: false, detail: `sem inventário virtual de ${base} noutra corretora para reequilibrar` };
      const px = st.buy && st.buy.avg ? st.buy.avg : d.buyLimit;
      st.rebalCost += r.fee * px; st.movements.push(r);
      return { ok: true, movements: [r], detail: `reequilíbrio virtual ${fx(r.moved, 4)} ${base} ${r.from}→${r.to} (custo ${fx(r.fee, 4)} ${base}) — nenhuma transferência real` };
    },
    async destination(filled) {
      if (!L) return { available: filled, detail: `PAPER: ${fx(filled)} ${base} considerado disponível na ${S}` };
      const a = L.get(S, base);
      return { available: a, detail: `${base} na ${S}: ${fx(a, 4)} (para vender ${fx(Math.min(a, filled), 4)})` };
    },
    async result(f) {
      const b = st.buy, s = st.sell;
      if (!b || !(b.filled > 0)) return { netProfit: -st.rebalCost, detail: 'sem compra preenchida' };
      const unit = b.cost / b.filled, matched = s ? Math.min(s.filled, b.filled) : 0;
      const rev = s && s.filled > 0 ? (s.cost / s.filled) * matched : 0;
      const tradePnl = matched > 0 ? rev * (1 - d.feeSell) - unit * (1 + d.feeBuy) * matched : 0;
      const net = tradePnl - st.rebalCost, held = b.filled - matched;
      return { netProfit: r8(net), tradePnl: r8(tradePnl), rebalanceCost: r8(st.rebalCost), invest: r8(unit * matched), fees: r8(unit * matched * d.feeBuy + rev * d.feeSell),
        detail: `venda ${fx(rev, 4)} − compra ${fx(unit * matched, 4)} − taxas ${fx(unit * matched * d.feeBuy + rev * d.feeSell, 4)}` + (st.rebalCost ? ` − reequilíbrio ${fx(st.rebalCost, 4)}` : '') + ` = líquido ${fx(net, 6)} ${quote}` + (held > 1e-9 ? ` · ${fx(held, 6)} ${base} mantido na ${B} (inventário)` : '') };
    },
    async reconcile() {
      if (!L) return { detail: 'PAPER: sem capital virtual a reconciliar' };
      const a = snap(), b0 = st.before || a, neg = Object.values(a).some(v => v < -1e-9);
      const info = { before: b0, after: a, movements: st.movements };
      if (d.onReconciled) { try { d.onReconciled(info); } catch (e) {} }
      return { ok: !neg, detail: `${quote} ${B} ${fx(b0.buyQuote, 4)}→${fx(a.buyQuote, 4)} · ${base} ${B} ${fx(b0.buyBase, 4)}→${fx(a.buyBase, 4)} · ${base} ${S} ${fx(b0.sellBase, 4)}→${fx(a.sellBase, 4)} · ${quote} ${S} ${fx(b0.sellQuote, 4)}→${fx(a.sellQuote, 4)}` + (neg ? ' · ERRO: saldo negativo' : ' · saldos coerentes') };
    },
    _state: st
  };
}

/**
 * d: { realAllowed() -> bool, bx, sx (clientes ccxt autenticados), symbol, buyExchange, sellExchange, buyLimit, sellLimit, feeBuy, feeSell,
 *      clientOrderId(leg), recordOrder(ref) }
 */
function createRealAdapter(d) {
  if (!d || typeof d.realAllowed !== 'function' || d.realAllowed() !== true) throw new Error('LIVE bloqueado: o adaptador real só existe com DRY_RUN=false + LIVE_ARMED=true + modo LIVE');
  const [base, quote] = String(d.symbol).split('/');
  const ex = { buy: d.bx, sell: d.sx }, exId = { buy: d.buyExchange, sell: d.sellExchange };
  const st = { before: null, orders: [] };
  const guard = () => { if (d.realAllowed() !== true) throw new Error('LIVE bloqueado (verificado antes da ordem)'); };
  const cidOf = leg => (exId[leg] === 'gate' ? null : (d.clientOrderId ? d.clientOrderId(leg) : null));   // Gate não aceita id de cliente
  const bal = async () => { const [b, s] = await Promise.all([d.bx.fetchBalance(), d.sx.fetchBalance()]); return { buyQuote: num(b.free && b.free[quote]), buyBase: num(b.free && b.free[base]), sellBase: num(s.free && s.free[base]), sellQuote: num(s.free && s.free[quote]) }; };
  const fromOrder = o => ({ status: o.status, filled: num(o.filled), average: o.average != null ? num(o.average) : (o.price != null ? num(o.price) : null), confirmedBy: 'fetchOrder', fee: o.fee || null, id: o.id });
  async function send(leg, qty) {
    guard();
    const e = ex[leg], amt = Number(e.amountToPrecision(d.symbol, qty)), px = Number(e.priceToPrecision(d.symbol, leg === 'buy' ? d.buyLimit : d.sellLimit));
    const cid = cidOf(leg);
    try {
      const o = await e.createOrder(d.symbol, 'limit', leg, amt, px, { timeInForce: 'IOC', ...(cid ? { clientOrderId: cid } : {}) });
      st.orders.push({ leg, id: o.id, cid });
      if (d.recordOrder) await Promise.resolve(d.recordOrder({ exchange: exId[leg], symbol: d.symbol, id: o.id, side: leg, clientOrderId: cid })).catch(() => {});
      return { order: { id: o.id, clientOrderId: cid, amount: amt }, detail: `ordem LIMIT IOC de ${leg === 'buy' ? 'compra' : 'venda'} ${amt} ${base} ${leg === 'buy' ? '≤' : '≥'} ${px} na ${exId[leg]} (id ${o.id})` };
    } catch (err) { err.clientOrderId = cid; throw err; }
  }
  return {
    simulated: false,
    clientOrderId: cidOf,
    async checkBalance(qty) {
      st.before = await bal();
      const need = qty * d.buyLimit * (1 + d.feeBuy) * 1.002;
      if (st.before.buyQuote < need || st.before.sellBase < qty) return { ok: false, detail: `saldo insuficiente: ${quote} na ${d.buyExchange} ${fx(st.before.buyQuote, 4)} (precisa ${fx(need, 4)}) · ${base} na ${d.sellExchange} ${fx(st.before.sellBase, 4)} (precisa ${fx(qty, 4)})` };
      return { ok: true, qty, detail: `${quote} na ${d.buyExchange}: ${fx(st.before.buyQuote, 4)} · ${base} na ${d.sellExchange}: ${fx(st.before.sellBase, 4)} (saldos lidos da corretora)` };
    },
    sendBuy: qty => send('buy', qty),
    sendSell: qty => send('sell', qty),
    async confirm(leg, order) { if (!order || !order.id) return { error: 'sem id de ordem' }; return fromOrder(await ex[leg].fetchOrder(order.id, d.symbol)); },
    // cancelamento seguro: cancela se ainda estiver aberta e lê o estado final com fetchOrder (quantidade preenchida real)
    async cancel(leg, order) {
      const e = ex[leg]; let id = order && order.id;
      if (!id && order && order.clientOrderId) {
        try { const open = await e.fetchOpenOrders(d.symbol); const f = open.find(o => o.clientOrderId === order.clientOrderId); if (f) id = f.id; } catch (er) {}
        if (!id) return { status: 'unknown', filled: 0, confirmedBy: null, detail: 'ordem não encontrada entre as abertas — confirmar na reconciliação de saldos' };
      }
      if (!id) return { status: 'unknown', filled: 0, confirmedBy: null };
      try { await e.cancelOrder(id, d.symbol); } catch (er) { /* já fechada/cancelada (IOC) — segue para a leitura final */ }
      return fromOrder(await e.fetchOrder(id, d.symbol));
    },
    transferNaDetail: () => `não aplicável — rota simultânea (inventário): o ${base} já está na ${d.sellExchange}; a 2.5.0 nunca faz levantamentos nem transferências`,
    async transferNeeded() { return null; },
    async destination(filled) { const s = await d.sx.fetchBalance(); const a = num(s.free && s.free[base]); return { available: a, detail: `${base} livre na ${d.sellExchange}: ${fx(a, 4)} (lido da corretora; para vender ≤ ${fx(filled, 4)})` }; },
    async result(f) {
      const matched = Math.min(num(f.filledSell), num(f.filledBuy));
      if (!(matched > 0) || !f.buyAvg || !f.sellAvg) return { netProfit: 0, detail: 'sem par compra/venda preenchido — resultado 0 (posição mantida, ver reconciliação)' };
      const net = matched * f.sellAvg * (1 - d.feeSell) - matched * f.buyAvg * (1 + d.feeBuy);
      return { netProfit: r8(net), realized: true, invest: r8(matched * f.buyAvg), detail: `REALIZADO pelas ordens confirmadas: ${fx(matched)} × (${fx(f.sellAvg)} − ${fx(f.buyAvg)}) − taxas = ${fx(net, 6)} ${quote}` };
    },
    async reconcile() {
      const a = await bal(), b0 = st.before || a;
      return { ok: true, before: b0, after: a, detail: `${quote} ${d.buyExchange} ${fx(b0.buyQuote, 4)}→${fx(a.buyQuote, 4)} · ${base} ${d.buyExchange} ${fx(b0.buyBase, 4)}→${fx(a.buyBase, 4)} · ${base} ${d.sellExchange} ${fx(b0.sellBase, 4)}→${fx(a.sellBase, 4)} · ${quote} ${d.sellExchange} ${fx(b0.sellQuote, 4)}→${fx(a.sellQuote, 4)} (saldos reais)` };
    },
    _state: st
  };
}

module.exports = { createSimAdapter, createRealAdapter };
