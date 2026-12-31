#!/usr/bin/env node
// One Telegram polling connection; one unprivileged bot worker per approved person.
// Run this gateway as root only on a dedicated/trusted server. Workers never see BOT_TOKEN.
import { APP_ROOT, BOT_ENTRY } from '../paths.mjs';
import fs from 'node:fs';
import { readUsers } from './tenant-registry.mjs';
import { loadEnv } from '../config.mjs';
import { t } from '../i18n.mjs';
import { monitorUsers, registerAll } from './tenant-monitor.mjs';
import { deliver, tenantEnv, needsRecovery, requestStatus } from './tenant-runtime.mjs';
import { createSetupServer, setupEndpoints } from './tenant-tma.mjs';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { verifyVoicePost } from '../voice/voice-approval.mjs';
import { approvedPost, richForm, channelAssistantPost } from '../bot/telegram-post.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import { createDrainLedger, formatRestartSummary } from '../bot/restart-summary.mjs';
import { authorizeWorkerRequest, collectFileIds, recoveryEntries, recoveredOwnerVoiceIds } from './gateway-policy.mjs';
import { LARGE_UPLOAD } from './worker-transport.mjs';
import { enforceWorkerFirewall } from './network-policy.mjs';
import { applyEnvAliases } from '../brand.mjs';
import { createAckGuard } from './callback-ack.mjs';

const dir = APP_ROOT;
applyEnvAliases(process.env);
function loadBotToken() {
  if (process.env.BOT_TOKEN) return process.env.BOT_TOKEN;
  const envFile = path.join(dir, '.env');
  const line = fs.readFileSync(envFile, 'utf8').split('\n').find((s) => /^\s*BOT_TOKEN\s*=/.test(s));
  return line?.split('=').slice(1).join('=').trim();
}
// Forwarded or inline-bot text was written by someone else and must never act as a gateway command.
const forwardedMessage = (m) => Boolean(m && (m.forward_origin || m.forward_date || m.forward_from || m.forward_from_chat || m.forward_sender_name || m.via_bot));
const token = loadBotToken();
if (!token || !/^\d+:[\w-]+$/.test(token)) throw new Error('Configure BOT_TOKEN in .env or the service environment');
const apiBase = `https://api.telegram.org/bot${token}`;
const fileBase = `https://api.telegram.org/file/bot${token}`;

