/* JET7 2.7.0 — moeda de referência AOA/USD/EUR, indicadores BNA, pares confirmados por corretora, custos fiat, triangulares e avaliação Angola.
   Ficheiro à parte (o index.html só ganhou um gancho: #j27Dash). Só para o DONO (token preenchido). Só GET: nunca envia ordens.
   Nada é inventado: sem resposta do servidor (ou BNA indisponível) os blocos ficam marcados INDISPONÍVEL e sem valores.
   AOA é SÓ INDICADOR: nenhuma CEX tem par AOA. Valores simulados nunca aparecem como realizados; bruto nunca como líquido. */
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); };
  var N = function (v) { var n = Number(v); return v == null || v === "" || !isFinite(n) ? null : n; };
  var fmt = function (v, d) { var n = N(v); return n == null ? "—" : n.toLocaleString("pt-PT", { minimumFractionDigits: d, maximumFractionDigits: d }); };
  var cls = function (v) { var n = N(v); return n == null || n === 0 ? "" : n > 0 ? " j24-pos" : " j24-neg"; };
  var EXN = { binance: "Binance", bybit: "Bybit", okx: "OKX", kucoin: "KuCoin", bitget: "Bitget", mexc: "MEXC", gate: "Gate" };
  var exn = function (id) { return EXN[id] || esc(id || "—"); };
  var CCY_DEC = { AOA: 0, USD: 2, EUR: 2, USDT: 2 };
  var KEY = "jet7.ccy27";
  var st = { ccy: "USDT", fx: null, pairs: null, fiat: null, tri: null, ang: null, t: { fx: 0, pairs: 0, fiat: 0, tri: 0, ang: 0 }, busy: {}, vis: false, err: {} };
  try { var sv = localStorage.getItem(KEY); if (sv && /^(USDT|USD|EUR|AOA)$/.test(sv)) st.ccy = sv; } catch (e) {}

  function auth() {
    var t = $("srvTok"), u = $("srvUrl");
    var tok = t && t.value ? t.value.trim() : "";
    var base = (u && u.value ? u.value.trim() : "") || window.JET7_DEF_SRV || location.origin;
    return { tok: tok, base: base.replace(/\/+$/, "") };
  }
  function owner() { return !!auth().tok; }
  function get(path) {
    var a = auth();
    if (!a.tok) return Promise.reject(new Error("sem token do dono"));
    return fetch(a.base + path, { headers: { Authorization: "Bearer " + a.tok } }).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    });
  }
  function tag(l, kind) { var c = kind || (l === "REAL" ? "j24-tag--real" : l === "SIMULADO" ? "j24-tag--sim" : l === "INDICADOR" || l === "ESTIMATIVA" ? "j27-tag--ind" : "j24-tag--na"); return '<span class="j24-tag ' + c + '">' + esc(l) + "</span>"; }
  function card(k, v, s, extra) { return '<div class="j26-card' + (extra || "") + '"><p class="j26-k">' + k + '</p><p class="j26-v">' + v + "</p>" + (s ? '<p class="j26-s">' + s + "</p>" : "") + "</div>"; }
  function na(why) { return tag("INDISPONÍVEL") + (why ? ' <span class="j24-why">' + esc(why) + "</span>" : ""); }

  /* ---------- 1) moeda de referência + indicadores BNA ---------- */
  function renderFx() {
    var j = st.fx, box = $("j27Fx"); if (!box) return;
    var sel = '<div class="j27-ccy" role="group" aria-label="Moeda de referência">' + ["USDT", "USD", "EUR", "AOA"].map(function (c) {
      return '<button type="button" class="chip" data-j27ccy="' + c + '" aria-pressed="' + (st.ccy === c) + '">' + c + "</button>";
    }).join("") + "</div>";
    var warn = '<p class="j27-warn" role="note">⚠ Nenhuma corretora (CEX) tem par em AOA: valores em kwanza são <b>só um indicador</b> calculado com a taxa oficial de referência do BNA (não é cotação negociável; P2P fora do JET7).</p>';
    if (!j) { box.innerHTML = sel + warn + '<p class="j25-muted">' + (st.err.fx ? na(st.err.fx) : "A ler…") + "</p>"; return; }
    var fx = j.fx || {}, r = j.rates || {}, res = j.result || {}, cost = j.conversionCost || {}, d = CCY_DEC[j.ccy] == null ? 2 : CCY_DEC[j.ccy];
    var fxOk = fx.status === "ok" || fx.status === "desatualizado";
    var rate = r[j.ccy] || {};
    var rateTag = j.ccy === "AOA" ? tag("INDICADOR") : rate.assumed ? tag("ESTIMATIVA") : rate.reference ? tag("INDICADOR") : "";
    var cards = "";
    cards += card("BNA USD/AOA " + (fxOk ? tag(fx.status === "ok" ? "OFICIAL" : "DESATUALIZADO", fx.status === "ok" ? "j24-tag--ok" : "j27-tag--ind") : ""), fxOk ? fmt(fx.usdAoa, 2) + " Kz" : na(j.bna && j.bna.error), fxOk ? "data BNA " + esc(fx.date || "—") + " · " + esc(fx.source || "") : "sem taxa oficial → sem valores em AOA");
    cards += card("BNA EUR/AOA", fxOk ? fmt(fx.eurAoa, 4) + " Kz" : "—", fxOk ? "EUR/USD derivado do BNA: " + fmt(fx.eurusd, 4) : "");
    cards += card("1 USDT em " + esc(j.ccy) + " " + rateTag, rate.value == null ? na(rate.source) : fmt(rate.value, j.ccy === "AOA" ? 2 : 4) + " " + esc(j.ccy), esc(rate.source || ""));
    var cpct = cost.pct;
    cards += card("Custo de conversão USDT→" + esc(j.ccy), cpct == null ? (j.ccy === "AOA" ? tag("SEM PAR AOA") : na(cost.status)) : fmt(cpct, 3) + "%", esc(cost.status || "") + (cost.parts && cost.parts.length ? "<br>" + cost.parts.map(function (p) { return esc(p.k) + " " + fmt(p.pct, 3) + "%" + (p.status && p.k === "custo bancário" ? " (" + esc(p.status) + (p.fixed ? " + fixo " + fmt(p.fixed, 2) : "") + ")" : ""); }).join(" · ") : ""));
    var dEu = j.fxDiff && j.fxDiff.eurusd, dUu = j.fxDiff && j.fxDiff.usdtusd;
    cards += card("Diferença cambial CEX vs BNA", dEu ? '<span class="' + cls(dEu.diffPct).trim() + '">' + fmt(dEu.diffPct, 3) + "%</span>" : "—", dEu ? "EUR/USD implícito CEX " + fmt(dEu.cexImplied, 4) + " vs BNA " + fmt(dEu.reference, 4) : (fxOk ? "sem livro USDT/EUR lido" : "BNA indisponível"));
    cards += card("USDT/USD nas CEX", dUu ? fmt(dUu.cex, 4) + ' <small class="' + cls(dUu.diffPct).trim() + '">(' + fmt(dUu.diffPct, 3) + "%)</small>" : tag("ESTIMATIVA") + " 1,0000", dUu ? "vs paridade 1,00" : "sem livro USDT/USD: 1 USDT = 1 USD só como estimativa");
    var lbl = tag("SIMULADO") + (j.ccy === "AOA" ? " " + tag("INDICADOR") : "");
    cards += card("Resultado 24 h em " + esc(j.ccy) + " " + lbl, res.ccy == null ? na(j.ccy === "AOA" ? "BNA indisponível" : "sem taxa") : '<span class="' + cls(res.ccy).trim() + '">' + fmt(res.ccy, d) + " " + esc(j.ccy) + "</span>", esc(j.profitLabel || "lucro simulado, não realizado") + " · em USDT: " + fmt(res.usdt, 4));
    cards += card("Rentabilidade líquida na moeda " + lbl, res.netPctAfterConversion == null ? (j.ccy === "USDT" ? fmt(res.netPct, 3) + "%" : na(cost.status || "custo de conversão desconhecido")) : '<span class="' + cls(res.netPctAfterConversion).trim() + '">' + fmt(res.netPctAfterConversion, 3) + "%</span>", "sobre " + fmt(j.amount && j.amount.ccy, d) + " " + esc(j.ccy) + " de capital de referência · depois do custo de conversão" + (res.afterConversion != null ? " = " + fmt(res.afterConversion, d) + " " + esc(j.ccy) : ""));
    var notes = (j.notes || []).concat((j.warnings || []).slice(1));
    box.innerHTML = sel + warn + '<div class="j26-grid">' + cards + "</div>" + (notes.length ? '<ul class="j27-notes">' + notes.map(function (n) { return "<li>" + esc(n) + "</li>"; }).join("") + "</ul>" : "");
  }

  /* ---------- 2) pares confirmados por corretora ---------- */
  var STC = { "sim": ["j27-ok", "✓"], "inativo": ["j27-in", "inativo"], "não": ["j27-no", "—"], "não verificado": ["j27-nv", "?"] };
  function renderPairs() {
    var j = st.pairs, box = $("j27Pairs"); if (!box) return;
    if (!j) { box.innerHTML = '<p class="j25-muted">' + (st.err.pairs ? na(st.err.pairs) : "A confirmar mercados (loadMarkets, uma corretora de cada vez)…") + "</p>"; return; }
    var ids = Object.keys(j.exchanges || {}), syms = j.symbols || [];
    var head = "<tr><th>Par</th>" + ids.map(function (id) { var e = j.exchanges[id]; return "<th>" + exn(id) + (e.status !== "ok" ? ' <span class="j27-no" title="' + esc(e.error || "") + '">erro</span>' : "") + "</th>"; }).join("") + "</tr>";
    var rows = syms.map(function (s) {
      return "<tr><td><b>" + esc(s) + "</b></td>" + ids.map(function (id) {
        var e = j.exchanges[id]; if (e.status !== "ok") return '<td class="j27-nv">erro</td>';
        var p = (e.pairs || {})[s] || {}, m = STC[p.status] || ["j27-nv", "?"];
        return '<td class="' + m[0] + '" title="' + esc(p.status + (p.inverted ? " (existe " + p.inverted + ", símbolo invertido)" : "") + (p.note ? " — " + p.note : "")) + '">' + m[1] + (p.inverted ? "<small> inv.</small>" : "") + "</td>";
      }).join("") + "</tr>";
    }).join("");
    box.innerHTML = '<div class="j27-scroll"><table class="j27-t"><thead>' + head + "</thead><tbody>" + rows + "</tbody></table></div>" +
      '<p class="j26-s">✓ ativo (spot) · inativo = existe mas suspenso (ignorado) · — não existe (ignorado) · ? não verificado (fora do conjunto carregado ou erro). Lido às ' + esc(j.at ? new Date(j.at).toLocaleTimeString("pt-PT") : "—") + ". " + esc(j.note || "") + "</p>";
  }

  /* ---------- 3) custos fiat ---------- */
  function renderFiat() {
    var j = st.fiat, box = $("j27Fiat"); if (!box) return;
    if (!j) { box.innerHTML = '<p class="j25-muted">' + (st.err.fiat ? na(st.err.fiat) : "A ler…") + "</p>"; return; }
    var rows = Object.keys(j.bank || {}).map(function (c) {
      var b = j.bank[c], ok = b.status === "configurado";
      return "<tr><td><b>" + esc(c) + "</b></td><td class=\"n\">" + fmt(b.pct, 3) + "%</td><td class=\"n\">" + fmt(b.fixed, 2) + "</td><td>" + (ok ? tag("configurado", "j24-tag--ok") : tag("por confirmar", "j27-tag--ind")) + '</td><td class="j26-s">' + esc(b.source) + "</td></tr>";
    }).join("");
    var sup = Object.keys(j.support || {}).map(function (s) { var l = j.support[s] || []; return "<li>" + esc(s) + ": <b>" + (l.length ? l.map(exn).join(", ") : "nenhuma corretora") + "</b>" + (l.length < 2 ? ' <span class="j24-why">sem rota (precisa de 2)</span>' : "") + "</li>"; }).join("");
    box.innerHTML = '<div class="j27-scroll"><table class="j27-t"><thead><tr><th>Moeda</th><th>% por transferência</th><th>Fixo</th><th>Estado</th><th>Origem</th></tr></thead><tbody>' + rows + "</tbody></table></div>" +
      '<p class="j26-s">' + esc(j.explain) + " Fixo amortizado por " + esc(j.inventoryOps) + " operações (SIM_INV_OPS). " + esc(j.usdtUsd) + "</p>" + (sup ? '<ul class="j26-list">' + sup + "</ul>" : "");
  }

  /* ---------- 4) triangulares ---------- */
  function renderTri() {
    var j = st.tri, box = $("j27Tri"); if (!box) return;
    if (!j) { box.innerHTML = '<p class="j25-muted">' + (st.err.tri ? na(st.err.tri) : "A ler…") + "</p>"; return; }
    var head = '<p class="j26-s">' + tag("SIMULADO") + " " + tag("NUNCA EXECUTÁVEL", "j24-tag--no") + " modo <b>" + esc(j.mode) + "</b> — " + esc(j.explain) + " Capital " + fmt(j.config && j.config.amount, 2) + " USDT · mínimo " + fmt(j.config && j.config.minNetPct, 2) + "% · reserva de slippage " + fmt(j.config && j.config.bufferPct, 3) + "%/perna · " + (j.at ? "lido às " + new Date(j.at).toLocaleTimeString("pt-PT") : "ainda sem leitura") + (j.simulated ? " · " + j.simulated + " simulação(ões) registada(s)" : "") + "</p>";
    var pe = j.perExchange || {}, exs = Object.keys(pe).map(function (id) {
      var e = pe[id];
      return "<li>" + exn(id) + ": " + (e.status === "ok" ? e.cycles + " ciclo(s) · " + (e.markets || []).length + " mercados" + (e.isolated && e.isolated.length ? ' <span class="j24-why">sem ciclo: ' + e.isolated.map(function (x) { return esc(x.asset) + " (só " + esc(x.onlyWith) + ")"; }).join(", ") + "</span>" : "") + (e.note ? ' <span class="j24-why">' + esc(e.note) + "</span>" : "") : '<span class="j24-neg">' + esc(e.error || "erro") + "</span>") + "</li>";
    }).join("");
    var rows = (j.monitored || []).map(function (c) {
      return "<tr><td><b>" + esc(c.route) + "</b><small>" + exn(c.exchange) + " · " + esc((c.symbols || []).join(" → ")) + "</small></td>" +
        '<td class="n' + cls(c.grossPct) + '">' + fmt(c.grossPct, 3) + "%</td>" +
        '<td class="n' + cls(c.netPct) + '">' + fmt(c.netPct, 3) + "%</td>" +
        '<td class="n' + cls(c.net) + '">' + fmt(c.net, 4) + "</td>" +
        "<td>" + (c.meetsMin ? tag("≥ mínimo", "j24-tag--ok") : '<span class="j24-why">' + esc(c.reason || "abaixo do mínimo") + "</span>") + "</td></tr>";
    }).join("");
    box.innerHTML = head + (exs ? '<ul class="j26-list">' + exs + "</ul>" : "") +
      '<div class="j27-scroll"><table class="j27-t"><thead><tr><th>Ciclo</th><th>Bruto</th><th>Líquido</th><th>Líquido (USDT)</th><th>Estado</th></tr></thead><tbody>' +
      (rows || '<tr><td colspan="5" class="j24-empty">Sem ciclos calculados.</td></tr>') + "</tbody></table></div>" +
      '<p class="j26-s">Bruto = só preços do topo, sem custos. Líquido = depois da taxa taker de cada perna, da profundidade real (VWAP) e da reserva de slippage. A tabela de oportunidades mostra os triangulares como «bloqueada».</p>';
  }

  /* ---------- 5) avaliação Angola ---------- */
  function renderAng() {
    var j = st.ang, box = $("j27Ang"); if (!box) return;
    if (!j) { box.innerHTML = '<p class="j25-muted">' + (st.err.ang ? na(st.err.ang) : "A ler…") + "</p>"; return; }
    var rows = (j.exchanges || []).map(function (e) {
      var c = e.status === "ok" ? "j27-ok" : e.status === "proibe" ? "j27-no" : "j27-in";
      return "<tr><td><b>" + esc(e.name) + "</b></td><td class=\"" + c + "\">" + esc(e.angola) + "</td><td>" + (e.live ? esc(e.live) : "—") + '</td><td class="j26-s">' + esc(e.detail) + (e.source ? ' <a href="' + esc(e.source) + '" target="_blank" rel="noopener noreferrer">fonte</a>' : "") + "</td></tr>";
    }).join("");
    box.innerHTML = '<p class="j27-warn" role="note">' + esc(j.disclaimer) + "</p>" + '<div class="j27-scroll"><table class="j27-t"><thead><tr><th>Corretora</th><th>Residentes em Angola</th><th>Ligação agora</th><th>Detalhe (lido a ' + esc(j.checkedAt) + ')</th></tr></thead><tbody>' + rows + "</tbody></table></div>" +
      '<p class="j26-s">Informação, não aconselhamento jurídico.</p>';
  }

  /* ---------- estrutura e leituras ---------- */
  function shell() {
    var box = $("j27Dash"); if (!box || box.getAttribute("data-built")) return;
    box.setAttribute("data-built", "1");
    box.innerHTML =
      '<div class="shead"><h2 class="num"><i>◆</i> moeda de referência · Angola</h2>' + tag("SÓ LEITURA", "j24-tag--na") + '<button class="chip" type="button" data-j27="refresh">Atualizar</button></div>' +
      '<div id="j27Fx" class="j27-blk"></div>' +
      '<details class="j27-det" open><summary>Pares confirmados por corretora</summary><div id="j27Pairs" class="j27-blk"></div></details>' +
      '<details class="j27-det"><summary>Custos fiat (USDT/BRL · USDT/EUR · USDT/USD)</summary><div id="j27Fiat" class="j27-blk"></div></details>' +
      '<details class="j27-det" open><summary>Triangulares (3 pernas na mesma corretora)</summary><div id="j27Tri" class="j27-blk"></div></details>' +
      '<details class="j27-det"><summary>Corretoras para residentes em Angola</summary><div id="j27Ang" class="j27-blk"></div></details>';
    box.addEventListener("click", function (ev) {
      var b = ev.target.closest ? ev.target.closest("[data-j27ccy],[data-j27]") : null; if (!b) return;
      if (b.getAttribute("data-j27ccy")) { st.ccy = b.getAttribute("data-j27ccy"); try { localStorage.setItem(KEY, st.ccy); } catch (e) {} st.t.fx = 0; pull("fx", true); renderFx(); }
      else { for (var k in st.t) st.t[k] = 0; pullAll(true); }
    });
  }
  var PATHS = { fx: function () { return "/api/fx27?ccy=" + encodeURIComponent(st.ccy); }, pairs: function () { return "/api/markets/check"; }, fiat: function () { return "/api/fiat27"; }, tri: function () { return "/api/tri27?limit=20"; }, ang: function () { return "/api/angola27"; } };
  var EVERY = { fx: 60000, pairs: 600000, fiat: 120000, tri: 30000, ang: 3600000 };
  var RENDER = { fx: renderFx, pairs: renderPairs, fiat: renderFiat, tri: renderTri, ang: renderAng };
  function pull(k, force) {
    if (st.busy[k] || (!force && Date.now() - st.t[k] < EVERY[k])) return;
    st.busy[k] = true;
    get(PATHS[k]()).then(function (j) { st[k] = j; st.err[k] = null; st.t[k] = Date.now(); }, function (e) { st.err[k] = e.message; st.t[k] = Date.now(); if (k === "fx") st.fx = null; })
      .then(function () { st.busy[k] = false; RENDER[k](); });
  }
  function pullAll(force) { ["fx", "tri", "fiat", "pairs", "ang"].forEach(function (k) { pull(k, force); }); }
  function tick() {
    var box = $("j27Dash"); if (!box) return;
    if (!owner()) { box.hidden = true; return; }
    shell(); box.hidden = false;
    if (document.hidden || !st.vis) return;
    pullAll(false);
  }
  function boot() {
    var box = $("j27Dash"); if (!box) return;
    if ("IntersectionObserver" in window) new IntersectionObserver(function (es) { st.vis = es.some(function (e) { return e.isIntersecting; }); if (st.vis) tick(); }).observe(box.parentNode || box);
    else st.vis = true;
    tick(); setInterval(tick, 5000);
    document.addEventListener("visibilitychange", function () { if (!document.hidden) tick(); });
    var t = $("srvTok"); if (t) t.addEventListener("change", function () { for (var k in st.t) st.t[k] = 0; tick(); });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot); else boot();
  window.JET7_UI27 = { version: "2.7.0", owner: owner, ccy: function () { return st.ccy; }, refresh: function () { pullAll(true); } };
})();
