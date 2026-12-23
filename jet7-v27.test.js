// JET7 2.7.0 — testes unitários: pares confirmados (inexistentes/inativos ignorados, «não verificado»), motor triangular com taxas
// e slippage, BNA (indisponível → sem valores), conversões AOA/USD/EUR, custo bancário «por confirmar», avaliação Angola,
// oportunidades com tipo triangular (nunca executável) e filtro por moeda, página 2.7 — e nenhum createOrder/withdraw/transfer.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const pairs27 = require('./jet7-pairs27');
const tri = require('./jet7-tri27');
const fx = require('./jet7-fx27');
const fiat27 = require('./jet7-fiat27');
const ang = require('./jet7-angola27');
const opps = require('./jet7-opps24');

const mk = (base, quote, extra = {}) => ({ symbol: base + '/' + quote, base, quote, spot: true, active: true, ...extra });
const markets = list => Object.fromEntries(list.map(m => [m.symbol, m]));
// livro com níveis [preço, quantidade em base]
const book = (mid, qty = 100000, tick = 0.0001, n = 10, at = Date.now()) => ({ bids: Array.from({ length: n }, (_, i) => [mid - tick * (i + 1), qty]), asks: Array.from({ length: n }, (_, i) => [mid + tick * (i + 1), qty]), fetchedAt: at });

test('2.7.0 pares: listas por variável de ambiente, omissões, desligar com none, símbolos inválidos descartados', () => {
  const c = pairs27.config({});
  assert.deepEqual(c.stableSymbols, ['USDS/USDT', 'EURC/USDC']); assert.deepEqual(c.fiatSymbols, ['USDT/EUR', 'USDT/USD']);
  assert.equal(c.triMode, 'monitorizar'); assert.ok(!c.triExchanges.includes('mexc'), 'MEXC fora do triangular por omissão');
  assert.deepEqual(pairs27.config({ FIAT27_SYMBOLS: 'none' }).fiatSymbols, []);
  assert.deepEqual(pairs27.config({ STABLE27_SYMBOLS: 'usds/usdt, lixo, DAI/USDT,USDS/USDT' }).stableSymbols, ['USDS/USDT', 'DAI/USDT']);
  assert.equal(pairs27.config({ TRI27_MODE: 'simular' }).triMode, 'simular'); assert.equal(pairs27.config({ TRI27_MODE: 'off' }).triMode, 'desligado');
  assert.equal(pairs27.config({ TRI27_MODE: 'executar' }).triMode, 'monitorizar', 'modo desconhecido nunca vira execução');
  assert.deepEqual(pairs27.cexStableSymbols(c), ['USDS/USDT'], 'só pares cotados em USDT entram no motor CEX–CEX');
  assert.deepEqual(pairs27.union(['USDC/USDT'], ['USDS/USDT', 'USDC/USDT']), ['USDC/USDT', 'USDS/USDT']);
});

