// Hosted mode: the bot is a thin Telegram transport. Each tenant's orchestrator (same bot.mjs as a
// self-hosted install) runs inside the runner on the tenant's own VPS, on the tenant's subscription.
// Here we only: answer /connect, /disconnect, /doctor; relay the tenant's updates to their runner;
// execute the runner's Telegram calls under the same per-user policy as local workers.
// Nothing is persisted here except the tenant allowlist; updates live in the hub's short in-memory inbox.
import { authorizeWorkerRequest, collectFileIds } from '../gateway/gateway-policy.mjs';
import { safeHtmlBody } from '../bot/telegram-html.mjs';
import { t } from '../i18n.mjs';

const CONTROL = /^\/(connect|disconnect|doctor)(?:@\w+)?(?:\s|$)/i;
const fail = (code, message) => Object.assign(new Error(message), { code });
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
function remember(set, value, max = 2000) {
  set.add(value);
  if (set.size > max) set.delete(set.values().next().value);
}
export function ago(ms) {
  if (!Number.isFinite(ms) || ms < 0) return t('unknown');
  const s = Math.round(ms / 1000);
  if (s < 90) return t('{n} s ago', { n: s });
  if (s < 5400) return t('{n} min ago', { n: Math.round(s / 60) });
  if (s < 172800) return t('{n} h ago', { n: Math.round(s / 3600) });
  return t('{n} d ago', { n: Math.round(s / 86400) });
}

