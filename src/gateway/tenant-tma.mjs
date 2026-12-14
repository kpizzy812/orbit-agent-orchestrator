import { pathToFileURL } from 'node:url';
import { WEB_DIR } from '../paths.mjs';
import http from 'node:http';
import fs from 'node:fs';
import { validateInitData } from '../miniapp/tma-server.mjs';
import { sanitizeReadiness } from '../bot/readiness.mjs';
import { validateEndpoint } from './tenant-registry.mjs';

// A shared endpoint can serve all invited accounts without per-invite DNS work.
// A dedicated domain/port always excludes that account from the shared endpoint.
export function setupEndpoints(entries, env) {
  const shared = validateEndpoint({tmaDomain:env.AGY_SETUP_DOMAIN,
    tmaPort:env.AGY_SETUP_PORT === undefined ? undefined : Number(env.AGY_SETUP_PORT)});
  const ports = new Set(), domains = new Set();
  const routes = [];
  function reserve(config, owner) {
    if (!config.tmaDomain) return;
    if (ports.has(config.tmaPort) || domains.has(config.tmaDomain)) throw Error('Conflicting setup endpoint');
    ports.add(config.tmaPort);
    domains.add(config.tmaDomain);
    if (!owner?.disabled) routes.push({domain:config.tmaDomain, port:config.tmaPort, ownerId:owner?.telegramId});
  }
  reserve(shared);
  for (const entry of entries) reserve(entry, entry);
  return routes;
}

const files = new Map([
  ['/', ['setup.html','text/html']], ['/setup.js',['setup.js','text/javascript']],
  ['/checklist.js',['checklist.js','text/javascript']], ['/i18n.js',['i18n.js','text/javascript']], ['/setup.css',['setup.css','text/css']],
]);

// The only tenant HTTP API is read-only. No forwarding of initData, cookies,
// arbitrary paths, worker-supplied HTML or privileged Mini App sessions.
export function createSetupServer({domain, ownerId, token, lookup, status}) {
  const assets = new Map([...files].map(([route,[name,mime]]) => [route, {
    mime, data:fs.readFileSync(new URL(name, pathToFileURL(WEB_DIR + "/"))),
  }]));
  const server = http.createServer({maxHeaderSize: 16384, requestTimeout:10000}, async (req,res) => {
    function send(code, data = '{}', mime = 'application/json') {
      res.writeHead(code, {'cache-control':'no-store', 'content-type':`${mime}; charset=utf-8`,
        'referrer-policy':'no-referrer', 'x-content-type-options':'nosniff',
        'content-security-policy':"default-src 'none'; script-src 'self' https://telegram.org; style-src 'self'; connect-src 'self'; frame-ancestors https://web.telegram.org https://*.telegram.org; base-uri 'none'; form-action 'none'"});
      res.end(data);
    }
    try {
      if (req.method !== 'GET' || req.headers.host?.toLowerCase() !== domain) return send(404);
      const route = req.url.split('?')[0];
      const asset = assets.get(route);
      if (asset) return send(200, asset.data, asset.mime);
      if (req.url !== '/api/setup') return send(404);
      const auth = req.headers.authorization || '';
      const id = auth.startsWith('tma ') && validateInitData(auth.slice(4), token, Date.now(), 900)?.id;
      if (!Number.isSafeInteger(id) || id <= 0 || (ownerId && ownerId !== id)) return send(401);
      const user = lookup(id);
      if (!user || user.admin || user.disabled || (ownerId ? user.tmaDomain !== domain : user.tmaDomain)) return send(401);
      const result = await status(user);
      if (lookup(id) !== user) return send(401);
      send(200, JSON.stringify(sanitizeReadiness(result)));
    } catch { send(503); }
  });
  server.maxConnections = 64;
  return server;
}
