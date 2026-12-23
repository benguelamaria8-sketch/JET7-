'use strict';
// JET7 2.4.0 — nível de risco automático por rota (baixo / médio / alto) e estado executável/bloqueada.
// Funções puras (sem rede, sem estado): recebem a rota normalizada e o contexto, devolvem a avaliação.
// Regra de ouro: uma rota NUNCA é "executável" se o líquido estiver abaixo do mínimo, se faltar saldo
// (ou não se souber o saldo), se os dados estiverem desatualizados, se faltar liquidez, se a corretora
// estiver degradada/indisponível, se precisar de transferência (só simulação) ou se a emergência estiver ativa.

const LEVELS = ['baixo', 'médio', 'alto'];
const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };

function levelOf(score) { return score < 25 ? 'baixo' : score < 50 ? 'médio' : 'alto'; }
const LEVEL_RANK = { baixo: 0, 'médio': 1, medio: 1, alto: 2 };
const normLevel = s => { const k = String(s || '').toLowerCase().trim(); return k === 'medio' ? 'médio' : (LEVEL_RANK[k] != null ? k : null); };

// tempo estimado (s): latência das duas corretoras (ida e volta) + margem; com transferência soma o tempo da rede
function estTimeSec({ latBuyMs, latSellMs, transferSec } = {}) {
  const lat = Math.max(num(latBuyMs, 400), num(latSellMs, 400));
  const base = Math.max(1, Math.round((lat * 2 + 1000) / 1000));
  return base + Math.max(0, Math.round(num(transferSec, 0)));
}

// o: { kind: 'simultanea'|'fiat'|'fiat_transfer', symbol, buyExchange, sellExchange, amount, invest, netProfit, netPct, feesTotal,
//      depthQuote, slippagePct, quoteAgeMs, meetsMin, rejected:[], needsTransfer, needBuy:{coin, amount}, needSell:{coin, amount} }
// ctx: { minNetPct, minProfitUsdt, maxQuoteAgeMs, minDepthQuote, maxSlippagePct, health(id)->{status, recentFailures},
//        balance(id, coin)->number|null (null = desconhecido), killSwitch, simulationOnlyKinds:Set }
function assessRoute(o, ctx = {}) {
  const factors = [], reasons = [];
  let score = 0;
  const amount = num(o.invest, num(o.amount, 0));
  const minDepth = num(ctx.minDepthQuote, 0), maxSlip = num(ctx.maxSlippagePct, 0.1), maxAge = num(ctx.maxQuoteAgeMs, 5000);
  const depth = o.depthQuote == null ? null : num(o.depthQuote, 0), slip = o.slippagePct == null ? null : Math.abs(num(o.slippagePct, 0));
  const age = o.quoteAgeMs == null ? null : num(o.quoteAgeMs, 0);

  // 1) profundidade / liquidez
  if (depth == null) { score += 25; factors.push('profundidade desconhecida'); reasons.push('sem dados de liquidez'); }
  else if ((minDepth > 0 && depth < minDepth) || depth < amount) { score += 40; factors.push('liquidez insuficiente'); reasons.push('sem liquidez suficiente'); }
  else if (depth < amount * 2) { score += 20; factors.push('livro fino (< 2× o valor)'); }
  else if (depth < amount * 5) { score += 8; factors.push('livro moderado (< 5× o valor)'); }
  // 2) slippage
  if (slip != null) {
    if (slip > maxSlip) { score += 30; factors.push('slippage acima do máximo'); reasons.push('slippage estimado acima do máximo'); }
    else if (slip > maxSlip / 2) { score += 12; factors.push('slippage elevado'); }
  }
  // 3) idade dos dados
  if (age == null) { score += 20; factors.push('idade dos dados desconhecida'); reasons.push('dados sem carimbo de tempo'); }
  else if (age > maxAge) { score += 40; factors.push('dados desatualizados'); reasons.push('dados desatualizados'); }
  else if (age > maxAge / 2) { score += 10; factors.push('dados a envelhecer'); }
  // 4) saúde das corretoras (falhas recentes / degradada / disjuntor)
  for (const id of [o.buyExchange, o.sellExchange]) {
    const h = (ctx.health && ctx.health(id)) || { status: 'ok', recentFailures: 0 };
    if (h.status === 'indisponivel') { score += 50; factors.push(id + ' indisponível'); reasons.push('corretora ' + id + ' indisponível (disjuntor)'); }
    else if (h.status === 'degradada') { score += 25; factors.push(id + ' degradada'); reasons.push('corretora ' + id + ' degradada (falhas recentes)'); }
    const rf = num(h.recentFailures, 0); if (rf > 0 && h.status === 'ok') { score += Math.min(15, rf * 5); factors.push(id + ': ' + rf + ' falha(s) recente(s)'); }
  }
  // 5) transferência entre corretoras
  if (o.needsTransfer) { score += 25; factors.push('precisa de transferência'); reasons.push('precisa de transferência (só simulação)'); }
  score = Math.min(100, Math.round(score));

  // estado executável
  const minPct = num(ctx.minNetPct, 0), minUsdt = num(ctx.minProfitUsdt, 0);
  if (ctx.killSwitch) reasons.unshift('paragem de emergência ativa');
  if (!(num(o.netPct, -Infinity) >= minPct)) reasons.unshift(`líquido ${num(o.netPct, 0).toFixed(3)}% abaixo do mínimo ${minPct}%`);
  else if (num(o.netProfit, 0) <= 0 || num(o.netProfit, 0) < minUsdt) reasons.unshift('lucro líquido abaixo do mínimo em USDT');
  if (o.meetsMin === false && !(Array.isArray(o.rejected) && o.rejected.length)) reasons.push('não passa os filtros do servidor');
  if (ctx.balance) {
    for (const need of [o.needBuy, o.needSell]) {
      if (!need || !need.coin) continue;
      const ex = need === o.needBuy ? o.buyExchange : o.sellExchange, have = ctx.balance(ex, need.coin);
      if (have == null) reasons.push('saldo desconhecido na ' + ex);
      else if (have + 1e-9 < num(need.amount, 0)) reasons.push(`saldo insuficiente na ${ex} (${need.coin} ${have.toFixed(2)} < ${num(need.amount, 0).toFixed(2)})`);
    }
  } else reasons.push('saldo não verificado');
  if (Array.isArray(o.rejected)) for (const r of o.rejected) if (r && !reasons.includes(String(r))) reasons.push(String(r));
  const uniq = [...new Set(reasons)];
  const executable = uniq.length === 0;
  const net = num(o.netProfit, 0);
  const riskAdjNet = net > 0 ? net * (1 - Math.min(score, 90) / 100) : net;
  return { level: levelOf(score), score, factors, executable, status: executable ? 'executável' : 'bloqueada', reasons: uniq, reason: executable ? null : uniq[0], riskAdjNet: Math.round(riskAdjNet * 1e6) / 1e6 };
}