test('2.7.0 pares: inexistente e inativo são ignorados; símbolo invertido identificado; fora do carregamento = «não verificado»', () => {
  const m = markets([mk('USDC', 'USDT'), mk('USDS', 'USDT', { active: false }), mk('EUR', 'USDT'), mk('BTC', 'USDT', { spot: false })]);
  assert.equal(pairs27.pairStatus(m, 'USDC/USDT').status, 'sim'); assert.equal(pairs27.usable(m, 'USDC/USDT'), true);
  assert.equal(pairs27.pairStatus(m, 'USDS/USDT').status, 'inativo'); assert.equal(pairs27.usable(m, 'USDS/USDT'), false);
  const inv = pairs27.pairStatus(m, 'USDT/EUR'); assert.equal(inv.status, 'não'); assert.equal(inv.inverted, 'EUR/USDT'); assert.equal(pairs27.usable(m, 'USDT/EUR'), false);
  assert.equal(pairs27.usable(m, 'BTC/USDT'), false, 'mercado não spot não conta');
  assert.equal(pairs27.usable(m, 'DAI/USDT'), false);
  const covered = s => s !== 'XYZ/ABC';
  const conf = pairs27.confirmAll({ okx: { markets: m }, mexc: { error: '403 Forbidden' } }, ['USDC/USDT', 'USDS/USDT', 'DAI/USDT', 'XYZ/ABC'], covered);
  assert.equal(conf.okx.pairs['DAI/USDT'].status, 'não'); assert.equal(conf.okx.pairs['XYZ/ABC'].status, 'não verificado');
  assert.equal(conf.mexc.status, 'erro');
  const by = pairs27.bySymbol(conf, ['USDS/USDT', 'XYZ/ABC']);
  assert.deepEqual(by['USDS/USDT'].inactive, ['okx']); assert.deepEqual(by['XYZ/ABC'].unverified, ['okx']); assert.deepEqual(by['XYZ/ABC'].errors, ['mexc']);
  // poda de memória: guarda os pares das listas e os spot entre os ativos do triangular, nada mais
  const cfg = pairs27.config({});
  assert.equal(pairs27.keepMarket(mk('USDC', 'EUR'), cfg), true); assert.equal(pairs27.keepMarket(mk('BTC', 'EUR'), cfg), false);
});

test('2.7.0 triangular: ciclos fechados de 3 pernas (todas as combinações), EURC isolado, MEXC-invertido não inventa pares', () => {
  const m = tri.usableMarkets(markets([mk('USDC', 'USDT'), mk('USDT', 'USDC'), mk('USDT', 'EUR'), mk('USDC', 'EUR'), mk('EURC', 'USDC'), mk('USDS', 'USDT', { active: false }), mk('BTC', 'USDT')]), ['USDT', 'USDC', 'EURC', 'EUR', 'USD', 'USDS']);
  assert.ok(!m.some(x => x.symbol === 'USDS/USDT'), 'inativo fora'); assert.ok(!m.some(x => x.symbol === 'BTC/USDT'), 'fora dos ativos');
  const cycles = tri.findCycles(m, ['USDT']);
  assert.equal(cycles.length, 4, 'USDT→USDC→EUR→USDT e o inverso, cada um com USDC/USDT ou USDT/USDC');
  assert.ok(cycles.every(c => c.legs.length === 3 && c.path[0] === 'USDT' && c.path[3] === 'USDT'));
  assert.ok(!cycles.some(c => c.path.includes('EURC')), 'EURC não fecha ciclo (só EURC/USDC)');
  assert.deepEqual(tri.isolatedAssets(m, ['EURC']), [{ asset: 'EURC', onlyWith: 'USDC' }]);
  assert.equal(tri.findCycles(tri.usableMarkets(markets([mk('EURC', 'USDC'), mk('USDC', 'USDT')]), ['USDT', 'USDC', 'EURC']), ['USDT']).length, 0);
});

