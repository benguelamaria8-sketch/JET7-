# JET7 2.2.0 — Relatório final (Fase 2, Parte D: fecho)

Data: 16/12/2026 · Base: `jet7-v2.1-plano` (= repositório GitHub) · Pasta de trabalho: `jet7-v2.2/` · Pacote plano: `jet7-v2.2-plano/` · Node v22.23.5

**Regras cumpridas nesta parte:** nada foi enviado ao servidor live, ao Render, ao GitHub nem à BD de produção (zero pedidos de qualquer tipo ao live nesta parte). `DRY_RUN=true` por omissão. Nenhuma ordem real, levantamento, transferência ou DEX. O lucro do scanner e das simulações vem sempre etiquetado como `ESTIMADO` ou `SIMULADO`, nunca como realizado. Nenhum segredo foi gravado em ficheiros, logs ou memória. `jet7-v2.1*` não foi tocado.

---

## 1. Funcionalidades por módulo

| Módulo | O que faz |
|---|---|
| `server.js` (2.2.0) | Integra os módulos abaixo. Rotas novas: `GET /api/executive`, `/api/scanner`, `/api/scanner/history`, `/api/queue`, `/api/audit` (`?format=csv`), `/api/risk/status`, `POST /api/risk/emergency`, `GET/POST /api/sim`, `GET /api/capital`, `/api/stables`, `/api/perf`, `/api/intel`. Todas as rotas `/api/*` continuam a exigir o token. LIVE-DEMO dimensiona as operações ao saldo virtual (ver §3.1). |
| `jet7-scanner.js` | Oportunidades CEX–CEX e triangulares sobre instantâneos de livros. O lucro vem de `core.computeRoute` (VWAP − taxas − slippage − reequilíbrio). Cada perna é validada (idade, profundidade, slippage). Líquido ≤ 0 é rejeitado. Risco 0–100 e confiança. Etiqueta `ESTIMADO`. |
| `jet7-queue.js` | Fila de execução idempotente: a mesma chave só executa uma vez (memória, ficheiro ou PostgreSQL). No arranque, as operações `executing` são marcadas e reconciliadas, nunca re-executadas. Há compensação de pernas parciais e trilho de auditoria. |
| `jet7-shield.js` | Escudo de risco: perda diária, perdas seguidas (`SHIELD_MAX_CONSEC_LOSSES`), exposição por corretora, disjuntor, slippage, cotação antiga, perna órfã, botão de emergência. Qualquer tipo de rota fora da lista (incluindo `dex`) é bloqueado. |
| `jet7-sim.js` | Simulador de mercado/limite, CEX e cadeia triangular, com latência e deriva. Etiqueta `SIMULADO`. |
| `jet7-capital.js` | Resumo do capital real e do virtual, sempre separados. Distribuição, capital parado e plano de reequilíbrio só como **recomendação** (`executed:false`). Não tem chamadas de levantamento nem de transferência. |
| `jet7-stable.js` | Análise de stablecoins (desvio do peg, spread, profundidade, depósitos/levantamentos, risco). |
| `jet7-perf.js` / `jet7-intel.js` | Desempenho simulado e inteligência de rotas (pontuação por histórico, “insuficiente” quando há poucos dados). |
| `jet7-audit.js` | Trilho de auditoria com segredos ocultados (`guard.redact`) e exportação CSV. |
| `jet7-ws.js` | Livros por WebSocket, **desligado por omissão** (`WS_ENABLED=false` → REST como na 2.1). Tem backoff, reconexão, recurso a REST quando o livro fica parado, limite de símbolos e corte automático por RSS (`WS_MAX_RSS_MB`). |
| `jet7-local-store.js` | Armazenamento em ficheiro quando não há `DATABASE_URL`: fila, oportunidades, instantâneos, stablecoins e auditoria, com limites e retenção. |
| `jet7-pg-migrations.js` | Migrações PostgreSQL só aditivas e idempotentes (podem correr 2× ou em paralelo) e limpeza periódica. |
| `storage-pg.js` | Correção do `close()` (ver §3.2). Expõe `pool` para as migrações. |
| `jet7-risk.js` | Correção LIVE-DEMO (ver §3.1). |
| `index.html` / `sw.js` | Executive Dashboard no topo da página, com o painel antigo intacto. A cache do service worker passa a `jet7-static-2.2.0`. |
| `jet7-test-mock.js` | Só para testes. Simula Binance e Bybit, que no sandbox respondem 451/403. `createOrder`/`withdraw`/`transfer` simulados rebentam e são contados. Não é carregado em produção (só com `--require`). |

