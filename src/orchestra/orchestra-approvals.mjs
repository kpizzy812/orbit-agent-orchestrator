import { voiceApprovals } from '../voice/voice-approval.mjs';
import { randomBytes } from 'node:crypto';
import { t } from '../i18n.mjs';
import { redact } from '../redact.mjs';

const DAY = 86400000;
const check = (ok, message) => { if (!ok) throw new Error(message); };
// A short owner-facing reason without tokens, paths' secrets or stack traces.
const clip = value => redact(value)
  .replace(/[\p{Cc}\p{Cf}]+/gu,' ').trim().slice(0,200);
const pick = read => { try { const v = read(); return typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint' ? clip(v) : ''; } catch { return ''; } };
// Never empty: a missing, blank, non-string or "undefined"/"[object Object]" message becomes 'Unknown error'.
export const safeReason = error => [pick(() => error?.message), pick(() => error)]
  .find(r => r && !/^(?:undefined|null|nan|\[object \w+\])$/i.test(r)) || t('Unknown error');
const validSummary = value => typeof value === 'string' && value.trim() && value.length <= 240 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
// Bounded so five complete rows, including full refs and commits, fit on a Telegram card.
const reviewFields = { id: 80, runId: 80, project: 100, branch: 255, commit: 64 };
const reviewRowKey = item => JSON.stringify(Object.keys(reviewFields).map(key => item[key]));
const manifestKey = items => JSON.stringify(items.map(reviewRowKey).sort());
// Positive check: only plain task approvals launch work, hold folders or verify a task.
const isTask = a => a.kind == null || a.kind === 'task';
const isOpen = a => a.status === 'pending' || (a.kind === 'review_batch' && a.status === 'reviewing');
// Telegram identifies the request by ID alone, so its displayed manifest cannot be replaced.
function freezeManifest(a) {
  for (const item of a.items) Object.freeze(item);
  Object.defineProperty(a, 'items', { value: Object.freeze(a.items), enumerable: true, writable: false, configurable: false });
}

// State belongs to one worker. Both human confirmation paths use the same claim.
export function createApprovals({ s, owner, posts, enabled, save, now, notify, updateCard, deliverChallenge, resolve, dispatch, projects, getProjectDir, agents, reviewBatch, log = entry => console.error(JSON.stringify(entry)) }) {
  const records = s.approvals ||= [];
  const activeReviews = new Set();
  for (const a of records) if (a.kind === 'review_batch') freezeManifest(a);
  const codes = voiceApprovals({now,decide,enabled:()=>enabled() && s.voiceCodes === true,update:updateCard});
  function expire(opts) {
    codes.prune();
    let changed = false;
    for (const a of records) {
      if (a.kind === 'review_batch' && a.status === 'reviewing' && !activeReviews.has(a.id)) {
        a.status = 'failed'; // Restarted mid-decision: don't replay a possibly recorded review.
        a.error = t('Recording the review was interrupted. Check the current review status.');
        changed = true;
      }
      if (a.status !== 'pending') continue;
      if (!enabled() || a.generation !== s.generation || a.owner !== owner || a.expiresAt <= now()) {
        a.status = a.expiresAt <= now() ? 'expired' : 'cancelled';
        if (a.status === 'cancelled' && isTask(a)) a.unreported = true; // the orchestrator tells the new leader
        // The Telegram card still shows buttons: the orchestrator tick edits it (sweep()).
        if (a.cardId || a.views?.length) a.cardDirty = true;
        changed = true;
      }
    }
    for (const a of records) {
      // Confirmed-and-queued grants outlive expiresAt, but not a reconfigured orchestrator.
      if (a.status === 'queued' && (!enabled() || a.generation !== s.generation || a.owner !== owner)) { Object.assign(a, { status: 'cancelled', unreported: true, cardDirty: true }); changed = true; }
    }
    if (changed && !opts?.deferSave) save();
  }
  function pending() {
    expire();
    return records.filter(a => a.status === 'pending');
  }
  // Every record that still waits (pending, or a review being recorded), oldest first.
  function open() {
    expire();
    return records.filter(isOpen).sort((a, b) => a.createdAt - b.createdAt);
  }
  const get = id => records.find(a => a.id === id) || null;
  // Edit the cards of records that closed by themselves (expired, cancelled), once.
  async function sweep() {
    expire();
    const dirty = records.filter(a => a.cardDirty);
    for (const a of dirty) {
      delete a.cardDirty;
      await Promise.resolve(updateCard?.(a)).catch(() => {});
    }
    if (dirty.length) save();
    return dirty.length;
  }
  // Pending requests plus the latest decided ones (so a card keeps its result for a while), newest first.
  function list(recent = 5, maxAge = DAY) {
    expire();
    const closed = records.filter(a => !isOpen(a) && a.createdAt > now() - maxAge).slice(-recent);
    return [...records.filter(isOpen), ...closed].sort((a, b) => b.createdAt - a.createdAt);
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
    return pending().find(a => isTask(a) && a.id !== exceptId && folderOf(a) === folder) || null;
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
  // extra.digest: the morning digest rides on this card (autonomy.mjs); display data only, not part of the manifest.
  async function requestBatch(items, extra = {}) {
    check(enabled() && typeof reviewBatch === 'function' && Number.isSafeInteger(owner) && notify, t('Approvals are not configured.'));
    const invalid = t('Expected one to five ready branches with item ID, run ID, project, branch and commit.');
    check(Array.isArray(items) && items.length > 0 && items.length <= 5, invalid);
    const byId = new Map();
    for (const item of items) {
      const row = {};
      for (const [key, limit] of Object.entries(reviewFields)) {
        const value = item?.[key];
        check(typeof value === 'string' && value.trim() && value.length <= limit && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value), invalid);
        row[key] = value;
      }
      const prior = byId.get(row.id);
      check(!prior || reviewRowKey(prior) === reviewRowKey(row), invalid);
      byId.set(row.id, row);
    }
    expire();
    const manifest = [...byId.values()];
    const key = manifestKey(manifest);
    const at = now();
    const current = records.filter(a => a.kind === 'review_batch' && a.owner === owner && a.generation === s.generation);
    const same = current.findLast(a => (a.status === 'reviewing' || (a.expiresAt > at && !['expired','cancelled'].includes(a.status))) && manifestKey(a.items) === key);
    if (same) return { id:same.id,status:same.status,expiresAt:same.expiresAt };
    // store() claims synchronously before its first await, including while Telegram is sending.
    check(!current.some(isOpen), t('A branch review is already open.'));
    const digestJson = extra?.digest && typeof extra.digest === 'object' ? JSON.stringify(extra.digest) : '';
    const digest = digestJson && digestJson.length <= 8000 ? JSON.parse(digestJson) : null;
    return store({ kind:'review_batch',items:manifest,rows:manifest.map(() => null),...(digest && Object.keys(digest).length ? {digest} : {}) });
  }
  async function store(fields,origin) {
    check(pending().length < 30, t('Too many open approvals.'));
    const createdAt = now();
    const a = { ...fields,id:randomBytes(10).toString('hex'),owner,generation:s.generation,chatId:s.chatId,threadId:s.threadId,
      status:'pending',createdAt,expiresAt:createdAt+DAY };
    if (a.kind === 'review_batch') freezeManifest(a);
    // Never evict live approvals. Keep recent terminal states for old buttons.
    for (let i=records.length-1, kept=0; i>=0; i--) {
      if (!isOpen(records[i]) && ++kept > 100 && records[i].expiresAt <= createdAt) records.splice(i,1);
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
    if (code === 'WORKSPACE_BUSY' && isTask(a) && a.taskId == null) {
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
      for (const a of records.filter(x => x.status === 'queued' && isTask(x))) {
        a.status = 'approved'; // verify() needs it while the task is bound
        try { await launch(a); } catch (error) { fail(a, error); }
        save();
        if (a.status !== 'queued') await Promise.resolve(updateCard?.(a)).catch(() => {});
      }
    } finally { draining = false; }
  }
  async function decideBatch(a, approve, method) {
    if (method === 'voice') return {record:a,changed:false};
    // Claim both yes and no before the callback or another surface can process the same card.
    a.status = 'reviewing';
    activeReviews.add(a.id);
    try {
      if (approve) a.approvedAt = now();
      a.approvalMethod = method;
      save();
      try {
        check(typeof reviewBatch === 'function', t('Approvals are not configured.'));
        // Rows already decided one by one keep their decision; "all" applies to the rest.
        const open = a.items.map((item, i) => [item, i]).filter(([, i]) => !a.rows?.[i]);
        if (open.length) await reviewBatch(open.length === a.items.length ? a.items : Object.freeze(open.map(([item]) => item)), approve);
        if (a.rows) for (const [, i] of open) a.rows[i] = approve ? 'accepted' : 'rejected';
        a.status = approve || a.rows?.includes('accepted') ? 'approved' : 'rejected';
      } catch (error) {
        fail(a, error);
      }
      save();
      return {record:a,changed:true};
    } finally { activeReviews.delete(a.id); }
  }
  // One row of a review card: the same engine and claim as the whole card; the card stays open for the other rows.
  async function decideRow(id, index, approve, actor, method='telegram') {
    check(Number.isSafeInteger(owner) && actor === owner, t('Owner only.'));
    expire();
    const a = records.find(x => x.id === id && x.owner === actor && x.generation === s.generation);
    if (!a || a.kind !== 'review_batch' || a.status !== 'pending' || method === 'voice') return {record:a, changed:false};
    if (!Number.isSafeInteger(index) || index < 0 || index >= a.items.length) return {record:a, changed:false};
    a.rows ||= a.items.map(() => null);
    if (a.rows[index]) return {record:a, changed:false};
    a.status = 'reviewing';
    activeReviews.add(a.id);
    try {
      a.approvalMethod = method;
      save();
      try {
        check(typeof reviewBatch === 'function', t('Approvals are not configured.'));
        await reviewBatch(Object.freeze([a.items[index]]), Boolean(approve));
        a.rows[index] = approve ? 'accepted' : 'rejected';
        if (approve) a.approvedAt ||= now();
      } catch (error) {
        a.rows[index] = 'failed';
        a.error = safeReason(error);
        log({event:'orchestra.approval.error', id:a.id, kind:'review_row', reason:a.error});
      }
      const done = a.rows.every(Boolean);
      a.status = !done ? 'pending' : a.rows.includes('accepted') ? 'approved' : a.rows.every(x => x === 'failed') ? 'failed' : 'rejected';
      save();
      return {record:a, changed:true};
    } finally { activeReviews.delete(a.id); }
  }
  async function decide(id, approve, actor, method='telegram') {
    check(Number.isSafeInteger(owner) && actor === owner, t('Owner only.'));
    expire();
    const a = records.find(x => x.id === id && x.owner === actor && x.generation === s.generation);
    if (!a || a.status !== 'pending') return {record:a, changed:false};
    if (a.kind === 'review_batch') return decideBatch(a, Boolean(approve), method);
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
    if (!a || !isTask(a) || a.owner !== owner || a.status !== 'approved' || a.generation !== s.generation ||
        a.summary !== proof.summary || a.approvedAt !== proof.approvedAt || a.target !== meta.target ||
        a.project !== task.projectKey || a.agent !== task.agentId || a.text !== task.prompt ||
        (a.workdir && a.workdir !== task.workdir) || a.taskId !== task.id || task.id == null || a.boundKey !== task.jobKey || (a.target && a.target !== task.explicitConvId)) return null;
    return {id:a.id,summary:a.summary,approvedAt:a.approvedAt,...(a.approvalMethod==='voice'||a.approvalMethod==='miniapp'?{method:a.approvalMethod}:{})};
  }
  function bind(task) {
    if (!task.orchestra?.ownerApproval) return;
    const a = records.find(x => x.id === task.orchestra.ownerApproval.id);
    check(a && isTask(a) && a.taskId == null, t('The approval has already been used.'));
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
  return {request, requestPost, requestBatch, decideRow, pending, open, get, sweep, list, holder, decide, expire, verify, bind, enableVoice, drain, handleVoice:codes.handle};
}