test('2.7.0 triangular: taxas e slippage reais por perna — bruto ≠ líquido; profundidade insuficiente recusada; mínimo e idade dos dados', () => {
  const m = tri.usableMarkets(markets([mk('USDC', 'USDT'), mk('USDT', 'EUR'), mk('USDC', 'EUR')]), ['USDT', 'USDC', 'EUR']);
  const c = tri.findCycles(m, ['USDT']).find(x => x.legs[0].symbol === 'USDC/USDT');   // USDT→USDC→EUR→USDT
  const fees = { 'USDC/USDT': 0.001, 'USDC/EUR': 0.001, 'USDT/EUR': 0.001 };
  // livros planos à volta da paridade: bruto ~0, líquido = −(3 taxas) − spread → NEGATIVO
  const flat = { 'USDC/USDT': book(1), 'USDT/EUR': book(0.92), 'USDC/EUR': book(0.92) };
  const e0 = tri.evaluateCycle(c, flat, fees, 125, { bufferPct: 0.01, minNetPct: 0.1 });
  assert.equal(e0.ok, true); assert.ok(e0.netPct < e0.grossPct, 'líquido abaixo do bruto'); assert.ok(e0.netPct < -0.3 && e0.netPct > -0.5, 'três taxas de 0,1% + spread + reserva: ' + e0.netPct);
  assert.equal(e0.meetsMin, false); assert.ok(e0.rejected.length >= 1);
  assert.ok(Math.abs(e0.feesTotal - 125 * 0.003) < 0.01, 'taxas ≈ 3 × 0,1% do capital: ' + e0.feesTotal);
  assert.ok(e0.bufferTotal > 0, 'reserva de slippage descontada');
  // com bónus de 1% no USDC/EUR: bruto ~1%, líquido ~0,6% → passa o mínimo
  const edge = { ...flat, 'USDC/EUR': book(0.92 * 1.01) };
  const e1 = tri.evaluateCycle(c, edge, fees, 125, { bufferPct: 0.01, minNetPct: 0.1 });
  assert.ok(e1.grossPct > 0.9 && e1.netPct > 0.5 && e1.netPct < e1.grossPct, JSON.stringify([e1.grossPct, e1.netPct])); assert.equal(e1.meetsMin, true);
  // slippage: livro fino obriga a comer vários níveis → VWAP pior que o topo e slippage > 0
  const thin = { ...edge, 'USDC/USDT': book(1, 30, 0.001, 10) };
  const e2 = tri.evaluateCycle(c, thin, fees, 125, { bufferPct: 0, minNetPct: 0.1 });
  assert.equal(e2.ok, true); assert.ok(e2.slippagePct > 0, 'slippage medido'); assert.ok(e2.legs[0].levelsUsed > 1); assert.ok(e2.netPct < e1.netPct + 0.01);
  // profundidade insuficiente
  const e3 = tri.evaluateCycle(c, { ...edge, 'USDC/USDT': book(1, 1, 0.0001, 3) }, fees, 125, {});
  assert.equal(e3.ok, false); assert.match(e3.reason, /profundidade insuficiente/);
  // livro em falta
  assert.match(tri.evaluateCycle(c, { 'USDC/USDT': book(1) }, fees, 125, {}).reason, /livro indisponível/);
  // dados velhos
  const old = Object.fromEntries(Object.entries(edge).map(([k, b]) => [k, { ...b, fetchedAt: Date.now() - 60000 }]));
  const e4 = tri.evaluateCycle(c, old, fees, 125, { minNetPct: 0.1, maxQuoteAgeMs: 5000 });
  assert.equal(e4.meetsMin, false); assert.ok(e4.rejected.some(r => /dados com/.test(r)));
  // mínimo em USDT
  const e5 = tri.evaluateCycle(c, edge, fees, 125, { minNetPct: 0.1, minNetUsdt: 100 });
  assert.equal(e5.meetsMin, false);
});

