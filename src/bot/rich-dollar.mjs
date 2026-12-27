// Telegram Rich Markdown reads `$…$` as a formula, so two sums in one line turn into math and lose their dollar signs.
// Agents write money often and formulas almost never: every plain `$` is sent as `\$`. A formula has to be explicit:
// a `$$` block on its own lines, a ```math fence or <tg-math>. Checked against the live Bot API: `\$` prints `$` in
// text, tables, link labels, bare URLs and <details>, but stays visible as `\$` in code and in block HTML.

const FENCE = /^\s*(?:>\s?)*\s*(?:(?:[-*+]|\d+[.)])\s+)?(`{3,}(?=[^`]*$)|~{3,})/;
const FENCE_END = /^\s*(?:>\s?)*\s*(`{3,}|~{3,})\s*$/;
const LIST_ITEM = /^( {0,3}(?:[-*+]|\d+[.)]) +)/;

// Tokens in which a `$` must stay as it is; only the last alternative, a plain `$`, is changed.
const INLINE = new RegExp([
  /\\[\s\S]/, // already escaped
  /(?<!`)(?<ticks>`+)(?!`)(?:(?!\n[ \t]*\n)[\s\S])*?(?<!`)\k<ticks>(?!`)/, // code span, within one paragraph
  /`+/,
  /<(?<tag>table|blockquote|p|pre|code|ul|ol|h[1-6]|footer|aside|figure|tg-math|tg-math-block)\b[^<>]*>[\s\S]*?<\/\k<tag>>/, // Markdown is not parsed inside
  /<https?:[^<>\s]*>|<\/?[a-zA-Z][\w-]*(?:\s[^<>\n]*)?\/?>/, // an autolink or a tag with its attributes
  /\]\((?:[^()\s]|\([^()\s]*\))*(?:\s+"[^"\n]*")?\)/, // a link destination
  /\$/,
].map((part) => part.source).join('|'), 'g');

const escapeInline = (text) => text.replace(INLINE, (token) => (token === '$' ? '\\$' : token));

// The line where the explicit formula block starting at `from` ends, or -1.
function formulaEnd(lines, from) {
  if (/^\s*\$\$[^$]+\$\$\s*$/.test(lines[from])) return from;
  if (lines[from].trim() !== '$$') return -1;
  for (let i = from + 1; i < lines.length; i++) if (lines[i].trim() === '$$') return i;
  return -1;
}

export function escapeRichDollars(markdown) {
  const text = String(markdown ?? '');
  if (!text.includes('$')) return text;
  const lines = text.split('\n');
  const out = [];
  let prose = [], fence = '', blank = true, indented = false, listIndent = 0;
  const flush = () => { if (prose.length) out.push(escapeInline(prose.join('\n'))); prose = []; };
  const keep = (line) => { flush(); out.push(line); };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      keep(line);
      const end = line.match(FENCE_END)?.[1];
      if (end && end[0] === fence[0] && end.length >= fence.length) { fence = ''; blank = true; }
      continue;
    }
    const open = line.match(FENCE)?.[1];
    if (open) { keep(line); fence = open; indented = false; continue; }
    const end = formulaEnd(lines, i);
    if (end >= 0) {
      for (; i < end; i++) keep(lines[i]);
      keep(lines[end]);
      blank = true; indented = false;
      continue;
    }
    if (!line.trim()) { prose.push(line); blank = true; continue; }
    const indent = line.match(/^[ \t]*/)[0].replace(/\t/g, '    ').length;
    // An indented code block starts after an empty line; inside a list it needs four spaces more than the item text.
    indented = indent >= listIndent + 4 && (blank || indented);
    blank = false;
    if (indented) { keep(line); continue; }
    const item = line.match(LIST_ITEM);
    if (item) listIndent = item[1].length;
    else if (!indent) listIndent = 0;
    prose.push(line);
  }
  flush();
  return out.join('\n');
}
