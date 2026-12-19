// Small HTML -> markdown converter (no dependencies). Good enough for articles and docs; drops scripts/nav/chrome.
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', laquo: '«', raquo: '»', copy: '©' };
export function decode(s) {
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(cp); } catch { return m; }
    }
    return ENT[e.toLowerCase()] ?? m;
  });
}

export function htmlToMarkdown(html, baseUrl = '') {
  let s = String(html);
  const title = decode((s.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').replace(/\s+/g, ' ').trim());
  s = s.replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|template|iframe|form|nav|footer|aside)\b[\s\S]*?<\/\1>/gi, '');
  const main = s.match(/<(main|article)\b[^>]*>([\s\S]*)<\/\1>/i);
  if (main && main[2].length > 500) s = main[2]; else s = s.replace(/^[\s\S]*?<body[^>]*>/i, '');
  const abs = (href) => { try { return baseUrl ? new URL(href, baseUrl).href : href; } catch { return href; } };
  s = s.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, c) => '\n\n```\n' + decode(c.replace(/<[^>]+>/g, '')) + '\n```\n\n')
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_, c) => '`' + c.replace(/<[^>]+>/g, '') + '`')
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, n, c) => `\n\n${'#'.repeat(+n)} ${c.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()}\n\n`)
    .replace(/<a\b[^>]*?href\s*=\s*["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, h, c) => {
      const text = c.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      return text && !/^(javascript:|#)/i.test(h) ? `[${text}](${abs(h)})` : text;
    })
    .replace(/<img\b[^>]*?alt\s*=\s*["']([^"']+)["'][^>]*>/gi, '[image: $1]')
    .replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, '**$2**')
    .replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, '*$2*')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/t[dh]>/gi, ' | ').replace(/<\/tr>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|ul|ol|table|blockquote|header|figure|figcaption)>/gi, '\n\n')
    .replace(/<(p|div|section|blockquote|ul|ol|table)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  s = decode(s).replace(/[ \t\f\v]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return { title, markdown: s };
}