---

## 2. Testes — resultados reais

Ambiente: PostgreSQL 19 local (embedded-postgres) em `127.0.0.1:54329`; jsdom instalado à parte (`JSDOM_PATH`); OKX, KuCoin e Gate reais pela rede (só dados públicos); Binance e Bybit simuladas.

### 2.1 Por ficheiro (corrida 3, ficheiro a ficheiro, **a partir da pasta plana** `jet7-v2.2-plano/`)

| Ficheiro | Testes | Passam | Falham | Ignorados |
|---|---|---|---|---|
| `jet7.test.js` | 17 | 17 | 0 | 0 |
| `jet7-livedemo.test.js` (novo, Parte D) | 3 | 3 | 0 | 0 |
| `jet7-scanner.test.js` | 7 | 7 | 0 | 0 |
| `jet7-queue.test.js` | 7 | 7 | 0 | 0 |
| `jet7-shield.test.js` | 8 | 8 | 0 | 0 |
| `jet7-sim.test.js` | 4 | 4 | 0 | 0 |
| `jet7-capital.test.js` | 4 | 4 | 0 | 0 |
| `jet7-stable.test.js` | 4 | 4 | 0 | 0 |
| `jet7-perf.test.js` | 5 | 5 | 0 | 0 |
| `jet7-intel.test.js` | 5 | 5 | 0 | 0 |
| `jet7-audit.test.js` | 4 | 4 | 0 | 0 |
| `jet7-ws.test.js` | 11 | 11 | 0 | 0 |
| `jet7-local-store.test.js` | 3 | 3 | 0 | 0 |
| `storage-pg.test.js` | 2 | 2 | 0 | 0 |
| `jet7-pg.test.js` (PostgreSQL real) | 4 | 4 | 0 | 0 |
| `jet7-smoke.test.js` | 5 | 5 | 0 | 0 |
| `jet7-ui.test.js` (jsdom) | 2 | 2 | 0 | 0 |
| `jet7-ui22.test.js` (jsdom) | 2 | 2 | 0 | 0 |
| `jet7-e2e.test.js` (2 cenários + 18 subtestes) | 20 | 20 | 0 | 0 |
| **Total `npm test`** | **117** | **117** | **0** | **0** |
| `jet7-live.test.js` (`npm run test:live`, rede) | 3 | 3 | 0 | 0 |

### 2.2 Corridas completas repetidas (deteção de intermitentes)

| Corrida | Comando | Resultado | Duração |
|---|---|---|---|
| 1 | `npm test` em `jet7-v2.2/` | 117/117, 0 ignorados, exit 0 | 2 min 28 s |
| 1 | `npm run test:live` | 3/3, exit 0 | 15 s |
| 2 | `npm test` em `jet7-v2.2/` | 117/117, 0 ignorados, exit 0 | 2 min 27 s |
| 2 | `npm run test:live` | 3/3, exit 0 | – |
| 3 | ficheiro a ficheiro em `jet7-v2.2-plano/` | 117/117 + 3/3 | – |

**Intermitentes:** nenhum nas 3 corridas. A nota da Parte A (uma falha isolada do smoke, provavelmente de rede) não se repetiu.

### 2.3 E2E pedido (`node --test --test-name-pattern=E2E jet7-e2e.test.js`)
10/10 testes (1 cenário + 9 subtestes), 0 ignorados, 67 s. A BD temporária é criada e apagada no PostgreSQL local. `EXCHANGES=binance,bybit,okx,kucoin,gate`. Nada falhou, por isso não houve nada a corrigir. Resumo emitido pelo teste:
- Autobot LIVE-DEMO pela fila: `dry_run`, “nenhuma ordem real”.
- Scanner: 22 oportunidades (6 CEX, 16 triangulares, 11 executáveis).
- Duplicado: 1.ª `dry_run`, 2.ª `409`; em paralelo `[200, 409, 409]`.
- Cotação antiga bloqueada nas 3 tentativas.
- Queda do WS → REST com 3 reconexões.
- Reinício a meio: trilho `enqueue → claim → reconcile_flag → reconcile`, estado `failed`, “reconciliada sem reexecutar”.
- `createOrder`, `withdraw` e `transfer` chamados **0** vezes. Nenhum segredo nos logs.

