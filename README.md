# JET7 2.7.0

Servidor JET7 + página JET7 no mesmo endereço (PWA). **Só CEX.** `DRY_RUN=true` por omissão e o LIVE real continua bloqueado (nenhuma ordem real, nenhum levantamento, nenhuma transferência). Nada na 2.7.0 desbloqueia o modo real.

## Changelog 2.7.0
Tudo continua em simulação: DRY_RUN=true, modo real bloqueado, nenhuma ordem, levantamento ou transferência real. Sem P2P, DEX nem on-chain.
- **Pares novos, confirmados por corretora** (`jet7-pairs27.js`): `STABLE27_SYMBOLS` (USDS/USDT nas rotas CEX–CEX; EURC/USDC só para triangular) e `FIAT27_SYMBOLS` (USDT/EUR, USDT/USD, só simulação). Cada corretora confirma pelo seu loadMarkets; pares inexistentes ou **inativos** são ignorados (`supports()` já não aceita mercados inativos). DAI não entra (não há DAI/USDT; sucessor USDS). `GET /api/markets/check` (pares fora do conjunto carregado aparecem como **«não verificado»**, nunca «não existe») e `GET /api/pairs27`.
- **Triangular de 3 pernas na mesma corretora** (`jet7-tri27.js`, `GET /api/tri27`): só pares confirmados entre `TRI27_ASSETS`; taxa taker por perna, VWAP pela profundidade real, slippage medido e reserva por perna. `TRI27_MODE=monitorizar` por omissão (só mostra); `simular` regista uma simulação apenas quando todos os critérios do Autobot 2.5 passam, incluindo saldo do ativo inicial na corretora. **Nunca executável** (nem a partir da tabela). MEXC fora por omissão. Com livros reais e taxas genéricas, os ciclos USDT/USDC/EUR lidos a 22/12 estavam todos negativos (−0,36% a −0,89%); o ciclo EURC de 3 pernas é impossível (só existe EURC/USDC).
- **Indicadores Angola** (`jet7-fx27.js`, `GET /api/fx27?ccy=USDT|USD|EUR|AOA`): taxa de referência oficial do BNA (cache, timeout; falha → «indisponível» sem valores). Conversão, custo de conversão, diferença cambial CEX vs BNA e rentabilidade líquida na moeda. **Nenhuma CEX tem par AOA: valores em kwanza são só indicador.** USDT→USD 1:1 só como estimativa marcada quando não há livro USDT/USD.
- **Custo bancário por moeda** (`jet7-fiat27.js`, `GET /api/fiat27`): `FIAT_BANK_FEE_PCT_<MOEDA>` e `FIAT_BANK_FEE_FIXED_<MOEDA>` em `quoteFiat`, `rebalanceFee` e na simulação com transferência. EUR/USD sem valor = **«por confirmar»** (visível na página).
- **Avaliação Angola das corretoras** (`jet7-angola27.js`, `GET /api/angola27`): Binance, Bybit, OKX, KuCoin, Gate global e Bitget não proíbem Angola (não equivale a autorização BNA/CMC); Gate EU proíbe; MEXC por confirmar (403 intermitente).
- **Oportunidades 2.4**: tipo «triangular» (sempre bloqueado na tabela) e filtro **Moeda** (fiat ou stablecoin).
- **Página** (`jet7-ui27.js/.css`, só dono): seletor de moeda de referência AOA/USD/EUR, indicadores BNA com aviso, pares confirmados por corretora, custos fiat, triangulares e avaliação Angola. Cache `jet7-static-2.7.0`.
- `/api/health` ganha o bloco `v27`. Sem migração de BD. Testes novos `jet7-v27.test.js` e `jet7-v27srv.test.js` (corretoras simuladas alargadas a EUR/triangular com `JET7_MOCK_EXTRA27=1`, BNA simulado local).
- Memória (mesmo método da 2.6): pico 79 MB vs 78 MB na 2.6.0; com os pares EUR/triangular ativos e as rotas novas lidas a cada 2 s, pico 87 MB.

