'use strict';
// JET7 2.7.0 — indicadores Angola (AOA) e referência cambial EUR/USD. SÓ INFORMATIVO: nenhuma corretora tem par AOA.
// Fonte oficial: Banco Nacional de Angola (BNA), endpoint público
//   https://www.bna.ao/service/rest/taxas/get/taxa/referencia?moeda=USD&tipocambio=B   (e moeda=EUR)
// Resposta lida a 22/12/2026: {"genericResponse":[{"taxa":913,"tipoCambio":"B","descricaoTipoCambio":"Taxa de referencia - VENDA","data":"2026-12-22",...}],"success":true}
// Regras: cache (FX27_TTL_SEC), timeout (FX27_TIMEOUT_MS), falha → "indisponível" sem valores. Nunca inventa uma taxa.
// Um valor já lido com sucesso pode continuar a ser mostrado como "desatualizado" (com a data do BNA) até FX27_STALE_MAX_MIN.
// EUR/USD de referência = (EUR/AOA) ÷ (USD/AOA), ambos do BNA no mesmo dia. Não é uma stablecoin nem uma cotação negociável.

const num = (v, d = null) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const BNA_URL = 'https://www.bna.ao/service/rest/taxas/get/taxa/referencia';
const CCYS = ['USDT', 'USD', 'EUR', 'AOA'];
const WARN_AOA = 'Nenhuma corretora (CEX) tem par em AOA: os valores em kwanza são só um indicador, calculados com a taxa oficial de referência do BNA, que não é uma cotação negociável (bancos e mercado praticam outros valores). P2P está fora do JET7.';

// lê a resposta do BNA para uma moeda; lança erro se o formato não for o esperado (nunca devolve um número inventado)
function parseBNA(json, ccy) {
  if (!json || json.success !== true || !Array.isArray(json.genericResponse) || !json.genericResponse.length) throw new Error('BNA: resposta sem dados' + (json && json.message ? ' — ' + String(json.message).slice(0, 120) : ''));
  const r = json.genericResponse.find(x => String(x.codigoMoeda || '').toUpperCase() === ccy) || json.genericResponse[0];
  const rate = num(r.taxa);
  if (!(rate > 0)) throw new Error('BNA: taxa inválida');
  if (String(r.codigoMoeda || ccy).toUpperCase() !== ccy) throw new Error('BNA: moeda diferente da pedida');
  return { ccy, rate, date: r.data || null, type: r.tipoCambio || null, desc: r.descricaoTipoCambio || null };
}

// cliente BNA com cache; fetchImpl injetável (testes)
function createBNA({ url = BNA_URL, tipo = 'B', ttlMs = 3600000, timeoutMs = 8000, staleMaxMs = 6 * 3600000, fetchImpl = (typeof fetch === 'function' ? fetch : null), now = () => Date.now() } = {}) {
  const st = { good: null, goodAt: 0, triedAt: 0, error: null, fails: 0, oks: 0, pending: null };
  async function fetchOne(ccy) {
    if (!fetchImpl) throw new Error('fetch indisponível');
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    const t = setTimeout(() => { try { ctl && ctl.abort(); } catch (e) {} }, timeoutMs); if (t.unref) t.unref();
    try {
      const r = await fetchImpl(`${url}?moeda=${encodeURIComponent(ccy)}&tipocambio=${encodeURIComponent(tipo)}`, { signal: ctl ? ctl.signal : undefined, headers: { Accept: 'application/json' } });
      if (!r || !r.ok) throw new Error('BNA HTTP ' + (r ? r.status : '?'));
      return parseBNA(await r.json(), ccy);
    } catch (e) { throw new Error(e && e.name === 'AbortError' ? `BNA: sem resposta em ${timeoutMs} ms` : String((e && e.message) || e).slice(0, 160)); }
    finally { clearTimeout(t); }
  }
  async function refresh() {
    if (st.pending) return st.pending;
    st.pending = (async () => {
      st.triedAt = now();
      try {
        const [usd, eur] = await Promise.all([fetchOne('USD'), fetchOne('EUR')]);
        st.good = { usd, eur }; st.goodAt = now(); st.error = null; st.oks++;
      } catch (e) { st.error = String(e.message || e); st.fails++; }
    })().finally(() => { st.pending = null; });
    return st.pending;
  }
  // devolve o estado atual (lê de novo se a cache expirou; falha recente → espera 5 min antes de tentar outra vez)
  async function get({ force = false } = {}) {
    const t = now(), fresh = st.good && t - st.goodAt < ttlMs, backoff = st.error && t - st.triedAt < Math.min(ttlMs, 300000);
    if (force || (!fresh && !backoff)) await refresh();
    return view();
  }
  function view() {
    const t = now();
    if (st.good && !st.error && t - st.goodAt < ttlMs) return out('ok');
    if (st.good && t - st.goodAt < staleMaxMs) return out(st.error ? 'desatualizado' : 'ok');
    return { status: 'indisponivel', source: 'BNA', usd: null, eur: null, eurusd: null, fetchedAt: st.goodAt ? new Date(st.goodAt).toISOString() : null, error: st.error || (st.good ? 'valor guardado expirou' : 'ainda não lido'), counters: { oks: st.oks, fails: st.fails } };
  }
  function out(status) {
    const { usd, eur } = st.good;
    return { status, source: 'BNA — taxa de referência oficial (' + (usd.desc || 'tipo ' + usd.type) + ')', usd, eur,
      eurusd: { value: eur.rate / usd.rate, source: 'derivado do BNA: (EUR/AOA) ÷ (USD/AOA)', date: eur.date === usd.date ? usd.date : (usd.date + ' / ' + eur.date) },
      fetchedAt: new Date(st.goodAt).toISOString(), error: st.error, counters: { oks: st.oks, fails: st.fails } };
  }
  return { get, view, refresh, state: st };
}