### 2.4 `node --check`
`npm run check` (19 módulos + 20 ficheiros de teste) → exit 0. `node --check` em cada `*.js` da pasta e em `public/sw.js` → sem erros.

---

## 3. Erros encontrados e corrigidos

### 3.1 LIVE-DEMO: ~metade das tentativas canceladas com “saldo virtual insuficiente” (Parte D)
- **Causa:** o reequilíbrio virtual cobra a taxa simulada (0,01). A corretora fica com 124,99 em vez de 125 (`DEMO_CAPITAL_USDT=125`). O tamanho da operação (125) não era reajustado depois do reequilíbrio, e a verificação final cancelava.
- **Reprodução antes da correção:** a mesma rota repetida dava `executed, aborted, executed, aborted…` (5 em 10). O teste novo de ciclo deu **12/30 tentativas canceladas** e falhou. Os 3 testes de `jet7-livedemo.test.js` falharam todos contra o código antigo.
- **Correção mínima** (`jet7-risk.js`, `liveDemoExecute`): depois do reequilíbrio, a quantidade passa a ser `min(pedida, saldo virtual disponível por perna)`, já com margem para a taxa de compra e a folga de 0,2%. Só cancela se ficar abaixo do mínimo útil: `minQty` da corretora ou `minNotional` na moeda de cotação, 1 por omissão. O passo `AJUSTAR TAMANHO` fica registado. O reequilíbrio **continua a cobrar a taxa**: `rebalanceCost` sai do `netProfit` e é contado em `demoStats.rebalanceCost`. O `server.js` passa `minQty` = maior `limits.amount.min` das 2 corretoras.
- **Depois:** 3/3 testes passam. O ciclo dá 0/30 cancelamentos e 30/30 executadas. A rota repetida dá 10/10 executadas, cada uma com o custo de reequilíbrio registado. Os testes LIVE-DEMO antigos (`jet7.test.js`, `jet7-live.test.js`) continuam a passar.

### 3.2 `storage-pg.js`: `close()` antes de `loadAll()` deixava o processo pendurado (encontrado na Parte B, corrigido na Parte C, verificado aqui)
`flush()` via `st.ready=false` e reagendava um temporizador de 2,5 s para sempre. Agora há uma flag `closing`: ao fechar não se agenda nada, e o flush final só corre se a BD já tiver sido carregada. `storage-pg.test.js` cobre os 2 casos (processo sai sozinho, e `close()` normal continua a gravar) e passa 2/2.

### 3.3 Antes desta parte (registados nos relatórios A/B)
- `stop()` do gestor WS podia sair a meio. Corrigido.
- Par inexistente (BadSymbol) ficava em ciclo de reconexão. Agora é marcado `unsupported`.
- `evalTriangle` aceitava líquido 0. Agora rejeita ≤ 0.

### 3.4 Ambiente de teste
O PostgreSQL local não estava a correr (`/tmp` limpo). Reinstalei `embedded-postgres`, `pg`, `jsdom` e `pg-mem` em `/tmp/jet7tools` (fora do projeto) e arranquei um PostgreSQL novo com dados em `/tmp/pgdata`.

---

## 4. Memória (RSS) com as 5 corretoras

Servidor completo com as flags do `npm start` (`MALLOC_ARENA_MAX=2 --max-old-space-size=300 --max-semi-space-size=4 --expose-gc`). OKX, KuCoin e Gate reais; Binance e Bybit simuladas. PostgreSQL local. Um pedido a `/api/opportunities` a cada 2 s. RSS lido em `/proc/<pid>/status`.

| Cenário | Duração | RSS pico | RSS mediana | RSS final |
|---|---|---|---|---|
| WS desligado (omissão), 5 corretoras | 150 s | **115,1 MB** | 92,4 MB | 92,7 MB |
| WS ligado só na OKX (`WS_MAX_SYMBOLS=12`), 5 corretoras | 120 s | **118,3 MB** | 95,9 MB | 97,9 MB |
| E2E (5 corretoras, fila, WS mock, reinícios) — `/api/memory` | ~67 s | 91 MB | – | 91 MB |
| Arranque da pasta plana (okx, kucoin, gate; sem BD) | ~30 s | – | – | 98–100 MB |

Margem grande para os 512 MB do Render Free. Os limites internos ficam iguais (`softMb 330`, `hardMb 400`, `exitMb 470`, `WS_MAX_RSS_MB 420`). **Ressalva:** a Binance e a Bybit reais não foram medidas (bloqueio regional no sandbox). Com ligações reais podem custar mais alguns MB.

