#!/usr/bin/env node
// Hosted Orbit gateway: runner hub (HTTP, bind to loopback, TLS in a reverse proxy) plus, when
// BOT_TOKEN is set, the thin Telegram transport for hosted tenants (hosted-bridge.mjs).
//   RUNNER_PUBLIC_URL=https://gw.example.org RUNNER_PORT=8791 BOT_TOKEN=... HOSTED_ADMIN_ID=<your id> node runner-gateway.mjs
// Optional: RUNNER_APP_BUNDLE=/path/orbit-app.tar.gz (public export) is served to installers as /app.tar.gz.
// Container: RUNNER_HOST=0.0.0.0 and RUNNER_DATA_DIR on a persistent volume (see deploy/Dockerfile.gateway).
import http from 'node:http';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRunnerHub } from './runner-hub.mjs';
import { createRunnerHandler } from './runner-http.mjs';
import { createHostedBridge } from './hosted-bridge.mjs';
import { richForm } from '../bot/telegram-post.mjs';
import { appPath } from '../paths.mjs';
import { gatewayListen, publicGatewayUrl } from './gateway-config.mjs';

const dataDir = process.env.RUNNER_DATA_DIR || 'data';
const store = (name) => {
  const file = name.includes('/') ? name : join(dataDir, name);
  return {
    load: (fallback) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : fallback),
    save: (value) => {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp`; writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 }); renameSync(tmp, file); chmodSync(file, 0o600);
    },
  };
};
const runnerStore = store(process.env.RUNNER_STORE || 'runners.json');
const tenantStore = store('hosted-tenants.json');
const tenantIds = new Set(tenantStore.load([]));
const tenants = {
  has: (id) => tenantIds.has(id),
  add: (id) => { tenantIds.add(id); tenantStore.save([...tenantIds]); },
  remove: (id) => { tenantIds.delete(id); tenantStore.save([...tenantIds]); },
};

const token = process.env.BOT_TOKEN || '';
const apiBase = `https://api.telegram.org/bot${token}`;
async function telegram(method, data, isUpload = false) {
  let body, headers;
  if (method === 'sendRichMessage' && data.cover) body = richForm(data);
  else if (isUpload) {
    if (typeof data.filename !== 'string' || !data.filename || data.filename.length > 200 || typeof data.bytes !== 'string') throw new Error('Invalid upload');
    const bytes = Buffer.from(data.bytes, 'base64');
    if (!bytes.length || bytes.length > 45 * 1024 * 1024) throw new Error('Upload exceeds 45 MB');
    body = new FormData();
    body.append('chat_id', String(data.chat_id));
    if (data.caption) body.append('caption', String(data.caption));
    if (data.parse_mode === 'HTML') body.append('parse_mode', 'HTML');
    body.append(method === 'sendPhoto' ? 'photo' : method === 'sendVideo' ? 'video' : 'document', new Blob([bytes]), data.filename.replace(/^.*\//, ''));
  } else { headers = { 'content-type': 'application/json' }; body = JSON.stringify(data); }
  const res = await fetch(`${apiBase}/${method}`, { method: 'POST', headers, body, signal: AbortSignal.timeout(60_000), redirect: 'error' });
  return res.json();
}
async function download(filePath) {
  const res = await fetch(`https://api.telegram.org/file/bot${token}/${filePath}`, { signal: AbortSignal.timeout(60_000), redirect: 'error' });
  if (!res.ok) throw new Error(`File download failed: ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > 20 * 1024 * 1024) throw new Error('File download exceeds 20 MB');
  return bytes.toString('base64');
}

const publicUrl = publicGatewayUrl(process.env.RUNNER_PUBLIC_URL);
let bridge;
export const hub = createRunnerHub({
  persist: { load: () => runnerStore.load([]), save: (rows) => runnerStore.save(rows) },
  onTelegram: (tenantId, method, payload) => bridge.handleRunnerTelegram(tenantId, method, payload),
});
bridge = createHostedBridge({ hub, telegram, download, tenants, publicUrl, adminId: Number(process.env.HOSTED_ADMIN_ID) || null });

async function pollTelegram() {
  const offsetStore = store('hosted-offset.json');
  let offset = offsetStore.load({ offset: 0 }).offset || 0;
  for (;;) {
    try {
      const response = await telegram('getUpdates', { offset, timeout: 30, allowed_updates: ['message', 'callback_query'] });
      if (!response.ok) throw new Error(response.description || 'getUpdates failed');
      for (const update of response.result) {
        // Never log update contents: they are the tenant's conversation in transit.
        await bridge.dispatch(update).catch((e) => console.error(`dispatch failed: ${e.code || e.message}`));
        offset = update.update_id + 1;
        offsetStore.save({ offset });
      }
    } catch (err) {
      console.error(`Telegram polling error: ${err.message}`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const { host, port } = gatewayListen();
  const appBundle = process.env.RUNNER_APP_BUNDLE || '';
  if (appBundle && !existsSync(appBundle)) throw new Error('RUNNER_APP_BUNDLE does not exist');
  const server = http.createServer(createRunnerHandler(hub, { publicUrl, appBundle }));
  // Bounded request handling: slow or idle clients cannot pin sockets (poll waits at most 30 s).
  server.requestTimeout = 60_000; server.headersTimeout = 20_000; server.keepAliveTimeout = 5_000;
  server.listen(port, host, () => console.log(`runner hub listening on ${host}:${server.address().port}, public URL ${publicUrl || '(not set: /connect is disabled)'}`));
  // Published hashes let users pin the installer downloads (ORBIT_RUNNER_SHA256 / ORBIT_APP_SHA256).
  const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
  console.log(`runner.mjs sha256 ${sha256(appPath('runner/orbit-runner.mjs'))}${appBundle ? `, app.tar.gz sha256 ${sha256(appBundle)}` : ''}`);
  setInterval(() => hub.sweep(), 10_000).unref();
  // State is written synchronously on every change, so a stop only has to close the listener.
  // Without this, node as PID 1 in a container ignores SIGTERM and is killed after the grace period.
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { server.close(); server.closeAllConnections(); process.exit(0); });
  if (/^\d+:[\w-]+$/.test(token)) pollTelegram();
  else console.log('BOT_TOKEN not set: runner hub only, no Telegram transport');
}
