# JET7 2.1.0 — Relatório de auditoria e melhorias

Data: 14/12/2026 · Base auditada: 2.0.4 (igual ao que está no GitHub `benguelamaria8-sketch/JET7-` e no Render `jet7-server-olic`, confirmado byte a byte) · Trabalho feito só na cópia `jet7-v2.1/`. **Nada foi publicado.** `DRY_RUN=true` mantido; o LIVE real continua bloqueado.

Pedido adicional do dono: **“Ativa live em modo demo”** → criado o modo **LIVE-DEMO**, que passa a ser o modo por omissão depois do deploy, com o Autobot ligado por omissão, capital virtual e nenhuma ordem real.

---

## 1. Problemas encontrados

**Matemática e simulação**
1. **A mesma oportunidade contava a cada minuto** (causa do relatório semanal): a simulação USDT/BRL corre a cada 60 s (`FIAT_SCAN_SEC`) e só bloqueava repetições durante 45 s (`SIM_REFILL_SEC`), por isso nunca bloqueava. No histórico do servidor (200 registos, ~10 h) o mesmo `netPct` aparece até 9 vezes seguidas (ex.: Binance→Bitget 0,1029% ×9, 0,1095% ×9). Em 08/12 ficaram registadas 2 778 simulações = 5 431 USDT “de lucro”.
2. Cotações sem controlo de idade: o livro guardado em cache não tinha hora de chegada; um livro lento (MEXC demorou 5,2 s nos testes) podia ser usado.
3. Lucro sem slippage estimado nem custo de reequilíbrio nas rotas simultâneas (o custo só aparecia, de vez em quando, como registo à parte). O VWAP já era usado (`walk`), mas sem filtros de profundidade, slippage máximo ou nº mínimo de corretoras.
4. Inventário virtual antigo (`simReserve`) nunca validava saldo antes de “executar”; não havia fluxo LIVE ensaiado.
5. Execução real dependia só de `DRY_RUN=false` (uma única variável liberava ordens em todas as rotas: simultânea, maker, transferência, triangular).

**Concorrência / duplicados / risco**
6. Sem chave de idempotência: dois cliques (ou Autobot + clique) podiam executar a mesma rota com o mesmo livro.
7. Sem limite de perda diária, de exposição por corretora ou de operações em simultâneo; sem disjuntor por corretora (a MEXC com 403 continuava a ser chamada).
8. A página, ao **ligar/desligar** o Autobot, enviava `amount = min(500, 200) = 200` e `cooldownSec` da interface, **sobrescrevendo os 125 USDT** configurados no servidor.
9. Ao carregar em “Testar ligação”, a página **retomava sozinha uma paragem de emergência** (`/api/resume` automático).

**Autenticação e segredos**
10. Admin da página aberto com **PIN de demonstração 7777** (visível no próprio ecrã).
11. Comparação do token revelava o tamanho (verificação de comprimento antes do `timingSafeEqual`); **sem limite de pedidos** em `/api` e sem bloqueio após tokens errados; `/public/pay/create` sem limite.
12. Mensagens de erro do ccxt devolvidas tal e qual (podem conter URLs assinados); logs sem ocultação de segredos.
13. `DELETE /api/keys/:exchange` aceitava qualquer nome; não existia forma de ver que chaves estão configuradas sem as expor.

**Dados simulados apresentados como reais (página)**
14. Admin com utilizadores, licenças, KPIs (“128 utilizadores”, “47 bots”), logs e comunicados **inventados** (gerados aleatoriamente).
15. Pulse, corretoras, monitor (344 moedas), analytics, impostos, estado das corretoras, 2FA e Telegram são **gerados na página** e não tinham qualquer indicação de serem simulados; o backtest era aleatório (`Math.random`).
16. Texto “WS + RPC” e etiqueta DEX no painel (o JET7 é só CEX).

**Rotas (frontend × backend)**
17. A página chama: `/api/health, /api/balances, /api/opportunities, /api/history, /api/preview, /api/execute, /api/execute-maker, /api/keys, /api/autobot, /api/stop, /api/resume, /api/users, /api/payments`, `/public/*` e `/client/me`. Todas existem no servidor. Em sessão de **cliente**, `api()` troca `/api/` por `/client/`: `/client/execute-maker` **não existe** (404) — pré-existente, não corrigido (ver pendentes). Rotas só usadas por tarefas externas: `fiat-opportunities, daily-stats, inventory, fees, triangles, transfer-*, networks, withdraw-fees, maker-opportunities, memory, backup`.

