'use strict';
// JET7 2.5.0 — execução com etapas reais (10 etapas), operação assíncrona com id, persistência e recuperação.
// Este módulo NÃO fala com corretoras: recebe um "adaptador" (simulação LIVE-DEMO ou real) com as primitivas
// de cada etapa. Regras que o motor impõe, seja qual for o adaptador:
//  - em simulação cada etapa leva a marca "SIMULADO" (campo simulated + prefixo no detalhe);
//  - em real, «compra confirmada» e «venda confirmada» só ficam ok com confirmação da corretora (fetchOrder);
//  - nunca vende mais do que comprou (venda = min(planeado, comprado, disponível no destino));
//  - timeout por etapa; confirmação que não chega a tempo → cancelamento seguro e leitura da quantidade preenchida;
//  - emergência ativa antes de enviar a compra → cancela sem ordens; depois da compra → termina com segurança;
//  - idempotência por chave de operação (memória + armazenamento + verificação externa, ex.: fila existente).
const crypto = require('crypto');
const { EventEmitter } = require('events');

const STEPS = [
  { n: 1, id: 'start', label: 'Iniciada' },
  { n: 2, id: 'balance', label: 'Verificação de saldo' },
  { n: 3, id: 'buy_sent', label: 'Ordem de compra enviada' },
  { n: 4, id: 'buy_filled', label: 'Compra confirmada' },
  { n: 5, id: 'transfer', label: 'Transferência/movimentação necessária' },
  { n: 6, id: 'dest_ready', label: 'Ativo disponível no destino' },
  { n: 7, id: 'sell_sent', label: 'Ordem de venda enviada' },
  { n: 8, id: 'sell_filled', label: 'Venda confirmada' },
  { n: 9, id: 'result', label: 'Resultado calculado' },
  { n: 10, id: 'done', label: 'Concluída' }
];
const STEP_STATES = ['pendente', 'em_curso', 'ok', 'falhou', 'na'];
const STEP_STATE_LABEL = { pendente: 'pendente', em_curso: 'em curso', ok: 'ok', falhou: 'falhou', na: 'n.a.' };
// estados da operação
const OP_STATES = ['em_curso', 'concluida', 'parcial', 'cancelada', 'falhou', 'interrompida'];
const TERMINAL = new Set(['concluida', 'parcial', 'cancelada', 'falhou', 'interrompida']);
const iso = (t = Date.now()) => new Date(t).toISOString();
const clone = x => (x == null ? x : JSON.parse(JSON.stringify(x)));
const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const r8 = x => (x == null || !Number.isFinite(Number(x)) ? null : Math.round(Number(x) * 1e8) / 1e8);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const short = e => String((e && e.message) || e || 'erro').replace(/(apiKey|secret|signature|passphrase|token)=([^&\s"']+)/gi, '$1=***').slice(0, 240);

class StepTimeout extends Error { constructor(step, ms) { super(`etapa ${step} excedeu ${Math.round(ms / 1000)} s`); this.timeout = true; this.step = step; } }
async function withTimeout(p, ms, step) {
  let t; const to = new Promise((_, rej) => { t = setTimeout(() => rej(new StepTimeout(step, ms)), ms); });
  try { return await Promise.race([Promise.resolve().then(() => p), to]); } finally { clearTimeout(t); }
}

function newSteps() { return STEPS.map(s => ({ n: s.n, id: s.id, label: s.label, state: 'pendente', at: null, startedAt: null, detail: null, simulated: null })); }
function opIdFor() { return 'op25-' + Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex'); }
// chave de operação estável (rota + valor + janela de 10 s) quando o cliente não envia Idempotency-Key
function derivedKey({ buyExchange, sellExchange, symbol, amount }, now = Date.now(), bucketMs = 10000) {
  return 'auto-manual:' + [buyExchange, sellExchange, symbol, Number(amount)].join(':') + ':' + Math.floor(now / bucketMs);
}
function publicOp(op) {
  if (!op) return null;
  const o = clone(op);
  for (const s of o.steps || []) s.stateLabel = STEP_STATE_LABEL[s.state] || s.state;
  o.progress = { done: (o.steps || []).filter(s => ['ok', 'na', 'falhou'].includes(s.state)).length, total: STEPS.length };
  o.terminal = TERMINAL.has(o.state);
  return o;
}

/**
 * createOpManager({ store, log, now, maxMem, timeouts, emergency, externalKeyExists })
 *  store: { insertExecOp(op) -> op|null (null = chave já existe), updateExecOp(op), getExecOp(id), getExecOpByKey(key), listExecOps({states, limit}) }
 *         (jet7-pg-migrations / jet7-local-store; sem store = só memória)
 *  timeouts: { stepMs, confirmMs, pollMs }
 *  emergency(): true = paragem de emergência ativa
 *  externalKeyExists(key): async → true se a chave já existir noutra camada (ex.: fila jet7_sim_queue)
 */
function createOpManager({ store = null, log = console, maxMem = 50, timeouts = {}, emergency = () => false, externalKeyExists = null } = {}) {
  const T = { stepMs: 20000, confirmMs: 15000, pollMs: 1000, ...timeouts };
  const mem = new Map();                  // id -> op (últimas maxMem)
  const byKey = new Map();                // key -> id
  const bus = new EventEmitter(); bus.setMaxListeners(100);
  const cancelReq = new Set();
  let persistChain = Promise.resolve();

  const remember = op => {
    mem.set(op.id, op); if (op.key) byKey.set(op.key, op.id);
    if (mem.size > maxMem) for (const [id, o] of mem) { if (mem.size <= maxMem) break; if (TERMINAL.has(o.state)) { mem.delete(id); if (o.key && byKey.get(o.key) === id) byKey.delete(o.key); } }
  };
  const persist = op => {
    if (!store || !store.updateExecOp) return Promise.resolve();
    const snap = clone(op);
    persistChain = persistChain.then(() => store.updateExecOp(snap)).catch(e => { try { log.warn && log.warn('exec25 persist: ' + short(e)); } catch (er) {} });
    return persistChain;
  };
  const emit = op => { op.updatedAt = iso(); persist(op); bus.emit('op:' + op.id, publicOp(op)); bus.emit('any', publicOp(op)); };
  function setStep(op, n, state, detail, extra = {}) {
    const s = op.steps[n - 1]; if (!s) return;
    if (state === 'em_curso' && !s.startedAt) s.startedAt = iso();
    s.state = state; s.at = iso(); s.simulated = !!op.simulated;
    if (detail != null) s.detail = (op.simulated ? 'SIMULADO · ' : '') + String(detail).slice(0, 400);
    Object.assign(s, extra);
    emit(op);
  }
  // etapas que ficaram por fazer depois de uma falha/cancelamento: n.a. com o motivo (nunca fingidas como ok)
  function closeRest(op, fromN, why) { for (let n = fromN; n <= 9; n++) { const s = op.steps[n - 1]; if (s.state === 'pendente' || s.state === 'em_curso') { s.state = 'na'; s.at = iso(); s.simulated = !!op.simulated; s.detail = (op.simulated ? 'SIMULADO · ' : '') + 'não executada — ' + why; } } }
  function finish(op, state, detail, result) {
    op.state = state; op.finishedAt = iso(); if (result) op.result = { ...(op.result || {}), ...result };
    const okish = state === 'concluida' || state === 'parcial';
    setStep(op, 10, okish ? 'ok' : 'falhou', detail);
    cancelReq.delete(op.id);
    return op;
  }

  async function keyTaken(key) {
    if (!key) return null;
    if (byKey.has(key)) return mem.get(byKey.get(key)) || null;
    if (store && store.getExecOpByKey) { try { const o = await store.getExecOpByKey(key); if (o) return o; } catch (e) {} }
    if (externalKeyExists) { try { if (await externalKeyExists(key)) return { id: null, key, state: 'fila', external: true }; } catch (e) {} }
    return null;
  }

  // cria a operação (etapa 1 «iniciada» em curso). Devolve { op } ou { duplicate: true, op }
  async function create({ key, route, simulated = true, mode = 'LIVE_DEMO', source = 'manual', uid = '' }) {
    const prev = await keyTaken(key);
    if (prev) return { duplicate: true, op: publicOp(prev) };
    const op = { id: opIdFor(), key: key || null, uid, source, mode, simulated: !!simulated, label: simulated ? 'SIMULADO' : 'REAL', state: 'em_curso',
      route: clone(route), steps: newSteps(), createdAt: iso(), updatedAt: iso(), finishedAt: null, result: null, error: null, partial: false, cancelRequested: false };
    if (store && store.insertExecOp) {
      try { const ins = await store.insertExecOp(clone(op)); if (ins === null) { const o = store.getExecOpByKey ? await store.getExecOpByKey(key) : null; return { duplicate: true, op: publicOp(o || { key, state: 'existente' }) }; } }
      catch (e) { log.warn && log.warn('exec25 insert: ' + short(e)); }
    }
    remember(op);
    setStep(op, 1, 'em_curso', 'pedido recebido — a validar rota, lucro e risco');
    return { op: publicOp(op) };
  }

  // pedido de cancelamento seguro: antes da compra cancela; depois da compra termina com segurança (vende só o comprado)
  function requestCancel(id) {
    const op = mem.get(id); if (!op || TERMINAL.has(op.state)) return { ok: false, op: publicOp(op) };
    cancelReq.add(id); op.cancelRequested = true; emit(op);
    return { ok: true, op: publicOp(op) };
  }
  const stopNew = id => cancelReq.has(id) || !!emergency();

  // confirmação com polling até fechar ou expirar; em timeout → cancelamento seguro e quantidade final preenchida
  async function confirmLeg(op, n, adapter, side, order, planned) {
    const t0 = Date.now(); let last = null, done = false;
    const closed = x => x && !x.error && (['closed', 'canceled', 'expired', 'rejected'].includes(x.status) || (planned > 0 && num(x.filled) >= planned - 1e-12));
    while (Date.now() - t0 < T.confirmMs) {
      try { last = await withTimeout(adapter.confirm(side, order), T.stepMs, n); }
      catch (e) { last = { error: short(e) }; }
      if (closed(last)) { done = true; break; }
      await sleep(T.pollMs);
    }
    if (!done) {
      // cancelamento seguro: cancela o que ainda estiver aberto e lê a quantidade final (preenchida antes do cancelamento)
      let c = null;
      try { c = await withTimeout(adapter.cancel(side, order), T.stepMs, n); } catch (e) { c = { error: short(e) }; }
      const prev = last && !last.error ? last : { filled: 0 };
      last = c && !c.error ? { ...prev, ...c, cancelledAfterTimeout: true } : { ...prev, cancelError: (c && c.error) || 'sem resposta', confirmedBy: prev.confirmedBy || null };
    }
    return { ...last, timedOut: !done };
  }

  /**
   * run(id, adapter) — percorre as etapas 2..10. adapter:
   *  { simulated, checkBalance(), sendBuy(qty), confirm(side, order), cancel(side, order), transferNeeded(filled) -> null | { detail },
   *    doTransfer(plan), destination(filled) -> { available, detail }, sendSell(qty), result(fills), reconcile(fills) }
   *  plan: { qty } — quantidade planeada (base)
   */
  async function run(id, adapter, plan) {
    const op = mem.get(id); if (!op) throw new Error('operação desconhecida ' + id);
    const real = !op.simulated;
    const fills = { planned: num(plan.qty), filledBuy: 0, buyAvg: null, filledSell: 0, sellAvg: null, buyOrder: null, sellOrder: null, movements: [] };
    op.result = { planned: fills.planned };
    try {
      setStep(op, 1, 'ok', plan.startDetail || 'rota validada (lucro, risco e cotação frescos)');
      // 2) saldo
      setStep(op, 2, 'em_curso', 'a verificar saldos');
      let bal;
      try { bal = await withTimeout(adapter.checkBalance(fills.planned), T.stepMs, 2); } catch (e) { bal = { ok: false, detail: e.timeout ? e.message : short(e), timeout: !!e.timeout }; }
      if (!bal || !bal.ok) { setStep(op, 2, 'falhou', (bal && bal.detail) || 'saldo insuficiente'); closeRest(op, 3, 'saldo insuficiente/indisponível'); return finish(op, 'cancelada', 'cancelada sem ordens: ' + ((bal && bal.detail) || 'saldo insuficiente'), { netProfit: 0, reason: bal && bal.timeout ? 'timeout_saldo' : 'saldo' }); }
      if (bal.qty != null && bal.qty < fills.planned) fills.planned = num(bal.qty);
      if (bal.movements) fills.movements.push(...bal.movements);
      setStep(op, 2, 'ok', bal.detail || 'saldo suficiente');
      // emergência / cancelamento antes de qualquer ordem
      if (stopNew(id)) { const why = emergency() ? 'paragem de emergência ativa' : 'cancelada pelo utilizador'; setStep(op, 3, 'falhou', why + ' — nenhuma ordem enviada'); closeRest(op, 4, why); return finish(op, 'cancelada', 'cancelada antes de ordens (' + why + ')', { netProfit: 0, reason: emergency() ? 'emergencia' : 'cancelada' }); }
      // 3) compra enviada
      setStep(op, 3, 'em_curso', `a enviar compra de ${r8(fills.planned)}`);
      let bo;
      try { bo = await withTimeout(adapter.sendBuy(fills.planned), T.stepMs, 3); }
      catch (e) {
        // não se sabe se a ordem chegou: cancelamento seguro pelo id de cliente e reconciliação
        let c = null; try { c = await withTimeout(adapter.cancel('buy', { clientOrderId: e.clientOrderId || (adapter.clientOrderId && adapter.clientOrderId('buy')) }), T.stepMs, 3); } catch (er) { c = { error: short(er) }; }
        const f = c && !c.error ? num(c.filled) : 0;
        setStep(op, 3, 'falhou', (e.timeout ? e.message : short(e)) + (c && !c.error ? ` · cancelamento seguro: preenchido ${r8(f)}` : ' · cancelamento: ' + ((c && c.error) || 'sem resposta')));
        if (f > 0) { fills.filledBuy = f; fills.buyAvg = c.average || null; op.partial = true; }
        else { closeRest(op, 4, 'falha ao enviar a compra'); const rc = await safeReconcile(adapter, fills); return finish(op, 'falhou', 'falhou ao enviar a compra — sem posição aberta' + (rc ? ' · ' + rc : ''), { netProfit: 0, reason: e.timeout ? 'timeout_compra' : 'erro_compra' }); }
      }
      if (bo) { fills.buyOrder = bo.order || null; setStep(op, 3, 'ok', bo.detail || 'compra enviada', { orderId: bo.order && bo.order.id || null }); }
      // 4) compra confirmada
      if (bo) {
        setStep(op, 4, 'em_curso', 'a aguardar confirmação da compra');
        const c = await confirmLeg(op, 4, adapter, 'buy', bo.order, fills.planned);
        const filled = num(c.filled, 0);
        if (real && c.confirmedBy !== 'fetchOrder') {
          setStep(op, 4, 'falhou', 'sem confirmação da corretora (fetchOrder) — não marcado como ok' + (c.cancelError ? ' · cancelamento: ' + c.cancelError : ''));
          fills.filledBuy = filled; op.partial = filled > 0;
          if (!(filled > 0)) { closeRest(op, 5, 'compra não confirmada'); const rc = await safeReconcile(adapter, fills); return finish(op, 'falhou', 'compra não confirmada pela corretora' + (rc ? ' · ' + rc : ''), { netProfit: 0, reason: 'sem_confirmacao' }); }
        } else if (!(filled > 0)) {
          setStep(op, 4, 'falhou', (c.timedOut ? 'tempo de confirmação esgotado; ordem cancelada com segurança' : 'compra não preenchida') + ' — preenchido 0');
          closeRest(op, 5, 'compra não preenchida'); const rc = await safeReconcile(adapter, fills);
          return finish(op, 'cancelada', 'cancelada sem perda: compra não preenchida' + (rc ? ' · ' + rc : ''), { netProfit: 0, reason: c.timedOut ? 'timeout_compra' : 'nao_preenchida' });
        } else {
          fills.filledBuy = filled; fills.buyAvg = num(c.average, null) || null;
          const part = filled < fills.planned * (1 - 1e-6);
          if (part) op.partial = true;
          setStep(op, 4, 'ok', `${part ? 'PARCIAL: ' : ''}preenchido ${r8(filled)} de ${r8(fills.planned)} @ ${c.average != null ? r8(c.average) : '—'}` + (c.timedOut ? ' (resto cancelado após timeout)' : '') + (real ? ' · confirmado por fetchOrder' : ''), { filled: r8(filled), confirmedBy: c.confirmedBy || null });
        }
      }
      if (!(fills.filledBuy > 0)) { closeRest(op, 5, 'sem quantidade comprada'); return finish(op, 'falhou', 'sem quantidade comprada', { netProfit: 0 }); }
      // 5) transferência / movimentação
      let tr = null;
      try { tr = adapter.transferNeeded ? await withTimeout(adapter.transferNeeded(fills.filledBuy), T.stepMs, 5) : null; } catch (e) { tr = { error: short(e) }; }
      if (tr && tr.error) setStep(op, 5, 'falhou', tr.error);
      else if (!tr) setStep(op, 5, 'na', (adapter.transferNaDetail && adapter.transferNaDetail()) || 'não aplicável — rota simultânea: o ativo já está na corretora de venda');
      else {
        setStep(op, 5, 'em_curso', tr.detail || 'a movimentar');
        try { const m = await withTimeout(adapter.doTransfer(tr), T.stepMs, 5); fills.movements.push(...(m.movements || [])); setStep(op, 5, m.ok === false ? 'falhou' : 'ok', m.detail || 'movimentação concluída'); }
        catch (e) { setStep(op, 5, 'falhou', e.timeout ? e.message : short(e)); }
      }
      // 6) ativo disponível no destino
      setStep(op, 6, 'em_curso', 'a verificar o ativo na corretora de venda');
      let dest;
      try { dest = await withTimeout(adapter.destination(fills.filledBuy), T.stepMs, 6); } catch (e) { dest = { available: 0, detail: e.timeout ? e.message : short(e) }; }
      const avail = num(dest && dest.available, 0);
      // REGRA: nunca vender mais do que se comprou (nem mais do que existe no destino)
      const sellQty = Math.min(fills.planned, fills.filledBuy, avail);
      if (!(sellQty > 0)) {
        setStep(op, 6, 'falhou', (dest && dest.detail) || 'ativo indisponível no destino');
        closeRest(op, 7, 'ativo indisponível no destino — posição mantida'); const rc = await safeReconcile(adapter, fills);
        const res = await safeResult(adapter, fills);
        return finish(op, 'parcial', `comprado ${r8(fills.filledBuy)} mantido em carteira (sem venda)` + (rc ? ' · ' + rc : ''), { ...res, reason: 'destino_indisponivel', held: r8(fills.filledBuy) });
      }
      setStep(op, 6, 'ok', (dest && dest.detail) || `disponível ${r8(avail)}`);
      // emergência depois da compra: não abre nada novo, mas fecha a posição já aberta com segurança
      const finishingSafely = stopNew(id);
      // 7) venda enviada
      setStep(op, 7, 'em_curso', `a enviar venda de ${r8(sellQty)}` + (finishingSafely ? ' (a terminar com segurança)' : ''));
      let so;
      try { so = await withTimeout(adapter.sendSell(sellQty), T.stepMs, 7); }
      catch (e) {
        let c = null; try { c = await withTimeout(adapter.cancel('sell', { clientOrderId: e.clientOrderId || (adapter.clientOrderId && adapter.clientOrderId('sell')) }), T.stepMs, 7); } catch (er) { c = { error: short(er) }; }
        const f = c && !c.error ? num(c.filled) : 0;
        setStep(op, 7, 'falhou', (e.timeout ? e.message : short(e)) + (c && !c.error ? ` · cancelamento seguro: vendido ${r8(f)}` : ''));
        fills.filledSell = f; fills.sellAvg = c && c.average || null; op.partial = true;
      }
      if (so) { fills.sellOrder = so.order || null; setStep(op, 7, 'ok', (so.detail || 'venda enviada') + (finishingSafely ? ' · emergência/cancelamento: a fechar a posição aberta' : ''), { orderId: so.order && so.order.id || null, qty: r8(sellQty) }); }
      // 8) venda confirmada
      if (so) {
        setStep(op, 8, 'em_curso', 'a aguardar confirmação da venda');
        const c = await confirmLeg(op, 8, adapter, 'sell', so.order, sellQty);
        const filled = Math.min(num(c.filled, 0), fills.filledBuy);
        fills.filledSell = filled; fills.sellAvg = num(c.average, null) || null;
        if (real && c.confirmedBy !== 'fetchOrder') { setStep(op, 8, 'falhou', 'sem confirmação da corretora (fetchOrder) — não marcado como ok'); op.partial = true; }
        else if (!(filled > 0)) { setStep(op, 8, 'falhou', (c.timedOut ? 'tempo esgotado; venda cancelada com segurança' : 'venda não preenchida') + ` — ${r8(fills.filledBuy)} mantido em carteira`); op.partial = true; }
        else {
          const part = filled < fills.filledBuy * (1 - 1e-6);
          if (part) op.partial = true;
          setStep(op, 8, 'ok', `${part ? 'PARCIAL: ' : ''}vendido ${r8(filled)} de ${r8(sellQty)} @ ${c.average != null ? r8(c.average) : '—'}` + (part ? ` · resto ${r8(fills.filledBuy - filled)} mantido` : '') + (real ? ' · confirmado por fetchOrder' : ''), { filled: r8(filled), confirmedBy: c.confirmedBy || null });
        }
      } else if (op.steps[7].state === 'pendente') setStep(op, 8, 'na', 'venda não enviada');
      // 9) resultado
      setStep(op, 9, 'em_curso', 'a calcular o resultado');
      const res = await safeResult(adapter, fills);
      setStep(op, 9, res.error ? 'falhou' : 'ok', res.detail || (res.error ? res.error : `líquido ${r8(res.netProfit)}`), { netProfit: r8(res.netProfit) });
      // 10) reconciliação de saldos + conclusão
      const rc = await safeReconcile(adapter, fills);
      const partial = op.partial || fills.filledSell < fills.filledBuy * (1 - 1e-6);
      return finish(op, partial ? 'parcial' : 'concluida', (partial ? 'concluída com execução parcial' : 'concluída') + (rc ? ' · ' + rc : ''),
        { ...res, filledBuy: r8(fills.filledBuy), filledSell: r8(fills.filledSell), buyAvg: r8(fills.buyAvg), sellAvg: r8(fills.sellAvg), held: r8(Math.max(0, fills.filledBuy - fills.filledSell)), movements: fills.movements });
    } catch (e) {
      op.error = short(e);
      const cur = op.steps.find(s => s.state === 'em_curso'); if (cur) { cur.state = 'falhou'; cur.at = iso(); cur.detail = (op.simulated ? 'SIMULADO · ' : '') + op.error; }
      closeRest(op, 2, 'erro interno: ' + op.error);
      return finish(op, 'falhou', 'erro: ' + op.error, { netProfit: 0 });
    }
  }
  async function safeResult(adapter, fills) {
    try { const r = await withTimeout(adapter.result(fills), T.stepMs, 9); return { netProfit: num(r.netProfit, 0), ...r }; }
    catch (e) { return { netProfit: 0, error: short(e), detail: 'resultado indisponível: ' + short(e) }; }
  }
  async function safeReconcile(adapter, fills) {
    if (!adapter.reconcile) return '';
    try { const r = await withTimeout(adapter.reconcile(fills), T.stepMs, 10); return r && r.detail ? 'reconciliação: ' + r.detail : ''; }
    catch (e) { return 'reconciliação falhou: ' + short(e); }
  }

  // fecha uma operação que não chegou a percorrer as etapas (bloqueio do Shield, sem lucro após recálculos, duplicada...)
  function abort(id, reason, { state = 'cancelada', stepN = 1, result = null } = {}) {
    const op = mem.get(id); if (!op || TERMINAL.has(op.state)) return publicOp(op);
    setStep(op, stepN, 'falhou', reason);
    closeRest(op, stepN + 1, reason);
    finish(op, state, state === 'cancelada' ? 'cancelada sem ordens: ' + reason : reason, { netProfit: 0, ...(result || {}) });
    return publicOp(op);
  }
  function note(id, n, detail) { const op = mem.get(id); if (!op || TERMINAL.has(op.state)) return; const s = op.steps[n - 1]; if (s && s.state !== 'ok') setStep(op, n, s.state === 'pendente' ? 'em_curso' : s.state, detail); }

  async function get(id) {
    if (mem.has(id)) return publicOp(mem.get(id));
    if (store && store.getExecOp) { try { return publicOp(await store.getExecOp(id)); } catch (e) {} }
    return null;
  }
  async function list({ limit = 20 } = {}) {
    const out = new Map();
    for (const o of [...mem.values()].reverse()) out.set(o.id, publicOp(o));
    if (store && store.listExecOps && out.size < limit) { try { for (const o of await store.listExecOps({ limit })) if (!out.has(o.id)) out.set(o.id, publicOp(o)); } catch (e) {} }
    return [...out.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, limit);
  }
  const inFlight = () => [...mem.values()].filter(o => !TERMINAL.has(o.state)).map(publicOp);
  // no arranque: operações que ficaram «em curso» (servidor caiu) — simulação: interrompida sem reexecutar; real: marcada para reconciliar
  async function recover() {
    const out = { simInterrupted: 0, realFlagged: 0 };
    if (!store || !store.listExecOps) return out;
    let open = [];
    try { open = await store.listExecOps({ states: ['em_curso'], limit: 200 }); } catch (e) { return { ...out, error: short(e) }; }
    for (const o of open) {
      const cur = o.steps.find(s => s.state === 'em_curso');
      if (cur) { cur.state = 'falhou'; cur.at = iso(); cur.detail = (o.simulated ? 'SIMULADO · ' : '') + 'interrompida por reinício do servidor'; }
      for (const s of o.steps) if (s.state === 'pendente' && s.n < 10) { s.state = 'na'; s.at = iso(); s.detail = (o.simulated ? 'SIMULADO · ' : '') + 'não executada — servidor reiniciou'; }
      const st = o.steps[9]; st.state = 'falhou'; st.at = iso();
      if (o.simulated) { st.detail = 'SIMULADO · interrompida (reinício): nenhuma ordem real; não reexecutada'; o.state = 'interrompida'; out.simInterrupted++; }
      else { st.detail = 'interrompida (reinício): ordens reais podem existir — reconciliar com a corretora (fila jet7_sim_queue) antes de continuar'; o.state = 'interrompida'; o.needsReconcile = true; out.realFlagged++; }
      o.finishedAt = iso(); o.updatedAt = iso();
      try { await store.updateExecOp(o); } catch (e) {}
      remember(o);
    }
    return out;
  }
  const subscribe = (id, fn) => { bus.on('op:' + id, fn); return () => bus.off('op:' + id, fn); };
  const onAny = fn => { bus.on('any', fn); return () => bus.off('any', fn); };
  return { create, run, abort, note, get, list, inFlight, recover, requestCancel, subscribe, onAny, flush: () => persistChain, timeouts: T, _mem: mem };
}

module.exports = { STEPS, STEP_STATES, STEP_STATE_LABEL, OP_STATES, TERMINAL, createOpManager, derivedKey, publicOp, withTimeout, StepTimeout, newSteps };