## Changelog 2.6.0
**Livro de ofertas e mercado spot — só leitura** (`jet7-market26.js`, só dono)
- Escolha de corretora e par entre os suportados (só os pares configurados em `SYMBOLS`/`FIAT_SYMBOLS` que a corretora tem). Livro bid/ask com profundidade (níveis, quantidade, volume acumulado em base e cotação), melhor bid/ask, spread e preço médio, idade dos dados.
- Gráfico de preços com candles (`fetchOHLCV`, intervalos 1m/5m/15m/1h/4h/1d quando a corretora suporta); sem candles → linha das últimas negociações. Últimas negociações (`fetchTrades`).
- Dados diretos das corretoras por REST, reutilizando as instâncias ccxt, o retry curto e a saúde/disjuntor da 2.4.0 (corretora com disjuntor aberto → 503). Livro até 20 níveis reutiliza a cache partilhada de 3 s; cache curta própria (LRU, `MARKET26_CACHE_MAX`) e limites de tamanho (`MARKET26_*`) para não aumentar memória. **WebSockets continuam desligados por omissão.**
- Painéis **Comprar / Vender só em simulação**: ordem a mercado ou limitada, preço médio, slippage, taxa (com a origem da taxa: conta / promo 0% / fixa / genérica), custo total ou receita líquida, parte que executaria já (taker) e parte que ficaria no livro (maker, sem garantia), avisos de profundidade e mínimos. «Simular» grava um registo **SIMULADO** (não entra no lucro nem nas operações de arbitragem). O botão de ordem real está **sempre desativado**, com explicação. Nenhuma rota chama `createOrder`.
- Rotas: `GET /api/market26/meta`, `GET /api/market26/book`, `GET /api/market26/ohlcv`, `GET /api/market26/trades`, `POST /api/market26/simulate` (só calcula/regista simulação), `GET /api/market26/sims`.

**Histórico e análise** (`jet7-history26.js` + `jet7-dash26.js`)
- Histórico paginado das operações existentes (`trades` no Postgres ou `history.json`) **+ `jet7_exec_ops`** (operações 2.5 que não chegaram a `trades`, ex.: falhadas/interrompidas), sem contar a mesma operação duas vezes.
- Filtros: datas, corretora, par, stablecoin, estado (concluída / parcial / cancelada / falhou / interrompida / mantida — por omissão sem as «mantidas», que são decisões sem envio), tipo e modo REAL/SIMULADO.
- Resumos de lucro por operação, diário, semanal (começa à segunda) e mensal no fuso de Luanda (`TZ_OFFSET_MIN`), rentabilidade por corretora e por stablecoin, taxas pagas, volume negociado e curva de lucro acumulado / capital.
- Regras: REAL e SIMULADO **sempre separados**; realizado só com ordens reais confirmadas (**= 0 enquanto não houver operações reais**); bruto, taxas, outros custos e líquido em campos próprios; valor desconhecido fica vazio (nunca inventado) com a origem do bruto indicada.
- Rotas: `GET /api/history26`, `GET /api/history26/summary`, `GET /api/history26.csv`.

**Exportação CSV** com os filtros aplicados: colunas `modo` (REAL/SIMULADO), `bruto`, `taxas`, `outros_custos`, `liquido`, `liquido_pct`, `realizado`, `bruto_origem`, `taxas_conhecidas`, etc.; escrita aos bocados, máximo `HISTORY26_CSV_MAX` linhas; proteção contra fórmulas no Excel.

**Dashboard completo** (`GET /api/dash26`): saldo por corretora (real; mostra 0 quando o saldo lido é 0; «A LER» / «SEM CHAVE» / «INDISPONÍVEL» quando não há leitura), capital real disponível/comprometido, capital virtual **LIVE-DEMO** disponível/comprometido (inclui operações em curso), lucro realizado (REAL), não realizado (REAL) e simulado separados, rentabilidade % (real e simulada), nº de oportunidades (scanner, ESTIMADO), nº de operações, estado das ligações (os mesmos dados de `/api/exchange-health`), volume total, taxas, desempenho por corretora e gráfico de evolução do capital. Reutiliza saldos, capital virtual, scanner e saúde que já existiam.