**Persistência e operação**
18. Paragens do servidor (Render Free, 8 h em 11/12) não deixavam rasto: nenhum alerta.
19. `render.yaml` local tinha `rootDir: jet7-v2`, mas o repositório GitHub é **plano** (ficheiros na raiz, `rootDir: .`).
20. Vigilância DEX (KyberSwap) ligada por omissão, a gastar pedidos e memória.

## 2. Problemas corrigidos (todos com teste)

| # | Correção | Teste |
|---|---|---|
| 1 | Deduplicação real (`SimDedupe`): a mesma rota com o mesmo preço efetivo conta **uma vez** até mudar > 2 bps ou passar 300 s; vale para USDT/BRL e para o Autobot | unit “Deduplicação”, smoke “integração” |
| 2 | Livros com `fetchedAt`; cotação descartada se `idade + atraso da corretora > MAX_QUOTE_AGE_MS` (5 s); contador `staleDiscards` | unit “Cotações antigas” |
| 3 | `lucro = VWAP venda − VWAP compra − taxas taker (conta, senão mercado) − slippage estimado − reequilíbrio amortizado`; spread bruto só informativo; filtros de mínimo líquido, profundidade, slippage, máximo por trade, nº de corretoras | unit “Lucro líquido”, “Filtros” |
| 4–5 | Modos DEMO / PAPER / LIVE_DEMO / LIVE; **única porta** para ordens reais = `DRY_RUN=false` **e** `LIVE_ARMED=true` **e** modo LIVE; aplicada a todas as rotas de execução | unit “Modos”, smoke “LIVE continua bloqueado” (2 servidores) |
| 6 | Idempotência (`Idempotency-Key` no clique; chave automática rota+preços+minuto no Autobot e no fiat) | unit “Idempotência”, smoke (2.º pedido → 409) |
| 7 | Limite de perda diária, exposição por corretora, máx. em simultâneo; disjuntor por corretora (abre após 5 erros, tenta de novo após 5 min) | unit “Limites de risco”, “Disjuntor” |
| 8 | Ligar/desligar o Autobot já não muda o valor por operação; o valor do servidor aparece no campo | teste da página |
| 9 | “Testar ligação” já não retoma uma emergência; há botão **Retomar** | smoke (emergência bloqueia execução) |
| 10 | PIN 7777 removido: admin abre só com o token do dono, verificado no servidor | smoke (página sem “7777”), teste da página |
| 11 | Token comparado por hash em tempo constante; limites de pedidos (`/api` 240/min, administração 30/min, pagamentos 10/10 min); bloqueio de 10 min após 10 tokens errados | unit “Segurança”, smoke “autenticação” |
| 12 | Segredos ocultados em logs e respostas (valores das variáveis `*_API_KEY/_SECRET/_PASSWORD`, ACCESS_TOKEN, MASTER_KEY, DATABASE_URL, `signature=`, `Bearer`) | unit “Segurança”, smoke (token não aparece nos logs) |
| 13 | `GET /api/keys` mostra só se há chave e de onde vem; `DELETE` valida a corretora | smoke |
| 14–16 | Admin sem dados inventados (só dados reais após desbloquear); etiquetas **REAL / SIMULADO / INDISPONÍVEL / DESATUALIZADO** em todos os blocos; backtest real com servidor ligado; DEX removido do painel | teste da página (2 testes) |
| 18 | Alerta “Servidor esteve parado ~X h” (batimento a cada minuto, guardado na BD) | código + alertas no painel (teste da página) |
| 19 | `render.yaml` com `rootDir: .`; pasta plana pronta | smoke corrido também na versão plana |
| 20 | Vigilância DEX desligada (`DEX_WATCH_ENABLED=false`) | smoke (`/public/dex-watch` → `enabled:false`) |

Efeito medido no histórico real (200 registos USDT/BRL, ~10 h, `jet7-audit/backtest-live-history.txt`): a 2.0.4 registou **30,84 USDT**; só com a deduplicação ficam **69 operações / 10,93 USDT**; com slippage 0,02% e fill de 80% ficam **35 operações / 4,40 USDT**. O lucro anterior estava inflacionado cerca de 3 a 7 vezes.

