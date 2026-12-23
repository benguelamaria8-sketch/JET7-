/* JET7 2.4.0 — barra "melhor rota agora" + oportunidades com risco e filtros.
   Ficheiro à parte (não aumenta o index.html). Só lê GET /api/best-route e GET /api/opps24 com o token do dono.
   Nada é inventado: sem resposta do servidor, os blocos ficam escondidos ou marcados INDISPONÍVEL. Nunca envia ordens. */
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); };
  var N = function (v) { var n = Number(v); return v == null || v === "" || !isFinite(n) ? null : n; };
  var fmt = function (v, d) { var n = N(v); return n == null ? "—" : n.toLocaleString("pt-PT", { minimumFractionDigits: d, maximumFractionDigits: d }); };
  var sgn = function (v) { var n = N(v); return n == null ? "" : n > 0 ? "j24-pos" : n < 0 ? "j24-neg" : ""; };
  var EXN = { binance: "Binance", bybit: "Bybit", okx: "OKX", kucoin: "KuCoin", bitget: "Bitget", mexc: "MEXC", gate: "Gate" };
  var exn = function (id) { return EXN[id] || esc(id || "—"); };
  var KIND = { simultanea: "simultânea", fiat: "USDT/fiat", fiat_transfer: "com transferência", triangular: "triangular (nunca executável)" };
  var st = { busyB: false, busyO: false, lastO: 0, facets: null };

  function auth() {
    var t = $("srvTok"), u = $("srvUrl");
    var tok = t && t.value ? t.value.trim() : "";
    var base = (u && u.value ? u.value.trim() : "") || window.JET7_DEF_SRV || location.origin;
    return { tok: tok, base: base.replace(/\/+$/, "") };
  }
  function realOn() { var b = document.querySelector('#mode [data-mode="real"]'); return !!b && b.getAttribute("aria-pressed") === "true"; }
  function get(path) {
    var a = auth();
    if (!a.tok) return Promise.reject(new Error("sem token do dono"));
    return fetch(a.base + path, { headers: { Authorization: "Bearer " + a.tok } }).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    });
  }
  function labelTag(l) { return '<span class="j24-tag ' + (l === "REAL" ? "j24-tag--real" : "j24-tag--sim") + '">' + esc(l || "SIMULADO") + "</span>"; }
  function stateTag(ok, why) { return ok ? '<span class="j24-tag j24-tag--ok">● executável</span>' : '<span class="j24-tag j24-tag--no">bloqueada</span>' + (why ? ' <span class="j24-why">' + esc(why) + "</span>" : ""); }

  /* ---------- barra "melhor rota agora" ---------- */
  function renderBar(j) {
    var bar = $("j24Bar"); if (!bar) return;
    var b = j && j.best;
    if (!b) { bar.innerHTML = '<span class="j24-k">Melhor rota agora</span><span class="j24-why">sem rotas calculadas pelo scanner neste momento</span><span class="j24-sep"></span>' + labelTag(j && j.label); bar.hidden = false; return; }
    bar.innerHTML =
      '<span class="j24-k">Melhor rota agora</span>' +
      '<span class="j24-route">' + esc(b.symbol) + " · " + exn(b.buyExchange) + " → " + exn(b.sellExchange) + "</span>" +
      '<span><span class="j24-k">Bruto</span> <span class="j24-v">' + fmt(b.grossPct, 3) + "%</span></span>" +
      '<span><span class="j24-k">Líquido</span> <span class="j24-v ' + sgn(b.netPct) + '">' + fmt(b.netPct, 3) + "% · " + fmt(b.netProfit, 2) + " USDT</span></span>" +
      '<span><span class="j24-k">Risco</span> <span class="j24-v j24-r--' + esc(b.risk) + '">' + esc(b.risk || "—") + "</span></span>" +
      "<span>" + stateTag(b.executable, b.executable ? "" : b.reason) + "</span>" +
      '<span class="j24-sep"></span>' + labelTag(b.label || j.label);
    bar.hidden = false;
  }
  function pullBar() {
    var bar = $("j24Bar"); if (!bar) return;
    if (!realOn() || !auth().tok || document.hidden) { bar.hidden = true; return; }
    if (st.busyB) return; st.busyB = true;
    get("/api/best-route").then(renderBar, function () { bar.hidden = true; }).then(function () { st.busyB = false; });
  }

  /* ---------- oportunidades com risco e filtros ---------- */
  function opt(v, t, sel) { return '<option value="' + esc(v) + '"' + (sel ? " selected" : "") + ">" + esc(t) + "</option>"; }
  function buildFilters(f) {
    var box = $("j24F"); if (!box || st.facets) return;
    st.facets = f;
    var ex = opt("", "Todas") + f.exchanges.map(function (x) { return opt(x, EXN[x] || x); }).join("");
    var sy = opt("", "Todos") + f.symbols.map(function (x) { return opt(x, x); }).join("");
    var sb = opt("", "Todas") + f.stables.map(function (x) { return opt(x, x); }).join("");
    var cc = opt("", "Todas") + (f.fiats || []).map(function (x) { return opt(x, x + " (fiat)"); }).join("") + (f.ccys || []).filter(function (x) { return (f.fiats || []).indexOf(x) < 0; }).map(function (x) { return opt(x, x + " (stablecoin)"); }).join("");
    box.innerHTML =
      '<label>Corretora<select id="j24Ex">' + ex + "</select></label>" +
      '<label>Par<select id="j24Sym">' + sy + "</select></label>" +
      '<label>Stablecoin<select id="j24St">' + sb + "</select></label>" +
      '<label>Tipo<select id="j24Kind">' + opt("", "Todos") + opt("simultanea", "Simultânea") + opt("fiat", "USDT/fiat") + opt("fiat_transfer", "Com transferência") + opt("triangular", "Triangular") + "</select></label>" +
      '<label>Moeda<select id="j24Ccy">' + cc + "</select></label>" +
      '<label>Líquido mín. %<input type="number" id="j24Min" step="0.01" inputmode="decimal" placeholder="ex.: 0.10" /></label>' +
      '<label>Liquidez mín. (USDT)<input type="number" id="j24Dep" step="50" min="0" inputmode="decimal" placeholder="ex.: 500" /></label>' +
      '<label>Risco até<select id="j24Risk">' + opt("", "Qualquer") + opt("baixo", "Baixo") + opt("médio", "Médio") + opt("alto", "Alto") + "</select></label>" +
      '<label class="j24-ck"><input type="checkbox" id="j24Exec" /> só executáveis</label>';
    box.addEventListener("change", function () { st.lastO = 0; pullOps(true); });
  }
  function query() {
    var q = [], v = function (id) { var e = $(id); return e ? (e.type === "checkbox" ? (e.checked ? "1" : "") : String(e.value || "").trim()) : ""; };
    [["exchange", "j24Ex"], ["symbol", "j24Sym"], ["stable", "j24St"], ["kind", "j24Kind"], ["ccy", "j24Ccy"], ["minNetPct", "j24Min"], ["minDepth", "j24Dep"], ["risk", "j24Risk"], ["onlyExecutable", "j24Exec"]].forEach(function (p) {
      var x = v(p[1]); if (x) q.push(p[0] + "=" + encodeURIComponent(x));
    });
    return q.length ? "?" + q.join("&") : "";
  }
  function renderOps(j) {
    var box = $("j24Ops"); if (!box) return;
    buildFilters(j.facets || { exchanges: [], symbols: [], stables: [] });
    $("j24Lbl").innerHTML = labelTag(j.label);
    $("j24Info").textContent = j.shownCount + " de " + j.total + " rotas · " + j.executableCount + " executáveis · mínimo " + fmt(j.minNetPct, 2) + "% · scanner " + (j.scannedAt ? new Date(j.scannedAt).toLocaleTimeString("pt-PT") : "—") + " · ordenado por líquido ajustado ao risco";
    var rows = (j.routes || []).map(function (o) {
      var r = o.risk || {};
      return '<tr class="' + (r.executable ? "j24-x" : "") + '">' +
        '<td class="j24-rt"><b>' + esc(o.kind === "triangular" && o.route ? o.route : o.symbol) + "</b><small>" + (o.kind === "triangular" ? exn(o.buyExchange) + " (mesma corretora)" : exn(o.buyExchange) + " → " + exn(o.sellExchange)) + " · " + esc(KIND[o.kind] || o.kind) + (o.network ? " · " + esc(o.network) : "") + "</small></td>" +
        '<td class="n">' + fmt(o.feesTotal, 4) + "</td>" +
        '<td class="n ' + sgn(o.netProfit) + '">' + fmt(o.netProfit, 4) + "</td>" +
        '<td class="n ' + sgn(o.netPct) + '">' + fmt(o.netPct, 3) + "%</td>" +
        '<td class="n">' + fmt(o.invest, 2) + "</td>" +
        '<td class="n">' + (o.slippagePct == null ? "—" : fmt(o.slippagePct, 4) + "%") + "</td>" +
        '<td class="n">' + (o.estTimeSec == null ? "—" : "~" + fmt(o.estTimeSec, 0) + " s") + "</td>" +
        '<td><span class="j24-r--' + esc(r.level) + '" title="' + esc((r.factors || []).join(" · ")) + '">' + esc(r.level || "—") + "</span></td>" +
        "<td>" + stateTag(r.executable, r.reason) + "</td></tr>";
    }).join("");
    $("j24Body").innerHTML = rows || '<tr><td colspan="9" class="j24-empty">' + (j.total ? "Nenhuma rota com estes filtros." : "O scanner ainda não tem rotas calculadas.") + "</td></tr>";
    box.hidden = false;
  }
  function pullOps(force) {
    var box = $("j24Ops"); if (!box) return;
    if (!realOn() || !auth().tok) { box.hidden = true; return; }
    if (document.hidden || st.busyO || (!force && Date.now() - st.lastO < 20000)) return;
    st.busyO = true;
    get("/api/opps24" + query()).then(function (j) { st.lastO = Date.now(); renderOps(j); }, function (e) {
      $("j24Info").textContent = "INDISPONÍVEL — " + e.message; $("j24Lbl").innerHTML = '<span class="j24-tag j24-tag--na">INDISPONÍVEL</span>';
    }).then(function () { st.busyO = false; });
  }
  function tick() { pullBar(); pullOps(false); }
  function boot() {
    if (!$("j24Bar") && !$("j24Ops")) return;
    tick();
    setInterval(tick, 15000);
    document.addEventListener("visibilitychange", function () { if (!document.hidden) tick(); });
    var m = $("mode"); if (m) m.addEventListener("click", function () { setTimeout(function () { st.lastO = 0; tick(); }, 300); });
    var r = document.querySelector("[data-j24=refresh]"); if (r) r.addEventListener("click", function () { st.lastO = 0; pullOps(true); pullBar(); });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot); else boot();
  window.JET7_UI24 = { tick: tick, version: "2.7.0" };
})();