test('2.7.0 triangular: motor por omissão só monitoriza (nunca regista); em simular regista só com os critérios do Autobot e sem duplicar', async () => {
  const mks = markets([mk('USDC', 'USDT'), mk('USDT', 'EUR'), mk('USDC', 'EUR')]);
  const books = { 'USDC/USDT': book(1), 'USDT/EUR': book(0.92), 'USDC/EUR': book(0.92 * 1.01) };
  const mkDeps = (mode, evalPass) => {
    const rec = [], seen = new Map();
    return { rec, deps: { cfg: { ...pairs27.config({ EXCHANGES: 'okx', TRI27_MODE: mode }), triExchanges: ['okx'] }, markets: async () => mks, book: async (id, s) => ({ ...books[s], fetchedAt: Date.now() }), fee: () => 0.001,
      amount: () => 125, minNetPct: () => 0.1, maxQuoteAgeMs: () => 5000, bufferPct: () => 0.01, evaluate: () => (evalPass ? { pass: true, failed: [] } : { pass: false, failed: ['balance'] }),
      record: t => rec.push(t), dedupe: (k, sig) => { if (seen.get(k) === sig) return true; seen.set(k, sig); return false; }, canRun: () => true, health: () => 'ok' } };
  };
  const a = mkDeps('monitorizar', true), ea = tri.createEngine(a.deps); await ea.tick();
  assert.ok(ea.snapshot().opportunities.length >= 1); assert.equal(a.rec.length, 0, 'monitorização não regista');
  const b = mkDeps('simular', false), eb = tri.createEngine(b.deps); await eb.tick(); assert.equal(b.rec.length, 0, 'critérios falham → nada');
  const c = mkDeps('simular', true), ec = tri.createEngine(c.deps); await ec.tick(); await ec.tick();
  assert.equal(c.rec.length, 1, 'mesmos preços contam uma vez');
  assert.equal(c.rec[0].type, 'triangular'); assert.equal(c.rec[0].mode, 'SIMULADO'); assert.equal(c.rec[0].status, 'dry_run'); assert.match(c.rec[0].message, /nenhuma ordem enviada/);
  const op = ec.toOp(ec.snapshot().opportunities[0]); assert.equal(op.type, 'triangular'); assert.equal(op.buyExchange, op.sellExchange); assert.equal(op.start, 'USDT');
  // corretora com erro não derruba as outras
  const d = mkDeps('monitorizar', true); d.deps.cfg.triExchanges = ['okx', 'x']; const m0 = d.deps.markets; d.deps.markets = async id => { if (id === 'x') throw new Error('451'); return m0(); };
  const ed = tri.createEngine(d.deps); await ed.tick(); assert.equal(ed.snapshot().perExchange.x.status, 'erro'); assert.equal(ed.snapshot().perExchange.okx.status, 'ok');
});

test('2.7.0 BNA: lê a taxa, cache; falha → «indisponivel» sem valores (nunca inventa); desatualizado só dentro do limite', async () => {
  assert.equal(fx.parseBNA({ success: true, genericResponse: [{ taxa: 913, tipoCambio: 'B', data: '2026-12-22', codigoMoeda: 'USD' }] }, 'USD').rate, 913);
  assert.throws(() => fx.parseBNA({ success: false, genericResponse: [] }, 'USD'), /sem dados/);
  assert.throws(() => fx.parseBNA({ success: true, genericResponse: [{ taxa: 'x', codigoMoeda: 'USD' }] }, 'USD'), /inválida/);
  assert.throws(() => fx.parseBNA({ success: true, genericResponse: [{ taxa: 1000, codigoMoeda: 'EUR' }] }, 'USD'), /diferente/);
  let fail = false, calls = 0, t = 1e12;
  const fetchImpl = async url => { calls++; if (fail) throw new Error('ECONNREFUSED'); const c = /moeda=(\w+)/.exec(url)[1]; return { ok: true, json: async () => ({ success: true, genericResponse: [{ taxa: c === 'EUR' ? 1004.9963 : 913, tipoCambio: 'B', descricaoTipoCambio: 'Taxa de referencia - VENDA', data: '2026-12-22', codigoMoeda: c }] }) }; };
  const b = fx.createBNA({ fetchImpl, ttlMs: 3600000, staleMaxMs: 6 * 3600000, now: () => t });
  const v = await b.get(); assert.equal(v.status, 'ok'); assert.equal(v.usd.rate, 913); assert.equal(v.eur.rate, 1004.9963); assert.ok(Math.abs(v.eurusd.value - 1004.9963 / 913) < 1e-12);
  await b.get(); assert.equal(calls, 2, 'cache: não volta a ler'); 
  fail = true; t += 3700000; const v2 = await b.get(); assert.equal(v2.status, 'desatualizado'); assert.equal(v2.usd.rate, 913, 'mostra a última taxa lida, marcada');
  t += 7 * 3600000; const v3 = await b.get({ force: true }); assert.equal(v3.status, 'indisponivel'); assert.equal(v3.usd, null); assert.equal(v3.eur, null); assert.equal(v3.eurusd, null);
  const nb = fx.createBNA({ fetchImpl: async () => ({ ok: false, status: 503 }) }); const v4 = await nb.get();
  assert.equal(v4.status, 'indisponivel'); assert.match(v4.error, /503/); assert.equal(v4.usd, null);
  const slow = fx.createBNA({ timeoutMs: 50, fetchImpl: (u, o) => new Promise((res, rej) => { o.signal.addEventListener('abort', () => { const e = new Error('abort'); e.name = 'AbortError'; rej(e); }); }) });
  const keep = setTimeout(() => {}, 2000);   // o temporizador do BNA é unref(): mantém o processo vivo durante o teste
  const v5 = await slow.get(); clearTimeout(keep); assert.equal(v5.status, 'indisponivel'); assert.match(v5.error, /sem resposta/);
});

