// Names of sessions that say what the work is. Older versions saved service text as a name: the sender of a delegated
// task ("↪ orchestrator"), the CLI's own limit message (taken for the title model's answer), "Continue after the limit
// reset". Such a name is replaced with the first thing the session was asked to do, read once from its log.
import fs from 'node:fs';
import path from 'node:path';
import { data, t } from '../i18n.mjs';
import { cutText, plainLine } from '../orchestra/intake.mjs';
import { isGenericRelay } from './session-list.mjs';

const HEAD_BYTES = 48 * 1024;
const LIMIT = /^(?:⏸\s*)?(?:you['’]?ve|you have) (?:hit|reached) your\b|\blimit reached\b|\b(?:usage|weekly|opus|sonnet|\d+[- ]hour) limit\b.{0,20}\breset/iu;
const FAILURE = /^(?:api error|error:|execution error|cli error|invalid api key|not logged in|please run \/login|credit balance)/iu;
const CONTINUE = /^(?:continue after the limit reset|the limit has been reset|continue from where)/iu;
const NEVER = /(?!)/u;

export function isNoiseTitle(title) {
  const text = String(title ?? '').trim();
  const bare = text.replace(/^↪\s*/u, '');
  return !bare || !/\p{L}/u.test(bare) || /^[{[<]/u.test(bare) || /^[\da-f-]{8,}$/iu.test(bare) || isGenericRelay(text) || LIMIT.test(bare) || FAILURE.test(bare) ||
    CONTINUE.test(bare) || data('sessions.noiseTitle', NEVER).test(bare) || bare === t('Chat') || bare === t('New chat');
}

// Service openings of a delegated prompt: they are the same in every task and name nothing.
const PREAMBLE = /^(?:an orchestrator assignment|carry it out within|the assignment itself|orchestrator:|task:|context:|goal:)/iu;
// The first line of a request that names the matter, without markup, greetings to the agent or service text.
export function titleFromText(text, max = 60) {
  const lines = String(text ?? '').replace(/```[\s\S]*?(?:```|$)/gu, ' ').split(/\n+/u).map(plainLine)
    .map(line => line.replace(data('sessions.leadIn', /^(?:please|task|goal|context)\s*[:,]?\s+/iu), ''));
  const line = lines.find(x => x.length >= 6 && /\p{L}{3}/u.test(x) && !PREAMBLE.test(x) && !data('sessions.preamble', NEVER).test(x) && !isNoiseTitle(x));
  if (!line) return '';
  const first = line.split(/(?<=[.!?])\s/u)[0].replace(/[.:]$/u, '');
  const out = cutText(first.length >= 6 ? first : line, max);
  return out[0].toUpperCase() + out.slice(1);
}

// The requests at the start of a session log (<data>/logs/<id>.jsonl); only its head is read.
export function readRequests(dataDir, id) {
  if (!/^[\w.-]{1,120}$/u.test(String(id))) return [];
  let fd;
  try {
    fd = fs.openSync(path.join(dataDir, 'logs', `${id}.jsonl`), 'r');
    const buffer = Buffer.alloc(HEAD_BYTES);
    const text = buffer.toString('utf8', 0, fs.readSync(fd, buffer, 0, HEAD_BYTES, 0));
    return text.split('\n').flatMap(line => { try { const x = JSON.parse(line); return x.role === 'user' && typeof x.text === 'string' ? [x.text] : []; } catch { return []; } }).slice(0, 5);
  } catch { return []; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

export function createSessionTitles({ requests, dateLabel = at => new Date(at).toISOString().slice(5, 16).replace('T', ' ') }) {
  const known = new Map(); // id -> the name read from the log, '' when the log has none
  return {
    // { title, derived }: derived means the stored name should be replaced for good.
    resolve({ id, title, updatedAt }) {
      const clean = plainLine(String(title ?? '').replace(/^↪\s*/u, ''));
      if (!isNoiseTitle(title)) return { title: clean, derived: false };
      if (!known.has(id)) {
        if (known.size > 2000) known.clear();
        known.set(id, requests(id).map(x => titleFromText(x)).find(Boolean) || '');
      }
      const found = known.get(id);
      if (found) return { title: found, derived: true };
      known.delete(id); // a running session gets its log later
      return { title: updatedAt ? t('Task of {date}', { date: dateLabel(updatedAt) }) : t('Untitled task'), derived: false };
    },
  };
}
