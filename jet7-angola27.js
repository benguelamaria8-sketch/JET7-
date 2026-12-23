'use strict';
// JET7 2.7.0 — avaliação das corretoras para residentes em Angola (INFORMAÇÃO, não aconselhamento jurídico).
// Lido nas páginas oficiais a 22/12/2026 (auditoria /workspace/work/jet7-arbdesk/AUDITORIA.md, secção 3.1).
// "Não proíbe Angola" NÃO equivale a autorização do BNA ou da CMC (Comissão do Mercado de Capitais) de Angola.
// As listas mudam sem aviso e o KYC pode recusar casos concretos.

const CHECKED_AT = '2026-12-22';
const DISCLAIMER = '«Não proíbe Angola» não significa autorizada pelo BNA nem pela CMC Angola. As listas mudam sem aviso e o KYC pode recusar casos concretos. Nenhuma destas corretoras tem par em AOA.';

const EXCHANGES = [
  { id: 'binance', name: 'Binance', angola: 'não proíbe', status: 'ok', detail: 'Angola fora da lista de países proibidos; a página de regiões da app diz «Angola Available».', source: 'https://www.binance.com/en/support-region-list' },
  { id: 'bybit', name: 'Bybit', angola: 'não proíbe', status: 'ok', detail: 'Angola fora da lista de países restritos; página de regiões: «Angola Available». O serviço fiat tem lista própria (não lida por inteiro).', source: 'https://www.bybit.com/en/help-center/article/Service-Restricted-Countries' },
  { id: 'okx', name: 'OKX', angola: 'não proíbe', status: 'ok', detail: 'Angola fora da lista de jurisdições restritas (atualizada a 14/11/2026).', source: 'https://www.okx.com/en-sg/help/risk-compliance-disclosure' },
  { id: 'kucoin', name: 'KuCoin', angola: 'não proíbe', status: 'ok', detail: 'Angola fora da lista do art. 17(5) dos termos de uso.', source: 'https://www.kucoin.com/legal/terms-of-use' },
  { id: 'gate', name: 'Gate (global, gate.com)', angola: 'não proíbe', status: 'ok', detail: 'Angola não nomeada na lista (cl. 2.5), que não é exaustiva («and so on»).', source: 'https://www.gate.com/user-agreement' },
  { id: 'gate-eu', name: 'Gate EU (Malta, MiCA)', angola: 'PROÍBE', status: 'proibe', detail: '«Use of the Services by a User from … Angola … is prohibited» (cl. 4.b, 23/9/2026). Conta Gate europeia com SEPA depende da residência declarada — confirmar antes de depender dela.', source: 'https://www.gate.com/en-eu/legal/user-agreement' },
  { id: 'bitget', name: 'Bitget', angola: 'não proíbe', status: 'ok', detail: 'Angola fora da lista de 18/12/2026.', source: 'https://www.bitget.com/terms/legal/12560603875153' },
  { id: 'mexc', name: 'MEXC', angola: 'por confirmar', status: 'aviso', detail: 'Lista de restrições não revista na auditoria. Estado técnico: 403 intermitente (Akamai) nos pedidos do servidor; o navegador do Hark é bloqueado por geo-restrição no login.', source: null }
];

// junta o estado técnico atual (saúde da ligação) ao da MEXC e às restantes, se fornecido
function view(health) {
  return { checkedAt: CHECKED_AT, disclaimer: DISCLAIMER, noAoaPair: true,
    exchanges: EXCHANGES.map(e => ({ ...e, live: typeof health === 'function' && !e.id.includes('-') ? health(e.id) : null })) };
}
function register(app, deps) {
  app.get('/api/angola27', deps.wrap(async (req, res) => res.json({ ok: true, readOnly: true, ...view(deps.health) })));
}
module.exports = { CHECKED_AT, DISCLAIMER, EXCHANGES, view, register };