if (process.getuid?.() !== 0) throw new Error('The gateway must run as root to drop privileges for workers');
// Child processes inherit supplementary groups unless the privileged parent clears them.
process.setgroups([]);
// Resolve the privileged account via the OS, never via an environment override.
const adminHome = fs.realpathSync(os.userInfo().homedir);
if (adminHome === path.parse(adminHome).root) throw Error('Admin requires a private home');
const usersFile = process.env.AGY_USERS_FILE || path.join(dir, 'users.json');
const entries = readUsers(usersFile);
const endpoints = setupEndpoints(entries, process.env);
const sharedDomain = endpoints.find(endpoint => !endpoint.ownerId)?.domain;
const inviter = process.env.AGY_INVITER_ID;
if (inviter && (!/^[1-9]\d*$/.test(inviter) || !Number.isSafeInteger(Number(inviter)))) throw Error('Invalid ORBIT_INVITER_ID (AGY_INVITER_ID)');
const users = new Map();
function registerUser(entry) {
  const { telegramId, uid, gid, home } = entry;
  const isAdmin = entry.admin === true;
  const authorizedAdmin = isAdmin && telegramId === Number(process.env.AGY_ADMIN_ID) &&
    uid === 0 && gid === 0 && home === adminHome;
  if (!Number.isSafeInteger(telegramId) || telegramId <= 0 || !Number.isSafeInteger(uid) ||
      !Number.isSafeInteger(gid) || typeof home !== 'string' || !path.isAbsolute(home) ||
      ((uid === 0 || gid === 0 || isAdmin) && !authorizedAdmin)) {
    throw new Error('Each user needs a private non-root UID/GID; root requires explicit ORBIT_ADMIN_ID');
  }
  if (users.has(telegramId)) throw new Error('Duplicate account');
  if (entry.defaultAgent && !['claude', 'agy', 'codex', 'gemini'].includes(entry.defaultAgent)) {
    throw new Error('Unknown default agent');
  }
  if (!authorizedAdmin) {
    for (let parent = path.dirname(home); parent !== '/'; parent = path.dirname(parent)) {
      const st = fs.lstatSync(parent);
      if (!st.isDirectory() || st.uid !== 0 || (st.mode & 0o022)) throw Error('Unsafe home ancestor');
    }
  }
  const actualHome = fs.realpathSync(home);
  const stat = fs.statSync(actualHome);
  if (actualHome !== home || !stat.isDirectory() || stat.uid !== uid || stat.gid !== gid || (stat.mode & 0o077) !== 0 ||
      (actualHome === adminHome && !authorizedAdmin) || !fs.statSync(path.join(actualHome, 'projects')).isDirectory()) {
    throw new Error('Each home must belong to the assigned OS user, be mode 0700, and contain projects/');
  }
  const projectRoot = fs.realpathSync(path.join(actualHome, 'projects'));
  const projectStat = fs.statSync(projectRoot);
  const accounts = fs.readFileSync('/etc/passwd','utf8').trim().split('\n').map(line=>line.split(':'));
  const matching = accounts.filter(fields => Number(fields[2]) === uid);
  const [[login,,,primary,,accountHome,shell] = []] = matching;
  if (matching.length !== 1 || Number(primary) !== gid || accountHome !== home ||
      (!authorizedAdmin && (!['/usr/sbin/nologin','/sbin/nologin','/bin/false'].includes(shell) ||
      accounts.some(fields => fields[0] !== login && Number(fields[3]) === gid)))) {
    throw Error('Expected a unique private login account and group');
  }
  if (projectRoot !== path.join(actualHome, 'projects') || projectStat.uid !== uid || projectStat.gid !== gid ||
      (!authorizedAdmin && (projectStat.mode & 0o077) !== 0) || !login) {
    throw new Error('Each private project root must be inside the assigned login account home');
  }
  if (authorizedAdmin) {
    for (const key of ['AGY_ADMIN_DATA_DIR', 'AGY_ADMIN_ENV_FILE']) {
      const target = process.env[key];
      if (!target || !path.isAbsolute(target) || !fs.realpathSync(target).startsWith(adminHome + path.sep)) {
        throw new Error(`Trusted admin requires a private ${key} inside the system administrator home`);
      }
      const st = fs.statSync(target);
      if (st.uid !== 0 || (st.mode & 0o077) !== 0) throw new Error(`Trusted admin ${key} must be root-owned and private`);
    }
    const env = loadEnv(process.env.AGY_ADMIN_ENV_FILE);
    if (env.TMA_URL) {
      const host = new URL(env.TMA_URL).hostname;
      if (endpoints.some(e => e.domain === host || e.port === (Number(env.TMA_PORT) || 8787))) {
        throw Error('Conflict with administrative Mini App endpoint');
      }
    }
  }
  users.set(telegramId, { telegramId, uid, gid, home: actualHome, login, tmaDomain:entry.tmaDomain, tmaPort:entry.tmaPort,
    admin: authorizedAdmin, defaultAgent: entry.defaultAgent || (authorizedAdmin ? 'agy' : 'claude') });

}
const inactive = registerAll(entries, registerUser);
const workers = new Map();
let draining = false;
// Settles a worker only after both its exit and IPC close (a final report can arrive after 'exit').
const ledger = createDrainLedger({ onSettled: () => checkDrainExit() });
function exitAfterDrain() {
  console.log(formatRestartSummary(ledger.aggregate()));
  process.exit(0);
}
function checkDrainExit() {
  if (draining && workers.size === 0 && ledger.settling() === 0) exitAfterDrain();
}
const idReplyAt = new Map();
const ackGuard = createAckGuard({
  send: (id) => telegram('answerCallbackQuery', { callback_query_id: id }),
  onLate: () => console.info('Callback was not answered by the worker in time; the gateway answered it'),
});
function remember(set, value) {
  set.add(value);
  if (set.size > 2000) set.delete(set.values().next().value);
}
const offsetFile = process.env.AGY_GATEWAY_OFFSET_FILE || '/var/lib/agy-bot-gateway/offset.json';
// Fail closed: worker traffic may not reach host-local services, even if the
// application restarts. The UID list stays restricted after user removal.
const restrictedUids = entries.filter((user) => !user.admin).map((user) => user.uid);
const firewallStateFile = path.join(path.dirname(offsetFile), 'protected-uids.json');
if (restrictedUids.length || fs.existsSync(firewallStateFile)) enforceWorkerFirewall(restrictedUids, firewallStateFile);

