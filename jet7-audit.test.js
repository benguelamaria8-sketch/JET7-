// JET7 2.2 — testes da auditoria e do logger (sem rede, sem ordens)
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const au = require('./jet7-audit');

const base = () => ({ at: '2026-12-15T09:00:00Z', mode: 'LIVE_DEMO', type: 'cex', symbol: 'USDC/USDT', buyExchange: 'binance', sellExchange: 'okx', bookSig: 'abc', qty: 100,
  predicted: { buyPrice: 0.999, sellPrice: 1.003, qty: 100, fees: 0.2, slippagePct: 0.01, pnl: 0.19 } });

test('Id idempotente: a mesma operação regista-se uma vez; ids diferentes para livros/rotas diferentes', () => {
  const L = new au.AuditLog();
  const a = L.record(base()), b = L.record(base());
  assert.equal(a.created, true); assert.equal(b.created, false); assert.equal(a.entry.id, b.entry.id); assert.equal(L.list().length, 1);
  assert.notEqual(au.opId({ ...base(), bookSig: 'xyz' }), a.entry.id);
  assert.notEqual(au.opId({ ...base(), sellExchange: 'bybit' }), a.entry.id);
  assert.equal(au.opId({ idempotencyKey: 'k1' }), au.opId({ idempotencyKey: 'k1' }));
  assert.equal(au.opId(base()), a.entry.id, 'determinístico');
});

test('Previsto vs executado: preços, taxas, slippage, ordens, P&L realizado vs estimado; modo REAL só com ordens reais', () => {
  const L = new au.AuditLog();
  const { entry } = L.record(base());
  assert.equal(entry.mode, 'SIMULADO'); assert.equal(entry.pnlEstimatedLabel, 'ESTIMADO'); assert.equal(entry.status, 'prevista'); assert.equal(entry.pnlRealized, null);
  const up = L.update(entry.id, { executed: { buyPrice: 0.9992, sellPrice: 1.0026, qty: 100, fees: 0.2, slippagePct: 0.03, pnl: 0.14 },
    orders: [{ exchange: 'binance', side: 'buy', type: 'limit', price: 0.9995, qty: 100, filled: 100, status: 'closed', orderId: 'SIM-1' }, { exchange: 'okx', side: 'sell', type: 'limit', price: 1.002, qty: 100, filled: 100, status: 'closed', orderId: 'SIM-2' }] });
  assert.equal(up.status, 'executada'); assert.equal(up.pnlRealizedLabel, 'SIMULADO'); assert.equal(up.pnlDeviation, -0.05); assert.equal(up.slippageDeviationPct, 0.02);
  assert.equal(up.orders.length, 2); assert.equal(up.mode, 'SIMULADO');
  assert.equal(au.buildEntry({ ...base(), mode: 'LIVE' }).mode, 'SIMULADO', 'LIVE sem realOrders=true continua SIMULADO');
  const real = au.buildEntry({ ...base(), mode: 'LIVE', realOrders: true, executed: { pnl: 0.1 } });
  assert.equal(real.mode, 'REAL'); assert.equal(real.pnlRealizedLabel, 'REALIZADO');
  assert.equal(L.list({ mode: 'REAL' }).length, 0);
});

test('Exportação CSV: cabeçalho, escape de vírgulas/aspas e proteção contra fórmulas', () => {
  const L = new au.AuditLog();
  L.record({ ...base(), note: 'x' });
  L.record({ ...base(), bookSig: 'zz', symbol: '=HYPERLINK("x")', status: 'a, "b"' });
  const csv = L.toCSV(); const lines = csv.trim().split('\n');
  assert.equal(lines[0], au.CSV_COLS.join(',')); assert.equal(lines.length, 3);
  assert.ok(lines[1].includes(',SIMULADO,') && lines[1].includes(',0.19,ESTIMADO,'));
  assert.ok(lines[2].includes(`"'=HYPERLINK(""x"")"`)); assert.ok(lines[2].includes('"a, ""b"""'));
  assert.equal(au.csvCell(-0.5), '-0.5'); assert.equal(au.csvCell('-x'), "'-x");
});

test('Logger JSON estruturado mascara chaves, segredos conhecidos, URLs assinados e Bearer', () => {
  const out = [];
  const log = au.createLogger({ write: l => out.push(l), secrets: ['SUPERSECRETKEY123456'], now: () => 'T', base: { app: 'jet7' } });
  log.info('order_preview', { exchange: 'okx', apiKey: 'AKIA-123456789', secret: 'abcdefghijk', nested: { passphrase: 'pp-123456', password: 'hunter22' }, url: 'https://api.x.com/v5?apiKey=zzz123456&signature=deadbeef99', header: 'Bearer abcdefghijklmnop', msg: 'erro com SUPERSECRETKEY123456 no texto', err: new Error('falhou: SUPERSECRETKEY123456'), qty: 100 });
  assert.equal(out.length, 1);
  const rec = JSON.parse(out[0]);
  assert.equal(rec.level, 'info'); assert.equal(rec.event, 'order_preview'); assert.equal(rec.ts, 'T'); assert.equal(rec.app, 'jet7'); assert.equal(rec.qty, 100);
  assert.equal(rec.apiKey, '***'); assert.equal(rec.secret, '***'); assert.equal(rec.nested.passphrase, '***'); assert.equal(rec.nested.password, '***');
  for (const leak of ['AKIA-123456789', 'abcdefghijk', 'pp-123456', 'hunter22', 'zzz123456', 'deadbeef99', 'abcdefghijklmnop', 'SUPERSECRETKEY123456']) assert.ok(!out[0].includes(leak), 'vazou ' + leak);
  // nível mínimo e referências circulares
  const quiet = au.createLogger({ write: l => out.push(l), level: 'warn' }); assert.equal(quiet.info('x'), null);
  const c = { a: 1 }; c.self = c; const r = au.createLogger({ write: () => {} }).warn('circ', c); assert.equal(r.self, '[circular]');
});
