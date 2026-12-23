'use strict';
// JET7 2.7.0 — custos realistas das rotas USDT/fiat (USDT/BRL, USDT/EUR, USDT/USD) entre corretoras, SÓ EM SIMULAÇÃO.
// Custo total por operação = taxas de negociação (das 2 corretoras; inclui a Gate 0% de jet7-fees.js quando se aplica)
//   + slippage (VWAP) + reequilíbrio do USDT (taxa real da rede mais barata ÷ SIM_INV_OPS)
//   + custo bancário de devolver o fiat (percentagem + valor fixo por transferência ÷ SIM_INV_OPS), configurável POR MOEDA.
// O custo SEPA (EUR) e o de USD não são conhecidos: por omissão ficam "por confirmar" e usam o valor configurável
// (FIAT_BANK_FEE_PCT_EUR / FIAT_BANK_FEE_FIXED_EUR, ou o FIAT_BANK_FEE_PCT geral). A página mostra sempre o estado.
// Nenhuma ordem, levantamento ou transferência real é feito aqui.

const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const set = v => v !== undefined && v !== null && String(v).trim() !== '' && Number.isFinite(Number(v));

// { BRL: {pct, fixed, status, source}, EUR: {...}, USD: {...}, ... } para as moedas pedidas
function bankConfig(env = process.env, ccys = ['BRL', 'EUR', 'USD']) {
  const general = set(env.FIAT_BANK_FEE_PCT) ? Number(env.FIAT_BANK_FEE_PCT) : 0;
  const out = {};
  for (const c of ccys) {
    const pk = 'FIAT_BANK_FEE_PCT_' + c, fk = 'FIAT_BANK_FEE_FIXED_' + c;
    const hasPct = set(env[pk]), hasFixed = set(env[fk]);
    const pct = hasPct ? Number(env[pk]) : general, fixed = hasFixed ? Number(env[fk]) : 0;
    let status, source;
    if (hasPct || hasFixed) { status = 'configurado'; source = [hasPct ? pk : null, hasFixed ? fk : null].filter(Boolean).join(' + '); }
    else if (c === 'BRL') { status = 'configurado'; source = set(env.FIAT_BANK_FEE_PCT) ? 'FIAT_BANK_FEE_PCT (PIX; decisão do utilizador)' : 'omissão 0 (PIX)'; }
    else { status = 'por confirmar'; source = set(env.FIAT_BANK_FEE_PCT) ? 'FIAT_BANK_FEE_PCT (geral) — custo real ' + (c === 'EUR' ? 'SEPA' : 'bancário') + ' desconhecido' : 'omissão 0 — custo real ' + (c === 'EUR' ? 'SEPA' : 'bancário') + ' desconhecido'; }
    out[c] = { pct: Math.max(0, pct), fixed: Math.max(0, fixed), status, source };
  }
  return out;
}
const fiatOf = symbol => String(symbol || '').split('/')[1] || '';

// custo bancário por operação, em fiat: percentagem do valor + fixo amortizado pelas operações do ciclo de inventário
function bankCostFiat(cfg, ccy, amountFiat, invOps = 1) {
  const b = cfg[ccy] || { pct: 0, fixed: 0 };
  return num(amountFiat) * num(b.pct) / 100 + num(b.fixed) / Math.max(1, num(invOps, 1));
}
// decomposição do custo em USDT (para a página)
function breakdown({ amountUsdt, feeBuy, feeSell, mid, rebalanceUsdt, bankFiat, slippageUsdt }) {
  const trading = num(amountUsdt) * (num(feeBuy) + num(feeSell));
  const bank = mid > 0 ? num(bankFiat) / mid : 0;
  return { tradingUsdt: trading, rebalanceUsdt: num(rebalanceUsdt), bankUsdt: bank, slippageUsdt: num(slippageUsdt), totalUsdt: trading + num(rebalanceUsdt) + bank + num(slippageUsdt) };
}

module.exports = { bankConfig, bankCostFiat, breakdown, fiatOf };