---

## 5. Pendências honestas

1. **Reconciliação real por `clientOrderId`:** está implementada e testada só contra corretoras simuladas e registos simulados. Nunca foi exercitada com ordens reais.
2. **Gate sem `clientOrderId`:** a reconciliação na Gate não consegue encontrar a ordem pelo id do cliente e fica dependente do `orderId` devolvido ou de verificação manual.
3. **Binance e Bybit só em mock:** respondem 451/403 no sandbox. O WS, o REST e o RSS reais destas duas não foram testados.
4. **Modo REAL não testado:** `DRY_RUN=false` + `LIVE_ARMED=true` nunca foi corrido. Só está provado que o LIVE continua **bloqueado** sem `LIVE_ARMED`.
5. O mínimo útil do LIVE-DEMO usa `limits.amount.min` do ccxt quando existe. O mínimo de custo (`limits.cost.min`) não é aplicado, e a omissão é 1 unidade da moeda de cotação.
6. O E2E usa PostgreSQL 19 (embedded). A Supabase usa PG 15/17. As funcionalidades usadas existem desde PG 12, mas a migração não foi corrida numa Supabase real.
7. `/api/health` exige o token, como na 2.1. `realOrders` está em `mode.realOrders`, não no nível de topo.
8. `tools-ws-rss.js` (ferramenta de medição) e os relatórios intermédios `RELATORIO-2.2-A.md`/`-B.md` ficaram só em `jet7-v2.2/` e não vão para o repositório.

---

## 6. Ficheiros face à `v2.1-plano` (caminhos relativos à raiz do repositório, layout plano)

Nada foi removido: os 24 ficheiros da 2.1-plano existem todos na 2.2-plano (verificado com `comm`).

**Alterados (11):**
```
.env.example
README.md
index.html
jet7-risk.js
jet7-smoke.test.js
package-lock.json
package.json
render.yaml
server.js
storage-pg.js
sw.js
```

**Novos (30):**
```
RELATORIO-2.2.md
jet7-audit.js
jet7-audit.test.js
jet7-capital.js
jet7-capital.test.js
jet7-e2e.test.js
jet7-intel.js
jet7-intel.test.js
jet7-livedemo.test.js
jet7-local-store.js
jet7-local-store.test.js
jet7-perf.js
jet7-perf.test.js
jet7-pg-migrations.js
jet7-pg.test.js
jet7-queue.js
jet7-queue.test.js
jet7-scanner.js
jet7-scanner.test.js
jet7-shield.js
jet7-shield.test.js
jet7-sim.js
jet7-sim.test.js
jet7-stable.js
jet7-stable.test.js
jet7-test-mock.js
jet7-ui22.test.js
jet7-ws.js
jet7-ws.test.js
storage-pg.test.js
```

**Iguais (13, não é preciso voltar a carregar):** `.gitignore`, `RELATORIO.md`, `apple-touch-icon.png`, `gerar-chaves.js`, `icon-192.png`, `icon-512.png`, `jet7-core.js`, `jet7-guard.js`, `jet7-live.test.js`, `jet7-ui.test.js`, `jet7.test.js`, `manifest.webmanifest`, `maskable-512.png`.

(Total na pasta plana: 54 ficheiros = 24 da 2.1 (11 alterados + 13 iguais) + 30 novos.)

---

## 7. Variáveis novas (todas opcionais; omissões do código)

