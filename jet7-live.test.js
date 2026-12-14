// JET7 2.1 — teste com dados PÚBLICOS reais (precisa de internet; não usa chaves; não envia ordens).
// Correr: node --test jet7-live.test.js   (opcional: JET7_LIVE_REPORT=ficheiro.json para guardar o relatório de stablecoins)
// 1) livros USDC/USDT em binance, okx, bybit, bitget, kucoin (regista bloqueios regionais em vez de falhar)
// 2) que pares de stablecoins existem (loadMarkets) e pontuação (corretoras, profundidade, desvio de 1,00)
// 3) fluxo LIVE-DEMO completo contra livros reais com capital virtual
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ccxt = require('ccxt');
const core = require('./jet7-core');
const risk = require('./jet7-risk');
const guard = require('./jet7-guard');

const IDS = ['binance', 'okx', 'bybit', 'bitget', 'kucoin'];
const STABLES = guard.STABLE_DEFAULT.filter(c => c !== 'USDT');
const mk = id => new ccxt[id]({ enableRateLimit: true, timeout: 20000, options: { defaultType: 'spot', fetchMarkets: { types: ['spot'] } } });
const results = { at: new Date().toISOString(), books: {}, blocked: {}, stables: [] };

test('livros USDC/USDT reais nas 5 corretoras (bloqueios regionais registados)', async () => {
  for (const id of IDS) {
    const t0 = Date.now();
    try {
      const ob = await mk(id).fetchOrderBook('USDC/USDT', 20);
      const v = core.vwap(ob.asks, 125), b = core.vwap(ob.bids, 125);
      results.books[id] = { bid: ob.bids[0]?.[0], ask: ob.asks[0]?.[0], vwapAsk125: v?.avg ?? null, vwapBid125: b?.avg ?? null, depthQuote: Math.round(Math.min(core.depthNotional(ob.bids), core.depthNotional(ob.asks))), latencyMs: Date.now() - t0 };
    } catch (e) { results.blocked[id] = String(e.message).replace(/\s+/g, ' ').slice(0, 140); }
  }
  console.log('livros:', JSON.stringify(results.books), '\nbloqueadas:', JSON.stringify(results.blocked));
  assert.ok(Object.keys(results.books).length >= 2, 'pelo menos 2 corretoras acessíveis daqui');
  for (const b of Object.values(results.books)) assert.ok(b.bid > 0.98 && b.ask < 1.02 && b.ask >= b.bid);
});

test('stablecoins: pares existentes (loadMarkets), profundidade e desvio de 1,00', async () => {
  const markets = {};
  for (const id of IDS) { try { markets[id] = await mk(id).loadMarkets(); } catch (e) { results.blocked[id] = results.blocked[id] || String(e.message).slice(0, 140); } }
  for (const c of STABLES) {
    const sym = c + '/USDT', exs = {};
    for (const id of Object.keys(markets)) {
      if (!markets[id][sym] || markets[id][sym].active === false) continue;
      try { const ob = await mk(id).fetchOrderBook(sym, 20); if (ob.bids[0] && ob.asks[0]) exs[id] = { bid: ob.bids[0][0], ask: ob.asks[0][0], depthQuote: Math.min(core.depthNotional(ob.bids), core.depthNotional(ob.asks)) }; } catch (e) {}
    }
    const sc = guard.scoreStable(sym, { exchanges: exs });
    results.stables.push({ ...sc, venues: Object.keys(exs), eligible: sc.exchanges >= 2 });
  }
  console.log('stablecoins:', JSON.stringify(results.stables.map(s => ({ s: s.symbol, n: s.exchanges, venues: s.venues, depth: s.depthQuote, dev: s.deviationPct && +s.deviationPct.toFixed(4), score: s.score, depeg: s.depeg }))));
  if (process.env.JET7_LIVE_REPORT) fs.writeFileSync(process.env.JET7_LIVE_REPORT, JSON.stringify(results, null, 2));
  assert.ok(results.stables.find(s => s.symbol === 'USDC/USDT').exchanges >= 2);
});

test('LIVE-DEMO com livros reais: saldo virtual → ordens → IOC simulado → reconciliação (nenhuma ordem real)', async () => {
  const ok = Object.keys(results.books);
  assert.ok(ok.length >= 2);
  const [A, B] = ok; const sym = 'USDC/USDT';
  const L = new risk.VirtualLedger(); for (const id of [A, B]) { L.seed(id, 'USDT', 125); L.seed(id, 'USDC', 125); }
  const fetchBooks = async () => { const [x, y] = await Promise.all([mk(A).fetchOrderBook(sym, 20), mk(B).fetchOrderBook(sym, 20)]); return { buyBook: x, sellBook: y }; };
  const { buyBook, sellBook } = await fetchBooks();
  const q = core.computeRoute(buyBook, sellBook, 100, { feeBuy: 0.001, feeSell: 0.001 });
  const r = await risk.liveDemoExecute({ symbol: sym, buyExchange: A, sellExchange: B, qty: 100, buyLimit: q.buy.worst, sellLimit: q.sell.worst, feeBuy: 0.001, feeSell: 0.001, ledger: L, fetchBooks });
  console.log('LIVE-DEMO', A, '→', B, r.status, 'P&L', r.netProfit.toFixed(6), 'fills', r.filledBuy, r.filledSell, '| rota prevista', q.netPct.toFixed(4) + '%');
  assert.ok(['executed', 'partial', 'not_filled'].includes(r.status));
  assert.ok(r.steps.length >= 4);
  const tot = L.totals(); assert.ok(tot.USDT > 0 && tot.USDC > 0);
});