export function createHostedBridge({ hub, telegram, download, tenants, publicUrl = '', adminId = null, now = Date.now,
  schedule = (fn, ms) => setTimeout(fn, ms).unref?.() }) {
  const slots = new Map();   // tenant telegram id -> { files, callbacks, paths, noticeAt }
  const idReplyAt = new Map();
  const slot = (id) => {
    if (!slots.has(id)) slots.set(id, { files: new Set(), callbacks: new Set(), paths: new Set(), noticeAt: 0 });
    return slots.get(id);
  };
  const say = (id, text, extra = {}) => telegram('sendMessage', safeHtmlBody({ chat_id: id, text, ...extra }));

  // Why a message did not reach the orchestrator, in words the user can act on.
  function explain(error) {
    if (error.code === 'no_runner') return t('No server is connected. Send /connect: the orchestrator and agents will run on your VPS and on your subscription.');
    if (error.code === 'offline') {
      const last = error.lastSeen ? t(', last contact {ago}', { ago: ago(now() - error.lastSeen) }) : '';
      return t('Your server "{name}" is not reachable{last}. The message was not delivered, repeat it when the server is back. On the server: systemctl --user status orbit-runner. More: /doctor', { name: error.name || 'vps', last });
    }
    if (error.code === 'no_orchestrator') {
      return t('The server is reachable, but the orchestrator is not running on it ({state}{detail}). The message was not delivered. More: /doctor', { state: error.state, detail: error.detail ? t(': {detail}', { detail: error.detail }) : '' });
    }
    if (error.code === 'limit') return t('The server is not keeping up with messages. Wait a moment and repeat. /doctor');
    return t('Could not pass the message to your server. /doctor');
  }

  async function connect(id) {
    if (!/^https:\/\//.test(publicUrl)) return say(id, t('The gateway is not yet set up for connecting servers. Write to the administrator.'));
    let enrollment;
    try { enrollment = hub.createEnrollment(String(id)); }
    catch (e) { return say(id, e.code === 'limit' ? t('The server limit was reached. Run /disconnect first.') : t('Could not create a connection code.')); }
    // The code is shown once and never logged. A new /connect invalidates it; the message is deleted on expiry.
    const line = `curl -fsSL ${publicUrl}/install.sh | ORBIT_ENROLL_CODE=${enrollment.code} sh`;
    const sent = await say(id, [
      t('<b>Connecting your server</b>'),
      t('Run this on the VPS as a regular user (Node.js 22+):'),
      `<pre>${esc(line)}</pre>`,
      t('The code is one-time and valid for 15 minutes; this message will be deleted when it expires. The script is short, read it before running.'),
      t('A runner will start on the server: it calls the gateway over HTTPS by itself, no inbound ports are needed. The orchestrator, memory, timers and agent logins stay on the server.'),
      t('Check: /doctor. Disconnect: /disconnect.'),
    ].join('\n'), { parse_mode: 'HTML' });
    const messageId = sent?.result?.message_id;
    if (messageId) schedule(() => telegram('deleteMessage', { chat_id: id, message_id: messageId }).catch(() => {}), Math.max(0, enrollment.expiresAt - now()));
  }

  async function disconnect(id) {
    const count = hub.revokeTenant(String(id));
    if (!count) return say(id, t('There are no connected servers.'));
    return say(id, t('Servers disconnected: {count}. Token revoked: on its next call the runner will stop the orchestrator and agents and delete its token. ', { count }) +
      t('Memory, projects and agent logins stay on your server. To remove the runner completely: systemctl --user disable --now orbit-runner and rm -rf ~/.local/share/orbit-runner ~/.config/orbit-runner'));
  }

  async function doctor(id) {
    const list = hub.listRunners(String(id)).filter((r) => !r.revoked);
    if (!list.length) return say(id, t('No server is connected. /connect'));
    const blocks = list.map(({ name, online, status, lastHeartbeat }) => {
      const st = status || {};
      const orch = st.orchestrator ? `${st.orchestrator.state}${st.orchestrator.error ? ` (${st.orchestrator.error})` : ''}` : t('no data');
      const agents = (st.agents || []).map((a) => `  ${a.found ? (a.loggedIn === 'yes' ? '✅' : a.loggedIn === 'no' ? '⚠️' : '❔') : '—'} ${a.id}: ` +
        (a.found ? t('found, login: {state}', { state: { yes: t('signed in'), no: t('not signed in'), unknown: t('could not check') }[a.loggedIn] }) : t('not found')));
      return [
        `<b>${esc(name)}</b> ${online ? t('🟢 online') : t('🔴 offline')}`,
        t('Runner: {version}', { version: esc(st.version || t('no data')) }),
        t('Last heartbeat: {when}', { when: lastHeartbeat ? ago(now() - lastHeartbeat) : t('never') }),
        t('Orchestrator: {state}', { state: esc(orch) }),
        t('Agents:\n{list}', { list: agents.length ? esc(agents.join('\n')) : '  ' + t('no data') }),
      ].join('\n');
    });
    return say(id, `🩺 <b>Orbit doctor</b>\n\n${blocks.join('\n\n')}`, { parse_mode: 'HTML' });
  }

  async function admin(id, text) {
    const m = /^\/(invite|uninvite)(?:@\w+)?\s+(\d{5,15})$/i.exec(text);
    if (!m) return say(id, t('Usage: /invite <Telegram ID> or /uninvite <Telegram ID>'));
    const target = Number(m[2]);
    if (m[1].toLowerCase() === 'invite') {
      await tenants.add(target);
      return say(id, t('{target} is connected to hosted mode. Ask them to send the bot /connect.', { target }));
    }
    const revoked = hub.revokeTenant(String(target));
    await tenants.remove(target);
    slots.delete(target);
    return say(id, t('{target} is disconnected, servers revoked: {revoked}.', { target, revoked }));
  }

  async function dispatch(update) {
    const message = update.message;
    const callback = update.callback_query;
    const source = message || callback?.message;
    const id = callback?.from?.id || message?.from?.id;
    if (!Number.isSafeInteger(id) || !source?.chat?.id) return;
    // Hosted tenants talk to their orchestrator in their private chat only.
    if (source.chat.type !== 'private' || source.chat.id !== id) return;
    // Forwarded or inline-bot text was written by someone else: relay it as content, never act on it as a command.
    const foreign = Boolean(message && (message.forward_origin || message.forward_date || message.forward_from || message.forward_from_chat || message.forward_sender_name || message.via_bot));
    const text = foreign ? '' : message?.text?.trim() || '';
    if (adminId && id === adminId && /^\/(?:un)?invite(?:@\w+)?(?:\s|$)/i.test(text)) return admin(id, text);
    if (!tenants.has(id)) {
      if (/^\/(start|id|setup)(?:@\w+)?$/i.test(text) && now() - (idReplyAt.get(id) || 0) > 30_000) {
        idReplyAt.set(id, now());
        if (idReplyAt.size > 2000) idReplyAt.delete(idReplyAt.keys().next().value);
        await say(id, t('Your Telegram ID: {id}. Pass it to the administrator to get connected.', { id }));
      }
      return;
    }
    const command = message && CONTROL.exec(text)?.[1]?.toLowerCase();
    if (command === 'connect') return connect(id);
    if (command === 'disconnect') return disconnect(id);
    if (command === 'doctor') return doctor(id);
    const s = slot(id);
    if (message) for (const fileId of collectFileIds(message)) remember(s.files, fileId);
    if (callback?.id) remember(s.callbacks, callback.id);
    try {
      hub.pushUpdate(String(id), update);
    } catch (error) {
      const text = explain(error);
      if (callback?.id) await telegram('answerCallbackQuery', { callback_query_id: callback.id, text: text.slice(0, 190), show_alert: true }).catch(() => {});
      else await say(id, text);
    }
  }

  // Called by the hub for /v1/runner/tg. The runner is authenticated; the request is still scoped
  // to this tenant's private chat, its own files and callbacks, exactly like a local worker.
  async function handleRunnerTelegram(tenantId, method, payload) {
    const id = Number(tenantId);
    if (!Number.isSafeInteger(id) || !tenants.has(id)) throw fail('forbidden', 'Tenant is not active');
    const s = slot(id);
    if (!authorizeWorkerRequest(id, method, payload, s.files, s.callbacks, s.paths, null)) throw fail('forbidden', 'Request not authorized for this user');
    if (method === 'downloadFile') return download(payload.file_path);
    const result = await telegram(method, payload, method === 'sendDocument' || method === 'sendPhoto' || method === 'sendVideo');
    if (method === 'getFile' && result?.ok && result.result?.file_path) remember(s.paths, result.result.file_path);
    return result;
  }

  // Updates that sat in the inbox until their TTL: the runner went away after accepting the message.
  hub.onEvent((job, event) => {
    if (event?.type !== 'undelivered') return;
    const id = Number(event.tenantId);
    if (!tenants.has(id)) return;
    const s = slot(id);
    if (now() - s.noticeAt < 30_000) return;
    s.noticeAt = now();
    say(id, event.reason === 'revoked'
      ? t('The server is disconnected, the message was not delivered. /connect')
      : t('The server stopped picking up messages, the last one was not delivered. Check the server and /doctor, then repeat.')).catch(() => {});
  });

  return { dispatch, handleRunnerTelegram, explain };
}