// mediana simples
function median(xs) { const a = xs.filter(x => Number.isFinite(x)).sort((x, y) => x - y); if (!a.length) return null; const m = Math.floor(a.length / 2); return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; }

/**
 * Indicadores (funções puras). Entradas:
 *  fx: saída de createBNA().view();  cex: { 'USDT/EUR': {mid, spreadPct, fee, exchanges}, 'USDT/USD': {...} } (preço implícito das CEX; null se não houver)
 *  amountUsdt: capital de referência; profitUsdt: resultado (ex.: lucro simulado 24 h); ccy: moeda escolhida
 *  bank: { EUR: {pct, fixed, status}, USD: {...} } custo bancário configurado
 * Nada é inventado: sem dados → null com o motivo.
 */
function indicators({ fx, cex = {}, amountUsdt = null, profitUsdt = null, ccy = 'USDT', bank = {} } = {}) {
  ccy = CCYS.includes(String(ccy).toUpperCase()) ? String(ccy).toUpperCase() : 'USDT';
  const okFx = fx && (fx.status === 'ok' || fx.status === 'desatualizado') && fx.usd && fx.eur;
  const usdAoa = okFx ? fx.usd.rate : null, eurAoa = okFx ? fx.eur.rate : null, eurusdRef = okFx ? fx.eurusd.value : null;
  const ue = cex['USDT/EUR'] && num(cex['USDT/EUR'].mid) > 0 ? cex['USDT/EUR'] : null;   // EUR por 1 USDT
  const uu = cex['USDT/USD'] && num(cex['USDT/USD'].mid) > 0 ? cex['USDT/USD'] : null;   // USD por 1 USDT
  const notes = [];
  // 1 USDT em cada moeda
  const usdPerUsdt = uu ? uu.mid : 1;
  if (!uu) notes.push('USDT→USD: sem livro USDT/USD lido; usa-se 1 USDT = 1 USD (paridade assumida, marcado como estimativa).');
  const eurPerUsdtCex = ue ? ue.mid : null;
  const eurPerUsdtRef = eurusdRef ? usdPerUsdt / eurusdRef : null;
  const rate = {
    USDT: { value: 1, source: 'unidade' },
    USD: { value: usdPerUsdt, source: uu ? 'CEX USDT/USD (mediana do meio do livro)' : 'paridade assumida 1:1', assumed: !uu },
    EUR: eurPerUsdtCex != null ? { value: eurPerUsdtCex, source: 'CEX USDT/EUR (mediana do meio do livro)' } : eurPerUsdtRef != null ? { value: eurPerUsdtRef, source: 'referência BNA (EUR/USD derivado)', reference: true } : { value: null, source: 'indisponível' },
    AOA: usdAoa != null ? { value: usdPerUsdt * usdAoa, source: 'BNA USD/AOA × USD por USDT', indicatorOnly: true } : { value: null, source: 'BNA indisponível' }
  };
  // custo de conversão do resultado para a moeda (taxa taker + meio spread + custo bancário configurado)
  const conv = c => {
    if (c === 'USDT') return { pct: 0, parts: [], status: 'sem conversão' };
    if (c === 'AOA') return { pct: null, parts: [], status: 'sem par AOA em nenhuma CEX — custo desconhecido (só indicador)' };
    const book = c === 'EUR' ? ue : uu, bk = bank[c] || {};
    if (!book) return { pct: null, parts: [], status: `sem livro USDT/${c} lido` };
    const fee = num(book.fee, 0) * 100, half = num(book.spreadPct, 0) / 2, bpct = num(bk.pct, 0);
    return { pct: fee + half + bpct, parts: [{ k: 'taxa de negociação', pct: fee }, { k: 'meio spread', pct: half }, { k: 'custo bancário', pct: bpct, status: bk.status || 'por confirmar', fixed: num(bk.fixed, 0) }], status: bk.status === 'configurado' ? 'ok' : 'custo bancário por confirmar' };
  };
  const cost = conv(ccy), r = rate[ccy].value;
  const inCcy = v => (v == null || r == null ? null : v * r);
  const profitCcy = inCcy(profitUsdt), amountCcy = inCcy(amountUsdt);
  const fixedCcy = ccy === 'EUR' || ccy === 'USD' ? num(bank[ccy] && bank[ccy].fixed, 0) : 0;
  const netProfitCcy = profitCcy == null ? null : cost.pct == null ? null : profitCcy * (1 - cost.pct / 100) - (profitCcy > 0 ? fixedCcy : 0);
  // diferença cambial: preço implícito nas CEX vs referência
  const diff = {
    eurusd: ue && eurusdRef ? { cexImplied: usdPerUsdt / ue.mid, reference: eurusdRef, diffPct: ((usdPerUsdt / ue.mid) / eurusdRef - 1) * 100, explain: 'EUR/USD implícito nas CEX = (USD por USDT) ÷ (EUR por USDT), comparado com o EUR/USD derivado do BNA' } : null,
    usdtusd: uu ? { cex: uu.mid, reference: 1, diffPct: (uu.mid - 1) * 100, explain: 'USDT/USD nas CEX vs paridade 1,00' } : null
  };
  const warnings = [WARN_AOA]; if (!okFx) warnings.push('Taxa oficial BNA indisponível agora: não há valores em AOA nem EUR/USD de referência.');
  if (fx && fx.status === 'desatualizado') warnings.push('BNA não respondeu na última tentativa: a mostrar a última taxa lida (' + (fx.usd && fx.usd.date) + ').');
  return { ccy, rates: rate, fx: { status: fx ? fx.status : 'indisponivel', usdAoa, eurAoa, eurusd: eurusdRef, date: okFx ? fx.usd.date : null, source: okFx ? fx.source : null },
    amount: { usdt: amountUsdt, ccy: amountCcy }, result: { usdt: profitUsdt, ccy: profitCcy, afterConversion: netProfitCcy,
      netPct: amountUsdt > 0 && profitUsdt != null ? profitUsdt / amountUsdt * 100 : null, netPctAfterConversion: amountCcy > 0 && netProfitCcy != null ? netProfitCcy / amountCcy * 100 : null },
    conversionCost: cost, fxDiff: diff, notes, warnings, indicatorOnly: ccy === 'AOA' };
}

