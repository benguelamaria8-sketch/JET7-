/* JET7 2.6.0 — livro de ofertas e mercado spot (só leitura + simulação), histórico/análise com CSV e dashboard completo.
   Ficheiro à parte (o index.html só ganhou ganchos). Só para o DONO (token de acesso preenchido); clientes não veem nada disto.
   Nada é inventado: sem resposta do servidor os blocos ficam marcados INDISPONÍVEL. REAL e SIMULADO nunca são somados.
   Este ficheiro NUNCA envia ordens: o botão de ordem real está sempre desativado. */
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); };
  var N = function (v) { var n = Number(v); return v == null || v === "" || !isFinite(n) ? null : n; };
  var fmt = function (v, d) { var n = N(v); return n == null ? "—" : n.toLocaleString("pt-PT", { minimumFractionDigits: d, maximumFractionDigits: d }); };
  var pfx = function (v, d) { var n = N(v); return n == null ? "—" : (n > 0 ? "+" : "") + fmt(n, d); };
  var cls = function (v) { var n = N(v); return n == null || n === 0 ? "" : n > 0 ? " j24-pos" : " j24-neg"; };
  var hms = function (t) { if (!t) return ""; var d = new Date(t); return isNaN(d) ? "" : d.toLocaleTimeString("pt-PT", { hour: "2-digit", minute: "2-digit", second: "2-digit" }); };
  var dts = function (t) { if (!t) return "—"; var d = new Date(t); return isNaN(d) ? "—" : d.toLocaleString("pt-PT", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }); };
  var EXN = { binance: "Binance", bybit: "Bybit", okx: "OKX", kucoin: "KuCoin", bitget: "Bitget", mexc: "MEXC", gate: "Gate" };
  var exn = function (id) { return EXN[id] || esc(id || "—"); };
  var st = { meta: null, ex: null, sym: null, depth: 20, tf: "15m", bookT: 0, trT: 0, ohT: 0, busyB: false, busyT: false, busyO: false, visBook: false, visDash: false, dashT: 0, busyD: false,
    hist: { page: 1, f: {} }, histT: 0, busyH: false, per: "daily", lastSim: null, lastCandles: null, lastTrades: null };

  function auth() {
    var t = $("srvTok"), u = $("srvUrl");
    var tok = t && t.value ? t.value.trim() : "";
    var base = (u && u.value ? u.value.trim() : "") || window.JET7_DEF_SRV || location.origin;
    return { tok: tok, base: base.replace(/\/+$/, "") };
  }
  function owner() { return !!auth().tok; }
  function call(method, path, body) {
    var a = auth();
    if (!a.tok) return Promise.reject(new Error("sem token do dono"));
    var h = { Authorization: "Bearer " + a.tok }; if (body) h["Content-Type"] = "application/json";
    return fetch(a.base + path, { method: method, headers: h, body: body ? JSON.stringify(body) : undefined }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) { j._status = r.status; if (!r.ok) { var e = new Error(j.error || j.message || ("HTTP " + r.status)); e.body = j; throw e; } return j; });
    });
  }
  function tag(l) { var c = l === "REAL" ? "j24-tag--real" : l === "SIMULADO" || l === "LIVE-DEMO" ? "j24-tag--sim" : "j24-tag--na"; return '<span class="j24-tag ' + c + '">' + esc(l || "INDISPONÍVEL") + "</span>"; }
  function toast(m) { var t = $("toast"); if (t) { t.textContent = m; t.setAttribute("data-open", ""); clearTimeout(toast.t); toast.t = setTimeout(function () { t.removeAttribute("data-open"); }, 3500); } }
  function qs(o) { var p = []; for (var k in o) if (o[k] != null && o[k] !== "") p.push(encodeURIComponent(k) + "=" + encodeURIComponent(o[k])); return p.length ? "?" + p.join("&") : ""; }
  function navShow(id, on) { [].forEach.call(document.querySelectorAll('a[href="#' + id + '"]'), function (a) { a.hidden = !on; }); }

  /* ================= gráficos SVG simples ================= */
  function lineSvg(series, o) {
    o = o || {}; var W = o.w || 640, Hh = o.h || 160, P = 28;
    var pts = []; series.forEach(function (s) { (s.points || []).forEach(function (p) { pts.push(p); }); });
    if (!pts.length) return '<p class="j25-muted">' + esc(o.empty || "Sem dados para o gráfico.") + "</p>";
    var xs = pts.map(function (p) { return p[0]; }), ys = pts.map(function (p) { return p[1]; });
    var x0 = Math.min.apply(null, xs), x1 = Math.max.apply(null, xs), y0 = Math.min.apply(null, ys), y1 = Math.max.apply(null, ys);
    if (x1 === x0) x1 = x0 + 1; if (y1 === y0) { y1 += Math.abs(y1) * 0.001 || 1; y0 -= Math.abs(y0) * 0.001 || 1; }
    var X = function (x) { return P + (x - x0) / (x1 - x0) * (W - P - 6); }, Y = function (y) { return Hh - 18 - (y - y0) / (y1 - y0) * (Hh - 30); };
    var paths = series.map(function (s) {
      var p = (s.points || []).map(function (q, i) { return (i ? "L" : "M") + X(q[0]).toFixed(1) + " " + Y(q[1]).toFixed(1); }).join("");
      return p ? '<path d="' + p + '" fill="none" stroke="' + s.color + '" stroke-width="2"/>' : "";
    }).join("");
    var lab = '<text x="2" y="12" class="j26-ax">' + esc(fmt(y1, o.dec == null ? 2 : o.dec)) + '</text><text x="2" y="' + (Hh - 20) + '" class="j26-ax">' + esc(fmt(y0, o.dec == null ? 2 : o.dec)) + "</text>" +
      '<text x="' + P + '" y="' + (Hh - 4) + '" class="j26-ax">' + esc(dts(x0)) + '</text><text x="' + (W - 6) + '" y="' + (Hh - 4) + '" text-anchor="end" class="j26-ax">' + esc(dts(x1)) + "</text>";
    var zero = y0 < 0 && y1 > 0 ? '<line x1="' + P + '" x2="' + (W - 6) + '" y1="' + Y(0) + '" y2="' + Y(0) + '" class="j26-zero"/>' : "";
    return '<svg class="j26-svg" viewBox="0 0 ' + W + " " + Hh + '" preserveAspectRatio="none" role="img" aria-label="' + esc(o.label || "gráfico") + '">' + zero + paths + lab + "</svg>";
  }
  function candleSvg(c, o) {
    o = o || {}; var W = 640, Hh = 200, P = 6;
    if (!c || !c.length) return '<p class="j25-muted">Sem candles.</p>';
    var lo = Math.min.apply(null, c.map(function (k) { return k[3]; })), hi = Math.max.apply(null, c.map(function (k) { return k[2]; }));
    if (hi === lo) { hi += hi * 0.0005; lo -= lo * 0.0005; }
    var bw = (W - 50) / c.length, Y = function (v) { return 10 + (hi - v) / (hi - lo) * (Hh - 30); };
    var body = c.map(function (k, i) {
      var x = 44 + i * bw + bw / 2, up = k[4] >= k[1], col = up ? "var(--gr,#22e07a)" : "#ff5d5d", y1 = Y(Math.max(k[1], k[4])), y2 = Y(Math.min(k[1], k[4]));
      return '<line x1="' + x.toFixed(1) + '" x2="' + x.toFixed(1) + '" y1="' + Y(k[2]).toFixed(1) + '" y2="' + Y(k[3]).toFixed(1) + '" stroke="' + col + '"/>' +
        '<rect x="' + (x - Math.max(bw * 0.35, 0.5)).toFixed(1) + '" y="' + y1.toFixed(1) + '" width="' + Math.max(bw * 0.7, 1).toFixed(1) + '" height="' + Math.max(y2 - y1, 1).toFixed(1) + '" fill="' + col + '"/>';
    }).join("");
    return '<svg class="j26-svg j26-svg--c" viewBox="0 0 ' + W + " " + Hh + '" preserveAspectRatio="none" role="img" aria-label="Candles ' + esc(o.label || "") + '">' +
      '<text x="' + P + '" y="14" class="j26-ax">' + esc(fmt(hi, 4)) + '</text><text x="' + P + '" y="' + (Hh - 22) + '" class="j26-ax">' + esc(fmt(lo, 4)) + '</text>' + body +
      '<text x="44" y="' + (Hh - 4) + '" class="j26-ax">' + esc(dts(c[0][0])) + '</text><text x="' + (W - 6) + '" y="' + (Hh - 4) + '" text-anchor="end" class="j26-ax">' + esc(dts(c[c.length - 1][0])) + "</text></svg>";
  }
  function barsSvg(items, o) {
    o = o || {}; var W = 640, Hh = 140;
    if (!items.length) return '<p class="j25-muted">' + esc(o.empty || "Sem dados.") + "</p>";
    var mx = Math.max.apply(null, items.map(function (x) { return Math.abs(x.v); })) || 1, bw = (W - 10) / items.length, mid = Hh / 2;
    return '<svg class="j26-svg" viewBox="0 0 ' + W + " " + Hh + '" preserveAspectRatio="none" role="img" aria-label="' + esc(o.label || "barras") + '"><line x1="0" x2="' + W + '" y1="' + mid + '" y2="' + mid + '" class="j26-zero"/>' +
      items.map(function (x, i) { var h = Math.abs(x.v) / mx * (mid - 12), y = x.v >= 0 ? mid - h : mid; return '<rect x="' + (5 + i * bw + bw * 0.15).toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + Math.max(bw * 0.7, 1).toFixed(1) + '" height="' + Math.max(h, 0.5).toFixed(1) + '" fill="' + (x.v >= 0 ? "var(--gr,#22e07a)" : "#ff5d5d") + '"><title>' + esc(x.k + ": " + fmt(x.v, 4)) + "</title></rect>"; }).join("") + "</svg>";
  }

  /* ================= DASHBOARD ================= */
  function card(title, val, label, sub, extra) {
    return '<div class="j26-card"><p class="j26-k">' + esc(title) + " " + tag(label) + '</p><p class="j26-v' + (extra || "") + '">' + val + "</p>" + (sub ? '<p class="j26-s">' + sub + "</p>" : "") + "</div>";
  }
  function renderDash(j) {
    var box = $("j26Dash"); if (!box) return;
    var p = j.profit || {}, cap = j.capital || {}, rp = j.returnPct || {}, op = j.operations || {}, vol = j.volume || {}, fe = j.fees || {}, opp = j.opportunities || {};
    var bal = ((j.balances || {}).list || []).map(function (b) { return "<li><span>" + exn(b.exchange) + "</span><b>" + (b.totalUsd == null ? "—" : fmt(b.totalUsd, 2) + " US$") + "</b> " + tag(b.label) + (b.error ? ' <small class="j24-why">' + esc(b.error) + "</small>" : "") + "</li>"; }).join("");
    var conn = ((j.connections || {}).list || []).map(function (c) { var ok = c.status === "ok"; return '<li><span class="j26-dot j26-dot--' + (ok ? "ok" : c.status === "degradada" ? "deg" : "no") + '"></span>' + exn(c.id) + ' <small>' + esc(c.status) + (c.latencyMs ? " · " + fmt(c.latencyMs, 0) + " ms" : "") + (c.keys ? " · chave" : " · sem chave") + "</small></li>"; }).join("");
    var perEx = (j.perExchange || []).map(function (x) { return "<tr><td>" + exn(x.exchange) + "</td><td class=n>" + x.simulated.n + '</td><td class="n' + cls(x.simulated.net) + '">' + pfx(x.simulated.net, 4) + "</td><td class=n>" + fmt(x.simulated.volume, 2) + "</td><td class=n>" + (x.simulated.returnPct == null ? "—" : fmt(x.simulated.returnPct, 3) + "%") + "</td><td class=n>" + x.real.n + '</td><td class="n' + cls(x.real.net) + '">' + pfx(x.real.net, 4) + "</td></tr>"; }).join("");
    var cv = (j.capitalCurve || {}).simulated || [], cvr = (j.capitalCurve || {}).real || [];
    var useCap = cv.length && cv[0].capital != null;
    var chart = lineSvg([{ color: "var(--or,#ff5a1f)", points: cv.map(function (x) { return [Date.parse(x.t), useCap ? x.capital : x.cumNet]; }) }, { color: "var(--gr,#22e07a)", points: cvr.map(function (x) { return [Date.parse(x.t), x.capital != null ? x.capital : x.cumNet]; }) }],
      { label: "Evolução do capital", empty: "Ainda sem operações no período para desenhar a evolução do capital." });
    box.innerHTML =
      '<div class="shead"><h2 class="num"><i>00</i><span>dashboard <em>completo</em></span> ' + tag((j.mode || {}).label) + '</h2><span class="lbl">' + esc(j.days) + " dias · atualizado " + esc(hms(j.at)) + (j.truncated ? " · histórico truncado" : "") + "</span></div>" +
      '<p class="j25-muted">' + esc(j.note || "") + "</p>" +
      '<div class="j26-grid">' +
      card("Saldo total (corretoras)", fmt((j.balances.totalUsd || {}).value, 2) + " US$", (j.balances.totalUsd || {}).label, esc((j.balances.totalUsd || {}).note || "")) +
      card("Capital real disponível / comprometido", fmt((cap.real.available || {}).value, 2) + " / " + fmt((cap.real.committed || {}).value, 2), (cap.real.available || {}).label, "US$ livres / em ordens") +
      card("Capital virtual (LIVE-DEMO)", fmt((cap.virtual.total || {}).value, 2) + " US$", "LIVE-DEMO", "disponível " + fmt((cap.virtual.available || {}).value, 2) + " · comprometido " + fmt((cap.virtual.committed || {}).value, 2)) +
      card("Lucro realizado", pfx((p.realized || {}).value, 4) + " USDT", "REAL", esc((p.realized || {}).note || "") + " · hoje " + pfx((p.realized || {}).today, 4), cls((p.realized || {}).value)) +
      card("Não realizado (real)", pfx((p.unrealized || {}).value, 4) + " USDT", (p.unrealized || {}).label, esc((p.unrealized || {}).note || "")) +
      card("Lucro simulado", pfx((p.simulated || {}).value, 4) + " USDT", "SIMULADO", "hoje " + pfx((p.simulated || {}).today, 4) + " · " + esc((p.simulated || {}).n) + " ops · não é realizado", cls((p.simulated || {}).value)) +
      card("Rentabilidade", (rp.real && rp.real.value != null ? fmt(rp.real.value, 3) + "%" : "—") + " real", "REAL", "simulada: " + (rp.simulated && rp.simulated.value != null ? fmt(rp.simulated.value, 3) + "% do capital virtual" : "—") + " · " + (rp.simulatedOnVolume && rp.simulatedOnVolume.value != null ? fmt(rp.simulatedOnVolume.value, 3) + "% do volume" : "—")) +
      card("Oportunidades", fmt((opp.total || {}).value, 0), (opp.total || {}).label, "executáveis " + fmt((opp.executable || {}).value, 0) + (opp.fiatPassing != null ? " · USDT/fiat " + opp.fiatPassing : "") + " · ESTIMADO") +
      card("Operações", fmt((op.real || {}).value, 0) + " real · " + fmt((op.simulated || {}).value, 0) + " sim.", "SIMULADO", "hoje " + esc((op.today || {}).real) + " real / " + esc((op.today || {}).simulated) + " sim. · canceladas " + esc(op.cancelled)) +
      card("Volume negociado", fmt((vol.simulated || {}).value, 2) + " USDT", "SIMULADO", "real " + fmt((vol.real || {}).value, 2) + " USDT") +
      card("Taxas pagas", fmt((fe.simulated || {}).value, 4) + " USDT", "SIMULADO", "real " + fmt((fe.real || {}).value, 4) + (fe.simulated && fe.simulated.note ? " · " + esc(fe.simulated.note) : "")) +
      "</div>" +
      '<div class="j26-cols"><div class="card j26-pad"><p class="lbl">Saldo por corretora ' + tag("REAL") + '</p><ul class="j26-list">' + (bal || '<li class="j25-muted">sem corretoras</li>') + "</ul></div>" +
      '<div class="card j26-pad"><p class="lbl">Estado das ligações ' + tag("REAL") + '</p><ul class="j26-list">' + (conn || '<li class="j25-muted">—</li>') + "</ul></div></div>" +
      '<div class="card j26-pad"><p class="lbl">Evolução do capital ' + tag("SIMULADO") + ' <small class="j25-muted">laranja = capital virtual + lucro simulado acumulado · verde = real (vazio sem operações reais)</small></p>' + chart + "</div>" +
      '<div class="card j26-pad"><p class="lbl">Desempenho por corretora <small class="j25-muted">(cada operação conta nas 2 corretoras em que participa — não somar linhas)</small></p><div class="j24-tw"><table class="j24-t"><thead><tr><th>Corretora</th><th class=n>Ops sim.</th><th class=n>Lucro sim.</th><th class=n>Volume sim.</th><th class=n>% sim.</th><th class=n>Ops real</th><th class=n>Lucro real</th></tr></thead><tbody>' + (perEx || '<tr><td colspan=7 class="j25-muted">sem operações no período</td></tr>') + "</tbody></table></div></div>";
    box.hidden = false;
  }
  function pullDash(force) {
    var box = $("j26Dash"); if (!box) return;
    if (!owner()) { box.hidden = true; navShow("painel26", false); return; } navShow("painel26", true);
    if (document.hidden || st.busyD || (!force && (!st.visDash || Date.now() - st.dashT < 20000))) return;
    st.busyD = true;
    call("GET", "/api/dash26").then(function (j) { st.dashT = Date.now(); renderDash(j); }, function (e) { box.innerHTML = '<div class="shead"><h2 class="num"><i>00</i> dashboard ' + tag("INDISPONÍVEL") + '</h2></div><p class="j25-muted">' + esc(e.message) + "</p>"; box.hidden = false; }).then(function () { st.busyD = false; });
  }

  /* ================= LIVRO DE OFERTAS / SPOT ================= */
  function bookSide(rows, side, maxCum) {
    return rows.map(function (r) {
      var w = maxCum > 0 ? Math.min(100, r.cumBase / maxCum * 100) : 0;
      return '<tr class="j26-b j26-b--' + side + '" style="--w:' + w.toFixed(1) + '%"><td class="n">' + fmt(r.price, 6) + "</td><td class=n>" + fmt(r.amount, 2) + "</td><td class=n>" + fmt(r.cumBase, 2) + "</td></tr>";
    }).join("");
  }
  function renderBook(j) {
    var b = $("j26Book"); if (!b) return;
    var s = j.summary || {}, maxC = Math.max((j.totals || {}).bidBase || 0, (j.totals || {}).askBase || 0);
    var asks = (j.asks || []).slice().reverse();
    $("j26BookSum").innerHTML = "melhor bid <b class=j24-pos>" + fmt(s.bestBid, 6) + "</b> · melhor ask <b class=j24-neg>" + fmt(s.bestAsk, 6) + "</b> · spread " + fmt(s.spread, 6) + " (" + fmt(s.spreadPct, 4) + "%) · médio " + fmt(s.mid, 6) +
      " · " + esc(j.depth) + " níveis · idade " + (j.ageMs == null ? "—" : fmt(j.ageMs / 1000, 1) + " s") + (j.health && j.health !== "ok" ? ' · <span class="j24-tag j24-tag--no">' + esc(j.health) + "</span>" : "");
    b.innerHTML = '<table class="j26-bt"><thead><tr><th class=n>Preço</th><th class=n>Quantidade</th><th class=n>Acumulado</th></tr></thead><tbody>' + bookSide(asks, "ask", maxC) +
      '<tr class="j26-mid"><td colspan=3>' + fmt(s.mid, 6) + " · spread " + fmt(s.spreadPct, 4) + "%</td></tr>" + bookSide(j.bids || [], "bid", maxC) + "</tbody></table>" +
      '<p class="j25-muted">Total visível: bids ' + fmt((j.totals || {}).bidBase, 2) + " (" + fmt((j.totals || {}).bidQuote, 2) + ") · asks " + fmt((j.totals || {}).askBase, 2) + " (" + fmt((j.totals || {}).askQuote, 2) + ")</p>";
  }
  function renderTrades(j) {
    var t = $("j26Trades"); if (!t) return; st.lastTrades = j;
    if (!j.available) { t.innerHTML = '<p class="j25-muted">' + esc(j.reason || j.error || "indisponível") + "</p>"; return; }
    t.innerHTML = '<table class="j26-bt"><thead><tr><th>Hora</th><th class=n>Preço</th><th class=n>Quant.</th></tr></thead><tbody>' + (j.trades || []).map(function (x) {
      return '<tr><td>' + esc(hms(x.t)) + '</td><td class="n ' + (x.side === "buy" ? "j24-pos" : x.side === "sell" ? "j24-neg" : "") + '">' + fmt(x.price, 6) + "</td><td class=n>" + fmt(x.amount, 2) + "</td></tr>"; }).join("") + "</tbody></table>";
    if (st.lastCandles && !st.lastCandles.available) drawChart();
  }
  function drawChart() {
    var c = $("j26Chart"); if (!c) return; var o = st.lastCandles;
    if (o && o.available && (o.candles || []).length) { c.innerHTML = candleSvg(o.candles, { label: st.ex + " " + st.sym }) + '<p class="j25-muted">Candles ' + esc(o.timeframe) + " · " + o.candles.length + " · fonte: " + exn(o.exchange) + " (fetchOHLCV)</p>"; return; }
    var tr = st.lastTrades && st.lastTrades.trades || [];
    c.innerHTML = (o && o.reason ? '<p class="j25-muted">' + esc(o.reason) + "</p>" : "") + lineSvg([{ color: "var(--or,#ff5a1f)", points: tr.slice().reverse().map(function (x) { return [x.t, x.price]; }) }], { label: "Linha das últimas negociações", dec: 5, empty: "Sem candles nem negociações para desenhar." });
  }
  function bookBox() {
    var box = $("j26Spot"); if (!box) return null;
    if (box.dataset.built) return box;
    box.dataset.built = "1";
    box.innerHTML =
      '<div class="shead"><h2 class="num"><i>02b</i><span>livro de <em>ofertas</em> · spot</span> ' + tag("REAL") + ' <span class="j24-tag j24-tag--na">SÓ LEITURA</span></h2><span class="lbl" id="j26SpotInfo">—</span></div>' +
      '<div class="j24-f" id="j26Sel"><label>Corretora<select id="j26Ex"></select></label><label>Par<select id="j26Sym"></select></label>' +
      '<label>Níveis<select id="j26Depth"><option>10</option><option selected>20</option></select></label><button class="chip" type="button" id="j26Ref">Atualizar</button></div>' +
      '<p class="j25-muted" id="j26BookSum">—</p>' +
      '<div class="j26-cols j26-cols--spot"><div class="card j26-pad"><p class="lbl">Livro bid/ask</p><div id="j26Book"></div></div>' +
      '<div class="card j26-pad"><p class="lbl">Gráfico de preços <span class="chips" id="j26Tf"></span></p><div id="j26Chart"></div><p class="lbl">Últimas negociações</p><div id="j26Trades" class="j26-scroll"></div></div></div>' +
      '<div class="j26-cols">' + simForm("buy") + simForm("sell") + "</div>" +
      '<div class="card j26-pad"><p class="lbl">Simulações registadas ' + tag("SIMULADO") + ' <small class="j25-muted">não entram no lucro nem nas operações</small></p><ul class="j26-list" id="j26Sims"></ul></div>';
    box.addEventListener("change", function (e) {
      if (e.target.id === "j26Ex") { st.ex = e.target.value; fillSyms(); resetPull(); }
      else if (e.target.id === "j26Sym") { st.sym = e.target.value; resetPull(); }
      else if (e.target.id === "j26Depth") { st.depth = Number(e.target.value) || 20; resetPull(); }
      else if (e.target.matches("[data-j26t]")) { var s = e.target.closest("[data-j26side]"); s.querySelector(".j26-price").hidden = e.target.value !== "limit"; }
    });
    box.addEventListener("click", function (e) {
      if (e.target.id === "j26Ref") { resetPull(); return; }
      var tf = e.target.closest("[data-j26tf]"); if (tf) { st.tf = tf.dataset.j26tf; st.ohT = 0; renderTf(); pullSpot(true); return; }
      var b = e.target.closest("[data-j26sim]"); if (b) { runSim(b.closest("[data-j26side]"), b.dataset.j26sim === "rec"); return; }
      var r = e.target.closest("[data-j26real]"); if (r) { e.preventDefault(); toast("Ordens reais desativadas — o JET7 está em simulação (DRY_RUN). Use «Simular»."); }
    });
    return box;
  }
  function simForm(side) {
    var buy = side === "buy";
    return '<form class="card j26-pad j26-sim" data-j26side="' + side + '" onsubmit="return false"><p class="lbl">' + (buy ? "Comprar" : "Vender") + " " + tag("SIMULADO") + "</p>" +
      '<div class="j24-f"><label>Tipo<select data-j26t><option value="market">Mercado</option><option value="limit">Limitada</option></select></label>' +
      '<label class="j26-price" hidden>Preço limite<input type="number" step="any" min="0" data-j26p></label><label>Quantidade (base)<input type="number" step="any" min="0" data-j26a placeholder="ex.: 100"></label></div>' +
      '<div class="rowbtn"><button class="btn btn--ghost" type="button" data-j26sim="calc">Calcular</button><button class="btn ' + (buy ? "btn--gr" : "") + '" type="button" data-j26sim="rec">Simular</button>' +
      '<button class="btn j26-real" type="button" data-j26real disabled aria-disabled="true" title="Ordens reais desativadas: o JET7 está em DRY_RUN/simulação e este painel nunca envia ordens.">' + (buy ? "Comprar" : "Vender") + " real (desativado)</button></div>" +
      '<p class="j25-muted">O botão real está desativado: o JET7 está em DRY_RUN/simulação e este painel nunca envia ordens às corretoras.</p><div class="j26-res" data-j26res></div></form>';
  }
  function runSim(form, record) {
    if (!st.ex || !st.sym) return;
    var type = form.querySelector("[data-j26t]").value, amount = Number(form.querySelector("[data-j26a]").value), price = form.querySelector("[data-j26p]").value;
    var out = form.querySelector("[data-j26res]");
    if (!(amount > 0)) { out.innerHTML = '<p class="j25-err">Indique a quantidade.</p>'; return; }
    out.innerHTML = '<p class="j25-muted">a calcular…</p>';
    call("POST", "/api/market26/simulate", { exchange: st.ex, symbol: st.sym, side: form.dataset.j26side, type: type, amount: amount, price: type === "limit" ? price : null, record: !!record }).then(function (r) {
      var q = r.quote || "";
      out.innerHTML = '<div class="j26-kv">' +
        "<span>Preço médio</span><b>" + fmt(r.avgPrice, 6) + "</b><span>Melhor preço (ref.)</span><b>" + fmt(r.referencePrice, 6) + "</b>" +
        "<span>Slippage</span><b>" + fmt(r.slippagePct, 4) + "% (" + fmt(r.slippageCost, 4) + " " + esc(q) + ")</b>" +
        "<span>Executaria já (taker)</span><b>" + fmt(r.immediate && r.immediate.qty, 4) + " em " + esc(r.immediate && r.immediate.levelsUsed) + " níveis</b>" +
        (r.resting ? "<span>Ficaria no livro (maker)</span><b>" + fmt(r.resting.qty, 4) + "</b>" : "") +
        "<span>Taxas (" + esc(r.feeSource || "—") + ")</span><b>" + fmt(r.fees, 6) + " " + esc(q) + "</b>" +
        "<span>" + esc(r.totalLabel) + "</span><b>" + fmt(r.total, 4) + " " + esc(q) + "</b></div>" +
        (r.warnings && r.warnings.length ? '<ul class="j26-warn">' + r.warnings.map(function (w) { return "<li>" + esc(w) + "</li>"; }).join("") + "</ul>" : "") +
        '<p class="j25-muted">' + tag("SIMULADO") + " nenhuma ordem enviada" + (r.recorded ? " · registo " + esc(r.recorded.id) + " guardado" : "") + "</p>";
      if (r.recorded) pullSims();
    }, function (e) { out.innerHTML = '<p class="j25-err">' + esc(e.message) + "</p>"; });
  }
  function pullSims() {
    var ul = $("j26Sims"); if (!ul) return;
    call("GET", "/api/market26/sims?limit=10").then(function (j) {
      ul.innerHTML = (j.sims || []).map(function (s) { return "<li>" + esc(dts(s.at)) + " · " + exn(s.exchange) + " " + esc(s.symbol) + " · " + (s.side === "buy" ? "compra" : "venda") + " " + esc(s.type === "limit" ? "limitada" : "mercado") + " " + fmt(s.amount, 4) + " @ " + fmt(s.avgPrice, 6) + " · total " + fmt(s.total, 4) + " " + tag("SIMULADO") + "</li>"; }).join("") || '<li class="j25-muted">nenhuma simulação registada</li>';
    }, function () {});
  }
  function renderTf() {
    var e = $("j26Tf"), ex = st.meta && st.meta.exchanges.filter(function (x) { return x.id === st.ex; })[0], tfs = (ex && ex.capabilities && ex.capabilities.timeframes) || [];
    if (!e) return;
    e.innerHTML = tfs.length ? tfs.map(function (t) { return '<button class="chip" type="button" data-j26tf="' + t + '" aria-pressed="' + (t === st.tf) + '">' + t + "</button>"; }).join("") : '<small class="j25-muted">sem candles nesta corretora (linha das negociações)</small>';
  }
  function fillSyms() {
    var ex = st.meta.exchanges.filter(function (x) { return x.id === st.ex; })[0], s = $("j26Sym"), list = ex ? ex.symbols : [];
    s.innerHTML = list.map(function (x) { return "<option" + (x === st.sym ? " selected" : "") + ">" + esc(x) + "</option>"; }).join("") || "<option value=''>sem pares</option>";
    if (list.indexOf(st.sym) < 0) st.sym = list[0] || null;
    var tfs = (ex && ex.capabilities && ex.capabilities.timeframes) || []; if (tfs.length && tfs.indexOf(st.tf) < 0) st.tf = tfs.indexOf("15m") >= 0 ? "15m" : tfs[0];
    renderTf();
    var f = ex && ex.fees && ex.fees[st.sym];
    $("j26SpotInfo").textContent = (ex ? "taxa taker " + (f && f.taker != null ? fmt(f.taker * 100, 3) + "%" : "—") + " (" + (f && f.source || "—") + ") · " : "") + "WebSockets desligados (REST, cache curta)";
  }
  function loadMeta() {
    return call("GET", "/api/market26/meta").then(function (j) {
      st.meta = j; var sel = $("j26Ex"), withSyms = j.exchanges.filter(function (x) { return x.symbols.length; });
      sel.innerHTML = j.exchanges.map(function (x) { return '<option value="' + esc(x.id) + '"' + (x.symbols.length ? "" : " disabled") + ">" + exn(x.id) + (x.status !== "ok" ? " (" + esc(x.status) + ")" : "") + "</option>"; }).join("");
      if (!st.ex || !withSyms.some(function (x) { return x.id === st.ex; })) st.ex = withSyms[0] ? withSyms[0].id : null;
      sel.value = st.ex || ""; fillSyms(); pullSims();
    });
  }
  function resetPull() { st.bookT = st.trT = st.ohT = 0; st.lastCandles = null; pullSpot(true); }
  function pullSpot(force) {
    var box = $("j26Spot"); if (!box) return;
    if (!owner()) { box.hidden = true; navShow("livro", false); return; } navShow("livro", true);
    bookBox(); box.hidden = false;
    if (!st.meta) { if (!st.metaBusy) { st.metaBusy = true; loadMeta().then(function () { st.metaBusy = false; pullSpot(true); }, function (e) { st.metaBusy = false; $("j26BookSum").innerHTML = tag("INDISPONÍVEL") + " " + esc(e.message); }); } return; }
    if (!st.ex || !st.sym || document.hidden || (!force && !st.visBook)) return;
    var now = Date.now(), base = "?exchange=" + encodeURIComponent(st.ex) + "&symbol=" + encodeURIComponent(st.sym);
    if (!st.busyB && (force || now - st.bookT > 3000)) { st.busyB = true; call("GET", "/api/market26/book" + base + "&depth=" + st.depth).then(function (j) { st.bookT = Date.now(); renderBook(j); }, function (e) { $("j26BookSum").innerHTML = tag("INDISPONÍVEL") + " " + esc(e.message); }).then(function () { st.busyB = false; }); }
    if (!st.busyT && (force || now - st.trT > 6000)) { st.busyT = true; call("GET", "/api/market26/trades" + base + "&limit=30").then(function (j) { st.trT = Date.now(); renderTrades(j); }, function (e) { renderTrades({ available: false, error: e.message }); }).then(function () { st.busyT = false; }); }
    if (!st.busyO && (force || now - st.ohT > 60000)) { st.busyO = true; call("GET", "/api/market26/ohlcv" + base + "&timeframe=" + st.tf + "&limit=96").then(function (j) { st.ohT = Date.now(); st.lastCandles = j; drawChart(); }, function (e) { st.lastCandles = { available: false, reason: e.message }; drawChart(); }).then(function () { st.busyO = false; }); }
  }

  /* ================= HISTÓRICO E ANÁLISE ================= */
  var STL = { concluida: "concluída", parcial: "parcial", cancelada: "cancelada", falhou: "falhou", interrompida: "interrompida", mantida: "mantida", todas: "todas (incl. mantidas)" };
  function histBox() {
    var box = $("j26Hist"); if (!box || box.dataset.built) return box; box.dataset.built = "1";
    box.innerHTML = '<h3>Histórico do servidor · filtros, resumos e CSV <span id="j26HLbl"></span></h3>' +
      '<p class="j25-muted">Inclui as operações guardadas e as operações com etapas (2.5). Cada linha diz REAL ou SIMULADO; bruto, taxas e líquido em colunas separadas ("—" = desconhecido).</p>' +
      '<div class="j24-f" id="j26HF"><label>De<input type="date" data-hf="from"></label><label>Até<input type="date" data-hf="to"></label>' +
      '<label>Corretora<select data-hf="exchange"><option value="">todas</option></select></label><label>Par<select data-hf="symbol"><option value="">todos</option></select></label>' +
      '<label>Stablecoin<select data-hf="stable"><option value="">todas</option></select></label>' +
      '<label>Estado<select data-hf="status"><option value="">todas (sem mantidas)</option>' + Object.keys(STL).map(function (k) { return '<option value="' + k + '">' + STL[k] + "</option>"; }).join("") + "</select></label>" +
      '<label>Tipo<select data-hf="type"><option value="">todos</option></select></label><label>Modo<select data-hf="mode"><option value="">REAL e SIMULADO</option><option>REAL</option><option>SIMULADO</option></select></label>' +
      '<button class="btn x-btn" type="button" data-hact="apply">Aplicar</button><button class="btn btn--ghost x-btn" type="button" data-hact="csv">Exportar CSV (filtros)</button></div>' +
      '<div class="j26-grid" id="j26HSum"></div>' +
      '<div class="j24-tw"><table class="j24-t"><thead><tr><th>Data/hora</th><th>Modo</th><th>Tipo</th><th>Rota</th><th>Estado</th><th class=n>Valor (USDT)</th><th class=n>Bruto</th><th class=n>Taxas</th><th class=n>Outros custos</th><th class=n>Líquido</th><th class=n>%</th></tr></thead><tbody id="j26HBody"></tbody></table></div>' +
      '<div class="rowbtn j26-pag"><button class="chip" type="button" data-hact="prev">‹ Anterior</button><span class="lbl" id="j26HPg">—</span><button class="chip" type="button" data-hact="next">Seguinte ›</button></div>' +
      '<div class="j26-per"><p class="lbl">Resumos <span class="chips" id="j26Per"></span></p><div id="j26PerT"></div></div>' +
      '<div class="j26-cols"><div><p class="lbl">Rentabilidade por corretora</p><div id="j26ByEx"></div></div><div><p class="lbl">Rentabilidade por stablecoin</p><div id="j26BySt"></div></div></div>';
    box.addEventListener("click", function (e) {
      var a = e.target.closest("[data-hact]"); if (a) {
        if (a.dataset.hact === "apply") { st.hist.page = 1; readF(); pullHist(true); }
        else if (a.dataset.hact === "prev") { if (st.hist.page > 1) { st.hist.page--; pullHist(true, true); } }
        else if (a.dataset.hact === "next") { st.hist.page++; pullHist(true, true); }
        else if (a.dataset.hact === "csv") { readF(); csv(); }
        return;
      }
      var p = e.target.closest("[data-j26per]"); if (p) { st.per = p.dataset.j26per; renderPer(); }
    });
    return box;
  }
  function readF() { var f = {}; [].forEach.call(document.querySelectorAll("#j26HF [data-hf]"), function (i) { if (i.value) f[i.dataset.hf] = i.value; }); st.hist.f = f; }
  function csv() {
    var a = auth(), q = qs(st.hist.f);
    fetch(a.base + "/api/history26.csv" + q, { headers: { Authorization: "Bearer " + a.tok } }).then(function (r) {
      if (!r.ok) return r.json().catch(function () { return {}; }).then(function (j) { throw new Error(j.error || "HTTP " + r.status); });
      var n = r.headers.get("X-JET7-Rows"), tr = r.headers.get("X-JET7-Truncated");
      return r.blob().then(function (b) { var u = URL.createObjectURL(b), l = document.createElement("a"); l.href = u; l.download = "jet7-historico.csv"; document.body.appendChild(l); l.click(); setTimeout(function () { URL.revokeObjectURL(u); l.remove(); }, 1500); toast("CSV com " + (n || "?") + " linhas" + (tr ? " (limitado)" : "") + " — coluna «modo» REAL/SIMULADO"); });
    }).catch(function (e) { toast("✖ CSV: " + e.message); });
  }
  function fillFacets(fc) {
    var put = function (k, list, lab) { var s = document.querySelector('#j26HF [data-hf="' + k + '"]'); if (!s || s.dataset.filled === String(list.length)) return; var cur = s.value; s.innerHTML = '<option value="">' + lab + "</option>" + list.map(function (x) { return '<option value="' + esc(x.v || x) + '">' + esc(x.t || (k === "exchange" ? EXN[x] || x : x)) + "</option>"; }).join(""); s.value = cur; s.dataset.filled = String(list.length); };
    put("exchange", fc.exchanges || [], "todas"); put("symbol", fc.symbols || [], "todos"); put("stable", fc.stables || [], "todas");
    put("type", (fc.types || []).map(function (t) { return { v: t, t: (st.labels && st.labels.type && st.labels.type[t]) || t }; }), "todos");
  }
  function renderHist(j) {
    st.labels = j.labels; fillFacets(j.facets || {});
    $("j26HLbl").innerHTML = j.counts.real ? tag("REAL") + " " + tag("SIMULADO") : tag("SIMULADO");
    $("j26HBody").innerHTML = (j.rows || []).map(function (r) {
      return "<tr><td>" + esc(dts(r.at)) + "</td><td>" + tag(r.mode) + "</td><td>" + esc(r.typeLabel) + (r.origin === "AUTO" ? ' <small class="j25-muted">AUTO</small>' : "") + "</td><td>" + esc(r.symbol || "—") + " " + exn(r.buyExchange) + "→" + exn(r.sellExchange) + "</td><td>" + esc(r.statusLabel) + "</td>" +
        "<td class=n>" + fmt(r.invest, 2) + "</td><td class=n title='" + esc(r.grossSource || "") + "'>" + fmt(r.gross, 4) + "</td><td class=n>" + fmt(r.fees, 4) + "</td><td class=n>" + fmt(r.otherCosts, 4) + '</td><td class="n' + cls(r.net) + '">' + pfx(r.net, 4) + "</td><td class=n>" + (r.netPct == null ? "—" : fmt(r.netPct, 3)) + "</td></tr>";
    }).join("") || '<tr><td colspan=11 class="j25-muted">Sem operações com estes filtros.</td></tr>';
    $("j26HPg").textContent = "página " + j.page + " de " + j.pages + " · " + j.total + " operações" + (j.truncated ? " · janela limitada (use datas)" : "");
    st.hist.page = j.page;
  }
  function aggTable(list, key, lab) {
    return '<div class="j24-tw"><table class="j24-t"><thead><tr><th>' + lab + '</th><th class=n>Ops sim.</th><th class=n>Lucro sim.</th><th class=n>Volume</th><th class=n>% s/ volume</th><th class=n>Taxas sim.</th><th class=n>Ops real</th><th class=n>Realizado</th></tr></thead><tbody>' +
      (list || []).map(function (x) { var s = x.simulated, r = x.real; return "<tr><td>" + (key === "exchange" ? exn(x[key]) : esc(x[key])) + "</td><td class=n>" + s.n + '</td><td class="n' + cls(s.net) + '">' + pfx(s.net, 4) + "</td><td class=n>" + fmt(s.volume, 2) + "</td><td class=n>" + (s.returnPct == null ? "—" : fmt(s.returnPct, 3) + "%") + "</td><td class=n>" + fmt(s.fees, 4) + "</td><td class=n>" + r.n + '</td><td class="n' + cls(r.net) + '">' + pfx(r.net, 4) + "</td></tr>"; }).join("") +
      "</tbody></table></div>";
  }
  function renderPer() {
    var s = st.sum; if (!s) return;
    $("j26Per").innerHTML = [["daily", "diário"], ["weekly", "semanal"], ["monthly", "mensal"]].map(function (p) { return '<button class="chip" type="button" data-j26per="' + p[0] + '" aria-pressed="' + (st.per === p[0]) + '">' + p[1] + "</button>"; }).join("");
    var list = (s[st.per] || []).slice(0, 31);
    $("j26PerT").innerHTML = barsSvg(list.slice().reverse().map(function (x) { return { k: x.period, v: x.simulated.net || 0 }; }), { label: "Lucro simulado por período", empty: "Sem operações no período." }) +
      '<div class="j24-tw"><table class="j24-t"><thead><tr><th>Período</th><th class=n>Ops sim.</th><th class=n>Bruto sim.</th><th class=n>Taxas sim.</th><th class=n>Líquido sim.</th><th class=n>Volume</th><th class=n>Ops real</th><th class=n>Realizado</th></tr></thead><tbody>' +
      list.map(function (x) { var a = x.simulated, r = x.real; return "<tr><td>" + esc(x.period) + "</td><td class=n>" + a.n + "</td><td class=n>" + fmt(a.gross, 4) + "</td><td class=n>" + fmt(a.fees, 4) + '</td><td class="n' + cls(a.net) + '">' + pfx(a.net, 4) + "</td><td class=n>" + fmt(a.volume, 2) + "</td><td class=n>" + r.n + '</td><td class="n' + cls(r.net) + '">' + pfx(r.net, 4) + "</td></tr>"; }).join("") + "</tbody></table></div>";
  }
  function renderSum(s) {
    st.sum = s; var t = s.totals || {}, si = t.simulated || {}, re = t.real || {};
    $("j26HSum").innerHTML =
      card("Lucro realizado", pfx(s.realized.net, 4) + " USDT", "REAL", esc(s.realized.note), cls(s.realized.net)) +
      card("Lucro simulado (líquido)", pfx(si.net, 4) + " USDT", "SIMULADO", si.n + " operações · não é realizado", cls(si.net)) +
      card("Bruto simulado", fmt(si.gross, 4), "SIMULADO", si.grossKnownN + " de " + si.n + " com bruto conhecido · bruto ≠ líquido") +
      card("Taxas pagas (sim.)", fmt(si.fees, 4), "SIMULADO", si.feesUnknownN ? si.feesUnknownN + " sem taxa conhecida" : "todas conhecidas") +
      card("Volume negociado", fmt(si.volume, 2) + " USDT", "SIMULADO", "real " + fmt(re.volume, 2)) +
      card("Rentabilidade s/ volume", si.returnPct == null ? "—" : fmt(si.returnPct, 3) + "%", "SIMULADO", "real " + (re.returnPct == null ? "—" : fmt(re.returnPct, 3) + "%"));
    renderPer();
    $("j26ByEx").innerHTML = aggTable(s.byExchange, "exchange", "Corretora");
    $("j26BySt").innerHTML = aggTable(s.byStable, "stable", "Stablecoin");
    var pf = $("j26Perf");
    if (pf) {
      var cv = s.curve || {};
      pf.innerHTML = '<p class="lbl">Desempenho do servidor · lucro acumulado ' + tag("SIMULADO") + ' <small class="j25-muted">laranja = simulado · verde = realizado (vazio sem operações reais) · filtros do histórico</small></p>' +
        lineSvg([{ color: "var(--or,#ff5a1f)", points: (cv.simulated || []).map(function (x) { return [Date.parse(x.t), x.cumNet]; }) }, { color: "var(--gr,#22e07a)", points: (cv.real || []).map(function (x) { return [Date.parse(x.t), x.cumNet]; }) }], { label: "Lucro acumulado", dec: 4, empty: "Sem operações para desenhar a curva." });
      pf.hidden = false;
    }
  }
  function pullHist(force, pageOnly) {
    var box = $("j26Hist"); if (!box) return;
    if (!owner()) { box.hidden = true; var pf = $("j26Perf"); if (pf) pf.hidden = true; return; }
    histBox(); box.hidden = false;
    if (document.hidden || st.busyH || (!force && Date.now() - st.histT < 60000)) return;
    st.busyH = true;
    var f = st.hist.f, q = qs(Object.assign({ page: st.hist.page, limit: 25 }, f));
    var ps = [call("GET", "/api/history26" + q).then(renderHist)];
    if (!pageOnly) ps.push(call("GET", "/api/history26/summary" + qs(f)).then(renderSum));
    Promise.all(ps).then(function () { st.histT = Date.now(); }, function (e) { $("j26HBody").innerHTML = '<tr><td colspan=11>' + tag("INDISPONÍVEL") + " " + esc(e.message) + "</td></tr>"; }).then(function () { st.busyH = false; });
  }

  /* ================= arranque ================= */
  function observe(id, key, cb) {
    var el = $(id); if (!el || typeof IntersectionObserver === "undefined") { st[key] = true; return; }
    new IntersectionObserver(function (en) { st[key] = en.some(function (x) { return x.isIntersecting; }); if (st[key]) cb(true); }, { rootMargin: "200px" }).observe(el);
  }
  function tick() { pullDash(false); pullSpot(false); pullHist(false); }
  function boot() {
    observe("j26Dash", "visDash", pullDash); observe("j26Spot", "visBook", pullSpot);
    tick(); setInterval(tick, 3000);
    document.addEventListener("visibilitychange", function () { if (!document.hidden) tick(); });
    var t = $("srvTok"); if (t) t.addEventListener("change", function () { st.meta = null; pullDash(true); pullSpot(true); pullHist(true); });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot); else boot();
  window.JET7_UI26 = { version: "2.6.0", owner: owner, refresh: function () { pullDash(true); pullSpot(true); pullHist(true); }, _svg: { line: lineSvg, candle: candleSvg, bars: barsSvg } };
})();
