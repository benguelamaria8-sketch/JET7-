// JET7 2.2 — corretoras simuladas para os testes de integração/E2E (NUNCA usado em produção).
// Carregar antes do servidor:  node --require ./jet7-test-mock.js server.js
// Substitui, só neste processo, a rede das corretoras em JET7_MOCK_EXCHANGES (omissão: binance,bybit — bloqueadas no sandbox:
// HTTP 451/403). Controlo em tempo real por um ficheiro JSON (JET7_MOCK_CTL): { slowMs, stale, wsDrop, spreadPct }.
// createOrder/withdraw/transfer rebentam sempre e são contados em <JET7_MOCK_CTL>.calls (os testes exigem 0).
'use strict';
const fs = require('fs');
const path = require('path');
const ccxt = require(require.resolve('ccxt', { paths: [process.cwd(), __dirname] }));

const CTL = process.env.JET7_MOCK_CTL || path.join(require('os').tmpdir(), 'jet7-mock-ctl.json');
const IDS = (process.env.JET7_MOCK_EXCHANGES || 'binance,bybit').split(',').map(s => s.trim()).filter(Boolean);
const ctl = () => { try { return JSON.parse(fs.readFileSync(CTL, 'utf8')); } catch (e) { return {}; } };
const calls = { createOrder: 0, withdraw: 0, transfer: 0, fetchOrderBook: 0, watchOrderBook: 0, fetchTrades: 0, fetchOHLCV: 0, cancelOrder: 0 };
const bump = k => { calls[k]++; if (k === 'createOrder' || k === 'withdraw' || k === 'transfer' || k === 'cancelOrder' || k === 'fetchTrades' || k === 'fetchOHLCV' || calls[k] % 25 === 0) { try { fs.writeFileSync(CTL + '.calls', JSON.stringify(calls)); } catch (e) {} } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

const PAIRS0 = [['USDC', 'USDT'], ['FDUSD', 'USDT'], ['FDUSD', 'USDC'], ['DAI', 'USDT'], ['DAI', 'USDC'], ['USDE', 'USDT'], ['USDE', 'USDC'], ['PYUSD', 'USDT'], ['PYUSD', 'USDC'], ['BNB', 'USDT']];
// 2.7.0: JET7_MOCK_EXTRA27=1 acrescenta EUR/triangular: USDT/EUR e USDC/EUR (as duas corretoras), USDS/USDT (ativo na 1.ª, INATIVO na 2.ª),
// EURC/USDC (só na 1.ª: EURC sem ciclo fechado). USDT/USD não existe em nenhuma (par inexistente → ignorado).
// Controlo: ctl.triEdgePct (bónus % no USDC/EUR da 1.ª corretora → ciclo USDT→USDC→EUR→USDT com lucro bruto ≈ triEdgePct).
const EXTRA27 = process.env.JET7_MOCK_EXTRA27 === '1';
const PAIRS = EXTRA27 ? PAIRS0.concat([['USDT', 'EUR'], ['USDC', 'EUR'], ['USDS', 'USDT'], ['EURC', 'USDC']]) : PAIRS0;
const marketsFor = id => PAIRS.filter(([b, q]) => !(EXTRA27 && b === 'EURC' && id !== IDS[0])).map(([b, q]) => { const m = market(b, q); if (EXTRA27 && b === 'USDS' && id !== IDS[0]) m.active = false; return m; });
const market = (base, quote) => ({ id: base + quote, symbol: base + '/' + quote, base, quote, baseId: base, quoteId: quote, type: 'spot', spot: true, margin: false, swap: false, future: false, option: false,
  contract: false, active: true, taker: 0.001, maker: 0.001, precision: { amount: 0.0001, price: 0.0001 }, limits: { amount: { min: 0.0001, max: 1e9 }, price: { min: 0.0001, max: 1e6 }, cost: { min: 1, max: 1e9 }, leverage: {} }, info: {} });
// binance barata, bybit cara em USDC/USDT (spread ~1%): uma rota binance→bybit dá lucro ESTIMADO positivo; o resto perto de 1,0000
function mid(id, symbol) {
  if (symbol === 'BNB/USDT') return 600;
  if (symbol === 'USDT/EUR') return 0.92;
  if (symbol === 'USDC/EUR') return 0.92 * (1 + (id === IDS[0] ? Number(ctl().triEdgePct || 0) / 100 : 0));
  if (symbol === 'EURC/USDC') return 1.08;
  const sp = Number(ctl().spreadPct ?? 1) / 100;
  if (symbol === 'USDC/USDT') return id === IDS[0] ? 1 - sp / 2 : id === IDS[1] ? 1 + sp / 2 : 1;
  return 1;
}
function book(id, symbol) {
  const m = mid(id, symbol), c = ctl(), now = Date.now(), tick = m * 0.0001;
  const lv = (sgn) => Array.from({ length: 10 }, (_, i) => [+(m + sgn * tick * (i + 1)).toFixed(6), 50000]);
  return { symbol, bids: lv(-1), asks: lv(1), timestamp: c.stale ? now - 60000 : now, datetime: null, nonce: now };
}
function patch(Cls, id, ws) {
  const P = Cls.prototype;
  P.fetchMarkets = async function () { return marketsFor(id); };
  P.fetchOrderBook = async function (symbol) { bump('fetchOrderBook'); const c = ctl(); if (c.slowMs) await sleep(Number(c.slowMs)); if (c.down) throw new ccxt.NetworkError(id + ' MOCK em baixo'); return book(id, symbol); };
  P.fetchTradingFees = async function () { const o = {}; for (const [b, q] of PAIRS) o[b + '/' + q] = { symbol: b + '/' + q, taker: 0.001, maker: 0.001 }; return o; };
  P.fetchTradingFee = async function (symbol) { return { symbol, taker: 0.001, maker: 0.001 }; };
  P.fetchBalance = async function () { const t = { USDT: 1000, USDC: 1000, BNB: 0 }; return { free: { ...t }, used: { USDT: 0, USDC: 0, BNB: 0 }, total: { ...t }, info: {} }; };
  P.fetchCurrencies = async function () { return {}; };
  P.fetchDepositWithdrawFees = async function () { return {}; };
  // 2.6.0: negociações públicas e candles sintéticos à volta do preço médio (só leitura)
  P.fetchTrades = async function (symbol, since, limit = 30) { bump('fetchTrades'); const m = mid(id, symbol), now = Date.now(); return Array.from({ length: Math.min(limit || 30, 50) }, (_, i) => ({ timestamp: now - i * 1000, symbol, side: i % 2 ? 'sell' : 'buy', price: +(m + (i % 3 - 1) * m * 0.0001).toFixed(6), amount: 10 + i })); };
  P.fetchOHLCV = async function (symbol, tf = '15m', since, limit = 50) { bump('fetchOHLCV'); const m = mid(id, symbol), step = 60000, now = Date.now(); return Array.from({ length: Math.min(limit || 50, 300) }, (_, i) => { const t = now - (limit - i) * step, o = m * (1 + Math.sin(i / 5) * 0.0002); return [t, +o.toFixed(6), +(o * 1.0002).toFixed(6), +(o * 0.9998).toFixed(6), +(o * (1 + Math.cos(i / 4) * 0.0001)).toFixed(6), 1000 + i]; }); };
  P.fetchOpenOrders = async function () { return []; };
  P.fetchOrder = async function () { throw new ccxt.OrderNotFound('MOCK: ordem inexistente'); };
  P.createOrder = async function () { bump('createOrder'); throw new Error('MOCK: createOrder proibido nos testes'); };
  P.cancelOrder = async function () { bump('cancelOrder'); throw new Error('MOCK: cancelOrder proibido nos testes'); };
  P.withdraw = async function () { bump('withdraw'); throw new Error('MOCK: withdraw proibido nos testes'); };
  P.transfer = async function () { bump('transfer'); throw new Error('MOCK: transfer proibido nos testes'); };
  if (ws) {
    P.watchOrderBook = async function (symbol) {
      bump('watchOrderBook'); await sleep(150);
      if (ctl().wsDrop) throw new ccxt.NetworkError(id + ' MOCK: ligação WebSocket caiu');
      return book(id, symbol);
    };
    P.close = async function () {};
  }
}
for (const id of IDS) {
  if (ccxt[id]) patch(ccxt[id], id, false);
  if (ccxt.pro && ccxt.pro[id]) patch(ccxt.pro[id], id, true);
}
process.on('exit', () => { try { fs.writeFileSync(CTL + '.calls', JSON.stringify(calls)); } catch (e) {} });
if (process.env.JET7_MOCK_QUIET !== '1') console.log('[mock] corretoras simuladas: ' + IDS.join(', ') + ' (testes; createOrder/withdraw bloqueados)');