## 3. Funcionalidades melhoradas / novas

- **LIVE-DEMO (por omissão)** — a pedido do dono: o Autobot arranca ligado e cada oportunidade que passa os filtros percorre o fluxo LIVE completo: **verificar saldo virtual → ajustar tamanho ao saldo / reequilíbrio simulado (com taxa da rede mais barata; BRL por PIX = `FIAT_BANK_FEE_PCT`) → preparar ordens LIMIT IOC com a precisão de cada corretora → reler os livros reais → executar IOC simulado (fills parciais pelo livro) → completar a perna sem prejuízo → reconciliar no capital virtual → histórico** (passos gravados em cada registo). Capital virtual: **125 USDT por corretora com chaves** e o equivalente em cada moeda (USDC ≈ 125; BRL = 125 × cotação ≈ 675 BRL), configurável (`DEMO_CAPITAL_USDT`, `DEMO_CAPITAL=binance:BRL:700,...`). Guardado na BD (`settings.live_demo`), sobrevive a reinícios. Aplica-se às rotas simultâneas (USDC/USDT) e ao USDT/BRL.
- Controlos do Autobot: Iniciar, Pausar, Retomar, Parar, Emergência (`POST /api/autobot/control`). Depeg e limite de perda põem o Autobot em pausa.
- Monitorização: `/api/health` com estado por corretora (chaves, último sucesso, latência, nº de erros, disjuntor, último erro já sem segredos), idade da última cotação, pares ativos, oportunidades analisadas/aprovadas, BD, Autobot (modo/estado), risco, deduplicação e alertas. `/api/alerts`: depeg (> 0,5%), cotações desatualizadas (> 120 s), ligação perdida, BD indisponível, limite de perda, servidor parado.
- Painel: nova secção **“Estado do sistema”** (seletor de modo com **LIVE bloqueado 🔒**, controlos do Autobot, capital virtual, tabela das corretoras, alertas), etiqueta de modo no topo, limites de risco guardados no servidor, backtest real.
- Stablecoins: lista configurável (`STABLECOINS=USDT,USDC,FDUSD,DAI,USDE,PYUSD`), `GET /api/stablecoins?scan=1` verifica no servidor, uma corretora de cada vez, que pares existem e calcula a pontuação. Regra: só pares com ≥ 2 corretoras são elegíveis; ativar = acrescentar a `SYMBOLS`.
- Backtest: `GET /api/backtest?days=7` sobre o histórico guardado (Postgres ou local), por ordem cronológica, sem olhar para o futuro, com taxas, slippage, fill parcial, reequilíbrio e deduplicação. Devolve retorno líquido, operações, taxa de acerto, drawdown máximo, ganho/perda médios e custos totais.
- Definições em tempo real (`GET/POST /api/settings`) com limites de valores; modo (`GET/POST /api/mode`).

## 4. Pendentes (documentados, não feitos)