**Segurança**: rotas novas atrás do token do dono (middleware `/api`) com limites próprios por minuto (`MARKET26_RATE_PER_MIN`, `HISTORY26_RATE_PER_MIN`, `HISTORY26_CSV_PER_MIN`), além do limite geral. Sem migração de base de dados (só leitura das tabelas existentes; as simulações manuais ficam na chave `spot_sims_26` da tabela `settings` ou em `data/spot-sims-26.json`).

**Página**: UI em `jet7-ui26.js`/`jet7-ui26.css` (o `index.html` só ganhou contentores e 2 entradas no menu lateral: «Dashboard» e «Livro de ofertas»; o histórico do servidor aparece no topo de «Histórico» e a curva em «Analytics»). Só para o dono; clientes e modo Demo não veem. Service worker `jet7-static-2.6.0`.

Testes: `npm test` (novos `jet7-v26.test.js` — unitários — e `jet7-v26srv.test.js` — integração local com corretoras simuladas, sem ordens reais), `npm run check`.

---

# JET7 2.5.0 (histórico)
## Changelog 2.5.0
**Execução com 10 etapas em tempo real** (`jet7-exec25.js` + `jet7-exec25-adapters.js`)
- Cada operação tem um id e passa por: 1 Iniciada · 2 Verificação de saldo · 3 Ordem de compra enviada · 4 Compra confirmada · 5 Transferência/movimentação necessária · 6 Ativo disponível no destino · 7 Ordem de venda enviada · 8 Venda confirmada · 9 Resultado calculado · 10 Concluída. Cada etapa tem estado (pendente / em curso / ok / falhou / n.a.), hora e detalhe; em simulação todas levam a marca **SIMULADO**.
- Sequencial: compra → confirma → vende **no máximo o que foi comprado**. Etapas não executadas ficam «n.a.» com o motivo (nunca fingidas como ok).
- Timeout por etapa (`EXEC_STEP_TIMEOUT_SEC`) e janela de confirmação (`EXEC_CONFIRM_TIMEOUT_SEC`, polling `EXEC_CONFIRM_POLL_MS`); confirmação que não chega → cancelamento seguro e leitura da quantidade preenchida.
- Idempotência: `Idempotency-Key` (ou chave derivada rota+valor+10 s) verificada em memória, armazenamento e fila existente → repetição dá **409**.
- Persistência das operações (PostgreSQL via `jet7-pg-migrations.js`, migração aditiva; ou ficheiro via `jet7-local-store.js`); arranque marca simulações interrompidas sem reexecutar. Limpeza: `EXEC_OPS_KEEP_DAYS`, `AUTOBOT_EVENTS_KEEP_DAYS`; memória: últimas `EXEC_MEM_OPS` operações.
- Rotas (dono): `GET /api/exec/confirm` (janela de confirmação: capital, quantidade, preços, taxas, líquido esperado, riscos, saldo máximo utilizável), `POST /api/ops` (202 + id), `GET /api/ops`, `GET /api/ops/:id`, `GET /api/ops/:id/stream` (SSE), `POST /api/ops/:id/cancel`.

**Botão de emergência** — `GET/POST /api/emergency`: ativo = nenhuma operação nova (**423**); as que já enviaram a compra terminam com segurança. Persiste após reinício. Retomar exige `confirm: "RETOMAR"`; o Autobot fica em pausa até ser retomado.

**Autobot com 3 modos** (`jet7-autobot25.js`, `GET/POST /api/autobot25`, `/api/autobot25/approvals`, `/api/autobot25/activity`)
- **Monitorização** (só deteta e regista) · **Semiautomático** (pedido de aprovação na página; expira por idade ou mudança de preço) · **Automático** (só simulação/LIVE-DEMO e só quando todos os critérios passam). Nada configurado → monitorização; 2.4 com Autobot ligado → automático (simulação). `EXEC25_AUTOBOT=true` faz o automático executar pelo motor de etapas. Intervalo mínimo `AUTOBOT_MIN_INTERVAL_SEC`.
- Correção: `POST /api/autobot25` deixava de aplicar `enabled`/`amount`/`intervalSec` enviados (a parte 2.5 era validada sobre a configuração antiga).

