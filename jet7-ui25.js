/* JET7 2.5.0 — execução com etapas reais, janela de confirmação, Autobot com 3 modos e botão de emergência fixo.
   Ficheiro à parte (o index.html só ganhou ganchos). Só para o DONO (token de acesso preenchido); clientes não veem nada disto.
   Nada é inventado: sem resposta do servidor os blocos ficam escondidos ou marcados INDISPONÍVEL.
   Nunca desbloqueia ordens reais: em simulação cada etapa vem do servidor marcada SIMULADO. */
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); };
  var N = function (v) { var n = Number(v); return v == null || v === "" || !isFinite(n) ? null : n; };
  var fmt = function (v, d) { var n = N(v); return n == null ? "—" : n.toLocaleString("pt-PT", { minimumFractionDigits: d, maximumFractionDigits: d }); };
  var hms = function (t) { if (!t) return ""; var d = new Date(t); return isNaN(d) ? "" : d.toLocaleTimeString("pt-PT", { hour: "2-digit", minute: "2-digit", second: "2-digit" }); };
  var EXN = { binance: "Binance", bybit: "Bybit", okx: "OKX", kucoin: "KuCoin", bitget: "Bitget", mexc: "MEXC", gate: "Gate" };
  var exn = function (id) { return EXN[id] || esc(id || "—"); };
  var ICON = { pendente: "○", em_curso: "◔", ok: "✓", falhou: "✕", na: "–" };
  var SLBL = { pendente: "pendente", em_curso: "em curso", ok: "ok", falhou: "falhou", na: "n.a." };
  var OPST = { em_curso: "em curso", concluida: "concluída", parcial: "parcial", cancelada: "cancelada", falhou: "falhou", interrompida: "interrompida" };
  var st = { emg: null, busyE: false, cf: null, cfKey: null, op: null, opTimer: null, ab: null, busyA: false, lastA: 0, form: false };

  function auth() {
    var t = $("srvTok"), u = $("srvUrl");
    var tok = t && t.value ? t.value.trim() : "";
    var base = (u && u.value ? u.value.trim() : "") || window.JET7_DEF_SRV || location.origin;
    return { tok: tok, base: base.replace(/\/+$/, "") };
  }
  function owner() { return !!auth().tok; }   // dono = token de acesso preenchido (clientes usam sessão e não veem a UI 2.5)
  function call(method, path, body, headers) {
    var a = auth();
    if (!a.tok) return Promise.reject(new Error("sem token do dono"));
    var h = { Authorization: "Bearer " + a.tok }; if (body) h["Content-Type"] = "application/json";
    for (var k in headers || {}) h[k] = headers[k];
    return fetch(a.base + path, { method: method, headers: h, body: body ? JSON.stringify(body) : undefined }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) { j._status = r.status; if (!r.ok && r.status !== 409 && r.status !== 423 && r.status !== 202) { var e = new Error(j.error || j.message || ("HTTP " + r.status)); e.body = j; throw e; } return j; });
    });
  }
  function tag(l) { return '<span class="j24-tag ' + (l === "REAL" ? "j24-tag--real" : "j24-tag--sim") + '">' + esc(l || "SIMULADO") + "</span>"; }
  function key() { return "ui25-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10); }
  function toast(m) { var t = $("toast"); if (t) { t.textContent = m; t.setAttribute("data-open", ""); clearTimeout(toast.t); toast.t = setTimeout(function () { t.removeAttribute("data-open"); }, 3500); } }

  /* ================= botão de emergência fixo ================= */
  function ensureEmg() {
    var b = $("j25Emg"); if (b) return b;
    b = document.createElement("div"); b.id = "j25Emg"; b.className = "j25-emg"; b.setAttribute("role", "region"); b.setAttribute("aria-label", "Botão de emergência"); b.hidden = true;
    document.body.insertBefore(b, document.body.firstChild);
    b.addEventListener("click", function (e) {
      var x = e.target.closest("[data-j25e]"); if (!x) return;
      if (x.dataset.j25e === "on") {
        if (!confirm("PARAR TUDO?\n\nNenhuma operação nova começa. As que já enviaram a compra terminam com segurança (vendem no máximo o que compraram). O estado fica guardado mesmo depois de reiniciar o servidor.")) return;
        x.disabled = true;
        call("POST", "/api/emergency", { action: "ativar", reason: "botão de emergência (painel 2.5)" }).then(renderEmg, function (er) { toast("✖ " + er.message); }).then(function () { x.disabled = false; pullAb(true); });
      } else if (x.dataset.j25e === "off") {
        var w = prompt("Para retomar escreva RETOMAR.\nO Autobot fica em pausa até o retomar no painel.");
        if (w !== "RETOMAR") { if (w != null) toast("Não retomado (é preciso escrever RETOMAR)"); return; }
        x.disabled = true;
        call("POST", "/api/emergency", { action: "desativar", confirm: "RETOMAR" }).then(renderEmg, function (er) { toast("✖ " + er.message); }).then(function () { x.disabled = false; pullAb(true); });
      }
    });
    return b;
  }
  function renderEmg(j) {
    var b = ensureEmg(); st.emg = j;
    if (!j || !j.ok) { b.hidden = true; document.body.classList.remove("j25-has-emg"); return; }
    var n = (j.inFlight || []).length;
    b.className = "j25-emg" + (j.active ? " j25-emg--on" : "");
    b.innerHTML = j.active
      ? '<span class="j25-emg__s">⛔ EMERGÊNCIA ATIVA</span><span class="j25-emg__d">desde ' + esc(hms(j.since)) + (j.reason ? " · " + esc(j.reason) : "") + " · " + n + " em curso" + (n ? " (a terminar com segurança)" : "") + " · nenhuma operação nova</span><span class=\"j25-sp\"></span>" +
        '<button class="j25-emg__b j25-emg__b--off" type="button" data-j25e="off">Retomar…</button>'
      : '<span class="j25-emg__s">● Sistema a operar</span><span class="j25-emg__d">' + n + " operação(ões) em curso · " + (j.pendingApprovals || 0) + " pedido(s) de aprovação</span><span class=\"j25-sp\"></span>" +
        '<button class="j25-emg__b" type="button" data-j25e="on">⛔ PARAR TUDO</button>';
    b.hidden = false; document.body.classList.add("j25-has-emg");
  }
  function pullEmg() {
    if (!owner()) { var b = $("j25Emg"); if (b) b.hidden = true; document.body.classList.remove("j25-has-emg"); return; }
    if (document.hidden || st.busyE) return; st.busyE = true;
    call("GET", "/api/emergency").then(renderEmg, function () { var b = $("j25Emg"); if (b) b.hidden = true; }).then(function () { st.busyE = false; });
  }

  /* ================= janela de confirmação ================= */
  function veil(id, title) {
    var v = $(id); if (v) return v;
    v = document.createElement("div"); v.className = "veil j25-veil"; v.id = id; v.setAttribute("role", "dialog"); v.setAttribute("aria-modal", "true"); v.setAttribute("aria-labelledby", id + "T");
    v.innerHTML = '<div class="sheet j25-sheet"><h3 id="' + id + 'T">' + esc(title) + '</h3><div class="j25-body"></div></div>';
    document.body.appendChild(v);
    return v;
  }
  function kv(k, v, cls) { return '<div class="kv"><span>' + esc(k) + '</span><span class="' + (cls || "") + '">' + v + "</span></div>"; }
  function openConfirm(o) {
    st.cf = { o: o, useMax: false, data: null }; st.cfKey = key();
    var v = veil("j25Cf", "Confirmar execução");
    v.setAttribute("data-open", "");
    v.onclick = function (e) { if (e.target === v) closeConfirm(); };
    loadConfirm();
  }
  function closeConfirm() { var v = $("j25Cf"); if (v) v.removeAttribute("data-open"); st.cf = null; }
  function loadConfirm() {
    var c = st.cf; if (!c) return;
    var body = $("j25Cf").querySelector(".j25-body");
    body.innerHTML = '<p class="j25-muted">A pedir ao servidor a previsão com os livros atuais…</p>';
    var amt = c.amount != null ? c.amount : (N(c.o.amount) || 50);
    call("GET", "/api/exec/confirm?buy=" + encodeURIComponent(c.o.buyExchange) + "&sell=" + encodeURIComponent(c.o.sellExchange) + "&symbol=" + encodeURIComponent(c.o.symbol) + "&amount=" + encodeURIComponent(amt) + (c.useMax ? "&useMax=1" : "")).then(function (j) {
      if (!st.cf) return;
      c.data = j; renderConfirm();
    }, function (e) { body.innerHTML = '<p class="j25-err">INDISPONÍVEL — ' + esc(e.message) + '</p><div class="rowbtn"><button class="btn btn--ghost" type="button" data-j25c="cancel">Fechar</button></div>'; bindConfirm(); });
  }
  function renderConfirm() {
    var c = st.cf, j = c.data, body = $("j25Cf").querySelector(".j25-body");
    if (!j.available) { body.innerHTML = '<p class="j25-err">' + esc(j.message || "Sem previsão") + '</p><div class="rowbtn"><button class="btn btn--ghost" type="button" data-j25c="cancel">Fechar</button></div>'; bindConfirm(); return; }
    var r = j.risks || {}, um = j.useMax || {}, ccy = j.capitalCcy || "USDT";
    var lims = (um.limits || []).map(function (x) { return "<li" + (x.id === um.bindingLimit ? ' class="j25-bind"' : "") + ">" + esc(x.label) + ": <b>" + fmt(x.value, 2) + "</b></li>"; }).join("");
    body.innerHTML =
      '<p class="j25-route">' + esc(j.symbol) + " · " + exn(j.origin) + " → " + exn(j.destination) + " " + tag(j.label) + "</p>" +
      (j.emergency ? '<p class="j25-err">⛔ Emergência ativa — a execução será recusada.</p>' : "") +
      '<div class="j25-grid">' +
        kv("Capital", fmt(j.capital, 4) + " " + esc(ccy)) + kv("Origem (compra)", exn(j.origin)) + kv("Destino (venda)", exn(j.destination)) +
        kv("Ativo", esc(j.asset)) + kv("Quantidade", fmt(j.quantity, 6) + " " + esc(j.asset)) +
        kv("Preço de compra estimado", fmt(j.buyPriceEst, 6)) + kv("Preço de venda estimado", fmt(j.sellPriceEst, 6)) +
        kv("Taxas", fmt(j.fees && j.fees.total, 4) + " " + esc(ccy) + ' <small class="j25-muted">(' + fmt((j.fees && j.fees.buyRate) * 100, 3) + "% + " + fmt((j.fees && j.fees.sellRate) * 100, 3) + "%)</small>") +
        kv("Líquido previsto", fmt(j.netExpected, 4) + " " + esc(ccy) + " (" + fmt(j.netPct, 3) + "%)", N(j.netExpected) > 0 ? "j24-pos" : "j24-neg") +
      "</div>" +
      '<p class="lbl">Riscos identificados</p><p class="j25-risk"><span class="j24-r--' + esc(r.level) + '">' + esc(r.level || "—") + "</span> · " + (r.executable ? '<span class="j24-tag j24-tag--ok">executável</span>' : '<span class="j24-tag j24-tag--no">bloqueada</span> ' + esc(r.reason || "")) +
        ((r.factors || []).length ? '<br><small class="j25-muted">' + esc(r.factors.join(" · ")) + "</small>" : "") + (j.meetsMin ? "" : '<br><small class="j24-neg">abaixo do mínimo de ' + esc(j.minNetPct) + "% — o servidor não executa</small>") + "</p>" +
      '<label class="j25-ck"><input type="checkbox" id="j25Max"' + (c.useMax ? " checked" : "") + "> Usar saldo máximo (até " + fmt(um.maxInvest, 2) + " " + esc(ccy) + ")</label>" +
      '<ul class="j25-lims">' + lims + (um.lossLeftUsdt != null ? "<li>Perda diária ainda disponível: <b>" + fmt(um.lossLeftUsdt, 2) + "</b></li>" : "") + "</ul>" +
      '<p class="j25-muted">' + esc(j.legs || "") + ". " + esc(j.warning || "") + "</p>" +
      '<div class="rowbtn"><button class="btn btn--ghost" type="button" data-j25c="cancel">Cancelar</button><button class="btn" type="button" data-j25c="go"' + (j.emergency || !j.meetsMin ? " disabled" : "") + ">Executar agora</button></div>";
    bindConfirm();
  }
  function bindConfirm() {
    var body = $("j25Cf").querySelector(".j25-body");
    body.onclick = function (e) {
      var b = e.target.closest("[data-j25c]"); if (!b) return;
      if (b.dataset.j25c === "cancel") { closeConfirm(); return; }
      if (b.dataset.j25c === "go") go(b);
    };
    var mx = $("j25Max"); if (mx) mx.onchange = function () { if (!st.cf) return; st.cf.useMax = mx.checked; st.cf.amount = mx.checked ? null : st.cf.amount; loadConfirm(); };
  }
  function go(btn) {
    var c = st.cf; if (!c || !c.data) return;
    btn.disabled = true;
    var j = c.data, body = { buyExchange: j.origin, sellExchange: j.destination, symbol: j.symbol, amount: j.quantity };
    // a mesma chave para esta janela: duplo clique = a mesma operação (o servidor devolve «duplicada»)
    call("POST", "/api/ops", body, { "Idempotency-Key": st.cfKey }).then(function (r) {
      if (r._status === 423) { toast("⛔ " + (r.message || "Emergência ativa")); btn.disabled = false; return; }
      if (r._status === 409 && r.opId) { toast("Operação já em curso (duplicada) — a mostrar o progresso"); }
      else if (!r.opId) { toast("✖ " + (r.message || r.error || "sem id de operação")); btn.disabled = false; return; }
      closeConfirm(); showOp(r.opId, r.op);
    }, function (e) { toast("✖ " + e.message); btn.disabled = false; });
  }

  /* ================= linha de progresso (10 etapas) ================= */
  function showOp(id, op) {
    var v = veil("j25Op", "Execução");
    v.setAttribute("data-open", ""); v.onclick = function (e) { if (e.target === v) closeOp(); };
    st.op = { id: id, t0: Date.now() };
    if (op) renderOp(op);
    pollOp();
  }
  function closeOp() { var v = $("j25Op"); if (v) v.removeAttribute("data-open"); clearTimeout(st.opTimer); st.op = null; }
  function pollOp() {
    clearTimeout(st.opTimer); if (!st.op) return;
    var id = st.op.id;
    call("GET", "/api/ops/" + encodeURIComponent(id)).then(function (j) {
      if (!st.op || st.op.id !== id) return;
      renderOp(j.op);
      if (!j.op.terminal) st.opTimer = setTimeout(pollOp, 1000);   // polling leve (1 s) só enquanto a janela está aberta
      else { pullAb(true); pullEmg(); }
    }, function () { if (st.op) st.opTimer = setTimeout(pollOp, 3000); });
  }
  function renderOp(op) {
    var v = $("j25Op"); if (!v || !op) return;
    var body = v.querySelector(".j25-body"), r = op.route || {}, res = op.result || {};
    var steps = (op.steps || []).map(function (s) {
      return '<li class="j25-st j25-st--' + esc(s.state) + '"><span class="j25-st__i" aria-hidden="true">' + (ICON[s.state] || "○") + "</span>" +
        '<div><b>' + s.n + ". " + esc(s.label) + '</b> <span class="j25-st__s">' + esc(SLBL[s.state] || s.state) + "</span>" + (s.at ? ' <time>' + esc(hms(s.at)) + "</time>" : "") +
        (s.detail ? '<p>' + esc(s.detail) + "</p>" : "") + "</div></li>";
    }).join("");
    var fin = op.terminal ? '<div class="j25-fin j25-fin--' + esc(op.state) + '"><b>' + esc(OPST[op.state] || op.state) + "</b> · líquido <b class=\"" + (N(res.netProfit) > 0 ? "j24-pos" : N(res.netProfit) < 0 ? "j24-neg" : "") + '">' + fmt(res.netProfit, 4) + " USDT</b>" +
      (N(res.filledBuy) != null ? " · comprado " + fmt(res.filledBuy, 6) + " · vendido " + fmt(res.filledSell, 6) : "") + (N(res.held) > 0 ? " · mantido " + fmt(res.held, 6) : "") + "</div>" : "";
    body.innerHTML = '<p class="j25-route">' + esc(r.symbol || "") + " · " + exn(r.buyExchange) + " → " + exn(r.sellExchange) + " " + tag(op.label) + ' <small class="j25-muted">' + esc(op.id) + "</small></p>" +
      '<div class="j25-bar"><i style="width:' + Math.round(((op.progress && op.progress.done) || 0) / 10 * 100) + '%"></i></div>' +
      '<ol class="j25-steps">' + steps + "</ol>" + fin +
      '<div class="rowbtn">' + (op.terminal ? "" : '<button class="btn btn--ghost" type="button" data-j25o="cancel"' + (op.cancelRequested ? " disabled" : "") + ">" + (op.cancelRequested ? "Cancelamento pedido" : "Cancelar com segurança") + "</button>") +
      '<button class="btn" type="button" data-j25o="close">' + (op.terminal ? "Fechar" : "Minimizar") + "</button></div>";
    body.onclick = function (e) {
      var b = e.target.closest("[data-j25o]"); if (!b) return;
      if (b.dataset.j25o === "close") closeOp();
      if (b.dataset.j25o === "cancel") { b.disabled = true; call("POST", "/api/ops/" + encodeURIComponent(op.id) + "/cancel", {}).then(function (j) { toast(j.message || "Pedido registado"); }, function (er) { toast("✖ " + er.message); }); }
    };
  }

  /* ================= Autobot com 3 modos ================= */
  var FIELDS = [
    ["amount", "Capital máx. por operação (USDT)", "number", "1"], ["maxDailyUsdt", "Capital máx. diário (0 = sem limite próprio)", "number", "1"],
    ["minSpreadPct", "Spread mínimo (%)", "number", "0.01"], ["minNetPct", "Líquido mínimo (%) · vazio = servidor", "number", "0.01"], ["minProfitUsdt", "Líquido mínimo (USDT)", "number", "0.01"],
    ["maxConcurrent", "Máx. simultâneas · vazio = risco", "number", "1"], ["lossLimitUsdt", "Limite de perdas (USDT) · só mais apertado", "number", "0.5"],
    ["maxSlippagePct", "Slippage máx. (%) · vazio = servidor", "number", "0.01"], ["minLiquidityUsdt", "Liquidez mín. (USDT) · vazio = servidor", "number", "10"], ["intervalSec", "Intervalo (s)", "number", "5"]
  ];
  function renderAb(j) {
    var box = $("j25Ab"); if (!box) return; st.ab = j;
    if (!j || !j.ok) { box.hidden = true; return; }
    var c = j.config || {}, e = j.effective || {};
    var modes = (j.modes || []).map(function (m) { return '<button class="chip j25-mode" type="button" data-j25m="' + esc(m.id) + '" aria-pressed="' + (m.id === j.mode) + '" title="' + esc(m.label) + '">' + esc(m.label.split(" (")[0]) + "</button>"; }).join("");
    var top = j.topRoute, ev = top && top.evaluation;
    var crit = ev ? '<ul class="j25-crit">' + ev.checks.map(function (x) { return '<li class="' + (x.ok ? "ok" : "no") + '">' + (x.ok ? "✓" : "✕") + " " + esc(x.label) + ' <small>' + esc(x.detail) + "</small></li>"; }).join("") + "</ul>" : '<p class="j25-muted">Ainda sem rota do scanner do Autobot.</p>';
    var aps = (j.approvals || []).map(function (a) {
      var left = Math.max(0, Math.round((Date.parse(a.expiresAt) - Date.now()) / 1000)), r = a.route || {};
      return '<li class="j25-ap"><div><b>' + esc(r.symbol) + " · " + exn(r.buyExchange) + " → " + exn(r.sellExchange) + "</b><br><small>líquido " + fmt(r.netProfit, 4) + " USDT (" + fmt(r.netPct, 3) + "%) · " + fmt(r.invest, 2) + " USDT · expira em " + left + " s</small></div>" +
        '<span class="j25-sp"></span><button class="btn btn--gr" type="button" data-j25a="aprovar" data-id="' + esc(a.id) + '">Aprovar</button><button class="btn btn--ghost" type="button" data-j25a="rejeitar" data-id="' + esc(a.id) + '">Rejeitar</button></li>';
    }).join("");
    var act = (j.activity || []).slice(0, 15).map(function (x) { return "<li><time>" + esc(hms(x.at)) + '</time> <span class="j25-k">' + esc(x.kind) + "</span> " + esc(x.msg) + "</li>"; }).join("");
    var hist = (j.history || []).map(function (o) { var r = o.route || {}, res = o.result || {}; return '<li><button class="j25-link" type="button" data-j25op="' + esc(o.id) + '">' + esc(hms(o.createdAt)) + " · " + esc(r.symbol) + " " + exn(r.buyExchange) + "→" + exn(r.sellExchange) + " · " + esc(OPST[o.state] || o.state) + " · " + fmt(res.netProfit, 4) + " USDT</button> " + tag(o.label) + "</li>"; }).join("");
    var exOpts = (j.exchangesAvailable || []).map(function (x) { return '<label class="j25-ck"><input type="checkbox" data-j25x="' + esc(x) + '"' + (!(c.exchanges || []).length || c.exchanges.indexOf(x) >= 0 ? " checked" : "") + "> " + exn(x) + "</label>"; }).join("");
    var stOpts = (j.stablesAvailable || []).map(function (x) { return '<label class="j25-ck"><input type="checkbox" data-j25s="' + esc(x) + '"' + (!(c.stables || []).length || c.stables.indexOf(x) >= 0 ? " checked" : "") + "> " + esc(x) + "</label>"; }).join("");
    var form = FIELDS.map(function (f) { var val = c[f[0]]; return '<label class="j25-fl"><span>' + esc(f[1]) + '</span><input type="' + f[2] + '" step="' + f[3] + '" data-j25f="' + f[0] + '" value="' + (val == null ? "" : esc(val)) + '"></label>'; }).join("");
    box.innerHTML =
      '<h3>Autobot · modo de operação ' + tag(j.label) + (j.emergency ? ' <span class="j24-tag j24-tag--no">EMERGÊNCIA</span>' : "") + "</h3>" +
      '<p class="j25-muted">Sistema: ' + esc(j.systemMode) + " · Autobot " + (j.enabled ? "ligado" : "desligado") + (j.paused ? " (em pausa" + (j.pausedReason ? ": " + esc(j.pausedReason) : "") + ")" : "") + (j.migratedFrom ? " · " + esc(j.migratedFrom) : "") + "</p>" +
      '<div class="j25-modes" role="group" aria-label="Modo do Autobot">' + modes + "</div>" +
      '<p class="j25-muted">' + esc(((j.modes || []).filter(function (m) { return m.id === j.mode; })[0] || {}).label || "") + ". " + (j.mode === "automatico" ? "Só executa em simulação/LIVE-DEMO e só com TODOS os critérios." : j.mode === "semiautomatico" ? "Cria pedidos de aprovação; expiram com a idade dos dados ou se o preço mudar." : "Só deteta e regista; nunca executa.") + "</p>" +
      '<div class="j25-row"><label class="j25-ck"><input type="checkbox" data-j25f="enabled"' + (j.enabled ? " checked" : "") + '> Autobot ligado</label><label class="j25-ck"><input type="checkbox" data-j25f="alerts"' + (c.alerts ? " checked" : "") + "> Alertas</label>" +
      (j.paused ? '<button class="chip" type="button" data-j25r="resume">Retomar Autobot</button>' : "") + "</div>" +
      '<details class="j25-det"' + (st.form ? " open" : "") + '><summary>Configurações</summary><div class="j25-form">' + form + '</div><p class="lbl">Corretoras</p><div class="j25-row">' + exOpts + '</div><p class="lbl">Stablecoins</p><div class="j25-row">' + stOpts + "</div>" +
      '<p class="j25-muted">Limites do utilizador (não alterados aqui): perda diária ' + esc(e.dailyLossLimit) + " USDT · exposição " + esc(e.maxExposurePerExchange) + "/corretora · capital virtual " + esc(e.demoCapitalUsdt) + "/corretora · simultâneas " + esc(e.maxConcurrent) + " · usado hoje " + fmt(e.usedTodayUsdt, 2) + " USDT</p>" +
      '<div class="rowbtn"><button class="btn" type="button" data-j25r="save">Guardar</button></div></details>' +
      '<div class="j25-cols"><div><p class="lbl">Critérios da melhor rota agora' + (top ? " · " + esc(top.symbol) + " " + exn(top.buyExchange) + "→" + exn(top.sellExchange) : "") + "</p>" + crit + "</div>" +
      '<div><p class="lbl">Pedidos de aprovação</p>' + (aps ? '<ul class="j25-aps">' + aps + "</ul>" : '<p class="j25-muted">' + (j.mode === "semiautomatico" ? "Nenhum pedido pendente." : "Só no modo semiautomático.") + "</p>") + "</div></div>" +
      '<div class="j25-cols"><div><p class="lbl">Atividade</p><ul class="j25-act">' + (act || '<li class="j25-muted">sem atividade</li>') + "</ul></div>" +
      '<div><p class="lbl">Histórico de execução (Autobot)</p><ul class="j25-act">' + (hist || '<li class="j25-muted">sem execuções</li>') + "</ul></div></div>";
    box.hidden = false;
  }
  function collect() {
    var box = $("j25Ab"), o = {};
    [].forEach.call(box.querySelectorAll("[data-j25f]"), function (i) { var k = i.dataset.j25f; if (i.type === "checkbox") o[k] = i.checked; else o[k] = i.value === "" ? null : Number(i.value); });
    var ex = [].filter.call(box.querySelectorAll("[data-j25x]"), function (i) { return i.checked; }).map(function (i) { return i.dataset.j25x; });
    var all = box.querySelectorAll("[data-j25x]").length; o.exchanges = ex.length === all ? [] : ex;
    var sb = [].filter.call(box.querySelectorAll("[data-j25s]"), function (i) { return i.checked; }).map(function (i) { return i.dataset.j25s; });
    var alls = box.querySelectorAll("[data-j25s]").length; o.stables = sb.length === alls ? [] : sb;
    for (var k in o) if (o[k] === null && ["amount", "intervalSec", "maxDailyUsdt", "minSpreadPct", "minProfitUsdt"].indexOf(k) >= 0) delete o[k];
    return o;
  }
  function bindAb() {
    var box = $("j25Ab"); if (!box || box.dataset.bound) return; box.dataset.bound = "1";
    box.addEventListener("toggle", function (e) { if (e.target.classList && e.target.classList.contains("j25-det")) st.form = e.target.open; }, true);
    box.addEventListener("click", function (e) {
      var m = e.target.closest("[data-j25m]");
      if (m) { if (m.dataset.j25m === "automatico" && !confirm("Modo automático: executa sozinho em SIMULAÇÃO/LIVE-DEMO quando todos os critérios passam. Continuar?")) return; call("POST", "/api/autobot25", { mode25: m.dataset.j25m }).then(function (j) { renderAb(j); pullAb(true); }, function (er) { toast("✖ " + er.message); }); return; }
      var a = e.target.closest("[data-j25a]");
      if (a) { a.disabled = true; call("POST", "/api/autobot25/approvals/" + encodeURIComponent(a.dataset.id), { decision: a.dataset.j25a }).then(function (j) { if (j.opId) showOp(j.opId, j.op); else toast(j.ok ? "Pedido " + (a.dataset.j25a === "aprovar" ? "aprovado" : "rejeitado") : "✖ " + (j.message || j.error)); pullAb(true); }, function (er) { toast("✖ " + er.message); pullAb(true); }); return; }
      var r = e.target.closest("[data-j25r]");
      if (r && r.dataset.j25r === "save") { r.disabled = true; call("POST", "/api/autobot25", collect()).then(function (j) { toast("Configuração guardada"); renderAb(j); pullAb(true); }, function (er) { toast("✖ " + er.message); }).then(function () { r.disabled = false; }); return; }
      if (r && r.dataset.j25r === "resume") { call("POST", "/api/autobot/control", { action: "resume" }).then(function () { pullAb(true); pullEmg(); }, function (er) { toast("✖ " + er.message); }); return; }
      var h = e.target.closest("[data-j25op]"); if (h) showOp(h.dataset.j25op);
    });
  }
  function pullAb(force) {
    var box = $("j25Ab"); if (!box) return;
    if (!owner()) { box.hidden = true; return; }
    if (document.hidden || st.busyA || (!force && Date.now() - st.lastA < 5000)) return;
    if (box.contains(document.activeElement) && document.activeElement.tagName === "INPUT" && !force) return;   // não apaga o que se está a escrever
    st.busyA = true;
    call("GET", "/api/autobot25").then(function (j) { st.lastA = Date.now(); renderAb(j); }, function (e) { box.innerHTML = '<h3>Autobot · modo de operação <span class="j24-tag j24-tag--na">INDISPONÍVEL</span></h3><p class="j25-muted">' + esc(e.message) + "</p>"; box.hidden = false; }).then(function () { st.busyA = false; });
  }

  function tick() { pullEmg(); pullAb(false); }
  function boot() {
    ensureEmg(); bindAb();
    tick(); setInterval(tick, 5000);
    document.addEventListener("visibilitychange", function () { if (!document.hidden) tick(); });
    var t = $("srvTok"); if (t) t.addEventListener("change", function () { pullEmg(); pullAb(true); });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot); else boot();
  // ganchos usados pelo index.html: confirmação + execução por etapas (só dono)
  window.JET7_UI25 = { version: "2.5.0", owner: owner, confirm: function (o) { if (!owner()) return false; openConfirm(o); return true; }, showOp: showOp, tick: tick };
})();