1. **WebSockets (ccxt.pro)**: não implementado. No Render Free (512 MB) 7 ligações permanentes com livros em memória arriscam os reinícios por falta de memória que já aconteceram (1.9.x). Fica para um plano pago. **Redis não foi adicionado.**
2. **MEXC 403** (bloqueio Akamai ao IP do Render): agora o disjuntor isola a MEXC, mas a correção (ajuste dos ciphers TLS, ccxt #15873) não foi feita.
3. Rotas **maker, com transferência e triangulares** ficaram com a lógica anterior (só simulam em PAPEL; ordens reais só pela porta única). Não passam pelo limite de risco/idempotência nem pelo LIVE-DEMO. As triangulares e a transferência estão desligadas ou raramente usadas; o maker está desligado no Autobot.
4. Autobot dos **clientes** (multi-cliente) continua em PAPEL e sem capital virtual próprio; `/client/execute-maker` não existe (o botão “Testar maker” falha em sessão de cliente).
5. O **modo Demo da própria página** continua com números gerados no navegador (agora com etiqueta SIMULADO): pulse, monitor de 344 moedas, analytics, impostos, Telegram, push, 2FA. Comunicados e preços dos planos no admin estão marcados como INDISPONÍVEL / não guardados (os preços vêm de `PRICE_*`).
6. Verificação de stablecoins na **Binance, Bybit e Gate**: a sandbox está bloqueada (Binance 451, Bybit 403). Correr `/api/stablecoins?scan=1` no Render depois do deploy.
7. Reequilíbrio no LIVE-DEMO é **instantâneo** (na realidade demora minutos/horas) e o regresso do BRL custa 0 (PIX, escolha do dono).
8. Alertas só aparecem no painel e na API (sem Telegram/push/email).
9. `ALLOWED_ORIGINS=*` mantido (recomendado: o domínio do Render). Sem Content-Security-Policy (a página tem scripts embutidos).
10. O teste da página precisa de `jsdom` instalado à parte (não foi adicionado às dependências do servidor para não pesar no Render).

## 5. Testes e resultados

Ficheiros: `jet7.test.js` (unitários), `jet7-smoke.test.js` (arranque local), `jet7-ui.test.js` (página, com jsdom), `jet7-live.test.js` (dados públicos reais). Saídas completas em `/workspace/work/jet7-audit/test-output.txt` e `test-live-output.txt`.

| Conjunto | Resultado |
|---|---|
| Unitários (VWAP, lucro líquido, IOC/fill parcial, cotações antigas, deduplicação, filtros, modos/bloqueio LIVE, idempotência, perda diária/exposição/simultâneas, disjuntor, LIVE-DEMO ×3, segurança, alertas, stablecoins, backtest) | **17/17 ok** |
| Fumo (servidor local `DRY_RUN=true`, sem `DATABASE_URL` → ficheiros locais, sem chaves: 18 rotas GET + modo/controlos/validação/página; auth 401→429; LIVE bloqueado com `DRY_RUN=false` sem `LIVE_ARMED`; botões; integração LIVE-DEMO com livros reais, incluindo USDT/BRL pelo Autobot, idempotência 409 e deduplicação) | **5/5 ok** |
| Página (jsdom: carrega sem erros, **todos os botões têm handler**, clicar em todos não gera erros, painel de Estado ligado mostra LIVE-DEMO como SIMULADO, LIVE bloqueado, alertas, capital virtual, histórico “LIVE-DEMO · PARCIAL”) | **2/2 ok** |
| Total `npm test` | **24/24 ok** (31 s) |
| Dados públicos reais (`npm run test:live`) | **3/3 ok** |
| `node --check` (server.js, storage-pg.js, jet7-core.js, jet7-risk.js, jet7-guard.js, 4 ficheiros de teste, gerar-chaves.js, sw.js) + 5 blocos `<script>` da página | **todos ok** |

Teste com dados reais (sandbox, 14/12/2026): livros USDC/USDT obtidos na **OKX, Bitget e KuCoin**; **Binance bloqueada (HTTP 451, restrição regional)** e **Bybit bloqueada (HTTP 403 CloudFront)** a partir do IP da sandbox — no Render (Frankfurt) ambas respondem. Pares encontrados (só nas 3 acessíveis): USDC/USDT em 3 (desvio 0,06%, pontuação 82), PYUSD/USDT em 3 (0,04%, 76), USDE/USDT em 2 (0,07%, 63), FDUSD/USDT e DAI/USDT em 0. Fluxo LIVE-DEMO completo sobre livros reais OKX→Bitget executado (100/100 enchidos; resultado −0,20 USDT, como previsto com taxas de mercado de 0,10%). Relatório: `jet7-audit/stables-live.json`.

## 6. Estado das integrações (servidor real, leitura GET de 14/12/2026 06:30)

- Versão 2.0.4, `dryRun: true`, BD Postgres ligada (`ready: true`), Autobot ligado (125 USDT, 45 s), 7 corretoras com chaves.
- Taxas reais da conta: Binance 0%, OKX 0%, Bitget 0%, MEXC 0%, KuCoin 0,10%, Gate 0,09% (USDC/USDT); Bybit usa a taxa de mercado 0,10% (`fetchTradingFees` não suportado em spot). OKX USDT/BRL 0,40% (substituição da 2.0.4).
- USDT/BRL disponível em Binance, OKX e Bitget (MEXC excluída). Saldos reais ≈ 0 em todas.
- MEXC: 403 do servidor (pendente). USDC/USDT: spreads de 0 a 0,001% → nenhuma simulação, como esperado.
- Stablecoins por omissão: **só USDC/USDT** ativo (decisão conservadora; USDE e PYUSD elegíveis, ativáveis em `SYMBOLS` depois de confirmar no Render).

## 7. PostgreSQL

- **Sem alterações de esquema.** Só leituras novas (`tradesSince` para o backtest) e chaves novas na tabela `settings`: `runtime` (modo, filtros, risco), `live_demo` (capital virtual e estatísticas) e `heartbeat` (deteção de paragens). Totalmente compatível com a 2.0.x.
- Registos novos em `trades` continuam com `status: dry_run` (compatível com `daily_stats` e com os relatórios), com campos extra `mode: LIVE_DEMO`, `simFill`, `steps`; reequilíbrios simulados ficam como `type: rebalance` com lucro 0 (o custo já está descontado na operação).
- Sem `DATABASE_URL` o servidor usa ficheiros locais/Gist, como antes (testado).

## 8. Autobot

- Arranca **ligado** e em **LIVE-DEMO** por omissão (`AUTOBOT_DEFAULT_ENABLED=true`, `JET7_MODE=LIVE_DEMO`); na BD atual já está ligado, a configuração guardada mantém-se (125 USDT, 45 s).
- Antes de cada operação: emergência → pausa → limite de perda diária (10 USDT) → disjuntor → exposição (500 por corretora) → simultâneas (1) → idempotência → recálculo com livros frescos → filtros → execução (LIVE-DEMO / PAPEL / DEMO).
- Pausa automática em depeg (> 0,5%) e ao atingir o limite de perda; retoma manual pelo botão “Retomar”.
- LIVE real **impossível** com a configuração atual (`DRY_RUN=true`, `LIVE_ARMED` ausente); o botão LIVE aparece cinzento com cadeado. Ativar o LIVE no futuro exige mudar as duas variáveis no Render **e** escolher LIVE no painel — só com autorização explícita do dono.

## 9. Deploy Render

**Estado: ainda não publicado.** O deploy será feito depois.

- Repositório GitHub é **plano** (sem `public/`, ficheiros e ícones na raiz; `render.yaml` com `rootDir: .`). O servidor serve a página nos dois formatos.
- Pasta plana pronta: `/workspace/work/jet7-v2.1-plano/` (zip `/workspace/work/JET7-2.1.0-plano.zip`). Enviar para a raiz do repositório: `server.js, storage-pg.js, jet7-core.js, jet7-risk.js, jet7-guard.js, index.html, package.json, package-lock.json, render.yaml, README.md, .env.example` (+ ficheiros de teste, opcionais). Ícones, `sw.js` e `manifest` não mudaram.
- Não é preciso mudar variáveis no Render: os valores por omissão do código já dão LIVE-DEMO, Autobot ligado e os limites descritos. O `render.yaml` também os lista.
- O auto-deploy já falhou antes: se não arrancar, usar **Manual Deploy**. Depois: `GET /api/health` deve mostrar `version 2.1.0`, `mode.current LIVE_DEMO`, `realOrders false`; depois correr `GET /api/stablecoins?scan=1`.

## 10. Riscos

1. **Render Free adormece e reinicia** (8 h parado em 11/12): agora fica registado como alerta, mas não é evitado. Keep-alive externo ou plano pago continuam recomendados.
2. Memória 512 MB: módulos novos são pequenos (RSS local ~85 MB no arranque); `/api/stablecoins?scan=1` lê vários livros, uma corretora de cada vez — evitar em horas de pico.
3. LIVE-DEMO é mais realista mas **não é dinheiro real**: não reproduz filas de ordens, latência de envio, falhas de API nem a demora dos reequilíbrios. Um lucro em LIVE-DEMO não garante lucro real.
4. O custo de reequilíbrio amortizado (≈ 0,0625 USDT por operação com `SIM_INV_OPS=16`) e o slippage (0,01%) são estimativas configuráveis.
5. `MAX_QUOTE_AGE_MS=5000` pode descartar cotações de corretoras lentas (Gate/MEXC); acompanhar `staleDiscards`.
6. USDT/BRL depende de o regresso do BRL por PIX ser gratuito (escolha do dono) e de contas nas corretoras brasileiras; o lucro líquido observado (~0,10%) está colado ao mínimo.
7. Regulação/fiscalidade e marketing: nenhuma garantia de lucro deve ser prometida aos clientes.
8. ACCESS_TOKEN é a única proteção do dono: guardá-lo bem; o bloqueio por IP após tentativas falhadas ajuda, mas não substitui um token forte.
