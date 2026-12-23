'use strict';
// JET7 2.5.0 — taxa da Gate 0% em 18 pares de stablecoins (desde 2026-12-17) com origem explícita
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), path = require('path');
const F = require('./jet7-fees');

test('2.5.0 taxas: lista por omissão = 18 pares do anúncio da Gate; GATE_ZERO_FEE_PAIRS configura ou desliga', () => {
  const d = F.parseZeroFeePairs(undefined);
  assert.equal(d.size, 18);
  for (const p of ['USDC/USDT', 'USD1/USDT', 'FDUSD/USDT', 'USDE/USDT', 'USDS/USDT', 'USDT/USD', 'USDC/USD1']) assert.ok(d.has(p), p);
  assert.ok(!d.has('BTC/USDT') && !d.has('USDT/BRL') && !d.has('EURC/USDT'));
  assert.deepEqual([...F.parseZeroFeePairs('usdc/usdt, FDUSD/USDT ,lixo')], ['USDC/USDT', 'FDUSD/USDT']);
  assert.equal(F.parseZeroFeePairs('').size, 0); assert.equal(F.parseZeroFeePairs('none').size, 0);
  assert.match(F.GATE_ZERO_FEE_SOURCE, /gate\.com\/announcements\/article\/103375/); assert.equal(F.GATE_ZERO_FEE_SINCE, '2026-12-17');
});

test('2.5.0 taxas: Gate — conta 0 → "conta"; conta antiga ou falha → 0 "promo 0%"; outros pares mantêm a taxa normal', () => {
  const z = F.parseZeroFeePairs(undefined);
  // API da conta já devolve 0
  assert.deepEqual(F.resolveFee({ exchange: 'gate', symbol: 'USDC/USDT', account: 0, market: 0.002, zeroPairs: z }), { fee: 0, source: 'conta', promo: true });
  // API ainda devolve a taxa antiga (0,2%) → override 0
  assert.deepEqual(F.resolveFee({ exchange: 'gate', symbol: 'USDC/USDT', account: 0.002, market: 0.002, zeroPairs: z }), { fee: 0, source: 'promo 0%', promo: true });
  // API falhou (sem taxa da conta) → override 0
  assert.deepEqual(F.resolveFee({ exchange: 'gate', symbol: 'FDUSD/USDT', market: 0.002, zeroPairs: z }), { fee: 0, source: 'promo 0%', promo: true });
  assert.equal(F.resolveFee({ exchange: 'gate', symbol: 'USDS/USDT', side: 'maker', account: 0.002, zeroPairs: z }).fee, 0);
  // par fora da lista na Gate: taxa normal
  assert.deepEqual(F.resolveFee({ exchange: 'gate', symbol: 'USDT/BRL', account: 0.002, market: 0.002, zeroPairs: z }), { fee: 0.002, source: 'conta', promo: false });
  assert.deepEqual(F.resolveFee({ exchange: 'gate', symbol: 'BTC/USDT', market: 0.002, zeroPairs: z }), { fee: 0.002, source: 'genérica', promo: false });
  // outra corretora no mesmo par: sem promoção
  assert.deepEqual(F.resolveFee({ exchange: 'okx', symbol: 'USDC/USDT', market: 0.001, zeroPairs: z }), { fee: 0.001, source: 'genérica', promo: false });
  // lista desligada → Gate volta à taxa normal
  assert.equal(F.resolveFee({ exchange: 'gate', symbol: 'USDC/USDT', account: 0.002, zeroPairs: F.parseZeroFeePairs('off') }).fee, 0.002);
  // FEE_OVERRIDES explícito ganha
  assert.deepEqual(F.resolveFee({ exchange: 'gate', symbol: 'USDC/USDT', override: 0.0005, account: 0.002, zeroPairs: z }), { fee: 0.0005, source: 'fixa', promo: false });
  assert.equal(F.summarizeSources({ 'USDC/USDT': 'promo 0%', 'USDT/BRL': 'conta' }), 'conta + promo 0%');
  assert.equal(F.summarizeSources({}), 'genérica');
});

test('2.5.0 taxas: server.js usa jet7-fees em takerFee/makerFee e mostra a origem em /api/exchange-health', () => {
  const srv = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  assert.match(srv, /require\('\.\/jet7-fees'\)/);
  assert.match(srv, /GATE_ZERO_FEE_PAIRS = feesMod\.parseZeroFeePairs\(process\.env\.GATE_ZERO_FEE_PAIRS\)/);
  assert.match(srv, /function takerFee\(ex, symbol\) \{\n  const r = feeInfo\(ex, symbol, 'taker'\);/);
  assert.match(srv, /feeSources: feeSourcesOf\(id\)/);
  assert.match(srv, /GATE_ZERO_FEE_PAIRS\.has\(s\) && fees\[s\] !== 0/, 'tenta a taxa real da conta par a par na Gate');
});
