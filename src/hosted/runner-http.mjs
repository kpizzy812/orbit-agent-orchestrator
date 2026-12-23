// HTTP face of the runner hub. Bind to loopback and put TLS in front of it.
import { appPath } from '../paths.mjs';
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const STATUS = { unauthorized: 401, revoked: 401, not_found: 404, invalid: 400, limit: 429, no_runner: 409, forbidden: 403 };
// Telegram uploads from the orchestrator (documents, photos) are base64 inside JSON.
const MAX_BODY = { tg: 64 * 1024 * 1024 };
const asset = (name) => appPath(name);

export function createRunnerHandler(hub, { publicUrl = '', appBundle = '' } = {}) {
  return async (req, res) => {
    const send = (code, body, type = 'application/json') => {
      res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
      res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    };
    try {
      const url = new URL(req.url, 'http://x');
      // Liveness for the platform proxy / Docker HEALTHCHECK. Says nothing about runners or tenants.
      if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/healthz') return send(200, { ok: true });
      if (req.method === 'GET' && url.pathname === '/runner.mjs') return send(200, readFileSync(asset('runner/orbit-runner.mjs')), 'text/javascript');
      if (req.method === 'GET' && url.pathname === '/install.sh') {
        return send(200, readFileSync(asset('scripts/install-runner.sh'), 'utf8').replaceAll('__GATEWAY__', publicUrl), 'text/x-shellscript');
      }
      // Optional: the orchestrator app (public export as .tar.gz) for runners without a git checkout.
      if (req.method === 'GET' && url.pathname === '/app.tar.gz') {
        if (!appBundle) return send(404, { error: 'not found' });
        // Streamed: this download is anonymous, and slow readers must not each hold a copy of the bundle in memory.
        const stream = createReadStream(appBundle);
        res.writeHead(200, { 'content-type': 'application/gzip', 'cache-control': 'no-store', 'content-length': statSync(appBundle).size });
        res.on('close', () => stream.destroy());
        stream.on('error', () => res.destroy()).pipe(res);
        return;
      }
      if (req.method !== 'POST' || !url.pathname.startsWith('/v1/runner/')) return send(404, { error: 'not found' });
      const op = url.pathname.slice('/v1/runner/'.length);
      const token = (req.headers.authorization || '').replace(/^Bearer /, '');
      // Authenticate before buffering: anonymous clients must not make the gateway hold large bodies.
      // Enrollment is the only anonymous call and it gets the smallest limit.
      if (op !== 'enroll') hub.authenticate(token);
      const limit = op === 'enroll' ? 16 * 1024 : MAX_BODY[op] || 1_000_000;
      if (Number(req.headers['content-length']) > limit) return send(413, { error: 'too large' });
      let raw = '';
      for await (const chunk of req) { raw += chunk; if (raw.length > limit) return send(413, { error: 'too large' }); }
      const body = raw ? JSON.parse(raw) : {};
      if (op === 'enroll') return send(200, hub.enroll(body.code, body));
      if (op === 'poll') return send(200, await hub.poll(token, { waitMs: Math.min(Number(body.waitMs) || 25_000, 30_000), ack: body.ack }));
      if (op === 'events') return send(200, hub.report(token, body.jobId, body.events, body.final));
      if (op === 'heartbeat') return send(200, hub.heartbeat(token, body.status));
      if (op === 'tg') return send(200, { result: await hub.telegram(token, body.method, body.payload) });
      return send(404, { error: 'not found' });
    } catch (error) {
      const code = STATUS[error.code] || 500;
      send(code, { error: code === 500 ? 'internal error' : error.message, code: error.code });
    }
  };
}