// GET /api/fx27?ccy=&amount=&profit=
// deps: { wrap, bna, cex: async () => ({...}), bank: () => ({...}), defaults: () => ({ amountUsdt, profitUsdt, profitLabel }) }
function register(app, deps) {
  app.get('/api/fx27', deps.wrap(async (req, res) => {
    const fx = await deps.bna.get({ force: req.query.refresh === '1' });
    const d = deps.defaults ? await deps.defaults() : {};
    const amt = req.query.amount !== undefined && Number(req.query.amount) > 0 ? Math.min(Number(req.query.amount), 1e9) : num(d.amountUsdt);
    const prof = req.query.profit !== undefined && Number.isFinite(Number(req.query.profit)) ? Number(req.query.profit) : num(d.profitUsdt);
    let cex = {}; try { cex = await deps.cex(); } catch (e) { cex = {}; }
    const ind = indicators({ fx, cex, amountUsdt: amt, profitUsdt: prof, ccy: req.query.ccy, bank: deps.bank() });
    res.json({ ok: true, readOnly: true, profitLabel: d.profitLabel || null, bna: fx, cex, bank: deps.bank(), ...ind, indicatorOnly: true, aoaSelected: ind.indicatorOnly });
  }));
}

module.exports = { BNA_URL, CCYS, WARN_AOA, parseBNA, createBNA, indicators, median, register };