**Taxa da Gate 0% em stablecoins** (`jet7-fees.js`)
- Desde 2026-12-17 a Gate cobra 0% maker e 0% taker em 18 pares spot de stablecoins, sem restrição VIP (site, app e API) — anúncio: https://www.gate.com/announcements/article/103375 . Pares: USDC/USDT, USD1/USDT, FDUSD/USDT, USDE/USDT, RLUSD/USDT, PYUSD/USDT, USDS/USDT, USDD/USDT, USDG/USDT, USDP/USDT, USDPT/USDT, TUSD/USDT, U/USDT, GHO/USDT, USAT/USDT, CRVUSD/USDT, USDT/USD, USDC/USD1.
- O JET7 tenta primeiro a taxa real da conta (`fetchTradingFee` por par na Gate). Se a API devolver 0 → origem **conta**; se ainda devolver a taxa antiga ou falhar → aplica **0** com origem **promo 0%**. Os restantes pares da Gate (ex.: USDT/BRL) mantêm a taxa normal. `FEE_OVERRIDES` explícito continua a ganhar (**fixa**).
- `GATE_ZERO_FEE_PAIRS` (lista separada por vírgulas) muda a lista; vazio/`none` desliga. Origem por par em `/api/exchange-health` (`feeSource` resumo + `feeSources` por par + `gateZeroFee`) e em `/api/fees`.

**Página**: UI em `jet7-ui25.js`/`jet7-ui25.css` (janela de confirmação, etapas ao vivo, emergência fixa no topo, Autobot 3 modos), só para o dono. Service worker `jet7-static-2.5.0`.

Testes: `npm test` (novos `jet7-v25.test.js`, `jet7-v25srv.test.js` — integração local com corretoras simuladas, sem ordens reais — e `jet7-fees.test.js`), `npm run check`.

---

# JET7 2.4.0 (histórico)

## Changelog 2.4.0
**Correções**
- Painel executivo: `last24hSimulated` passa a somar as simulações USDT/BRL simultâneas (`fiat_sim`); a simulação **com transferência** (`fiat_transfer_sim`) aparece à parte em `last24hFiatTransferSimulated` e não entra no total (lógica em `jet7-stats24h.js`).
- Clientes: o botão «Testar maker» deixa de aparecer em modo cliente; `POST /client/execute-maker` existe e responde 403 com mensagem clara (deixa de dar 404). Nada novo executa.
- Taxas: `fetchTradingFees` e `fetchTradingFee` falham de forma independente (Bybit tenta primeiro a taxa por símbolo da conta); também lê a taxa dos pares fiat. Origem indicada como **conta** ou **genérica** em `/api/health`, `/api/fees` e `/api/exchange-health`.
- MEXC 403 intermitente / OKX timeouts: leituras de livro e taxas com **retry curto** (2 tentativas extra, 250 ms → 1,5 s) e saúde por corretora: **degradada** após `DEGRADE_AFTER` falhas em `DEGRADE_WINDOW_SEC`, volta sozinha após `DEGRADE_RECOVER_SEC` sem falhas (`jet7-breaker.js`). Rotas com corretora degradada não são executáveis e o Autobot salta-as. Ordens e levantamentos **nunca** são repetidos.
- CORS: deixa de ser `*`. `CORS_ORIGINS` (lista) — por omissão só a origem do Render (`RENDER_EXTERNAL_URL`) e pedidos da mesma origem (a PWA continua a funcionar). `ALLOWED_ORIGINS` antigo ainda é lido se `CORS_ORIGINS` não existir (`jet7-cors.js`).

