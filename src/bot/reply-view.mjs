// How a finished reply looks in the chat. A short one is sent as it is. A long one starts with its essence in up to
// three lines (plus the question to the owner, if there is one); the whole text stays in the same message, folded.
// The lines are the agent's own words: nothing here is written or judged by the bot.
import { t } from '../i18n.mjs';
import { longestProse, partMarkdown, splitCopyBlocks } from './copy-blocks.mjs';
import { readReply } from './proof-card.mjs';
import { humanDuration } from './status-view.mjs';

export const REPLY_LIMITS = { chars: 1200, lines: 18, lead: 600, leadLines: 5, part: 11_000, alerts: 4 };

// Up to a few of them outside the fold; the rest are counted, so that nothing looks fine only because it is out of sight.
function alertBlock(alerts, head) {
  const hidden = alerts.filter((line) => !head.includes(line) && !head.includes(inline(line)));
  if (!hidden.length) return '';
  const more = hidden.length - REPLY_LIMITS.alerts;
  return `\n\n${hidden.slice(0, REPLY_LIMITS.alerts).map((line) => `⚠️ ${inline(line)}`).join('\n\n')}${more > 0 ? `\n\n${t('⚠️ …and {n} more warnings in the full reply', { n: more })}` : ''}`;
}

const SEPARATOR = /^\s*-{3,}\s*$/m;
const full = (text) => text.split('\n').filter((line) => line.trim()).length;
const isLong = (text) => text.length > REPLY_LIMITS.chars || full(text) > REPLY_LIMITS.lines;
// Line starts and tags inside the quoted line must not turn into markup of our own.
const inline = (line) => line.replace(/\\\$/g, '$').replace(/[\\*_`~[\]<>=|]/g, '\\$&');

// Cuts before a paragraph and never inside a code block, so that every part is valid Markdown.
function split(text, max) {
  const parts = [];
  let part = '', fence = '';
  for (const line of text.split('\n')) {
    if (part.length + line.length + 1 > max && part) {
      parts.push(fence ? `${part}\n\`\`\`` : part);
      part = fence;
    }
    let rest = line;
    while (rest.length > max) { parts.push(part ? `${part}\n${rest.slice(0, max)}` : rest.slice(0, max)); part = ''; rest = rest.slice(max); }
    part = part ? `${part}\n${rest}` : rest;
    const mark = /^\s*```/.test(line);
    if (mark) fence = fence ? '' : line.trim();
  }
  if (part.trim()) parts.push(part);
  return parts;
}

const details = (body, i, total) => `<details><summary>${t('Full reply')}${total > 1 ? ` · ${i + 1}/${total}` : ''}</summary>\n\n${body.trim()}\n\n</details>`;

// -> the Markdown messages to send, or null when the reply should go as it is.
// lead: false leaves out the essence: the card that follows already shows it.
// Blocks meant for copying keep their places with their labels; the longest text around them is folded, once.
export function foldReply(reply, { lead = true } = {}) {
  const body = String(reply || '').trim();
  const parts = splitCopyBlocks(body);
  // A block meant for copying leaves the message anyway: only what stays in it can make it long.
  if (!isLong(parts.filter((part) => !part.copy).map((part) => part.text).join('\n\n')) || /<\/?details\b/i.test(body)) return null;
  if (!parts.some((part) => part.copy)) return foldText(body, lead);
  const at = longestProse(parts), text = parts[at].text;
  const own = SEPARATOR.exec(text)?.index === 0; // the summary stands above the blocks, only the details are here
  const folded = own || isLong(text) ? foldText(text, lead, own) : null;
  return folded && parts.flatMap((part, i) => (i === at ? folded : part.copy ? [partMarkdown(part)] : split(part.text, REPLY_LIMITS.part)));
}

// summarized: the essence is already in the chat above, so only a question or a warning stays outside the fold.
function foldText(body, lead, summarized = false) {
  const said = readReply(body);
  let head = '', rest = body;
  const at = body.search(SEPARATOR);
  if (summarized) rest = body.replace(SEPARATOR, '').trim();
  else if (at > 0) {
    // The agent wrote a short summary above a line, as asked: it stays as written and is not repeated below.
    const own = body.slice(0, at).trim();
    if (own.length >= 40 && own.length <= REPLY_LIMITS.lead && full(own) <= REPLY_LIMITS.leadLines && !own.includes('```')) {
      head = own;
      rest = body.slice(at).replace(SEPARATOR, '').trim();
    }
  }
  if (!head && !summarized) head = said.summary.map(inline).join('\n\n');
  // Without the essence the card shows it; a risk is named there as well (renderCard).
  if (!lead) { head = ''; rest = body; }
  else if (!rest || (!head && !summarized)) return null;
  else {
    if (said.question && !head.includes(said.question) && !head.includes(inline(said.question))) head += `\n\n❓ ${inline(said.question)}`;
    for (const need of said.needs) if (need !== said.question && !head.includes(need) && !head.includes(inline(need))) head += `\n\n👉 ${inline(need)}`;
    head = (head + alertBlock(said.alerts, head)).trim();
  }
  const parts = split(rest, REPLY_LIMITS.part).map((text, i, all) => details(text, i, all.length));
  return head ? [`${head}\n\n${parts[0]}`, ...parts.slice(1)] : parts;
}

// For a client or an API that has no folded blocks.
// The escapes of the quoted lines above the fold mean something only to Rich Markdown: they are taken away too.
export const unfold = (markdown) => markdown.replace(/^[\s\S]*?(?=<details>)/, (head) => head.replace(/\\([\\*_`~[\]<>=|])/g, '$1')).replace(/<details><summary>([^<]*)<\/summary>\n*/g, '**$1**\n\n').replace(/\n*<\/details>/g, '');

// The last line of a reply: where it comes from and how long it took. Token counts and ids are in /usage and in the history.
export function replyFooter({ ok = true, tag, seconds, hint = '', undelivered = 0, alone = false }) {
  return [`${ok ? '✅' : '⚠️'} ${alone ? `${ok ? t('Ready') : t('Ended with an error')} · ` : ''}${tag} · ${humanDuration(seconds)}`,
    ...(undelivered ? [t('📎 Files not delivered: {n}', { n: undelivered })] : []), ...(hint ? [hint] : [])].join('\n');
}
