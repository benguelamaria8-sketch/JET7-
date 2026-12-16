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
const calls = { createOrder: 0, withdraw: 0, transfer: 0, fetchOrderBook: 0, watchOrderBook: 0 };
const bump = k => { calls[k]++; if (k === 'createOrder' || k === 'withdraw' || k === 'transfer' || calls[k] % 25 === 0) { try { fs.writeFileSync(CTL + '.calls', JSON.stringify(calls)); } catch (e) {} } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

const PAIRS = [['USDC', 'USDT'], ['FDUSD', 'USDT'], ['FDUSD', 'USDC'], ['DAI', 'USDT'], ['DAI', 'USDC'], ['USDE', 'USDT'], ['USDE', 'USDC'], ['PYUSD', 'USDT'], ['PYUSD', 'USDC'], ['BNB', 'USDT']];
const market = (base, quote) => ({ id: base + quote, symbol: base + '/' + quote, base, quote, baseId: base, quoteId: quote, type: 'spot', spot: true, margin: false, swap: false, future: false, option: false,
  contract: false, active: true, taker: 0.001, maker: 0.001, precision: { amount: 0.0001, price: 0.0001 }, limits: { amount: { min: 0.0001, max: 1e9 }, price: { min: 0.0001, max: 1e6 }, cost: { min: 1, max: 1e9 }, leverage: {} }, info: {} });
// binance barata, bybit cara em USDC/USDT (spread ~1%): uma rota binance→bybit dá lucro ESTIMADO positivo; o resto perto de 1,0000
function mid(id, symbol) {
  if (symbol === 'BNB/USDT') return 600;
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
  P.fetchMarkets = async function () { return PAIRS.map(([b, q]) => market(b, q)); };
  P.fetchOrderBook = async function (symbol) { bump('fetchOrderBook'); const c = ctl(); if (c.slowMs) await sleep(Number(c.slowMs)); if (c.down) throw new ccxt.NetworkError(id + ' MOCK em baixo'); return book(id, symbol); };
  P.fetchTradingFees = async function () { const o = {}; for (const [b, q] of PAIRS) o[b + '/' + q] = { symbol: b + '/' + q, taker: 0.001, maker: 0.001 }; return o; };
  P.fetchTradingFee = async function (symbol) { return { symbol, taker: 0.001, maker: 0.001 }; };
  P.fetchBalance = async function () { const t = { USDT: 1000, USDC: 1000, BNB: 0 }; return { free: { ...t }, used: { USDT: 0, USDC: 0, BNB: 0 }, total: { ...t }, info: {} }; };
  P.fetchCurrencies = async function () { return {}; };
  P.fetchDepositWithdrawFees = async function () { return {}; };
  P.fetchTrades = async function () { return []; };
  P.fetchOpenOrders = async function () { return []; };
  P.fetchOrder = async function () { throw new ccxt.OrderNotFound('MOCK: ordem inexistente'); };
  P.createOrder = async function () { bump('createOrder'); throw new Error('MOCK: createOrder proibido nos testes'); };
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
