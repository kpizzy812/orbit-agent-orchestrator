import { t } from './i18n.js';
import { highlight } from './highlight.js';

// Small, safe markdown renderer: everything is HTML-escaped first, only a fixed set of tags is emitted.
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const COPY_ICON = '<svg viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M5 15V6.5A2.5 2.5 0 017.5 4H15"/></svg>';

function safeUrl(u) {
  return /^(https?:\/\/|mailto:)/i.test(u) ? u : null;
}

export function inline(raw) {
  const stash = [];
  let s = esc(raw).replace(/`([^`\n]+)`/g, (_, c) => `\u0000${stash.push(`<code>${c}</code>`) - 1}\u0000`);
  // Generated links are stashed too, so later passes never run inside an href (attribute injection).
  const hold = (html) => `\u0000${stash.push(html) - 1}\u0000`;
  s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (m, t, u) => {
    const url = safeUrl(u.replace(/&amp;/g, '&'));
    return url ? hold(`<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${t}</a>`) : m;
  });
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)\u0000]+[^\s<).,;:!?\u0000])/g, (_, p, u) => `${p}${hold(`<a href="${u}" target="_blank" rel="noopener noreferrer">${u}</a>`)}`);
  s = s.replace(/\*\*([^*\n]+?)\*\*|__([^_\n]+?)__/g, (_, a, b) => `<strong>${a || b}</strong>`);
  s = s.replace(/(^|[^\w*])\*([^*\n]+?)\*(?!\w)|(^|[^\w])_([^_\n]+?)_(?!\w)/g, (_, p1, a, p2, b) => `${p1 || p2}<em>${a || b}</em>`);
  s = s.replace(/~~([^~\n]+?)~~/g, '<del>$1</del>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => stash[+i]);
}

const splitRow = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());

function blocks(text) {
  const lines = text.split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    let m;
    if ((m = line.match(/^(#{1,4})\s+(.*)$/))) { out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`); i++; continue; }
    if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(line)) { out.push('<hr>'); i++; continue; }
    if (/^\s*>/.test(line)) {
      const buf = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) buf.push(lines[i++].replace(/^\s*>\s?/, ''));
      out.push(`<blockquote>${blocks(buf.join('\n'))}</blockquote>`);
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1])) {
      const head = splitRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(splitRow(lines[i++]));
      out.push(`<div class="table-wrap"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${
        rows.map((r) => `<tr>${head.map((_, k) => `<td>${inline(r[k] || '')}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
      continue;
    }
    if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]/.test(line);
      const items = [];
      while (i < lines.length && (/^\s*([-*+]|\d+[.)])\s+/.test(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && items.length))) {
        const l = lines[i++];
        const im = l.match(/^\s*(?:[-*+]|\d+[.)])\s+(.*)$/);
        if (im) items.push(im[1]); else items[items.length - 1] += ' ' + l.trim();
      }
      const tag = ordered ? 'ol' : 'ul';
      out.push(`<${tag}>${items.map((t) => `<li>${inline(t.replace(/^\[( |x)\]\s/i, (_, c) => (c === ' ' ? '☐ ' : '☑ ')))}</li>`).join('')}</${tag}>`);
      continue;
    }
    const buf = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s|\s*>|\s*([-*+]|\d+[.)])\s+)/.test(lines[i])) buf.push(lines[i++]);
    if (!buf.length) { buf.push(lines[i++]); }
    out.push(`<p>${inline(buf.join('\n')).replace(/\n/g, '<br>')}</p>`);
  }
  return out.join('');
}

export function renderMarkdown(src) {
  const parts = [];
  const re = /```([\w+#.-]*)[^\n]*\n([\s\S]*?)(?:```|$)/g;
  let last = 0, m;
  while ((m = re.exec(src))) {
    if (m.index > last) parts.push(blocks(src.slice(last, m.index)));
    const code = m[2].replace(/\n$/, '');
    parts.push(`<div class="code"><div class="code-head"><span>${esc(m[1] || 'code')}</span><button class="copy" data-copy>${COPY_ICON}<span>${t('Copy')}</span></button></div><pre><code>${highlight(code, m[1])}</code></pre></div>`);
    last = m.index + m[0].length;
    if (m[0].length === 0) re.lastIndex++;
  }
  if (last < src.length) parts.push(blocks(src.slice(last)));
  return parts.join('');
}