| Variável | Omissão | Nota |
|---|---|---|
| `WS_ENABLED` | `false` | `false` = REST como na 2.1 |
| `WS_EXCHANGES` | `binance,okx,bybit` | |
| `WS_MAX_SYMBOLS` | `12` | total de pares (corretora, par) |
| `WS_DEPTH` | `20` | |
| `WS_STALE_MS` | `15000` | livro mais velho → REST |
| `WS_RESTART_MS` | `45000` | |
| `WS_MAX_RSS_MB` | `420` | acima disto o WS desliga-se |
| `SCANNER_ENABLED` | `true` | |
| `SCANNER_EXCHANGES` | `binance,okx,bybit` | só as que estão em `EXCHANGES` |
| `SCANNER_INTERVAL_SEC` | `60` | entre 15 e 3600 |
| `SCANNER_FIRST_SEC` | `20` | |
| `SCANNER_TOP` | `10` | entre 1 e 50 |
| `SCANNER_SNAPSHOT_EVERY` | `5` | |
| `SCANNER_SNAPSHOTS_MAX` | `120` | entre 10 e 1000 |
| `SCANNER_TRI_ASSETS` | `STABLECOINS` sem USDT/USDC | |
| `STABLE_FIRST_SEC` | `90` | |
| `STABLE_SNAPSHOT_MIN` | `15` | |
| `SHIELD_MAX_CONSEC_LOSSES` | `3` | |
| `RECONCILE_EVERY_MIN` | `5` | mínimo 1 |
| `CLEANUP_EVERY_MIN` | `60` | mínimo 5 |
| `AUDIT_KEEP_DAYS` | `30` | |
| `OPP_KEEP_DAYS` | `7` | |
| `STABLE_KEEP_DAYS` | `30` | |
| `QUEUE_KEEP_DAYS` | `30` | só apaga operações terminadas |
| `AUDIT_MEM_MAX` | `2000` | |
| `LOCAL_MAX_OPP` / `LOCAL_MAX_STABLE` / `LOCAL_MAX_AUDIT` | `3000` / `3000` / `5000` | sem `DATABASE_URL` |
| `LOG_LEVEL` | `info` | |

`render.yaml`: só mudaram o título e um bloco de comentários. Plano (`free`), região (`frankfurt`), nome (`jet7-server`) e as 41 variáveis existentes ficaram iguais (verificado com parser YAML). Nenhuma variável nova é obrigatória.

---

## 8. Pacote e arranque a partir da pasta plana
- `npm ci` em `jet7-v2.2-plano/` → 90 pacotes, exit 0.
- Arranque com as flags do `npm start` (okx, kucoin, gate; sem BD; `DATA_DIR` temporário):
  - `GET /` → 200 (página JET7); `/sw.js`, `/manifest.webmanifest`, `/icons/icon-192.png` → 200.
  - `GET /api/health` (com token) → 200, `version 2.2.0`, `dryRun true`, `liveArmed false`, `mode LIVE_DEMO`, `mode.realOrders false`, `simulated true`.
  - Rotas novas → 200. `GET /api/sim?buy=okx&sell=kucoin&symbol=USDC/USDT&qty=50` → 200 `SIMULADO` (sem parâmetros dá 400 de propósito).
  - Servidor parado no fim (ping → sem resposta).
- Depois apaguei `node_modules`. A pasta não tem `data/`, `.env`, segredos nem ferramentas de `/tmp`. Verifiquei que nenhum valor do ficheiro local de segredos aparece em qualquer ficheiro.
- Zip: `JET7-2.2.0-plano.zip` (layout plano na raiz, como o da 2.1).

---

## 9. Checklist pós-deploy (só GET)

1. `GET /ping` → 200.
2. `GET /api/health` com `Authorization: Bearer <ACCESS_TOKEN>` → `version: "2.2.0"`, `dryRun: true`, `liveArmed: false`, `mode.current: "LIVE_DEMO"`, `mode.realOrders: false`, `mode.simulated: true`, `storage: "postgres"` (com `DATABASE_URL`).
3. `GET /` → página com o Executive Dashboard no topo; o painel antigo continua por baixo.
4. Rotas novas, todas com token, esperado 200: `/api/executive`, `/api/scanner`, `/api/scanner/history`, `/api/queue`, `/api/audit`, `/api/audit?format=csv`, `/api/risk/status`, `/api/capital`, `/api/stables`, `/api/perf`, `/api/intel`, `/api/sim?buy=okx&sell=kucoin&symbol=USDC/USDT&qty=50`.
5. `GET /api/memory` → `rssMb` bem abaixo de 330 (esperado ~90–120 MB). Repetir após 1 h e 24 h, com o `peakMb` abaixo de 400.
6. `GET /api/autobot` → tentativas LIVE-DEMO **sem** cancelamentos repetidos por “saldo virtual insuficiente”. `liveDemo.stats.rebalanceCost` deve continuar a crescer quando há reequilíbrios (o custo é cobrado).
7. `GET /api/queue` → sem operações presas em `executing`. `GET /api/risk/status` → emergência desligada.
8. Logs do Render: linhas JSON estruturadas, sem tokens nem chaves.
9. Só depois de tudo isto, e se se quiser, testar `WS_ENABLED=true WS_EXCHANGES=okx` e seguir o RSS.