**Painel**
- Barra **«Melhor rota agora»** no topo (modo REAL com token do dono): par, compra→venda, bruto, líquido, risco, executável sim/não com motivo e etiqueta SIMULADO/REAL vinda do servidor.
- Oportunidades: tabela «Rotas do servidor» com filtros (corretora, par, stablecoin, tipo, líquido mínimo, liquidez mínima, risco máximo, só executáveis), colunas taxas, líquido, %, volume, slippage, tempo estimado, risco e estado; ordenada por líquido ajustado ao risco. Risco automático baixo/médio/alto (profundidade, slippage, idade dos dados, falhas recentes, transferência) em `jet7-risklevel.js`.
- UI nova em ficheiros à parte: `jet7-ui24.js` e `jet7-ui24.css` (o `index.html` só ganhou os contentores). Service worker `jet7-static-2.4.0`.

Novas rotas (dono): `GET /api/opps24` (filtros na query), `GET /api/best-route`, `GET /api/exchange-health`. Só leitura.

Testes: `npm test` (novos `jet7-v24.test.js` e `jet7-v24srv.test.js`), `npm run check`.

---

# JET7 2.2.0 (histórico)

Servidor JET7 + página JET7 no mesmo endereço (PWA). **Só CEX.** `DRY_RUN=true` e o LIVE real continua bloqueado (nenhuma ordem real, nenhum levantamento, nenhuma transferência, sem DEX).

## Novidades da 2.2.0 (resumo — detalhe em RELATORIO-2.2.md)
- **Scanner** CEX–CEX e triangular sobre instantâneos de livros (`SCANNER_*`), com histórico de instantâneos.
- **Fila de execução idempotente** (`jet7-queue.js`): a mesma chave só executa uma vez (memória, ficheiro e PostgreSQL), arranque marca operações a meio e reconcilia sem reexecutar.
- **Escudo de risco** (`jet7-shield.js`): perdas consecutivas (`SHIELD_MAX_CONSEC_LOSSES`), emergência persistida que bloqueia todas as execuções.
- **Auditoria** (`jet7-audit.js`) com exportação CSV; **logs JSON estruturados** (`LOG_LEVEL`).
- **Simulador**, **capital**, **stablecoins**, **desempenho** e **inteligência** de rotas (`jet7-sim/capital/stable/perf/intel.js`).
- **WebSocket opcional** para livros (`WS_ENABLED=false` por omissão → REST como na 2.1).
- **Armazenamento local** em ficheiro quando não há BD (`jet7-local-store.js`) e **migrações PostgreSQL aditivas** (`jet7-pg-migrations.js`) com limpeza periódica.
- **Painel**: Executive Dashboard no topo; painel antigo mantido.
- **Correção LIVE-DEMO**: a operação passa a ser dimensionada ao saldo virtual disponível depois do reequilíbrio simulado (que continua a cobrar a sua taxa); deixou de haver cancelamentos por “saldo virtual insuficiente” por causa de 0,01.

Novas rotas: `GET /api/executive`, `GET /api/scanner`, `GET /api/scanner/history`, `GET /api/queue`, `GET /api/audit` (`?format=csv`), `GET /api/risk/status`, `POST /api/risk/emergency`, `GET/POST /api/sim`, `GET /api/capital`, `GET /api/stables`, `GET /api/perf`, `GET /api/intel`.

Testes: `npm test` (unitários, integração em ficheiro, PostgreSQL local se existir em `JET7_TEST_PG_URL`, página com jsdom via `JSDOM_PATH`, E2E), `npm run test:e2e`, `npm run test:live` (dados públicos reais) e `npm run check`.

---

# JET7 2.1.0 (histórico)

Servidor JET7 + página JET7 no mesmo endereço (PWA). **Só CEX.** `DRY_RUN=true` e o LIVE real continua bloqueado.