function revoke(id) {
  users.delete(id);
  const worker = workers.get(id);
  workers.delete(id);
  if (!worker) return;
  worker.controller.abort();
  // Non-admin children lead their own process groups. No UID reuse or deletion.
  if (worker.group && worker.child.pid) {
    try { process.kill(-worker.child.pid, 'SIGKILL'); } catch { worker.child.kill('SIGKILL'); }
  } else worker.child.kill('SIGTERM');
}
const monitor = monitorUsers({
  initial: entries.map(entry => inactive.has(entry.telegramId) ? { ...entry, disabled: true } : entry), revoke,
  load() {
    const records = readUsers(usersFile);
    setupEndpoints(records, process.env);
    return records;
  },
  register(entry) {
    if (entry.tmaPort && !endpoints.some(e => e.ownerId === entry.telegramId && e.domain === entry.tmaDomain && e.port === entry.tmaPort)) {
      throw Error('New dedicated endpoint requires a gateway restart');
    }
    if (!entry.admin && !restrictedUids.includes(entry.uid)) {
      enforceWorkerFirewall([...restrictedUids, entry.uid], firewallStateFile);
      restrictedUids.push(entry.uid);
    }
    registerUser(entry);
  },
});
// Catch revocation even when polling is idle. Also recheck at each trust boundary.
setInterval(() => monitor.refresh(), 2000).unref();
function lookup(id) {
  return monitor.refresh() && !monitor.blocked(id) ? users.get(id) : undefined;
}
function provisionInvite(id) {
  if (lookup(id)) return false;
  if (monitor.blocked(id)) throw Error('Account reserved or suspended');
  execFileSync(process.execPath, [path.join(dir, 'scripts/provision-user.mjs'), String(id), '--apply'], {
    env: { PATH: '/usr/sbin:/usr/bin:/bin', AGY_USERS_FILE: usersFile },
    stdio: ['ignore', 'ignore', 'ignore'], timeout: 30000,
  });
  const user = lookup(id);
  if (!user || user.admin) throw Error('Account not active');
  return true;
}

