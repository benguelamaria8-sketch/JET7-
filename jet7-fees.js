'use strict';
// JET7 2.5.0 — resolução da taxa por corretora/par com origem explícita.
// Gate: desde 2026-12-17 cobra 0% maker e 0% taker em 18 pares spot de stablecoins, sem restrição de nível VIP
// (site, app e API). Fonte: https://www.gate.com/announcements/article/103375
// Regra: 1) FEE_OVERRIDES explícito ganha sempre ("fixa"); 2) para a Gate num par da lista promocional, se a conta
// (fetchTradingFee/fetchTradingFees) já devolver 0 → origem "conta"; se devolver a taxa antiga ou falhar → 0 com
// origem "promo 0%"; 3) restantes pares: taxa da conta ("conta") ou taxa pública do mercado ("genérica").

// lista completa do anúncio (16 contra USDT + USDT/USD + USDC/USD1)
const GATE_ZERO_FEE_DEFAULT = [
  'USDC/USDT', 'USD1/USDT', 'FDUSD/USDT', 'USDE/USDT', 'RLUSD/USDT', 'PYUSD/USDT', 'USDS/USDT', 'USDD/USDT',
  'USDG/USDT', 'USDP/USDT', 'USDPT/USDT', 'TUSD/USDT', 'U/USDT', 'GHO/USDT', 'USAT/USDT', 'CRVUSD/USDT',
  'USDT/USD', 'USDC/USD1'
];
const GATE_ZERO_FEE_SINCE = '2026-12-17';
const GATE_ZERO_FEE_SOURCE = 'https://www.gate.com/announcements/article/103375';

// GATE_ZERO_FEE_PAIRS: lista separada por vírgulas; vazia/"none"/"off" desliga o override; não definida = lista do anúncio
function parseZeroFeePairs(raw) {
  if (raw === undefined || raw === null) return new Set(GATE_ZERO_FEE_DEFAULT);
  const s = String(raw).trim();
  if (!s || /^(none|off|false|0)$/i.test(s)) return new Set();
  return new Set(s.split(',').map(x => x.trim().toUpperCase()).filter(x => /^[A-Z0-9]+\/[A-Z0-9]+$/.test(x)));
}

/**
 * resolveFee({ exchange, symbol, side, override, account, market, zeroPairs })
 *  side: 'taker' | 'maker'; override: número de FEE_OVERRIDES (ou undefined); account: taxa devolvida pela conta (ou undefined);
 *  market: taxa pública do mercado ccxt (ou undefined). Devolve { fee, source, promo }.
 */
function resolveFee({ exchange, symbol, side = 'taker', override, account, market, zeroPairs } = {}) {
  if (side === 'taker' && typeof override === 'number' && Number.isFinite(override)) return { fee: override, source: 'fixa', promo: false };
  const acc = typeof account === 'number' && Number.isFinite(account) ? (side === 'taker' ? Math.abs(account) : account) : undefined;
  if (exchange === 'gate' && zeroPairs && zeroPairs.has(String(symbol).toUpperCase())) {
    if (acc !== undefined && acc <= 0) return { fee: acc, source: 'conta', promo: true };   // a API já devolve 0 (ou rebate)
    return { fee: 0, source: 'promo 0%', promo: true };                                       // taxa antiga ou falha → 0
  }
  if (acc !== undefined) return { fee: acc, source: 'conta', promo: false };
  if (typeof market === 'number' && Number.isFinite(market)) return { fee: market, source: 'genérica', promo: false };
  return { fee: side === 'taker' ? 0.001 : null, source: 'genérica', promo: false };
}

// resumo da origem por corretora a partir das origens de cada par ativo (ex.: "promo 0%" ou "conta + promo 0%")
function summarizeSources(map) {
  const vals = [...new Set(Object.values(map || {}))];
  if (!vals.length) return 'genérica';
  const order = ['conta', 'promo 0%', 'fixa', 'genérica'];
  return vals.sort((a, b) => order.indexOf(a) - order.indexOf(b)).join(' + ');
}

module.exports = { GATE_ZERO_FEE_DEFAULT, GATE_ZERO_FEE_SINCE, GATE_ZERO_FEE_SOURCE, parseZeroFeePairs, resolveFee, summarizeSources };