// "mais interessante": líquido ajustado ao risco; empate → executável primeiro → menor risco
function rankRoutes(list) {
  return list.slice().sort((a, b) => (num(b.risk && b.risk.riskAdjNet) - num(a.risk && a.risk.riskAdjNet)) || ((b.risk && b.risk.executable ? 1 : 0) - (a.risk && a.risk.executable ? 1 : 0)) || (num(a.risk && a.risk.score) - num(b.risk && b.risk.score)));
}

// filtros (aplicados no servidor e testados): exchange, symbol, stable (moeda no par), minNetPct, minDepth, risk (nível máximo), onlyExecutable, kind
function filterRoutes(list, f = {}) {
  const ex = f.exchange ? String(f.exchange).toLowerCase() : null;
  const sym = f.symbol ? String(f.symbol).toUpperCase() : null;
  const stable = f.stable ? String(f.stable).toUpperCase() : null;
  const minNet = f.minNetPct === '' || f.minNetPct == null ? null : Number(f.minNetPct);
  const minDepth = f.minDepth === '' || f.minDepth == null ? null : Number(f.minDepth);
  const maxLevel = normLevel(f.risk);
  const kind = f.kind ? String(f.kind) : null;
  return list.filter(o => {
    if (ex && o.buyExchange !== ex && o.sellExchange !== ex) return false;
    if (sym && String(o.symbol).toUpperCase() !== sym) return false;
    if (stable && !String(o.symbol).toUpperCase().split('/').includes(stable)) return false;
    if (minNet != null && Number.isFinite(minNet) && !(num(o.netPct, -Infinity) >= minNet)) return false;
    if (minDepth != null && Number.isFinite(minDepth) && !(num(o.depthQuote, -Infinity) >= minDepth)) return false;
    if (maxLevel && o.risk && LEVEL_RANK[o.risk.level] > LEVEL_RANK[maxLevel]) return false;
    if (f.onlyExecutable && !(o.risk && o.risk.executable)) return false;
    if (kind && o.kind !== kind) return false;
    return true;
  });
}

module.exports = { assessRoute, rankRoutes, filterRoutes, estTimeSec, levelOf, normLevel, LEVELS };
