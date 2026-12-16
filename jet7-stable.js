// JET7 2.2 — Monitor de stablecoins: USDT, USDC, FDUSD, DAI, PYUSD, USDe.
// Estende guard.scoreStable (qualidade 0–100) com desvio de paridade, spread, profundidade, volume 24h, estabilidade histórica
// (desvio-padrão dos preços médios), estado de depósito/levantamento (quando fornecido) e uma pontuação de RISCO 0–100.
// Entrada por moeda: { exchanges: { ex: { bid, ask, depthQuote?, volume24h?, deposit?: bool, withdraw?: bool } }, history?: [mid | {t, mid}] }
// bid/ask são o preço da moeda em dólares (ex.: USDC/USDT para USDC; para o USDT usar USDT/USD ou o inverso de USDC/USDT).
// Só análise: não produz ordens nem recomenda execução.
'use strict';
const guard = require('./jet7-guard');

const STABLES = ['USDT', 'USDC', 'FDUSD', 'DAI', 'PYUSD', 'USDe'];
const norm = c => String(c || '').toUpperCase();
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const r4 = x => (x == null || !Number.isFinite(x) ? null : Math.round(x * 1e4) / 1e4);
// interpola 0..max conforme log10(v) entre `good` (0 pontos) e `bad` (max pontos)
const logPenalty = (v, good, bad, max) => { if (!(v > 0)) return max; const l = Math.log10(v), g = Math.log10(good), b = Math.log10(bad); return clamp((g - l) / (g - b), 0, 1) * max; };

function stdDev(xs) { if (xs.length < 2) return null; const m = xs.reduce((a, b) => a + b, 0) / xs.length; return Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1)); }

// Pontuação de risco (0 = baixo, 100 = alto), documentada:
//  desvio de paridade até 40 (1% = 40) · spread até 15 (0,2% = 15) · profundidade até 15 (≥1M = 0, ≤10k = 15, log)
//  volume 24h até 10 (≥100M = 0, ≤1M = 10, log; sem dado = 5) · instabilidade (desvio-padrão histórico) até 10 (0,5% = 10; sem histórico = 3)
//  depósitos/levantamentos suspensos: +5 se alguma corretora, +10 se todas · menos de 2 corretoras: +5
function analyzeStable(coin, data = {}, o = {}) {
  const depegPct = o.depegPct != null ? o.depegPct : 0.5;
  const base = guard.scoreStable(coin, data, { depegPct });
  const ex = Object.entries(data.exchanges || {}).filter(([, v]) => v && v.bid > 0 && v.ask > 0);
  const spreads = ex.map(([, v]) => (v.ask - v.bid) / ((v.ask + v.bid) / 2) * 100);
  const spreadPct = spreads.length ? spreads.reduce((a, b) => a + b, 0) / spreads.length : null;
  const vols = ex.map(([, v]) => Number(v.volume24h)).filter(x => x >= 0);
  const volume24h = vols.length ? vols.reduce((a, b) => a + b, 0) : null;
  const hist = (data.history || []).map(h => (typeof h === 'number' ? h : Number(h && h.mid))).filter(x => x > 0);
  const sd = stdDev(hist), stdDevPct = sd == null ? null : sd * 100;
  const maxHistDevPct = hist.length ? Math.max(...hist.map(x => Math.abs(x - 1) * 100)) : null;
  const flag = k => { const all = Object.entries(data.exchanges || {}); const known = all.filter(([, v]) => v && typeof v[k] === 'boolean'); return { known: known.length, enabled: known.filter(([, v]) => v[k]).map(([x]) => x), disabled: known.filter(([, v]) => !v[k]).map(([x]) => x) }; };
  const deposit = flag('deposit'), withdraw = flag('withdraw');
  const reasons = [], parts = {};
  if (base.mid == null) return { coin, label: 'ANÁLISE', exchanges: 0, mid: null, deviationPct: null, riskScore: null, riskLevel: 'sem dados', reasons: ['sem cotações'], qualityScore: 0, deposit, withdraw };
  const signedDevPct = (base.mid - 1) * 100;
  parts.deviation = clamp(Math.abs(signedDevPct) * 40, 0, 40);
  parts.spread = spreadPct == null ? 0 : clamp(spreadPct * 75, 0, 15);
  parts.depth = logPenalty(base.depthQuote, 1e6, 1e4, 15);
  parts.volume = volume24h == null ? 5 : logPenalty(volume24h, 1e8, 1e6, 10);
  parts.stability = stdDevPct == null ? 3 : clamp(stdDevPct * 20, 0, 10);
  const susp = deposit.disabled.length + withdraw.disabled.length, knownN = deposit.known + withdraw.known;
  parts.suspensions = susp === 0 ? 0 : (susp >= knownN && knownN > 0 ? 10 : 5);
  parts.coverage = base.exchanges < 2 ? 5 : 0;
  const riskScore = Math.round(Math.min(100, Object.values(parts).reduce((a, b) => a + b, 0)));
  if (base.depeg) reasons.push(`desvio de paridade ${Math.abs(signedDevPct).toFixed(3)}% > ${depegPct}%`);
  if (spreadPct != null && spreadPct > 0.1) reasons.push(`spread médio ${spreadPct.toFixed(3)}%`);
  if (base.depthQuote < 1e5) reasons.push(`profundidade baixa (${base.depthQuote})`);
  if (stdDevPct != null && stdDevPct > 0.2) reasons.push(`instável: desvio-padrão ${stdDevPct.toFixed(3)}%`);
  if (deposit.disabled.length) reasons.push(`depósitos suspensos: ${deposit.disabled.join(', ')}`);
  if (withdraw.disabled.length) reasons.push(`levantamentos suspensos: ${withdraw.disabled.join(', ')}`);
  if (base.exchanges < 2) reasons.push('cotada em menos de 2 corretoras');
  return {
    coin, label: 'ANÁLISE', exchanges: base.exchanges, mid: r4(base.mid), deviationPct: r4(Math.abs(signedDevPct)), signedDeviationPct: r4(signedDevPct), depeg: base.depeg,
    spreadPct: r4(spreadPct), depthQuote: base.depthQuote, volume24h, stdDevPct: r4(stdDevPct), maxHistDeviationPct: r4(maxHistDevPct), samples: hist.length,
    deposit, withdraw, qualityScore: base.score, riskScore, riskLevel: riskScore < 25 ? 'baixo' : riskScore < 50 ? 'médio' : 'alto',
    riskParts: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, Math.round(v * 10) / 10])), reasons
  };
}

// todas as moedas da lista (as que não têm dados aparecem como "sem dados"), ordenadas do menor para o maior risco
function analyzeAll(map = {}, o = {}) {
  const coins = o.coins || STABLES;
  const byNorm = Object.fromEntries(Object.entries(map).map(([k, v]) => [norm(k), v]));
  return coins.map(c => analyzeStable(c, byNorm[norm(c)] || {}, o))
    .sort((a, b) => (a.riskScore == null) - (b.riskScore == null) || (a.riskScore || 0) - (b.riskScore || 0));
}

module.exports = { STABLES, stdDev, analyzeStable, analyzeAll };
