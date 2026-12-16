import { randomInt, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { data, t } from '../i18n.mjs';

// Spoken-number grammar and the vote words are language data (the Russian set lives in the private catalog).
const GRAMMAR = {
  units: 'zero one two three four five six seven eight nine'.split(' '),
  teens: 'ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' '),
  tens: 'twenty thirty forty fifty sixty seventy eighty ninety'.split(' '),
  extra: [['oh', '0'], ['o', '0']],
  approve: ['confirm', 'yes', 'approve'],
  reject: ['cancel', 'reject', 'decline'],
  code: 'code',
};
const grammar = () => {
  const g = data('voice.approval.grammar', GRAMMAR);
  const words = new Map([...g.units, ...g.teens].map((w, n) => [w, String(n)]));
  for (const [i, w] of g.tens.entries()) words.set(w, String((i + 2) * 10));
  for (const [w, n] of g.extra) words.set(w, n);
  return { ...g, words };
};

// Closed grammar. A number embedded in a longer instruction is never a vote.
export function parseVote(input) {
  const { words, approve, reject, code } = grammar();
  const text = input.toLowerCase().trim().replace(/[.!]+$/u,'').replace(/[,‐‑–—-]/gu,' ').replace(/\s+/gu,' ').trim();
  const match = new RegExp(`^(?:(${[...approve, ...reject].join('|')}) )?(?:${code} )?(.+)$`, 'u').exec(text);
  if (!match) return null;
  const parts = match[2].split(' ');
  let digits = '';
  for (let i=0;i<parts.length;i++) {
    const value = words.get(parts[i]) ?? parts[i];
    if (!/^\d{1,4}$/.test(value)) return null;
    const next = words.get(parts[i+1]);
    if (words.has(parts[i]) && /^[2-9]0$/.test(value) && /^[1-9]$/.test(next)) {
      digits += value[0]+next;
      i++;
    } else digits += value;
  }
  if (digits.length !== 4) return null;
  return {digits, approve:!reject.includes(match[1])};
}

const DECLINE_HINT = /(?:(?:do not|don't|no need)|cancel|reject|declin|confirm|approv|\b\d{4}\b)/iu;
const fingerprint = a => createHash('sha256').update(JSON.stringify([a.id,a.generation,a.owner,a.kind,a.summary,a.text,a.target,a.project,a.agent,a.workdir,a.meta,a.channel,a.format,a.coverHash,a.previewId])).digest('hex');

// Never persist codes (even a hash is trivial to brute-force for 4 digits).
// A restart or a second challenge leaves the earlier Telegram button valid.
export function voiceApprovals({now=Date.now, decide, enabled, update, random=randomInt}) {
  const live=new Map(), reserved=new Map();
  function prune() {
    for (const [scope,v] of live) if (!enabled() || v.record.status!=='pending' || v.until<=now()) live.delete(scope);
    for (const [code,until] of reserved) if (until<=now()) reserved.delete(code);
  }
  function issue(record,scope) {
    prune();
    if (!scope || !enabled() || record.status!=='pending' || live.size>=32) return null;
    let voiceCode;
    for (let i=0;i<32;i++) {
      voiceCode=String(random(1000,10000));
      if (!reserved.has(voiceCode)) break;
      voiceCode=null;
    }
    if (!voiceCode) return null;
    reserved.set(voiceCode,now()+86400000);
    live.set(scope,{record,voiceCode,until:now()+300000,attempts:0,stamp:fingerprint(record)});
    const g = grammar();
    const action = record.kind==='post' ? t('{summary}, preview number {id}', { summary: record.summary, id: record.previewId }) : `${record.project}: ${record.summary}`;
    return {voiceCode, text:t('Requested: {action}. To confirm, repeat the digits: {digits}.', { action, digits: [...voiceCode].map(d=>g.units[d]).join(', ') })};
  }
  async function handle(scope,text) {
    prune();
    if (!scope || !enabled()) return null;
    const active=live.get(scope);
    const vote=parseVote(text);
    if (!vote) {
      if (active && data('voice.approval.declineHint', DECLINE_HINT).test(text)) return t('The action was not confirmed.');
      return null;
    }
    if (!active) return t('There is no active voice code. Check Telegram.');
    if (vote.digits !== active.voiceCode) {
      if (++active.attempts>=3) {
        live.delete(scope);
        return t('The voice code was voided. Use the button in Telegram.');
      }
      return t('The code does not match.');
    }
    live.delete(scope); // Claim before any async work, including a concurrent button.
    const {record:a,stamp}=active;
    if (stamp!==fingerprint(a)) return t('The request changed. Check Telegram.');
    const {record,changed}=await decide(a.id,vote.approve,a.owner,'voice');
    if (!changed) return t('The request is already closed or unavailable.');
    await update?.(record);
    if (record.status==='rejected') return t('Cancelled.');
    if (record.status==='published') return t('Code accepted. The post was published to {channel}.', { channel: record.channel });
    if (record.status==='pending') return t('The project folder is busy. The request is waiting; confirm with the Telegram button later.');
    if (!['approved','queued'].includes(record.status)) return t('Code accepted, but the service did not confirm the operation. Check Telegram.');
    return t('Code accepted, handing it over to work: {summary}.', { summary: record.summary });
  }
  return {issue,handle,prune,remove:scope=>live.delete(scope),clear:()=>live.clear()};
}

// Authenticate the admin worker's decision to the gateway. Never accept a
// persisted approvalMethod flag alone as permission to send a channel post.
export function signVoicePost(record,key) {
  return createHmac('sha256',key).update(JSON.stringify([fingerprint(record),record.approvedAt])).digest('hex');
}
export function verifyVoicePost(record,signature,key,used,now=Date.now()) {
  if (!key || !record || record.kind !== 'post' || record.status !== 'publishing' ||
      record.approvalMethod !== 'voice' || !Number.isSafeInteger(record.approvedAt) ||
      now < record.approvedAt || now-record.approvedAt > 60000 || typeof signature !== 'string' ||
      !/^[a-f0-9]{64}$/.test(signature) || used.has(record.id)) return false;
  if (!timingSafeEqual(Buffer.from(signature),Buffer.from(signVoicePost(record,key)))) return false;
  for (const [id,ts] of used) if (now-ts>60000) used.delete(id);
  used.set(record.id,now);
  return true;
}
