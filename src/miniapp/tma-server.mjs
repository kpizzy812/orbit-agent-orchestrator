import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { gzip } from 'node:zlib';
import { createHash, createHmac, timingSafeEqual, randomBytes } from 'node:crypto';
import { t } from '../i18n.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};
const TEXT = /^(?:text\/|application\/json|image\/svg)/;
const packed = (req, type, size) => size > 1024 && TEXT.test(type) && /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
const MAX_AGE_SEC = 24 * 3600;
const MAX_BODY = 64 * 1024;
const MAX_UPLOAD = 20 * 1024 * 1024;

/** Validate Telegram Mini App initData. Returns the user object or null. */
export function validateInitData(initData, botToken, now = Date.now(), maxAge = MAX_AGE_SEC) {
  if (!initData || typeof initData !== 'string') return null;
  const params = new URLSearchParams(initData);
  if (new Set(params.keys()).size !== params.size || !botToken) return null;
  const hash = params.get('hash');
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return null;
  params.delete('hash');
  const check = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const expected = createHmac('sha256', secret).update(check).digest();
  const given = Buffer.from(hash, 'hex');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const authDate = Number(params.get('auth_date'));
  if (!Number.isSafeInteger(authDate) || authDate <= 0 || authDate > now / 1000 + 30 || now / 1000 - authDate > maxAge) return null;
  try {
    return JSON.parse(params.get('user') || 'null');
  } catch {
    return null;
  }
}