test('2.7.0 conversões: AOA só com BNA (indicador), USDT→USD 1:1 marcado como estimativa, EUR pelo livro CEX, custo bancário «por confirmar»', () => {
  const fxv = { status: 'ok', usd: { rate: 913, date: '2026-12-22' }, eur: { rate: 1004.9963, date: '2026-12-22' }, eurusd: { value: 1004.9963 / 913 }, source: 'BNA' };
  const bank = fiat27.bankConfig({}, ['EUR', 'USD']);
  const aoa = fx.indicators({ fx: fxv, cex: {}, amountUsdt: 125, profitUsdt: 2, ccy: 'AOA', bank });
  assert.equal(aoa.rates.AOA.value, 913); assert.equal(aoa.rates.USD.assumed, true); assert.ok(aoa.notes.some(n => /estimativa/.test(n)));
  assert.equal(aoa.result.ccy, 1826); assert.equal(aoa.conversionCost.pct, null, 'sem par AOA: custo desconhecido'); assert.equal(aoa.result.afterConversion, null, 'nunca mostra líquido em AOA sem custo');
  assert.equal(aoa.indicatorOnly, true); assert.match(aoa.warnings[0], /Nenhuma corretora/);
  // BNA indisponível → sem valores em AOA
  const off = fx.indicators({ fx: { status: 'indisponivel' }, cex: {}, amountUsdt: 125, profitUsdt: 2, ccy: 'AOA', bank });
  assert.equal(off.rates.AOA.value, null); assert.equal(off.result.ccy, null); assert.equal(off.fx.usdAoa, null); assert.ok(off.warnings.some(w => /indisponível/.test(w)));
  // EUR: livro USDT/EUR; custo = taxa + meio spread + banco (por confirmar)
  const eur = fx.indicators({ fx: fxv, cex: { 'USDT/EUR': { mid: 0.93, spreadPct: 0.02, fee: 0.001 } }, amountUsdt: 125, profitUsdt: 2, ccy: 'EUR', bank });
  assert.equal(eur.rates.EUR.value, 0.93); assert.ok(Math.abs(eur.conversionCost.pct - 0.11) < 1e-9); assert.equal(eur.conversionCost.status, 'custo bancário por confirmar');
  assert.ok(eur.result.afterConversion < eur.result.ccy, 'líquido na moeda abaixo do convertido');
  assert.ok(eur.fxDiff.eurusd && Number.isFinite(eur.fxDiff.eurusd.diffPct));
  // EUR sem livro → referência BNA marcada
  const eurRef = fx.indicators({ fx: fxv, cex: {}, ccy: 'EUR', bank }); assert.equal(eurRef.rates.EUR.reference, true); assert.equal(eurRef.conversionCost.pct, null);
  // USD com livro USDT/USD
  const usd = fx.indicators({ fx: fxv, cex: { 'USDT/USD': { mid: 0.9995, spreadPct: 0.01, fee: 0.001 } }, profitUsdt: 1, ccy: 'USD', bank: fiat27.bankConfig({ FIAT_BANK_FEE_PCT_USD: '0.2' }, ['USD']) });
  assert.equal(usd.rates.USD.assumed, false); assert.equal(usd.conversionCost.status, 'ok'); assert.ok(Math.abs(usd.fxDiff.usdtusd.diffPct + 0.05) < 1e-9);
  assert.equal(fx.indicators({ ccy: 'XYZ' }).ccy, 'USDT');
});