function readOffset() {
  try { return Number(JSON.parse(fs.readFileSync(offsetFile, 'utf8')).offset) || 0; }
  catch { return 0; }
}
function saveOffset(offset) {
  const tmp = `${offsetFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ offset }), { mode: 0o600 });
  fs.renameSync(tmp, offsetFile);
}

async function telegram(method, data, isUpload = false, cancellation) {
  let body;
  let headers;
  if (method === 'sendRichMessage' && (data.cover || data.uploads)) {
    body = richForm(data);
  } else if (isUpload) {
    if (typeof data.filename !== 'string' || !data.filename || data.filename.length > 200 ||
        typeof data.bytes !== 'string' || data.bytes.length > 65 * 1024 * 1024) {
      throw new Error('Invalid upload');
    }
    const bytes = Buffer.from(data.bytes, 'base64');
    if (!bytes.length || bytes.length > 45 * 1024 * 1024) throw new Error('Upload exceeds 45 MB');
    const form = new FormData();
    form.append('chat_id', String(data.chat_id));
    if (data.message_thread_id != null) form.append('message_thread_id', String(data.message_thread_id));
    if (data.caption) form.append('caption', String(data.caption));
    if (data.parse_mode === 'HTML') form.append('parse_mode','HTML');
    if (data.disable_notification === true) form.append('disable_notification', 'true');
    if (method === 'sendVideo') {
      for (const key of ['width', 'height', 'duration']) if (Number.isSafeInteger(data[key]) && data[key] > 0) form.append(key, String(data[key]));
      if (data.supports_streaming === true) form.append('supports_streaming', 'true');
      if (typeof data.thumbnail === 'string' && data.thumbnail.length <= 280 * 1024) form.append('thumbnail', new Blob([Buffer.from(data.thumbnail, 'base64')], { type: 'image/jpeg' }), 'thumb.jpg');
    }
    if (method === 'sendVoice') {
      if (Number.isSafeInteger(data.duration) && data.duration > 0) form.append('duration', String(data.duration));
      if (data.reply_parameters) form.append('reply_parameters', JSON.stringify(data.reply_parameters));
    }
    form.append(method === 'sendPhoto' ? 'photo' : method === 'sendVideo' ? 'video' : method === 'sendVoice' ? 'voice' : 'document', new Blob([bytes]), path.basename(data.filename));
    body = form;
  } else {
    headers = { 'content-type': 'application/json' };
    body = JSON.stringify(data);
  }
  const timeout = AbortSignal.timeout(data.uploads || data.bytes?.length > LARGE_UPLOAD ? 180000 : 60000);
  const signal = cancellation ? AbortSignal.any([timeout,cancellation]) : timeout;
  const res = await fetch(`${apiBase}/${method}`, { method: 'POST', headers, body, signal, redirect:'error' });
  return res.json();
}

function recoveryJobs(user) {
  if (!user.admin) return needsRecovery(user) ? [{}] : [];
  const dataDir = process.env.AGY_ADMIN_DATA_DIR;
  try {
    const stateFile = path.join(dataDir, 'state.json');
    if (!fs.lstatSync(stateFile).isFile()) return [];
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    return recoveryEntries(state, user.admin);
  } catch (err) {
    if (err.code !== 'ENOENT') console.error(`Cannot read recovery state for ${user.telegramId}: ${err.message}`);
    return [];
  }
}

function startWorker(user, pending = []) {
  if (lookup(user.telegramId) !== user) throw Error('Account not active');
  const env = user.admin ? {
    HOME: user.home,
    USER: user.login, LOGNAME: user.login,
    PATH: `${user.home}/.local/bin:/usr/local/bin:/usr/bin:/bin`,
    LANG: 'en_US.UTF-8',
    AGY_WORKER_MODE: '1',
    OWNER_ID: String(user.telegramId),
    PROJECTS_DIR: path.join(user.home, 'projects'),
    DEFAULT_AGENT: user.defaultAgent,
    AGY_ADMIN_MODE: '1',
    // Match the gateway's publication policy even if the admin settings file differs.
    TELEGRAM_POST_CHANNEL: process.env.TELEGRAM_POST_CHANNEL || '',
    ...Object.fromEntries(['STT_MODEL','FISH_API_KEY','FISH_MODEL','FISH_VOICE_ID','FISH_STREET_VOICE_ID','FISH_TEMPERATURE','FISH_TOP_P','VOICE_FAST_AGENT','VOICE_FAST_MODEL','VOICE_FAST_EFFORT','VOICE_FAST_BRAIN','VOICE_FAST_TIMEOUT_MS','CLAUDE_SUB_PRIORITY','CLAUDE_SUB_RESERVE','CLAUDE_SUB_DISABLED'].filter(k=>process.env[k]).map(k=>[k,process.env[k]])),
    AGY_BOT_DATA_DIR: process.env.AGY_ADMIN_DATA_DIR,
    AGY_ADMIN_ENV_FILE: process.env.AGY_ADMIN_ENV_FILE,
  } : tenantEnv(user, user.tmaDomain || sharedDomain);
  const child = spawn(process.execPath, [BOT_ENTRY], {
    uid: user.uid, gid: user.gid, cwd: user.home, env, detached: !user.admin,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const voiceKey = user.admin ? randomBytes(32).toString('hex') : null;
  const usedVoiceVotes = new Map();
  if (voiceKey) child.send({type:'voiceSigningKey',key:voiceKey});
  const recoveredChats = pending.flatMap((entry) => [entry.active, entry.steer, ...(entry.queued || [])])
    .map((task) => task?.chatId).filter((id) => Number.isSafeInteger(id) && id < 0);
  const worker = { child, group:!user.admin, controller:new AbortController(), status:requestStatus(child), postVotes:new Map(), files: new Set(recoveredOwnerVoiceIds(pending, user.telegramId, user.admin)), callbacks: new Set(), paths: new Set(),
    chats: new Set(user.admin ? recoveredChats : []) };
  worker.ledger = ledger.track(child);
  workers.set(user.telegramId, worker);
  if (!user.admin) child.stderr.resume();
  else child.stderr.on('data', (bytes) => process.stderr.write(`[worker ${user.telegramId}] ${bytes}`));
  child.on('error', (error) => console.error(`Worker ${user.telegramId} failed: ${error.message}`));
  child.on('exit', (code) => {
    if (workers.get(user.telegramId) === worker) workers.delete(user.telegramId);
    console.error(`Worker ${user.telegramId} exited (${code})`);
    checkDrainExit();
  });
  child.on('message', async (message) => {
    if (message?.type !== 'request' || !Number.isSafeInteger(message.id)) return;
    if (lookup(user.telegramId) !== user || workers.get(user.telegramId) !== worker) return;
    const { method, payload, id } = message;
    if (method === 'answerCallbackQuery') ackGuard.answered(payload?.callback_query_id);
    try {
      // No channel addresses or publication bodies accepted from IPC. Require
      // a fresh owner callback or signed voice decision, plus the consumed approval.
      if (method === 'publishApprovedPost' && user.admin) {
        const vote = worker.postVotes.get(payload?.id);
        worker.postVotes.delete(payload?.id);
        const {orchestra} = JSON.parse(fs.readFileSync(path.join(process.env.AGY_ADMIN_DATA_DIR,'state.json'),'utf8'));
        const record = orchestra.approvals.find(a => a.id === payload.id);
        const verified = record?.approvalMethod === 'voice'
          ? orchestra.voiceCodes === true && verifyVoicePost(record,payload.signature,voiceKey,usedVoiceVotes)
          : vote && Date.now()-vote <= 60000;
        if (!verified) throw Error(t('No owner confirmation.'));
        const post = approvedPost(record,user.telegramId,orchestra.enabled && orchestra.generation,
          process.env.AGY_ADMIN_DATA_DIR,process.env.TELEGRAM_POST_CHANNEL);
        const result = await telegram(post.method,post.body);
        if (child.connected) child.send({type:'response',id,result});
        return;
      }
      // The channel assistant's post: the destination is only ever the configured TELEGRAM_POST_CHANNEL, never a payload
      // address, and it needs the owner's own button press (ch:pub:<id>) within the last minute.
      if (method === 'publishChannelPost' && user.admin) {
        const key = `ch:${payload?.id}`;
        const vote = worker.postVotes.get(key);
        worker.postVotes.delete(key);
        const post = channelAssistantPost(payload, vote, process.env.TELEGRAM_POST_CHANNEL);
        const result = await telegram(post.method, post.body);
        if (child.connected) child.send({type:'response',id,result});
        return;
      }
      if (!authorizeWorkerRequest(user.telegramId, method, payload, worker.files, worker.callbacks, worker.paths,
        user.admin ? worker.chats : null)) {
        throw new Error('Request not authorized for this user');
      }
      let result;
      if (method === 'downloadFile') {
        const res = await fetch(`${fileBase}/${payload.file_path}`, { signal: AbortSignal.any([worker.controller.signal,AbortSignal.timeout(60000)]), redirect:'error' });
        if (!res.ok) throw new Error(`File download failed: ${res.status}`);
        const bytes = Buffer.from(await res.arrayBuffer());
        if (bytes.length > 20 * 1024 * 1024) throw new Error('File download exceeds 20 MB');
        result = bytes.toString('base64');
      } else {
        result = await telegram(method, payload, method === 'sendDocument' || method === 'sendPhoto' || method === 'sendVideo' || method === 'sendVoice', worker.controller.signal);
        if (method === 'getFile' && result.ok && result.result?.file_path) {
          remember(worker.paths, result.result.file_path);
        }
      }
      if (child.connected) child.send({ type: 'response', id, result });
    } catch (err) {
      if (child.connected) child.send({ type: 'response', id, error: user.admin ? err.message : 'Gateway request failed' });
    }
  });
  return worker;
}

async function dispatch(update, receivedAt = Date.now()) {
  const message = update.message;
  const callback = update.callback_query;
  const source = message || callback?.message;
  const id = callback?.from?.id || message?.from?.id;
  if (message && users.get(id)?.admin) console.info('Inbound message', JSON.stringify({
    updateId: update.update_id,
    messageId: message.message_id,
    chatId: message.chat?.id,
    chatType: message.chat?.type,
    threadId: message.message_thread_id || null,
    isTopicMessage: Boolean(message.is_topic_message),
    senderId: message.from?.id || null,
    senderIsBot: Boolean(message.from?.is_bot),
    replyToMessageId: message.reply_to_message?.message_id || null,
    textLength: message.text?.length || 0,
    captionLength: message.caption?.length || 0,
    hasMedia: Boolean(message.photo || message.document || message.voice || message.audio),
    fields: Object.keys(message).sort(),
  }));
  if (!Number.isSafeInteger(id) || !source?.chat?.id) {
    if (message) console.info('Inbound rejected', update.update_id, 'missing identity or chat');
    return;
  }
  const privateChat = source.chat.type === 'private' && source.chat.id === id;
  const user = lookup(id);
  if (!privateChat && !user?.admin) {
    if (message) console.info('Inbound rejected', update.update_id, 'not an authorized group sender');
    return;
  }
  if (privateChat && !forwardedMessage(message) && (user?.admin || (inviter === String(id) && !monitor.blocked(id))) && /^\/invite(?:@\w+)?(?:\s|$)/i.test(message?.text || '')) {
    const candidate = message.text.trim().match(/^\/invite(?:@\w+)?\s+(\d{5,15})$/i)?.[1];
    if (!candidate || !Number.isSafeInteger(Number(candidate)) || Number(candidate) === id) {
      await telegram('sendMessage', { chat_id: id, text: t("Usage: /invite <another person's Telegram ID>. They get their ID via /start or /id in a private chat with the bot.") });
      return;
    }
    const invitedId = Number(candidate);
    try {
      const created = provisionInvite(invitedId);
      await telegram('sendMessage', { chat_id: id, text: created
        ? t('Account {id} is ready. Ask them to send /start to the bot in a private chat.', { id: invitedId })
        : t('{id} is already connected. Ask them to send /start to the bot.', { id: invitedId }) });
    } catch (err) {
      console.error(`Invite failed for ${invitedId}: ${err.message}`);
      await telegram('sendMessage', { chat_id: id, text: t('Could not connect {id}. Check the gateway log; access was not opened.', { id: invitedId }) });
    }
    return;
  }
  if (privateChat && (message?.text?.trim() === '/id' || (!user && ['/start','/setup'].includes(message?.text?.trim())))) {
    const now = Date.now();
    if (now - (idReplyAt.get(id) || 0) > 30000) {
      idReplyAt.set(id, now);
      if (idReplyAt.size > 2000) idReplyAt.delete(idReplyAt.keys().next().value);
      await telegram('sendMessage', { chat_id: id, text: t('Your Telegram ID: {id}. Give it to the administrator to get connected.', { id }) });
    }
    return;
  }
  if (!user) return;
  const existingWorker = workers.get(id);
  const worker = existingWorker || startWorker(user, user.admin ? recoveryJobs(user) : []);
  if (user.admin) remember(worker.chats, source.chat.id);
  if (message) for (const fileId of collectFileIds(message)) remember(worker.files, fileId);
  if (callback?.id) remember(worker.callbacks, callback.id);
  if (callback?.id) ackGuard.expect(callback.id);
  const vote = user.admin && callback?.id && /^orch:yes:([a-f0-9]{20})(?::\d{1,2})?$/.exec(callback.data);
  const channelVote = user.admin && callback?.id && /^ch:pub:([a-f0-9]{6})$/.exec(callback.data);   // channel assistant: "Publish"
  if (vote || channelVote) {
    for (const [key,ts] of worker.postVotes) if (Date.now()-ts > 60000) worker.postVotes.delete(key);
    worker.postVotes.set(vote ? vote[1] : `ch:${channelVote[1]}`,Date.now());
  }
  // Telegram delivers updates serially; worker may handle several tasks concurrently.
  // `at`: when the update was pulled from Telegram, so the worker's ui.latency includes the time spent here.
  try { await deliver(worker.child, { type: 'update', update, at: receivedAt }, user.admin ? 0 : 10_000); }
  catch (error) {
    if (!error.stalled) throw error;
    // Updates are pulled for everybody in one loop: a client's stopped worker must not hold it. The next message starts a new one.
    console.error(`Worker ${id} does not read its messages; stopped`);
    workers.delete(id);
    worker.controller.abort();
    try { process.kill(-worker.child.pid, 'SIGKILL'); } catch { worker.child.kill('SIGKILL'); }
    return;
  }
  if (draining && !existingWorker && worker.child.connected) worker.child.send({ type: 'drain' });
  if (message && user.admin) console.info('Inbound sent to worker', update.update_id, message.message_id);
}

async function poll() {
  for (const endpoint of endpoints) {
    const server = createSetupServer({...endpoint, token, lookup, status: user => {
      if (draining) throw Error('Restarting');
      return (workers.get(user.telegramId) || startWorker(user)).status();
    }});
    await new Promise((resolve,reject) => {
      server.once('error',reject);
      server.listen(endpoint.port, '127.0.0.1', resolve);
    });
  }
  console.log(`Gateway running for ${users.size} approved private users`);
  for (const user of users.values()) {
    const pending = recoveryJobs(user);
    if (pending.length) startWorker(user, pending);
  }
  let offset = readOffset();
  for (;;) {
    try {
      const response = await telegram('getUpdates', { offset, timeout: 30, allowed_updates: ['message', 'callback_query'] });
      if (!response.ok) throw new Error(response.description || 'getUpdates failed');
      const receivedAt = Date.now();
      for (const update of response.result) {
        await dispatch(update, receivedAt);
        offset = update.update_id + 1;
        saveOffset(offset);
      }
    } catch (err) {
      console.error(`Gateway polling error: ${err.message}`);
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }
}
process.on('SIGUSR1', () => {
  if (draining) return;
  draining = true;
  ledger.startDraining();
  console.log(`Draining gateway for graceful restart (${workers.size} worker process(es); job outcomes are reported as each worker exits)`);
  for (const [uid, worker] of workers) {
    if (worker.child.connected) worker.child.send({ type: 'drain' });
    else {
      ledger.lost(worker.ledger);
      workers.delete(uid);
    }
  }
  checkDrainExit();
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  for (const { child } of workers.values()) child.kill(signal);
  process.exit(0);
});
poll();
