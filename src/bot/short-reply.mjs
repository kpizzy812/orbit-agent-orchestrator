// The orchestrator writes like a person in a chat. The prompt alone did not achieve that, so the length is checked
// here, before the reply is sent: a long one goes back to the same session once, and if that does not help, the first
// thought stays outside and the rest is folded. Nothing is ever dropped: the full text stays in the same message.
import { spawn } from 'node:child_process';
import { data, t } from '../i18n.mjs';
import { speechText } from '../miniapp/web/speech.js';
import { longestProse, partMarkdown, splitCopyBlocks } from './copy-blocks.mjs';
import { isAlert, readReply } from './proof-card.mjs';

// report: the answer to a worker's report or to a timer; talk: the answer to the owner; spoken: what "Listen" reads,
// about 20 seconds (the local Russian voice reads 16-17 characters a second).
export const SHORT_LIMITS = Object.freeze({ report: 300, talk: 500, spoken: 320 });
// The owner is waiting for the reply: a rewrite that takes longer is dropped and the text is folded as it is.
export const ASK_TIMEOUT_MS = 20_000;
const FOLD_PART = 11_000;

// The owner asked for something long: details, a list, or a text to pass on (a post, a brief, a document). A word
// alone is not a request ("drop the list", "in the task list"): it has to be asked for, and not refused.
const ASKS_LONG = /\b(?:in (?:more )?detail|as a list|step by step|elaborate)\b|\b(?:give|show|send|make|write|draft|need|want)\b[^.!?\n]{0,30}?\b(?:list|draft|post|document|brief|spec|full (?:report|text|answer|reply))\b|^[ \t]*(?:list|draft|elaborate)\b/im;
const NOT_ASKING = /\b(?:no|not|without|drop|remove|stop|less|too|why)\b|n't\b/i;
const MONEY = /(?:[$€₽£]\s?\d[\d\s.,]*|\d[\d\s.,]*\s?(?:[$€₽£]|(?:USD|EUR|RUB|USDT)\b))/gi;
const URL_RE = /\bhttps?:\/\/[^\s)>\]"'`<]+/g;

export function asksForLong(words) {
  const text = String(words || '');
  const asks = data('short.asksLong', ASKS_LONG), refused = data('short.notAsking', NOT_ASKING);
  // A refusal counts only in the clause of the request itself.
  return [...text.matchAll(new RegExp(asks.source, asks.flags.replace('g', '') + 'g'))].some((hit) =>
    !refused.test(`${text.slice(0, hit.index).split(/[.!?,;:\n]/).at(-1).slice(-30)}${hit[0]}`));
}

// -> the limit in characters, or null when the rule does not apply to this turn.
// Workers, posts sent by tools, Siri, calls, voice dialog (it has its own rule), meetings and tickets are not touched.
export function replyLimit(task, extraWords = '') {
  const meta = task?.orchestra;
  if (!meta?.leader || meta.shortcutId || meta.voice || meta.callLane || meta.meeting || meta.ticket || meta.backlogRun) return null;
  const automatic = Boolean(meta.automatic || meta.from || meta.deliveryId || meta.workerNotice);
  // The prompt of an automatic turn is a report, not the owner's words.
  if (!automatic && asksForLong(`${task.prompt || ''}\n${extraWords}`)) return null;
  return automatic ? SHORT_LIMITS.report : SHORT_LIMITS.talk;
}

export const visibleLength = (text) => speechText(text).length;

// Headings, bold lead-ins and bullet marks make a chat message read as a report. Code blocks stay as they are.
export function plainChat(text) {
  return String(text || '').split(/(```[\s\S]*?(?:```|$))/).map((part, i) => (i % 2 ? part : part
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/\*\*(?=\S)([^\n]*?\S)\*\*/g, '$1')
    .replace(/__(?=\S)([^\n]*?\S)__(?![\p{L}\p{N}])/gu, '$1')
    .replace(/^[ \t]*[-*•][ \t]+/gm, '')
    .replace(/\n{3,}/g, '\n\n'))).join('').trim();
}