## Novidades da 2.1.0 (resumo — detalhe em RELATORIO.md)
- **Modo LIVE-DEMO por omissão**: o Autobot arranca ligado e corre o fluxo LIVE completo (deteção → validação de saldo → preparação das ordens com a precisão de cada corretora → execução IOC simulada no livro real, com fills parciais → completar perna sem prejuízo → reconciliação → histórico) contra **capital virtual** (125 USDT por corretora com chaves e o equivalente em cada moeda; BRL = 125 × cotação). Nenhuma ordem real é enviada. Modos: `DEMO`, `PAPER`, `LIVE_DEMO`, `LIVE` (este só com `DRY_RUN=false` **e** `LIVE_ARMED=true`).
- **Lucro líquido correto**: VWAP de venda − VWAP de compra (profundidade do livro para o valor da operação) − taxas taker reais − slippage estimado − custo de reequilíbrio amortizado. O spread bruto deixou de contar como lucro.
- **Cotações antigas descartadas** (`MAX_QUOTE_AGE_MS`), **simulações deduplicadas** (o mesmo livro conta uma vez até o preço mudar ou passar `SIM_DEDUPE_COOLDOWN_SEC`), filtros configuráveis (mínimo líquido, profundidade, slippage, máximo por trade, nº de corretoras).
- **Risco**: limite de perda diária, exposição máxima por corretora, operações em simultâneo, chave de idempotência, disjuntor por corretora, controlos start/pause/resume/stop/emergência.
- **Segurança**: limites de pedidos, bloqueio após tokens errados, comparação em tempo constante, segredos ocultados em logs e erros, PIN de demonstração removido (admin abre com o token do dono), `GET /api/keys` só mostra se há chave.
- **Monitorização**: `/api/health` com estado por corretora, idade das cotações, pares, oportunidades, BD e Autobot; `/api/alerts` (depeg, dados desatualizados, ligação perdida, BD, limite de perda, servidor parado).
- **Painel**: secção “Estado do sistema”, seletor de modo (LIVE bloqueado 🔒), controlos do Autobot, capital virtual, alertas e etiquetas **REAL / SIMULADO / INDISPONÍVEL / DESATUALIZADO** nos números.
- **Backtest real** (`GET /api/backtest`) sobre o histórico guardado, sem olhar para o futuro.
- Vigilância DEX desligada (`DEX_WATCH_ENABLED=false`).

Novas rotas: `GET/POST /api/mode`, `GET/POST /api/settings`, `POST /api/autobot/control`, `GET /api/alerts`, `POST /api/alerts/ack`, `GET /api/demo`, `POST /api/demo/reset`, `GET /api/keys`, `GET /api/stablecoins?scan=1`, `GET /api/backtest?days=7`.

Testes: `npm test` (unitários + arranque local + página; o teste da página precisa de `JSDOM_PATH` para um jsdom instalado à parte) e `npm run test:live` (dados públicos reais).

---

# JET7 2.0.0 (histórico)

Servidor JET7 + página JET7 no mesmo endereço, instalável como app (PWA) no telemóvel e no computador.

