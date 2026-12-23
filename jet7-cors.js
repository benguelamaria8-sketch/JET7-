'use strict';
// JET7 2.4.0 — CORS configurável (substitui o '*' por omissão)
// CORS_ORIGINS=https://a.com,https://b.com  (ALLOWED_ORIGINS da 2.x continua a ser lido como alternativa)
// Por omissão: a própria origem do Render (RENDER_EXTERNAL_URL / SELF_URL) + pedidos da mesma origem
// (a PWA é servida pelo próprio servidor, por isso continua a funcionar sem configurar nada).
// '*' explícito continua a ser possível, mas tem de ser escrito de propósito.

const normOrigin = s => { try { const u = new URL(String(s).trim()); return (u.protocol + '//' + u.host).toLowerCase(); } catch (e) { return null; } };

function parseOrigins(env = process.env) {
  const raw = String(env.CORS_ORIGINS ?? env.ALLOWED_ORIGINS ?? '').trim();
  const list = raw ? raw.split(',').map(s => s.trim()).filter(Boolean) : [];
  const any = list.includes('*');
  const set = new Set(list.filter(s => s !== '*').map(normOrigin).filter(Boolean));
  for (const k of ['RENDER_EXTERNAL_URL', 'SELF_URL']) { const o = env[k] && normOrigin(env[k]); if (o) set.add(o); }
  return { any, origins: [...set], source: env.CORS_ORIGINS != null ? 'CORS_ORIGINS' : (env.ALLOWED_ORIGINS != null ? 'ALLOWED_ORIGINS' : 'omissão') };
}
// mesma origem: o Origin do browser coincide com o host do pedido (atrás do proxy do Render vale x-forwarded-host/proto)
function sameOrigin(origin, req) {
  const o = normOrigin(origin); if (!o || !req || !req.headers) return false;
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
  if (!host) return false;
  return o.replace(/^https?:\/\//, '') === host;
}
function isAllowed(origin, req, cfg) {
  if (!origin) return true;                    // pedidos sem Origin (curl, servidor-servidor, navegação) não são CORS
  if (cfg.any) return true;
  const o = normOrigin(origin);
  if (o && cfg.origins.includes(o)) return true;
  return sameOrigin(origin, req);
}
// delegate para o pacote `cors`: cors(corsDelegate(cfg))
function corsDelegate(cfg) {
  return (req, cb) => {
    const origin = req.headers && req.headers.origin;
    const ok = isAllowed(origin, req, cfg);
    cb(null, { origin: ok ? (cfg.any ? true : origin || false) : false, credentials: false, maxAge: 600 });
  };
}
module.exports = { parseOrigins, isAllowed, sameOrigin, corsDelegate, normOrigin };