function readRaw(req, limit = MAX_UPLOAD) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) return reject(Object.assign(new Error(t('The file is too large (limit {mb} MB)', { mb: Math.floor(limit / 1_048_576) })), { status: 413 }));
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error(t('The file is too large (limit {mb} MB)', { mb: Math.floor(limit / 1_048_576) })), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('payload too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(Object.assign(new Error('bad json'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

/**
 * api: {
 *   snapshot(), chats(project, agent), transcript(convId, project, agent, jobId),
 *   send(text), stop(), select({ project, agent, conv, newChat })
 * }
 */
export function createTmaServer({ botToken, ownerId, webDir, api }) {
  const root = path.resolve(webDir);

  const json = (res, status, body) => {
    const data = JSON.stringify(body);
    const send = (out, extra = {}) => {
      if (res.destroyed) return;
      res.writeHead(status, { 'content-type': MIME['.json'], 'cache-control': 'no-store', 'content-length': Buffer.byteLength(out), ...extra });
      res.end(out);
    };
    // Lists and transcripts are polled over a phone network. Nothing secret is mixed with attacker-chosen text in them.
    if (status !== 200 || !packed(res.req, MIME['.json'], data.length)) return send(data);
    gzip(data, { level: 4 }, (error, out) => (error ? send(data) : send(out, { 'content-encoding': 'gzip', vary: 'accept-encoding' })));
  };

  // One owner per server. No cookies or Telegram initData in an external browser.
  let pending, browser;
  const nonce = () => randomBytes(32).toString('base64url');
  async function handleApi(req, res, url) {
    const started = performance.now();
    const auth = String(req.headers.authorization || '');
    const route = `${req.method} ${url.pathname}`;
    const q = url.searchParams;
    const rtcRequest = async (owner, alive) => {
      if (!api.rtc || !alive()) return json(res, 403, {error:'RTC disabled'});
      if (route.endsWith('/close')) {
        const body = await readBody(req);
        if (!alive()) return denied();
        if (typeof body?.rtcId === 'string') api.rtc.close(owner, body.rtcId);
        return json(res, 200, {ok:true});
      }
      const offer = await readBody(req);
      if (!alive()) return denied();
      const answer = await api.rtc.offer(owner, offer, alive);
      return json(res, 200, answer);
    };
    // Separate browser credentials, tabs and call lifetimes. Never persist auth data.
    const callKey = id => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id)
      ? createHmac('sha256', botToken).update(auth).update(':').update(id).digest('hex') : undefined;
    const interruptVoice = async browserOnly => {
      const {callId,target,seq} = await readBody(req);
      const key = callKey(callId);
      if (key && typeof target === 'string' && target.length <= 256 && (!browserOnly || target === 'orchestrator')) {
        api.interruptVoice?.(key,target,seq);
      }
      return json(res,200,{ok:true});
    };
    const replay = async (alive = () => true) => {
      const body = await readBody(req);
      if (!alive()) return denied();
      const audio = await api.replay(body);
      if (!alive()) return denied();
      res.writeHead(200, { 'content-type':'audio/wav', 'content-length':audio.length,
        'cache-control':'private, no-store', 'x-content-type-options':'nosniff' });
      res.end(audio);
    };
    const endCall = async () => {
      const key = callKey((await readBody(req)).callId);
      if (key) api.endCall?.(key);
      return json(res,200,{ok:true});
    };
    const denied = () => json(res, 401, { error: 'unauthorized' });
    const attachmentRoute = route === 'POST /api/attach' || route === 'POST /api/attach/discard';
    const attachment = async (scope, alive = () => true) => {
      if (route.endsWith('/discard')) {
        const { ids } = await readBody(req);
        if (!alive()) return denied();
        return json(res, 200, await api.discardAttachments(ids, scope));
      }
      let name = '';
      try { name = decodeURIComponent(String(req.headers['x-file-name'] || '')); } catch { /* default name */ }
      const data = await readRaw(req);
      if (!alive()) return denied();
      return json(res, 200, await api.attach({ name, data }, scope));
    };
    const valid = entry => entry && entry.until > Date.now() && entry.generation && entry.generation === api.voiceGeneration?.();
    try {
      if (url.pathname.startsWith('/api/voice/shortcut')) {
        if (!api.jarvis?.authorized(auth)) return denied();
        const audio = /^GET \/api\/voice\/shortcut\/audio\/([\w-]{43})$/.exec(route);
        if (!audio && route !== 'POST /api/voice/shortcut') return json(res,404,{error:'not found'});
        const wantsAudio = ['audio','mp3'].includes(q.get('format')) || /(?:^|,)\s*audio\/(?:\*|wav|mpeg|mp3)(?:\s*[,;]|$)/i.test(req.headers.accept || '');
        try {
          const result = audio ? await api.jarvis.sound(auth,audio[1]) : await api.jarvis.ask(auth,await readBody(req),wantsAudio,started);
          if (!Buffer.isBuffer(result)) return json(res,200,result);
          const wav=result.toString('ascii',0,4)==='RIFF';
          res.writeHead(200,{'content-type':wav?'audio/wav':'audio/mpeg','content-length':result.length,
            'cache-control':'private, no-store','content-disposition':`inline; filename="reply.${wav?'wav':'mp3'}"`});
          return res.end(result);
        } catch (error) {
          return json(res,error.status || 503,{error:error.status ? error.message : t('Voice service unavailable')});
        }
      }
      if (route === 'POST /api/orchestra/exchange') {
        if (!valid(pending) || auth !== `Ticket ${pending.token}`) return denied();
        pending = null;
        if (browser) api.rtc?.close(browser);
        browser = { uploadScope:Symbol(), token:nonce(), until:Date.now()+3600000, generation:api.voiceGeneration(), turns:new Set() };
        return json(res, 200, { token:browser.token });
      }
      if (auth.startsWith('Voice ')) {
        const call = browser;
        const alive = () => call === browser && valid(call);
        if (!alive() || auth !== `Voice ${call.token}`) return denied();
        if (attachmentRoute) return await attachment(call.uploadScope, alive);
        if (route === 'POST /api/orchestra/rtc' || route === 'POST /api/orchestra/rtc/close') return await rtcRequest(call, alive);
        if (route === 'POST /api/orchestra/replay') return await replay(alive);
        const allowed = e => alive() && e.target === 'orchestrator' && call.turns.has(e.turn);
        if (route === 'GET /api/orchestra/stream') return api.voiceStream.subscribe(req, res, allowed);
        if (route === 'GET /api/orchestra') {
          const { enabled, serverSpeech, events, rtc, fish, fishStreet } = await api.orchestra();
          return json(res, 200, { enabled, serverSpeech, rtc, fish, fishStreet, sessions:[], events:events.filter(allowed) });
        }
        if (route === 'POST /api/orchestra/stt') return json(res, 200, await api.transcribe(req));
        if (route === 'POST /api/orchestra/interrupt') return await interruptVoice(true);
        if (route === 'POST /api/orchestra/end') return await endCall();
        if (route !== 'POST /api/orchestra') return denied();
        const body = await readBody(req);
        if (!alive() || !Array.isArray(body.targets) || body.targets.length !== 1 || body.targets[0] !== 'orchestrator') return denied();
        const result = await api.talk({ targets:['orchestrator'], text:body.text, attachments:body.attachments, seq:body.seq, requestId:body.requestId, callId:callKey(body.callId) },api.rtc?.claim?.(call,body.text), call.uploadScope);
        if (result.turn) call.turns.add(result.turn);
        if (call.turns.size > 256) call.turns.delete(call.turns.values().next().value);
        return json(res, 200, result);
      }
      const user = auth.startsWith('tma ') ? validateInitData(auth.slice(4), botToken) : null;
      if (!user || user.id !== ownerId) return denied();
      if (attachmentRoute) return await attachment();
      switch (route) {
        case 'POST /api/orchestra/mode': {
          const body = await readBody(req);
          return json(res, 200, api.setSoulMode(body?.mode));
        }
        case 'POST /api/orchestra/replay': return await replay();
        case 'POST /api/orchestra/rtc':
        case 'POST /api/orchestra/rtc/close': {
          const generation = api.voiceGeneration?.();
          const expiry = (Number(new URLSearchParams(auth.slice(4)).get('auth_date')) + MAX_AGE_SEC) * 1000;
          return await rtcRequest('tma', () => generation && api.voiceGeneration?.() === generation && Date.now() < expiry);
        }
        case 'POST /api/orchestra/ticket': {
          const generation = api.voiceGeneration?.();
          if (!generation) return json(res, 409, {error:t('Orchestrator is disabled')});
          pending = { token:nonce(), generation, until:Date.now()+60000 };
          return json(res, 200, { ticket:pending.token });
        }
        case 'GET /api/orchestra/stream':
          if (!api.voiceStream) return json(res, 503, { error: 'voice stream unavailable' });
          return api.voiceStream.subscribe(req, res);
        case 'POST /api/orchestra/stt':
          return json(res, 200, await api.transcribe(req));
        case 'GET /api/orchestra/live':
          return json(res, 200, api.live ? api.live.status() : { available: false, reason: 'key' });
        case 'POST /api/orchestra/live/session':
        case 'POST /api/orchestra/live/ask':
        case 'POST /api/orchestra/live/video':
        case 'POST /api/orchestra/live/beat':
        case 'POST /api/orchestra/live/end': {
          if (!api.live) return json(res, 503, { error: 'GPT-Live is not configured' });
          const body = await readBody(req);
          const action = { session: 'start', ask: 'ask', video: 'setVideo', beat: 'beat', end: 'end' }[route.slice(route.lastIndexOf('/') + 1)];
          return json(res, 200, await api.live[action](body));
        }
        case 'GET /api/orchestra':
          return json(res, 200, await api.orchestra());
        case 'POST /api/orchestra/interrupt': return await interruptVoice(false);
        case 'POST /api/orchestra/end': return await endCall();
        case 'POST /api/orchestra': {
          const body = await readBody(req);
          return json(res, 200, await api.talk({...body,callId:callKey(body.callId)},api.rtc?.claim?.('tma',body.text)));
        }
        case 'GET /api/state':
          return json(res, 200, await api.snapshot());
        case 'GET /api/sessions':
          return json(res, 200, await api.sessions({ archive: q.get('archive') === '1' }));
        case 'POST /api/seen':
          return json(res, 200, api.seen((await readBody(req)).id));
        case 'GET /api/branches':
          return json(res, 200, await api.branches(q.get('project')));
        case 'POST /api/branch':
          return json(res, 200, await api.checkout(await readBody(req)));
        case 'GET /api/chats':
          return json(res, 200, { chats: await api.chats(q.get('project'), q.get('agent')) });
        case 'GET /api/transcript':
          return json(res, 200, await api.transcript(q.get('conv'), q.get('project'), q.get('agent'), q.get('job')));
        case 'POST /api/send': {
          const body = await readBody(req);
          const text = String(body.text || '').trim().slice(0, 20000);
          if (!text && !(Array.isArray(body.attachments) && body.attachments.length)) return json(res, 400, { error: 'empty message' });
          return json(res, 200, await api.send(text, body.target, body.attachments));
        }
        case 'GET /api/channel/list':
          if (!api.channel) return json(res, 404, { error: 'not found' });
          return json(res, 200, api.channel.feed({ tab: q.get('tab') || undefined, q: q.get('q') || '', offset: q.get('offset'), limit: q.get('limit') }));
        case 'GET /api/channel/post': {
          const post = api.channel?.feedItem(q.get('id'));
          return post ? json(res, 200, post) : json(res, 404, { error: 'not found' });
        }
        case 'POST /api/channel/act': {
          if (!api.channel) return json(res, 404, { error: 'not found' });
          const body = await readBody(req);
          if (typeof body?.id !== 'string' || typeof body?.act !== 'string') return json(res, 400, { error: 'bad request' });
          return json(res, 200, await api.channel.webAction(body.id, body.act, { instruction: typeof body.instruction === 'string' ? body.instruction : '' }));
        }
        case 'GET /api/actions':
          return json(res, 200, api.actions.cards());
        case 'POST /api/actions/run':
          return json(res, 200, await api.actions.run(await readBody(req)));
        case 'POST /api/queue':
          return json(res, 200, await api.queueAction(await readBody(req)));
        case 'POST /api/stop':
          return json(res, 200, await api.stop((await readBody(req)).target));
        case 'POST /api/select':
          return json(res, 200, await api.select(await readBody(req)));
        case 'POST /api/private':
          return json(res, 200, await api.setPrivate(await readBody(req)));
        case 'GET /api/private/keys':
          if (!api.privateKeysStatus) return json(res, 404, { error: 'not found' });
          return json(res, 200, await api.privateKeysStatus());
        case 'POST /api/private/keys':
          if (!api.updatePrivateKey) return json(res, 404, { error: 'not found' });
          return json(res, 200, await api.updatePrivateKey(await readBody(req)));
        default:
          return json(res, 404, { error: 'not found' });
      }
    } catch (err) {
      // Only deliberate API errors carry a status; anything else may contain paths or git output.
      if (!err.status) console.error('Mini App API error:', err?.message || err);
      const status = Number.isInteger(err.status) && err.status >= 400 && err.status <= 599 ? err.status : 500; // execFileSync errors carry an exit code here
      return json(res, status, { error: status !== 500 || err.status === 500 ? err.message || 'error' : 'internal error' });
    }
  }

  function serveStatic(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end();
      return;
    }
    let rel;
    try { rel = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname); }
    catch { res.writeHead(400).end(); return; }   // malformed %-escape: must not crash the whole bot
    if (rel.includes('\0')) { res.writeHead(400).end(); return; }   // fs calls throw synchronously on NUL
    const file = path.resolve(root, '.' + rel);
    if (file !== root && !file.startsWith(root + path.sep)) {
      res.writeHead(403).end();
      return;
    }
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404).end('Not found');
        return;
      }
      // Pages are never stored (one of them takes keys). Scripts and styles are checked on every opening and sent again only when changed.
      const type = MIME[path.extname(file)] || 'application/octet-stream';
      const etag = `"${createHash('sha256').update(data).digest('base64url').slice(0, 27)}"`;
      const headers = {
        'content-type': type, etag, vary: 'accept-encoding',
        'cache-control': type.startsWith('text/html') ? 'no-store' : 'private, no-cache, must-revalidate',
        'x-content-type-options': 'nosniff',
        'content-security-policy':
          "default-src 'self'; script-src 'self' https://telegram.org; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors https://web.telegram.org https://*.telegram.org",
      };
      if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers).end(); return; }
      const send = (body, extra) => { if (!res.destroyed) res.writeHead(200, { ...headers, ...extra }).end(req.method === 'HEAD' ? undefined : body); };
      if (!packed(req, type, data.length)) return send(data);
      gzip(data, (error, out) => (error ? send(data) : send(out, { 'content-encoding': 'gzip' })));
    });
  }

  const server = http.createServer((req, res) => {
    // A Telegram WebView can vanish mid-write (e.g. during an RTC answer).
    res.on('error', () => res.destroy());
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      res.writeHead(400).end();
      return;
    }
    // The server lives in the bot process: no request may end in an uncaught error.
    const failed = (err) => {
      console.error('Mini App request error:', err?.message || err);
      if (res.headersSent) res.destroy(); else res.writeHead(500).end();
    };
    if (url.pathname.startsWith('/api/')) {
      handleApi(req, res, url).catch(failed);
    } else {
      try { serveStatic(req, res, url); } catch (err) { failed(err); }
    }
  });
  return server;
}
