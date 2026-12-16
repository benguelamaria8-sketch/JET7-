// JET7 2.2 — Inteligência estatística (sem LLM, sem rede). Só descreve e classifica números que recebe:
// classificação de oportunidades, anomalias (z-score e MAD), volatilidade, qualidade do sinal, padrões por hora e por corretora
// e um relatório em texto gerado por regras. É CONSULTIVO: não executa, não autoriza e não produz cotações nem preços.
// A decisão de executar pertence ao RiskShield e ao servidor.
'use strict';

const r4 = x => (x == null || !Number.isFinite(x) ? null : Math.round(x * 1e4) / 1e4);
const nums = xs => (xs || []).map(Number).filter(Number.isFinite);
const mean = xs => { xs = nums(xs); return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null; };
const std = xs => { xs = nums(xs); if (xs.length < 2) return null; const m = mean(xs); return Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1)); };
const median = xs => { xs = nums(xs).sort((a, b) => a - b); if (!xs.length) return null; const k = xs.length >> 1; return xs.length % 2 ? xs[k] : (xs[k - 1] + xs[k]) / 2; };
const mad = xs => { const m = median(xs); return m == null ? null : median(nums(xs).map(x => Math.abs(x - m))); };

function zScores(xs) { xs = nums(xs); const m = mean(xs), s = std(xs); return xs.map(x => (s ? (x - m) / s : 0)); }
// pontuação robusta (Iglewicz–Hoaglin): 0,6745 × (x − mediana) / MAD
function madScores(xs) { xs = nums(xs); const m = median(xs), d = mad(xs); return xs.map(x => (d ? 0.6745 * (x - m) / d : 0)); }
// o: { method: 'mad' | 'z', threshold } (por omissão MAD 3,5; z 3)
function detectAnomalies(xs, o = {}) {
  const method = o.method === 'z' ? 'z' : 'mad', thr = o.threshold != null ? o.threshold : (method === 'z' ? 3 : 3.5);
  const v = nums(xs), sc = method === 'z' ? zScores(v) : madScores(v);
  return v.map((value, index) => ({ index, value, score: r4(sc[index]) })).filter(a => Math.abs(a.score) > thr).map(a => ({ ...a, method, threshold: thr }));
}
// o valor `x` é anómalo face ao histórico? (MAD; com MAD = 0 usa desvio absoluto face à mediana > tolAbs)
function isAnomalous(x, history, o = {}) {
  const h = nums(history); if (h.length < 5 || !Number.isFinite(Number(x))) return { anomalous: false, score: null, reason: 'histórico curto' };
  const m = median(h), d = mad(h);
  if (!d) { const off = Math.abs(x - m); return { anomalous: off > (o.tolAbs != null ? o.tolAbs : 0.05), score: null, reason: 'histórico sem dispersão' }; }
  const s = 0.6745 * (x - m) / d; return { anomalous: Math.abs(s) > (o.threshold || 3.5), score: r4(s) };
}

// volatilidade de uma série de valores positivos (desvio-padrão dos retornos logarítmicos, em %)
function volatility(series) {
  const v = nums(series).filter(x => x > 0); if (v.length < 3) return { samples: v.length, returnsStdPct: null, rangePct: null, level: 'sem dados' };
  const rets = []; for (let i = 1; i < v.length; i++) rets.push(Math.log(v[i] / v[i - 1]));
  const s = std(rets) * 100, rng = (Math.max(...v) / Math.min(...v) - 1) * 100;
  return { samples: v.length, returnsStdPct: r4(s), rangePct: r4(rng), level: s < 0.02 ? 'baixa' : s < 0.1 ? 'média' : 'alta' };
}

// qualidade do sinal de uma rota ao longo do tempo. samples: [{ t, netPct }] ou números
function signalQuality(samples) {
  const v = nums((samples || []).map(s => (typeof s === 'number' ? s : s && s.netPct)));
  if (v.length < 3) return { samples: v.length, score: 0, level: 'insuficiente' };
  const m = mean(v), s = std(v) || 0, pos = v.filter(x => x > 0).length / v.length;
  const snr = s > 0 ? m / s : (m > 0 ? 10 : 0);
  const score = Math.round(Math.max(0, Math.min(100, pos * 50 + Math.max(0, Math.min(snr, 3)) / 3 * 30 + Math.min(v.length, 50) / 50 * 20)));
  return { samples: v.length, meanNetPct: r4(m), stdNetPct: r4(s), persistencePct: r4(pos * 100), snr: r4(snr), anomalies: detectAnomalies(v).length, score, level: score >= 70 ? 'alta' : score >= 40 ? 'média' : 'baixa' };
}

// classificação de UMA oportunidade (do scanner). ctx: { history: [netPct passados da mesma rota] }
function classify(opp, ctx = {}) {
  const o = opp || {}, reasons = [];
  const net = Number(o.netPct), risk = o.risk && Number.isFinite(o.risk.score) ? o.risk.score : 100, conf = Number.isFinite(o.confidence) ? o.confidence : 0;
  const an = isAnomalous(net, ctx.history || []);
  let cls;
  if (an.anomalous) { cls = 'suspeita'; reasons.push(`líquido fora do padrão da rota (MAD ${an.score == null ? '—' : an.score}) — possível dado errado`); }
  else if (!o.executable || !(net > 0)) { cls = 'descartar'; reasons.push(!(net > 0) ? 'sem lucro líquido estimado' : 'não passou os filtros do scanner'); }
  else if (net >= 0.3 && risk < 30 && conf >= 0.8) { cls = 'forte'; reasons.push('líquido alto, risco baixo, dados frescos'); }
  else if (net >= 0.1 && risk < 60) { cls = 'moderada'; reasons.push('líquido e risco aceitáveis'); }
  else { cls = 'fraca'; reasons.push(risk >= 60 ? 'risco de execução alto' : 'líquido baixo'); }
  return { id: o.id || null, kind: o.kind || null, class: cls, netPct: r4(net), riskScore: risk, confidence: conf, anomaly: an, reasons, advisory: true, authorizes: false };
}

