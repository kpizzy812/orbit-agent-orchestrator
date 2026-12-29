// A tap on a code block inside a Rich message does not copy it, a classic HTML <pre> does. So a block meant for
// copying is sent as a message of its own, in its place between the text parts.
// Meant for copying: a fence with no language, or marked copy / text. Code with a language (bash, js, …) stays in the
// reply, so that an ordinary technical answer is not broken into pieces.
// A short line right before the block is its label: it travels with the block and leaves the text.

export const COPY_BLOCK_LIMIT = 4000; // Telegram takes 4096 characters in a message
const COPY_LANGS = new Set(['', 'copy', 'text', 'txt', 'plaintext']);
const OPEN = /^([ \t]*)(`{3,}|~{3,})[ \t]*([^`]*?)[ \t]*$/;
const LABEL_LIMIT = 90; // with a full block it still fits into one message
const NOT_LABEL = /^\s*(?:[|<>⏳]|[-*_=]{3,}\s*$|`{3,}|~{3,})/; // tables, tags, quotes, separators, fences, the header of a live reply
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

const isLabel = (line) => Boolean(line?.trim()) && line.trim().length <= LABEL_LIMIT && !NOT_LABEL.test(line);
const cleanLabel = (line) => line.trim().replace(/^[-*•][ \t]+/, '');

// Takes the label off the end of the text before a block. The tail of a wrapped paragraph is not a label.
// between: the text stands between two blocks. The name of a group left alone there joins the label.
function takeLabel(prose, between) {
  let at = prose.length - 1;
  while (at >= 0 && !prose[at].trim()) at--;
  if (at < 0 || !isLabel(prose[at])) return '';
  const before = prose[at - 1]?.trim() || '';
  if (before && !NOT_LABEL.test(before) && !/:\**\s*$/.test(prose[at]) && !/[.!?…:]$/.test(before) && !/^#{1,6}\s/.test(before)) return '';
  let label = cleanLabel(prose[at]);
  prose.length = at;
  const rest = prose.filter((line) => line.trim()), group = rest.at(-1);
  if (isLabel(group) && (/^#{1,6}\s/.test(group) || (between && rest.length === 1)) && group.trim().length + label.length < LABEL_LIMIT) {
    label = `${cleanLabel(group)}\n${label}`;
    prose.length = prose.lastIndexOf(group);
  }
  return label;
}

// -> [{ copy: false, text: Markdown }, { copy: true, text: the exact content of a block, label? }, …] in the order of
// the reply. A folded part stays whole: the blocks from inside it follow it.
export function splitCopyBlocks(markdown) {
  const lines = String(markdown ?? '').split('\n');
  const out = [];
  let prose = [], folded = false, held = [];
  const flush = () => {
    const text = prose.join('\n').replace(EMPTY_DETAILS, '').replace(/\n{3,}/g, '\n\n').trim();
    if (text) out.push({ copy: false, text });
    prose = [];
  };
  const release = () => { if (held.length) { flush(); out.push(...held); held = []; } };
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i].match(OPEN);
    if (!open) {
      prose.push(lines[i]);
      if (/<details\b/i.test(lines[i])) folded = true;
      if (/<\/details>/i.test(lines[i])) { folded = false; release(); }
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
      const label = takeLabel(prose, !folded && Boolean(out.at(-1)?.copy));
      const block = { copy: true, text: body, ...(label ? { label } : {}) };
      if (folded) held.push(block);
      else { flush(); out.push(block); }
    }
    i = end;
  }
  release();
  flush();
  // A line drawn between two blocks is not a message.
  return out.some((part) => part.copy) ? out.filter((part) => part.copy || !/^[\s*_=-]+$/.test(part.text)) : out;
}

export const hasCopyBlock = (markdown) => splitCopyBlocks(markdown).some((part) => part.copy);

// The Markdown of one part again: a ready message that splitCopyBlocks reads back as the same part.
export function partMarkdown({ copy, text, label }) {
  if (!copy) return text;
  const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`{3,}/g)].map(([run]) => run.length + 1)));
  return `${label ? `${label}\n\n` : ''}${fence}copy\n${text}\n${fence}`;
}

// The longest text between the blocks: when a reply has to be folded, only this part is, so there is one fold.
export const longestProse = (parts, size = (text) => text.length) => parts.reduce((best, part, i) => (part.copy || (best >= 0 && size(parts[best].text) >= size(part.text)) ? best : i), -1);
