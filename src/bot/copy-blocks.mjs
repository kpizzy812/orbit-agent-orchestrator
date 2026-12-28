// A tap on a code block inside a Rich message does not copy it, a classic HTML <pre> does. So a block meant for
// copying is sent as a message of its own, in its place between the text parts.
// Meant for copying: a fence with no language, or marked copy / text. Code with a language (bash, js, …) stays in the
// reply, so that an ordinary technical answer is not broken into pieces.
import { t } from '../i18n.mjs';

export const COPY_BLOCK_LIMIT = 4000; // Telegram takes 4096 characters in a message
const COPY_LANGS = new Set(['', 'copy', 'text', 'txt', 'plaintext']);
const OPEN = /^([ \t]*)(`{3,}|~{3,})[ \t]*([^`]*?)[ \t]*$/;
const EMPTY_DETAILS = /<details[^<>]*>\s*(?:<summary>[^<]*<\/summary>)?\s*<\/details>/g;

// Cuts between lines; only a line longer than the limit is cut inside, never between the halves of an emoji.
export function cutByLines(text, max = COPY_BLOCK_LIMIT) {
  const parts = [];
  let part = null;
  for (let line of text.split('\n')) {
    if (part !== null && part.length + 1 + line.length > max) { parts.push(part); part = null; }
    while (line.length > max) {
      const at = /[\uD800-\uDBFF]/.test(line[max - 1]) ? max - 1 : max;
      parts.push(line.slice(0, at));
      line = line.slice(at);
    }
    part = part === null ? line : `${part}\n${line}`;
  }
  parts.push(part);
  return parts.filter((p) => p?.trim());
}

// -> [{ copy: false, text: Markdown }, { copy: true, text: the exact content of a block }, …] in the order of the reply.
// A folded block around a copied one is closed before it and opened again after it.
export function splitCopyBlocks(markdown) {
  const lines = String(markdown ?? '').split('\n');
  const out = [];
  let prose = [], folded = null; // the summary of the <details> we are inside
  const flush = () => {
    const text = prose.join('\n').replace(EMPTY_DETAILS, '').replace(/\n{3,}/g, '\n\n').trim();
    if (text) out.push({ copy: false, text });
    prose = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i].match(OPEN);
    if (!open) {
      if (/<details\b/i.test(lines[i])) folded = '';
      const summary = lines[i].match(/<summary>([^<]*)<\/summary>/i);
      if (summary && folded !== null) folded = summary[1];
      if (/<\/details>/i.test(lines[i])) folded = null;
      prose.push(lines[i]);
      continue;
    }
    const [, indent, fence, info] = open;
    const closes = new RegExp(`^[ \\t]*${fence[0]}{${fence.length},}[ \\t]*$`);
    let end = i + 1;
    while (end < lines.length && !closes.test(lines[end])) end++;
    const body = lines.slice(i + 1, end)
      .map((line) => line.slice(Math.min(indent.length, line.match(/^[ \t]*/)[0].length))).join('\n');
    // An unclosed fence stays as it is.
    if (end === lines.length || !COPY_LANGS.has(info.toLowerCase()) || !body.trim()) {
      prose.push(...lines.slice(i, end + 1));
    } else {
      const inside = folded;
      if (inside !== null) prose.push('', '</details>');
      flush();
      out.push({ copy: true, text: body });
      if (inside !== null) prose.push(`<details><summary>${inside || t('More')}</summary>`, '');
    }
    i = end;
  }
  flush();
  return out;
}

export const hasCopyBlock = (markdown) => splitCopyBlocks(markdown).some((part) => part.copy);