// padrões por hora (UTC + tzOffsetMin) e por corretora. records: [{ at, netPct, success?, exchange? | buyExchange/sellExchange }]
function patterns(records, o = {}) {
  const tz = Number(o.tzOffsetMin) || 0, byHour = {}, byExchange = {};
  const add = (m, k, r) => { const e = m[k] = m[k] || { count: 0, sum: 0, ok: 0, okKnown: 0 }; e.count++; e.sum += Number(r.netPct) || 0; if (typeof r.success === 'boolean') { e.okKnown++; if (r.success) e.ok++; } };
  for (const r of records || []) {
    const t = typeof r.at === 'number' ? r.at : Date.parse(r.at); if (!Number.isFinite(t)) continue;
    add(byHour, new Date(t + tz * 60000).getUTCHours(), r);
    for (const ex of new Set([r.exchange, r.buyExchange, r.sellExchange].filter(Boolean))) add(byExchange, ex, r);
  }
  const fin = (k, e) => ({ key: k, count: e.count, avgNetPct: r4(e.sum / e.count), successRatePct: e.okKnown ? r4(e.ok / e.okKnown * 100) : null });
  const hours = Object.entries(byHour).map(([h, e]) => ({ hour: Number(h), ...fin(h, e) })).sort((a, b) => a.hour - b.hour);
  const exs = Object.entries(byExchange).map(([x, e]) => ({ exchange: x, ...fin(x, e) })).sort((a, b) => b.count - a.count);
  const best = hours.slice().sort((a, b) => b.avgNetPct - a.avgNetPct)[0] || null, worst = hours.slice().sort((a, b) => a.avgNetPct - b.avgNetPct)[0] || null;
  return { tzOffsetMin: tz, byHour: hours, byExchange: exs, bestHour: best ? best.hour : null, worstHour: worst ? worst.hour : null };
}

// relatório em texto por regras. input: { opportunities?: [...], records?: [...], stables?: [analyzeStable...], perf?: metrics, tzOffsetMin? }
function report(input = {}) {
  const lines = [], facts = {};
  const opps = input.opportunities || [];
  if (opps.length) {
    const cls = opps.map(o => classify(o, { history: (input.history || {})[o.id] || [] }));
    const count = c => cls.filter(x => x.class === c).length;
    facts.opportunities = { total: opps.length, forte: count('forte'), moderada: count('moderada'), fraca: count('fraca'), descartar: count('descartar'), suspeita: count('suspeita') };
    lines.push(`Oportunidades analisadas: ${opps.length} (fortes ${facts.opportunities.forte}, moderadas ${facts.opportunities.moderada}, fracas ${facts.opportunities.fraca}, descartadas ${facts.opportunities.descartar}, suspeitas ${facts.opportunities.suspeita}).`);
    if (facts.opportunities.suspeita) lines.push('Há oportunidades com valores fora do padrão: verificar os dados antes de confiar nelas.');
    if (!facts.opportunities.forte && !facts.opportunities.moderada) lines.push('Nenhuma oportunidade com qualidade suficiente neste momento.');
  } else lines.push('Sem oportunidades para analisar.');
  if ((input.records || []).length) {
    const p = patterns(input.records, { tzOffsetMin: input.tzOffsetMin });
    facts.patterns = { bestHour: p.bestHour, worstHour: p.worstHour, topExchange: p.byExchange[0] ? p.byExchange[0].exchange : null };
    if (p.bestHour != null) lines.push(`Melhor hora média: ${String(p.bestHour).padStart(2, '0')}h; pior: ${String(p.worstHour).padStart(2, '0')}h (${p.byHour.length} horas com registos).`);
    if (facts.patterns.topExchange) lines.push(`Corretora com mais registos: ${facts.patterns.topExchange}.`);
    const sq = signalQuality(input.records.map(r => r.netPct)); facts.signal = sq;
    lines.push(`Qualidade do sinal: ${sq.level} (${sq.score}/100; persistência ${sq.persistencePct == null ? '—' : sq.persistencePct + '%'}).`);
  }
  if ((input.stables || []).length) {
    const bad = input.stables.filter(s => s.riskLevel === 'alto').map(s => s.coin); facts.stablesHighRisk = bad;
    lines.push(bad.length ? `Stablecoins com risco alto: ${bad.join(', ')}.` : 'Nenhuma stablecoin com risco alto.');
  }
  if (input.perf) {
    const m = input.perf; facts.perf = { netPnl: m.netPnl, maxDrawdown: m.maxDrawdown, winRatePct: m.winRatePct };
    lines.push(`Desempenho SIMULADO: P&L líquido ${m.netPnl}, drawdown máximo ${m.maxDrawdown}, taxa de sucesso ${m.winRatePct}%.`);
    if (m.netPnl <= 0) lines.push('O resultado simulado não é positivo depois de custos.');
  }
  lines.push('Análise estatística consultiva: não executa nem autoriza operações.');
  return { text: lines.join('\n'), lines, facts, advisory: true, authorizes: false, generatedBy: 'regras' };
}

module.exports = { mean, std, median, mad, zScores, madScores, detectAnomalies, isAnomalous, volatility, signalQuality, classify, patterns, report };