test('2.7.0 custo bancário por moeda: BRL configurado (PIX), EUR/USD «por confirmar» até definir; percentagem + fixo amortizado', () => {
  const d = fiat27.bankConfig({});
  assert.equal(d.BRL.status, 'configurado'); assert.equal(d.EUR.status, 'por confirmar'); assert.equal(d.USD.status, 'por confirmar'); assert.equal(d.EUR.pct, 0);
  const g = fiat27.bankConfig({ FIAT_BANK_FEE_PCT: '0.1' }); assert.equal(g.EUR.pct, 0.1); assert.equal(g.EUR.status, 'por confirmar', 'a percentagem geral não confirma o SEPA');
  const c = fiat27.bankConfig({ FIAT_BANK_FEE_PCT_EUR: '0.06', FIAT_BANK_FEE_FIXED_EUR: '0.5', FIAT_BANK_FEE_FIXED_USD: 'abc' });
  assert.equal(c.EUR.status, 'configurado'); assert.equal(c.EUR.fixed, 0.5); assert.equal(c.USD.status, 'por confirmar', 'valor inválido ignorado');
  assert.ok(Math.abs(fiat27.bankCostFiat(c, 'EUR', 1000, 4) - (0.6 + 0.125)) < 1e-12);
  assert.equal(fiat27.fiatOf('USDT/EUR'), 'EUR');
  const br = fiat27.breakdown({ amountUsdt: 100, feeBuy: 0.001, feeSell: 0.001, mid: 0.92, rebalanceUsdt: 0.25, bankFiat: 0.092, slippageUsdt: 0.01 });
  assert.ok(Math.abs(br.totalUsdt - (0.2 + 0.25 + 0.1 + 0.01)) < 1e-9);
});

test('2.7.0 Angola: Gate EU proíbe, as outras não proíbem (sem equivaler a autorização BNA/CMC), MEXC por confirmar', () => {
  const v = ang.view(id => (id === 'mexc' ? 'indisponivel' : 'ok'));
  const by = Object.fromEntries(v.exchanges.map(e => [e.id, e]));
  for (const id of ['binance', 'bybit', 'okx', 'kucoin', 'gate', 'bitget']) assert.equal(by[id].angola, 'não proíbe', id);
  assert.equal(by['gate-eu'].angola, 'PROÍBE'); assert.equal(by['gate-eu'].live, null); assert.equal(by.mexc.live, 'indisponivel'); assert.equal(by.mexc.angola, 'por confirmar');
  assert.match(v.disclaimer, /BNA/); assert.match(v.disclaimer, /CMC/); assert.equal(v.noAoaPair, true);
});

test('2.7.0 oportunidades: tipo triangular nunca executável a partir da tabela; filtro por moeda fiat/stablecoin', () => {
  const triO = { exchange: 'okx', id: 'c1', path: ['USDT', 'USDC', 'EUR', 'USDT'], route: 'USDT→USDC→EUR→USDT', symbols: ['USDC/USDT', 'USDC/EUR', 'USDT/EUR'], amount: 125, ok: true,
    net: 5, netPct: 4, grossPct: 4.4, feesTotal: 0.4, bufferTotal: 0.01, slippagePct: 0, depthStart: 1e6, quoteAgeMs: 10, meetsMin: true, rejected: [], start: 'USDT', scannedAt: Date.now() };
  const fiatO = { id: 'F', symbol: 'USDT/BRL', fiat: 'BRL', buyExchange: 'okx', sellExchange: 'bitget', amount: 125, buyPrice: 5.5, sellPrice: 5.6, grossPct: 1, netPct: 0.5, netProfit: 0.6, depthQuote: 1e6, slippagePct: 0, quoteAgeMs: 10, computedAt: Date.now(), meetsMin: true, fees: { buy: 0.001, sell: 0.001 }, rebalanceUsdtPerOp: 0.2 };
  const ctx = { assessCtx: { minNetPct: 0.1, maxQuoteAgeMs: 5000, maxSlippagePct: 0.1, balance: () => 1e6, health: () => ({ status: 'ok', recentFailures: 0 }) }, simulated: true };
  const routes = opps.buildRoutes({ ...ctx, tri: [triO, { ...triO, ok: false }], fiat: [fiatO] });
  const t = routes.find(o => o.kind === 'triangular');
  assert.equal(routes.filter(o => o.kind === 'triangular').length, 1, 'ciclos com erro não entram');
  assert.equal(t.risk.executable, false); assert.equal(t.risk.reason, opps.TRI_BLOCK); assert.equal(t.executableFromTable, false);
  assert.equal(t.symbol, 'USDT/USDC/EUR'); assert.equal(t.buyExchange, t.sellExchange); assert.equal(t.label, 'SIMULADO');
  assert.notEqual(opps.bestRoute(routes).kind === 'triangular' && opps.bestRoute(routes).executable, true);
  assert.equal(opps.filterCcy(routes, 'EUR').length, 1); assert.equal(opps.filterCcy(routes, 'BRL').length, 1); assert.equal(opps.filterCcy(routes, 'USDT').length, 2); assert.equal(opps.filterCcy(routes, 'USDS').length, 0);
  const q = opps.parseQuery({ kind: 'triangular', ccy: 'eur' }); assert.equal(q.kind, 'triangular'); assert.equal(q.ccy, 'EUR');
  assert.equal(opps.parseQuery({ ccy: 'E;R' }).ccy, null);
});

