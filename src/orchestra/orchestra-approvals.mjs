import { voiceApprovals } from '../voice/voice-approval.mjs';
import { randomBytes } from 'node:crypto';
import { t } from '../i18n.mjs';

const DAY = 86400000;
const check = (ok, message) => { if (!ok) throw new Error(message); };
// A short owner-facing reason without tokens, paths' secrets or stack traces.
const clip = value => String(value)
  .replace(/(?:Bearer\s+|(?:token|secret|password|api[_-]?key)\s*[:=]\s*)[^\s]+/gi,'[hidden]')
  .replace(/[\p{Cc}\p{Cf}]+/gu,' ').trim().slice(0,200);
const pick = read => { try { const v = read(); return typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint' ? clip(v) : ''; } catch { return ''; } };
// Never empty: a missing, blank, non-string or "undefined"/"[object Object]" message becomes 'Unknown error'.
export const safeReason = error => [pick(() => error?.message), pick(() => error)]
  .find(r => r && !/^(?:undefined|null|nan|\[object \w+\])$/i.test(r)) || t('Unknown error');
const validSummary = value => typeof value === 'string' && value.trim() && value.length <= 240 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);

// State belongs to one worker. Both human confirmation paths use the same claim.
export function createApprovals({ s, owner, posts, enabled, save, now, notify, updateCard, deliverChallenge, resolve, dispatch, projects, getProjectDir, agents, log = entry => console.error(JSON.stringify(entry)) }) {
  const records = s.approvals ||= [];
  const codes = voiceApprovals({now,decide,enabled:()=>enabled() && s.voiceCodes === true,update:updateCard});
  function expire(opts) {
    codes.prune();
    let changed = false;
    for (const a of records) {
      if (a.status !== 'pending') continue;
      if (!enabled() || a.generation !== s.generation || a.owner !== owner || a.expiresAt <= now()) {
        a.status = a.expiresAt <= now() ? 'expired' : 'cancelled';
        changed = true;
      }
    }
    for (const a of records) {
      // Confirmed-and-queued grants outlive expiresAt, but not a reconfigured orchestrator.
      if (a.status === 'queued' && (!enabled() || a.generation !== s.generation || a.owner !== owner)) { a.status = 'cancelled'; changed = true; }
    }
    if (changed && !opts?.deferSave) save();
  }
  function pending() {
    expire();
    return records.filter(a => a.status === 'pending');
  }
  // Pending requests plus the latest decided ones (so a card keeps its result for a while), newest first.
  function list(recent = 5, maxAge = DAY) {
    expire();
    const closed = records.filter(a => a.status !== 'pending' && a.createdAt > now() - maxAge).slice(-recent);
    return [...records.filter(a => a.status === 'pending'), ...closed].sort((a, b) => b.createdAt - a.createdAt);
  }
  // Folder identity from structured fields only: an explicit workdir, else a known project's root.
  // Unknown or unresolved folders return null so they never block a whole project.
  function folderOf({ project, workdir }) {
    if (workdir) return `w:${workdir}`;
    if (!project || !projects().includes(project)) return null;
    const root = getProjectDir?.(project);
    return root ? `w:${root}` : `p:${project}`;
  }
  // Pending (live) task approval that holds the destination's folder, if any. Terminal states never hold it.
  function holder(dest, exceptId = null) {
    const folder = folderOf(dest || {});
    if (!folder) return null;
    return pending().find(a => a.kind !== 'post' && a.id !== exceptId && folderOf(a) === folder) || null;
  }
  async function request(dest, text, summary, meta, origin) {
    check(Number.isSafeInteger(owner) && notify, t('Approvals are not configured.'));
    check(validSummary(summary), t('Give the action as a single line of up to 240 characters.'));
    check(typeof text === 'string' && text.trim() && text.length <= 2400 && !/[\p{Cf}\r\u0000]/u.test(text), t('Approval needs the full text, up to 2400 characters.'));
    check(!dest.id?.startsWith('new:') && agents().includes(dest.agent), t('Needs an available session with a persistent ID, or delegate.'));
    return store({project:dest.project, agent:dest.agent, target:dest.id, workdir:dest.workdir || null, text, summary:summary.trim(), meta},origin);
  }
  function requestPost(post,origin) {
    check(posts && post.channel && post.previewId && Number.isSafeInteger(owner) && notify,t('No preview.'));
    return store({...post,kind:'post',summary:t('Publish a post to {channel}', { channel: post.channel })},origin);
  }
  async function store(fields,origin) {
    check(pending().length < 30, t('Too many open approvals.'));
    const createdAt = now();
    const a = { ...fields,id:randomBytes(10).toString('hex'),owner,generation:s.generation,chatId:s.chatId,threadId:s.threadId,
      status:'pending',createdAt,expiresAt:createdAt+DAY };
    // Never evict live approvals. Keep recent terminal states for old buttons.
    for (let i=records.length-1, kept=0; i>=0; i--) {
      if (records[i].status !== 'pending' && ++kept > 100 && records[i].expiresAt <= createdAt) records.splice(i,1);
    }
    records.push(a);
    save();
    try {
      const message = await notify(a);
      if (message?.message_id) { a.cardId = message.message_id; save(); }
    } catch {
      return {id:a.id,status:a.status,warning:t('The card was not delivered. Open /orchestrator approvals.')};
    }
    if (origin && a.cardId && a.generation === s.generation && a.status==='pending' && deliverChallenge) {
      const challenge = codes.issue(a,origin.scope);
      if (challenge && deliverChallenge(origin,challenge.text)) return {id:a.id,status:a.status,voicePrompted:true,expiresAt:a.expiresAt};
      codes.remove(origin.scope);
    }
    return {id:a.id,status:a.status,expiresAt:a.expiresAt};
  }
  async function launch(a) {
    const dest = a.target ? resolve({leader:true}, a.target) : {project:a.project,agent:a.agent,id:null};
    check(dest.agent === a.agent && dest.project === a.project && (dest.workdir || null) === a.workdir &&
      (a.target || projects().includes(a.project)), t('The recipient changed.'));
    const ownerApproval = {id:a.id,summary:a.summary,approvedAt:a.approvedAt};
    const result = await dispatch(dest, a.text, {...a.meta, ownerApproval});
    delete a.error;
    if (result?.delivery) a.delivery = result.delivery;
    delete a.queuedAt;
  }
  function fail(a, error) {
    const reason = safeReason(error);
    const code = pick(() => error?.code) || null;
    log({event:'orchestra.approval.error', id:a.id, kind:a.kind || 'task', code, reason});
    if (code === 'WORKSPACE_BUSY' && a.kind !== 'post' && a.taskId == null) {
      // Confirmed grant is kept: it waits for the folder and starts by itself (see drain).
      a.status = 'queued';
      a.queuedAt ||= now();
      delete a.error;
    } else { a.status = 'failed'; a.error = reason; delete a.queuedAt; }
  }
  // Start confirmed requests whose folder was busy; called from the orchestrator tick.
  let draining = false;
  async function drain() {
    if (draining || !enabled()) return;
    draining = true;
    try {
      expire();
      for (const a of records.filter(x => x.status === 'queued')) {
        a.status = 'approved'; // verify() needs it while the task is bound
        try { await launch(a); } catch (error) { fail(a, error); }
        save();
        if (a.status !== 'queued') await Promise.resolve(updateCard?.(a)).catch(() => {});
      }
    } finally { draining = false; }
  }
  async function decide(id, approve, actor, method='telegram') {
    check(Number.isSafeInteger(owner) && actor === owner, t('Owner only.'));
    expire();
    const a = records.find(x => x.id === id && x.owner === actor && x.generation === s.generation);
    if (!a || a.status !== 'pending') return {record:a, changed:false};
    if (!approve) {
      a.status = 'rejected';
      save();
      return {record:a, changed:true};
    }
    // Consume before any await. A failed enqueue is terminal, not a replayable grant.
    a.status = a.kind === 'post' ? 'publishing' : 'approved';
    a.approvedAt = now();
    a.approvalMethod = method;
    save();
    try {
      if (a.kind === 'post') {
        const published = await posts.publish(a);
        check(published?.message_id, t('No Telegram confirmation.'));
        a.publishedId = published.message_id;
        delete a.error;
        a.status = 'published';
        save();
        return {record:a,changed:true};
      }
      await launch(a);
    } catch (error) {
      fail(a, error);
    }
    save();
    return {record:a, changed:true};
  }
  function verify(task) {
    const meta = task.orchestra;
    const proof = meta?.ownerApproval;
    if (!proof || !enabled() || meta.generation !== s.generation || meta.from !== 'orchestrator' || meta.leader) return null;
    const a = records.find(x => x.id === proof.id);
    if (!a || a.owner !== owner || a.status !== 'approved' || a.generation !== s.generation ||
        a.summary !== proof.summary || a.approvedAt !== proof.approvedAt || a.target !== meta.target ||
        a.project !== task.projectKey || a.agent !== task.agentId || a.text !== task.prompt ||
        (a.workdir && a.workdir !== task.workdir) || a.taskId !== task.id || task.id == null || a.boundKey !== task.jobKey || (a.target && a.target !== task.explicitConvId)) return null;
    return {id:a.id,summary:a.summary,approvedAt:a.approvedAt,...(a.approvalMethod==='voice'||a.approvalMethod==='miniapp'?{method:a.approvalMethod}:{})};
  }
  function bind(task) {
    if (!task.orchestra?.ownerApproval) return;
    const a = records.find(x => x.id === task.orchestra.ownerApproval.id);
    check(a && a.taskId == null, t('The approval has already been used.'));
    a.taskId = task.id;
    a.boundKey = task.jobKey;
    check(verify(task), t('The approval is not valid.'));
    save();
  }
  function enableVoice(value) {
    codes.clear();
    s.voiceCodes = value === true;
    save();
  }
  return {request, requestPost, pending, list, holder, decide, expire, verify, bind, enableVoice, drain, handleVoice:codes.handle};
}
