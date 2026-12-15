// Gateway side of the hosted Orbit runner. A runner is a daemon on the user's own VPS that
// connects OUTBOUND to the gateway with a bearer token. The gateway never stores SSH keys or
// reaches into the user's server. Every job, event and token is scoped to one tenant.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const AGENTS = Object.freeze(['claude', 'codex', 'gemini', 'agy']);
export const LIMITS = Object.freeze({
  promptBytes: 64 * 1024, eventBytes: 256 * 1024, queuedPerTenant: 20, runnersPerTenant: 3,
  jobEvents: 5000, enrollTtlMs: 15 * 60_000, offlineAfterMs: 45_000, lostAfterMs: 5 * 60_000,
  queueWaitMs: 10 * 60_000, inboxPerRunner: 100, inboxTtlMs: 2 * 60_000, tgCallsPerMinute: 120,
});
// Status a runner may report about itself. Rebuilt field by field, never stored as sent.
const STATES = ['running', 'starting', 'restarting', 'crashed', 'disabled', 'stopped'];
const LOGIN = ['yes', 'no', 'unknown'];
export function sanitizeStatus(raw = {}) {
  const text = (v, n) => String(v ?? '').replace(/[^\w .,:;()/@+-]/g, '').slice(0, n);
  const orch = raw.orchestrator || {};
  return {
    version: text(raw.version, 20) || null,
    agents: (Array.isArray(raw.agents) ? raw.agents : []).filter((a) => AGENTS.includes(a?.id)).slice(0, AGENTS.length)
      .map((a) => ({ id: a.id, found: a.found === true, loggedIn: LOGIN.includes(a.loggedIn) ? a.loggedIn : 'unknown' })),
    orchestrator: { state: STATES.includes(orch.state) ? orch.state : 'stopped', error: text(orch.error, 160) || null },
  };
}

const sha = (s) => createHash('sha256').update(s).digest('hex');
const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const fail = (code, message) => Object.assign(new Error(message), { code });