const sentences = (text) => String(text).split('\n').flatMap((line) => line.split(/(?<=[.!?…][»”")]*)\s+/u)).map((s) => s.trim()).filter(Boolean);

// Whole sentences up to the limit, at least one: nothing is cut in the middle.
export function firstThought(text, limit) {
  const prose = String(text).replace(/```[\s\S]*?(?:```|$)/g, ' ');
  let head = '';
  for (const line of prose.split('\n')) {
    let started = false;
    for (const sentence of sentences(line)) {
      const next = head ? `${head}${started ? ' ' : '\n\n'}${sentence}` : sentence;
      if (head && visibleLength(next) > limit) return head;
      head = next;
      started = true;
    }
  }
  return head;
}

const digits = (value) => value.replace(/[^\d]/g, '');

// Word beginnings, to recognise a sentence the model said in its own words.
const stems = (text) => new Set((String(text).toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || []).map((word) => word.slice(0, 4)));
const retold = (sentence, short) => {
  const kept = stems(short);
  return [...stems(sentence)].filter((stem) => kept.has(stem)).length >= 2;
};

// What the owner must not lose: the question to them, a breakage, sums and links. Returns the sentences of the
// original that the short text does not carry.
export function missingFacts(original, short) {
  const said = readReply(original);
  const all = sentences(String(original).replace(/```[\s\S]*?(?:```|$)/g, ' '));
  const out = [];
  const add = (line) => { if (line && !out.includes(line) && !short.includes(line)) out.push(line); };
  const alert = all.find((s) => isAlert(s) && !/^#/.test(s));
  if (alert && !sentences(short).some(isAlert) && !retold(alert, short)) add(alert);
  const have = digits(short);
  for (const sum of String(original).match(MONEY) || []) {
    if (digits(sum) && !have.includes(digits(sum))) add(all.find((s) => s.includes(sum.trim())) || sum.trim());
  }
  for (const url of new Set(String(original).match(URL_RE) || [])) {
    const link = url.replace(/[.,;:!?]+$/, '');
    if (!short.includes(link) && !out.some((line) => line.includes(link))) out.push(link);
  }
  if (said.question && !short.includes('?')) {
    // With the sentence before it: "do you hold it back?" alone does not say what "it" is.
    const at = all.findLastIndex((s) => s.includes('?'));
    add(at < 0 ? said.question : all.slice(Math.max(0, at - 1), at + 1).filter((s) => !short.includes(s)).join(' '));
  }
  return out;
}

const withFacts = (original, short) => [short, ...missingFacts(original, short).map(plainChat)].join('\n\n');

// The text "Listen" reads: the first thought, with the question to the owner when there is one.
export function spokenPart(short, limit = SHORT_LIMITS.spoken) {
  const clean = String(short).replace(URL_RE, '').trim();
  if (visibleLength(clean) <= limit) return clean;
  const question = [...sentences(clean)].reverse().find((s) => s.endsWith('?'));
  const room = question && question.length < limit / 2 ? limit - question.length - 1 : limit;
  let head = firstThought(clean, room);
  if (visibleLength(head) > limit) head = `${head.slice(0, limit).replace(/\s+\S*$/, '')}…`; // one endless sentence
  return question && room < limit && !head.includes(question) ? `${head} ${question}` : head;
}

// Ready messages for sendFormatted: the short text, and the whole original folded below it.
export function withDetails(head, original) {
  const body = String(original).replace(/<\/?(?:details|summary)\b[^>]*>/gi, '').trim();
  const parts = [];
  let part = '', fence = '';
  for (const line of body.split('\n')) {
    if (part && part.length + line.length + 1 > FOLD_PART) { parts.push(fence ? `${part}\n\`\`\`` : part); part = fence; }
    part = part ? `${part}\n${line.slice(0, FOLD_PART)}` : line.slice(0, FOLD_PART);
    if (/^\s*```/.test(line)) fence = fence ? '' : line.trim(); // reopened with its language
  }
  parts.push(part);
  const blocks = parts.map((text, i) => `<details><summary>${t('More')}${parts.length > 1 ? ` · ${i + 1}/${parts.length}` : ''}</summary>\n\n${text.trim()}\n\n</details>`);
  return [`${head}\n\n${blocks[0]}`, ...blocks.slice(1)];
}

export const shorterPrompt = (answer, limit) => t(`[The bot checks the length before sending. Your reply below is {length} characters and the limit is {limit}. Say the same thing shorter, the way a person texts: plain sentences, no headings, no bold, no lists. Keep the question to the owner, what broke or is at risk, sums and links. Do not use tools, do not add anything new. Output only the new reply text.]

{answer}`, { length: visibleLength(answer), limit, answer });

const proseOf = (text) => splitCopyBlocks(text).filter((part) => !part.copy).map((part) => part.text).join('\n\n');

// One text over the limit -> { short, outcome }: said again by the session, or its first thought.
async function saidShorter(original, limit, ask) {
  const plain = plainChat(original);
  let again = '';
  if (ask) {
    // Blocks meant for copying are sent from the original: the session repeats them, and they are dropped here.
    try { again = proseOf(plainChat(String(await ask(shorterPrompt(original, limit)) || '').replace(/^(?:MEMORY|CARD) \{.*\}$/gm, ''))); }
    catch (error) { console.error(JSON.stringify({ event: 'reply.shorten_failed', error: String(error?.message || error).slice(0, 120) })); }
  }
  // Anything but a real, shorter reply is treated as a failure: the original is the source then.
  if (again.length < 12 || again === '[QUIET]' || visibleLength(again) >= visibleLength(plain)) again = '';
  const fits = again && visibleLength(again) <= limit;
  const short = withFacts(original, fits ? again : firstThought(again || plain, limit));
  return { short, outcome: fits ? 'rewritten' : again ? 'rewritten-folded' : 'folded' };
}

// The check itself. ask(prompt) -> the same session says it again; it may fail or be absent (other frameworks).
// -> { text, short, spoken, folded }: text is what is sent (a string or ready messages), short is what is read aloud.
// Blocks meant for copying do not count and keep their places with their labels. The longest text around them is
// shortened; whatever is cut goes into the one fold below it.
export async function shortenReply(answer, { limit, ask = null } = {}) {
  const original = String(answer || '').trim();
  const plain = plainChat(original);
  const done = (text, short, outcome) => ({ text, short, spoken: spokenPart(short), outcome });
  const parts = splitCopyBlocks(original);
  if (!parts.some((part) => part.copy)) {
    if (visibleLength(plain) <= limit) return done(plain, plain, plain === original ? 'kept' : 'plain');
    const { short, outcome } = await saidShorter(original, limit, ask);
    return done(withDetails(short, original), short, outcome);
  }
  const size = (text) => visibleLength(plainChat(text));
  const prose = parts.filter((part) => !part.copy).map((part) => part.text);
  const total = prose.reduce((sum, text) => sum + size(text), 0);
  if (total <= limit) {
    const same = prose.every((text) => plainChat(text) === text);
    return done(same ? original : parts.map((part) => (part.copy ? partMarkdown(part) : plainChat(part.text))), plainChat(prose.join('\n\n')), same ? 'kept' : 'plain');
  }
  const at = longestProse(parts, size), main = parts[at].text;
  const half = Math.floor(limit / 2), rest = total - size(main), room = Math.max(limit - rest, half);
  const cut = [], shown = [];
  let outcome = 'folded';
  for (const [i, part] of parts.entries()) {
    if (part.copy) { shown.push(part); continue; }
    const whole = plainChat(part.text.replace(/<\/?(?:details|summary)\b[^>]*>/gi, ''));
    let short = whole;
    if (i === at && size(main) > room) ({ short, outcome } = await saidShorter(part.text, room, ask));
    else if (i !== at && rest > half) short = withFacts(part.text, firstThought(whole, Math.floor(half / (prose.length - 1))));
    if (short !== whole) cut.push(part.text);
    shown.push({ copy: false, text: short });
  }
  const text = shown.flatMap((part, i) => (i === at && cut.length ? withDetails(part.text, cut.join('\n\n')) : [partMarkdown(part)]));
  return done(text, shown.filter((part) => !part.copy).map((part) => part.text).join('\n\n'), outcome);
}

// One headless run of the CLI that returns the final text. The caller builds the arguments of a forked resume.
export function runOnce({ bin, args, env, cwd, input = null, parseLine, acc, timeoutMs = ASK_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/nice', ['-n', '10', bin, ...args], { env, cwd, stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'ignore'], detached: true });
    const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } };
    const timer = setTimeout(() => { kill(); reject(new Error('timeout')); }, timeoutMs);
    let buffer = '';
    const feed = (line) => { try { parseLine(line.trim(), acc); } catch { /* a foreign line */ } };
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop();
      lines.forEach(feed);
    });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      feed(buffer);
      const text = (acc.finalText || acc.streamed || '').trim();
      if (code === 0 && text && (!acc.status || acc.status === 'SUCCESS')) resolve(text);
      else reject(new Error(`exit ${code}`));
    });
    if (input !== null) { child.stdin.on('error', () => {}); child.stdin.end(input); }
  });
}