test('2.7.0 código: módulos novos nunca chamam createOrder/cancelOrder/withdraw/transfer; servidor liga tudo; página e cache 2.7', () => {
  for (const f of ['jet7-pairs27.js', 'jet7-tri27.js', 'jet7-fx27.js', 'jet7-fiat27.js', 'jet7-angola27.js', 'jet7-ui27.js']) {
    const src = fs.readFileSync(path.join(__dirname, f), 'utf8').split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
    assert.doesNotMatch(src, /\.(createOrder|cancelOrder|withdraw|transfer)\s*\(/, f);
  }
  const ui = fs.readFileSync(path.join(__dirname, 'jet7-ui27.js'), 'utf8');
  assert.doesNotMatch(ui, /method:\s*"POST"/); for (const r of ['/api/fx27', '/api/markets/check', '/api/fiat27', '/api/tri27', '/api/angola27']) assert.ok(ui.includes(r), r);
  assert.match(ui, /Nenhuma corretora \(CEX\) tem par em AOA/); assert.match(ui, /function owner\(\)/); for (const c of ['"USDT"', '"USD"', '"EUR"', '"AOA"']) assert.ok(ui.includes(c));
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  assert.match(html, /<script src="\/jet7-ui27\.js" defer><\/script>/); assert.match(html, /href="\/jet7-ui27\.css"/); assert.match(html, /id="j27Dash"/);
  const sw = fs.readFileSync(path.join(__dirname, 'sw.js'), 'utf8'); assert.match(sw, /jet7-static-2\.7\.0/); assert.match(sw, /\/jet7-ui27\.js/); assert.match(sw, /\/jet7-ui27\.css/);
  const srv = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  assert.match(srv, /const VERSION = '2\.7\.0'/);
  for (const r of ['pairs27.register(app', 'tri27Mod.register(app', 'fx27Mod.register(app', 'angola27.register(app', "'/jet7-ui27.js': 'jet7-ui27.js'", 'v27: (() =>', 'pairs27.usable(m, symbol)', 'bankPctTx27(symbol']) assert.ok(srv.includes(r), r);
  assert.doesNotMatch(srv, /bankFeePct: FIAT_BANK_FEE_PCT \}/, 'calcFiatTransfer usa o custo por moeda');
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')); assert.equal(pkg.version, '2.7.0');
  assert.match(pkg.scripts.test, /jet7-v27\.test\.js/); assert.match(pkg.scripts.test, /jet7-v27srv\.test\.js/);
  const lock = JSON.parse(fs.readFileSync(path.join(__dirname, 'package-lock.json'), 'utf8')); assert.equal(lock.version, '2.7.0'); assert.equal(lock.packages[''].version, '2.7.0');
});