## Novidades da 2.0.0
- **Página integrada**: abra o endereço do servidor (ex.: https://jet7-server.onrender.com) e a página JET7 aparece. O servidor padrão da página passa a ser esse próprio endereço; pode colar outro URL no campo "URL do servidor".
- **Instalar como app**: no Chrome/Edge (Android, Windows, Mac) aparece o botão **Instalar app**; no iPhone use Partilhar → "Adicionar ao ecrã principal". O service worker só guarda os ficheiros da página; a API (`/api`, `/client`, `/public/*`) nunca fica em cache.
- **Base de dados Postgres (Supabase)**, ativa quando existe `DATABASE_URL`. As tabelas são criadas sozinhas no arranque: `users`, `api_keys` (chaves encriptadas com MASTER_KEY, como antes), `trades` (histórico e simulações, incluindo `fiat_sim`), `payments`, `licenses`, `settings` (autobot, botão de emergência, inventário simulado) e `daily_stats`.
  - Na primeira vez, com a BD vazia e `GITHUB_TOKEN`, importa os dados dos Gists (histórico, autobot, pagamentos, contas) e dos ficheiros locais.
  - Escritas em lote a cada ~2,5 s, só com o que mudou; pool com no máximo 3 ligações (Render Free 512 MB).
  - Cópia de segurança diária da BD para o Gist (com `GITHUB_TOKEN`), nos mesmos ficheiros da 1.x — pode voltar à 1.x sem perder dados.
  - Sem `DATABASE_URL`, tudo funciona exatamente como na 1.16 (Gist + ficheiros).
- `GET /api/health` mostra `storage: "postgres" | "gist"` e o estado da BD. Novos: `GET /api/daily-stats?days=30`, `POST /api/backup`, `GET /ping`.

## Regras que não mudam
- `DRY_RUN=true` por defeito: só simulação, nenhuma ordem real.
- Sem P2P fiat (USDT/fiat só no livro spot e só em simulação). DEX só em vigilância (sem carteira).

## Supabase em 3 passos
1. Crie um projeto em supabase.com (região UE, ex.: Frankfurt).
2. Project Settings → Database → Connection string → copie o URI (de preferência o "Session/Transaction pooler") com a palavra-passe da BD.
3. No Render → Environment → `DATABASE_URL` = esse URI → guardar. No arranque, o servidor cria as tabelas e importa os Gists.

---

# Servidor JET7 — Modo Real (guia da 1.x, continua válido)

Este servidor liga o Modo Real da página JET7 às corretoras. As chaves API ficam encriptadas aqui, nunca no telemóvel.

Como funciona: o saldo fica em cada corretora (por exemplo, USDT na KuCoin e USDC na Gate). Só pares entre stablecoins, sem moeda local, por isso funciona a partir de Angola. Quando o preço difere, o servidor compra numa e vende na outra ao mesmo tempo. Não há saques entre corretoras.

## Proteção anti-perda
- Antes de cada ordem, recalcula com o livro de ofertas atual, incluindo taxas e slippage.
- Só envia ordens se o lucro líquido for ≥ MIN_PROFIT_PCT. Caso contrário, tenta 3 vezes e depois desiste sem operar.
- As ordens são LIMIT IOC no preço recalculado, por isso nunca executam a um preço pior.
- Limite por operação: MAX_ORDER_QUOTE. Botão de emergência: POST /api/stop.
- Risco que fica: se uma das duas ordens falhar, fica uma perna aberta e é preciso reequilibrar à mão. O servidor avisa quando isso acontece.

## Pôr a correr (Render, grátis para testar)
1. Crie uma conta no GitHub e envie esta pasta para um repositório privado.
2. Em render.com: New → Web Service → escolha o repositório. **Região: Frankfurt (EU)**, porque a Binance e a Bybit bloqueiam servidores nos EUA. Build: `npm install`. Start: `npm start`.
3. Localmente ou no Shell do Render, corra `npm run gerar-chaves` e copie ACCESS_TOKEN e MASTER_KEY para as Environment Variables. Copie também as restantes variáveis do `.env.example`.
4. Abra o JET7 → REAL → cole o URL do Render e o ACCESS_TOKEN → Testar ligação.
5. Guarde as chaves de cada corretora no painel.

Nota: no plano grátis do Render o disco não é permanente, por isso as chaves e o histórico perdem-se quando o servidor reinicia. Para uso a sério, use uma VPS ou adicione um disco persistente.

## Chaves API nas corretoras
- Ative apenas **Leitura + Trading Spot**. **Nunca ative saques.**
- Restrinja a chave ao IP do servidor, se a corretora permitir.
- KuCoin e Bitget pedem também a Passphrase.

## Passar a ordens reais
1. Deixe correr alguns dias com DRY_RUN=true e veja no Histórico se os lucros simulados se confirmam.
2. Mude DRY_RUN=false com MAX_ORDER_QUOTE baixo (ex.: 50).
3. Só depois aumente os valores.

## API (todas com cabeçalho `Authorization: Bearer ACCESS_TOKEN`)
GET /api/health · POST /api/keys · DELETE /api/keys/:exchange · GET /api/balances · GET /api/opportunities?amount=50 · POST /api/execute · POST /api/stop · POST /api/resume · GET /api/history

## Notas
- A página publicada em https (Netlify) só consegue falar com um servidor https. O Render já dá https.
- "Sem oportunidades no servidor agora" é normal: significa que nenhuma rota tem lucro líquido depois das taxas. A proteção está a fazer o seu trabalho.
- Depois da paragem de emergência, carregue em "Testar ligação" para retomar.
- Se uma ordem executar só de um lado, o servidor pára sozinho até reequilibrar os saldos.