export function createRunnerHub({ now = Date.now, limits = {}, persist, onTelegram } = {}) {
  const L = { ...LIMITS, ...limits };
  const runners = new Map();      // id -> { id, tenantId, name, agents, tokenHash, revoked, lastSeen, status }
  const enrollments = new Map();  // codeHash -> { tenantId, expires }
  const jobs = new Map();         // id -> job
  const waiters = new Map();      // runnerId -> wake()
  const listeners = new Set();
  // Telegram updates on their way to the tenant's orchestrator. Memory only, bounded, short TTL:
  // the gateway is a transit, it never keeps the tenant's conversation.
  const inbox = new Map();        // runnerId -> [{ seq, update, at }]
  const tgCalls = new Map();      // runnerId -> [timestamps]
  const snapshot = () => persist?.save([...runners.values()].map(({ id, tenantId, name, agents, tokenHash, revoked, inboxThrough }) =>
    ({ id, tenantId, name, agents, tokenHash, revoked, inboxThrough })));
  for (const r of persist?.load?.() || []) {
    // Older snapshots used small in-memory counters. Start above them on upgrade.
    const inboxThrough = r.inboxThrough ?? now();
    if (!Number.isSafeInteger(inboxThrough) || inboxThrough < 0) throw new Error('Invalid inbox sequence');
    runners.set(r.id, { ...r, lastSeen: 0, inboxThrough, inboxSeq: inboxThrough });
  }

  const emit = (job, event) => { for (const fn of listeners) try { fn(job, event); } catch {} };
  const dropInbox = (runnerId, reason) => {
    const items = inbox.get(runnerId) || [];
    inbox.delete(runnerId);
    const r = runners.get(runnerId);
    for (const item of items) emit(null, { type: 'undelivered', tenantId: r?.tenantId, update: item.update, reason });
  };
  const wake = (runnerId) => waiters.get(runnerId)?.();
  const online = (r) => !r.revoked && now() - r.lastSeen < L.offlineAfterMs;

  function authRunner(token) {
    const hash = sha(String(token || ''));
    for (const r of runners.values()) {
      if (same(r.tokenHash, hash)) {
        if (r.revoked) throw fail('revoked', 'Runner access revoked');
        return r;
      }
    }
    throw fail('unauthorized', 'Unknown runner token');
  }
  const requireTenant = (tenantId) => {
    if (typeof tenantId !== 'string' || !tenantId) throw fail('invalid', 'tenantId required');
  };

  function finish(job, state, extra = {}) {
    if (['done', 'failed', 'cancelled', 'lost'].includes(job.state)) return;
    job.state = state; job.finishedAt = now(); Object.assign(job, extra);
    emit(job, { type: 'state', state });
  }

  function sweep() {
    for (const [runnerId, items] of inbox) {
      const r = runners.get(runnerId);
      if (!r || r.revoked) { dropInbox(runnerId, 'revoked'); continue; }
      const stale = items.filter((i) => now() - i.at > L.inboxTtlMs);
      if (!stale.length) continue;
      inbox.set(runnerId, items.filter((i) => now() - i.at <= L.inboxTtlMs));
      for (const item of stale) emit(null, { type: 'undelivered', tenantId: r.tenantId, update: item.update, reason: 'timeout' });
    }
    for (const job of jobs.values()) {
      const r = runners.get(job.runnerId);
      if (job.state === 'queued' && now() - job.createdAt > L.queueWaitMs) finish(job, 'failed', { error: 'runner offline' });
      if (job.state === 'running' && (!r || r.revoked || now() - r.lastSeen > L.lostAfterMs)) {
        finish(job, 'lost', { error: r?.revoked ? 'access revoked' : 'runner connection lost' });
      }
      if (job.state === 'queued' && r?.revoked) finish(job, 'cancelled', { error: 'access revoked' });
    }
  }

  return {
    // Cheap token check so the HTTP layer can refuse anonymous bodies before buffering them.
    authenticate(token) { authRunner(token); },
    // /connect: issues a one-time code the user pastes into the install one-liner.
    createEnrollment(tenantId) {
      requireTenant(tenantId);
      const active = [...runners.values()].filter((r) => r.tenantId === tenantId && !r.revoked).length;
      if (active >= L.runnersPerTenant) throw fail('limit', 'Runner limit reached for this tenant');
      // A new /connect invalidates any earlier unused code of this tenant.
      for (const [key, e] of enrollments) if (e.tenantId === tenantId || e.expires < now()) enrollments.delete(key);
      const code = randomBytes(16).toString('base64url');
      enrollments.set(sha(code), { tenantId, expires: now() + L.enrollTtlMs });
      return { code, expiresAt: now() + L.enrollTtlMs };
    },
    // Called by the runner. The code is single use; the long-lived token is returned once.
    enroll(code, { name = 'vps', agents = [] } = {}) {
      const key = sha(String(code || ''));
      const e = enrollments.get(key);
      enrollments.delete(key);
      if (!e || e.expires < now()) throw fail('unauthorized', 'Invalid or expired enrollment code');
      const token = randomBytes(32).toString('base64url');
      const id = randomBytes(8).toString('hex');
      runners.set(id, { id, tenantId: e.tenantId, name: String(name).slice(0, 40),
        agents: agents.filter((a) => AGENTS.includes(a)), tokenHash: sha(token), revoked: false, lastSeen: now(),
        inboxSeq: 0, inboxThrough: 0 });
      snapshot();
      return { runnerId: id, token, tenantId: e.tenantId };
    },
    revoke(tenantId, runnerId) {
      const r = runners.get(runnerId);
      if (!r || r.tenantId !== tenantId) throw fail('not_found', 'Runner not found');
      r.revoked = true; snapshot(); wake(r.id); sweep();
    },
    // /disconnect: every runner of the tenant loses its token; pending codes are dropped too.
    revokeTenant(tenantId) {
      requireTenant(tenantId);
      let count = 0;
      for (const r of runners.values()) if (r.tenantId === tenantId && !r.revoked) { r.revoked = true; count++; wake(r.id); }
      for (const [key, e] of enrollments) if (e.tenantId === tenantId) enrollments.delete(key);
      snapshot(); sweep();
      return count;
    },
    listRunners(tenantId) {
      return [...runners.values()].filter((r) => r.tenantId === tenantId)
        .map((r) => ({ id: r.id, name: r.name, agents: r.agents, revoked: r.revoked, online: online(r),
          lastSeen: r.lastSeen || null, lastHeartbeat: r.lastHeartbeat || null, status: r.status || null }));
    },
    // Hosted orchestrator: the tenant's Telegram update goes to the runner that hosts its orchestrator.
    // Throws no_runner / offline / no_orchestrator so the bot can tell the user what is wrong.
    pushUpdate(tenantId, update) {
      requireTenant(tenantId);
      sweep();
      const own = [...runners.values()].filter((r) => r.tenantId === tenantId && !r.revoked);
      if (!own.length) throw fail('no_runner', 'No runner connected. Use /connect');
      const live = own.filter(online);
      if (!live.length) {
        const last = Math.max(...own.map((r) => r.lastSeen || 0));
        throw Object.assign(fail('offline', 'Runner offline'), { lastSeen: last || null, name: own[0].name });
      }
      const target = live.find((r) => r.status?.orchestrator?.state === 'running') ||
        live.find((r) => ['starting', 'restarting'].includes(r.status?.orchestrator?.state));
      if (!target) {
        const st = live[0].status?.orchestrator;
        throw Object.assign(fail('no_orchestrator', 'Orchestrator is not running on the runner'), { state: st?.state || 'unknown', detail: st?.error || null });
      }
      const items = inbox.get(target.id) || [];
      if (items.length >= L.inboxPerRunner) throw fail('limit', 'Too many undelivered messages');
      // Reserve numbers before delivery so a surviving runner's ack cannot cover new messages.
      if (target.inboxSeq === target.inboxThrough) {
        const end = target.inboxSeq + 1024;
        if (!Number.isSafeInteger(end)) throw fail('limit', 'Inbox sequence exhausted');
        target.inboxThrough = end;
        try { snapshot(); }
        catch (error) { target.inboxThrough = target.inboxSeq; throw error; }
      }
      const seq = ++target.inboxSeq;
      items.push({ seq, update, at: now() });
      inbox.set(target.id, items);
      wake(target.id);
      return { runnerId: target.id, seq };
    },
    // Routing: the target is always chosen among the tenant's own runners.
    submitJob(tenantId, { agent, project, prompt, runnerId } = {}) {
      requireTenant(tenantId);
      if (!AGENTS.includes(agent)) throw fail('invalid', 'Unsupported agent');
      if (typeof project !== 'string' || !/^[\w][\w.-]{0,79}$/.test(project)) throw fail('invalid', 'Bad project name');
      if (typeof prompt !== 'string' || !prompt || Buffer.byteLength(prompt) > L.promptBytes) throw fail('invalid', 'Bad prompt size');
      sweep();
      const own = [...runners.values()].filter((r) => r.tenantId === tenantId && !r.revoked && r.agents.includes(agent));
      let target;
      if (runnerId) {
        target = own.find((r) => r.id === runnerId);
        if (!target) throw fail('not_found', 'Runner not found');   // same answer for foreign and unknown ids
      } else target = own.filter(online)[0] || own[0];
      if (!target) throw fail('no_runner', 'No runner for this agent. Use /connect');
      const queued = [...jobs.values()].filter((j) => j.tenantId === tenantId && j.state === 'queued').length;
      if (queued >= L.queuedPerTenant) throw fail('limit', 'Too many queued jobs');
      const job = { id: randomBytes(8).toString('hex'), tenantId, runnerId: target.id, agent, project, prompt,
        state: 'queued', createdAt: now(), events: [], nextSeq: 0, cancel: false };
      jobs.set(job.id, job);
      emit(job, { type: 'state', state: 'queued' });
      wake(target.id);
      return job.id;
    },
    getJob(tenantId, jobId) {
      const j = jobs.get(jobId);
      if (!j || j.tenantId !== tenantId) throw fail('not_found', 'Job not found');
      sweep();
      const { prompt, ...rest } = j;
      return rest;
    },
    cancelJob(tenantId, jobId) {
      const j = jobs.get(jobId);
      if (!j || j.tenantId !== tenantId) throw fail('not_found', 'Job not found');
      j.cancel = true;
      if (j.state === 'queued') finish(j, 'cancelled');
      else wake(j.runnerId);
    },
    onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); },

    // Runner API. Long poll; returns { job } | { cancel: [ids] } | {} after waitMs.
    async poll(token, { waitMs = 25_000, ack } = {}) {
      const r = authRunner(token);
      r.lastSeen = now();
      if (Number.isInteger(ack) && inbox.has(r.id)) inbox.set(r.id, inbox.get(r.id).filter((i) => i.seq > ack));
      const take = () => {
        // Unacknowledged updates are resent until the runner confirms them (the runner dedupes by seq).
        const updates = (inbox.get(r.id) || []).map(({ seq, update }) => ({ seq, update }));
        const cancel = [...jobs.values()].filter((j) => j.runnerId === r.id && j.cancel && j.state === 'running').map((j) => j.id);
        const job = [...jobs.values()].find((j) => j.runnerId === r.id && j.state === 'queued');
        if (job) { job.state = 'running'; job.startedAt = now(); emit(job, { type: 'state', state: 'running' }); }
        if (!job && !cancel.length && !updates.length) return null;
        return { job: job && { id: job.id, agent: job.agent, project: job.project, prompt: job.prompt }, cancel, ...(updates.length ? { updates } : {}) };
      };
      let out = take();
      if (!out && waitMs > 0) {
        await new Promise((resolve) => {
          const t = setTimeout(resolve, waitMs); t.unref?.();
          waiters.set(r.id, () => { clearTimeout(t); resolve(); });
        });
        waiters.delete(r.id);
        r.lastSeen = now();
        if (r.revoked) throw fail('revoked', 'Runner access revoked');
        out = take();
      }
      return out || {};
    },
    // Idempotent: the runner may resend a batch after a dropped connection.
    report(token, jobId, events, final) {
      const r = authRunner(token);
      r.lastSeen = now();
      const j = jobs.get(jobId);
      if (!j || j.runnerId !== r.id) throw fail('not_found', 'Job not found');
      for (const ev of Array.isArray(events) ? events : []) {
        if (!Number.isInteger(ev?.seq) || ev.seq < j.nextSeq) continue;
        if (ev.seq !== j.nextSeq) break;
        const text = String(ev.text ?? '').slice(0, L.eventBytes);
        j.nextSeq++;
        if (j.events.length < L.jobEvents) j.events.push({ seq: ev.seq, stream: ev.stream === 'stderr' ? 'stderr' : 'stdout', text });
        emit(j, { type: 'output', stream: ev.stream, text });
      }
      if (final && (j.state === 'running' || j.state === 'lost')) {
        j.state = 'running';
        finish(j, final.cancelled ? 'cancelled' : final.exitCode === 0 ? 'done' : 'failed', { exitCode: final.exitCode ?? null });
      }
      return { ack: j.nextSeq, cancel: j.cancel };
    },
    heartbeat(token, status) {
      const r = authRunner(token);
      r.lastSeen = r.lastHeartbeat = now();
      if (status) r.status = sanitizeStatus(status);
      return {};
    },
    // The runner's orchestrator calls Telegram through here. The bot decides (same policy as local
    // workers) whether the call is allowed for this tenant; the hub only authenticates and rate limits.
    async telegram(token, method, payload) {
      const r = authRunner(token);
      r.lastSeen = now();
      if (!onTelegram) throw fail('invalid', 'Telegram transport is not configured');
      const recent = (tgCalls.get(r.id) || []).filter((t) => now() - t < 60_000);
      if (recent.length >= L.tgCallsPerMinute) throw fail('limit', 'Too many Telegram calls');
      recent.push(now()); tgCalls.set(r.id, recent);
      return onTelegram(r.tenantId, String(method || ''), payload);
    },
    sweep,
  };
}
