const escape = text => text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');

// Tokenize links and code before emphasis so delimiters in a URL cannot
// become Telegram tags. Placeholders never contain user-provided HTML.
export function formatMarkdownToHtml(md) {
  const tokens = [];
  const protect = html => `\0${tokens.push(html)-1}\0`;
  const restore = text => text.replace(/\0(\d+)\0/g, (_,id)=>tokens[id]);
  const emphasis = text => text
    .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
    .replace(/(?<!\*)\*(?![\s*])([^*\n]*?\S)\*(?!\*)/g, '<i>$1</i>')
    .replace(/~~([^~\n]+)~~/g, '<s>$1</s>');
  let text = md.replaceAll('\0','').replace(/\r\n?/g,'\n')
    .replace(/```([a-zA-Z0-9_+-]*)\n?([\s\S]*?)```/g, (_,lang,code)=>protect(`<pre><code>${escape(code.replace(/\n$/,''))}</code></pre>`))
    .replace(/`([^`\n]+)`/g, (_,code)=>protect(`<code>${escape(code)}</code>`));
  text = escape(text).replace(/\[([^\]\n]+)\]\(([^)\n]+)\)/g, (_,label,url)=>{
    const title = restore(label);
    if (!/^https?:\/\//i.test(url) || /[\s\0]/.test(url)) return protect(`<code>${label.replace(/\0(\d+)\0/g,(_,i)=>tokens[i].replace(/<[^>]*>/g,''))}</code>`);
    return protect(`<a href="${url.replaceAll('"','&quot;')}">${title}</a>`);
  });
  const lineHtml = line => {
    const protectedUrls = line.replace(/https?:\/\/[^\s\0]+/gi, url=>protect(url));
    return restore(emphasis(protectedUrls.replace(/^#{1,6}[ \t]+(.+)$/, '<b>$1</b>')));
  };
  const result = [];
  let quote = [];
  function flush() {
    if (quote.length) result.push(`<blockquote>${quote.join('\n')}</blockquote>`);
    quote = [];
  }
  for (const line of text.split('\n')) {
    if (line.startsWith('&gt;')) quote.push(lineHtml(line.replace(/^&gt; ?/,'')));
    else { flush(); result.push(lineHtml(line)); }
  }
  flush();
  return result.join('\n');
}

// Voice transcript line ("🎤 <what was heard>") as a Markdown blockquote followed by a blank line,
// so the quote never merges with the reply body (a quote line without a blank line swallows the next line).
export function quoteVoiceLead(text) {
  const s = String(text ?? '');
  if (!s.startsWith('🎤')) return s;
  const nl = s.indexOf('\n');
  const lead = nl < 0 ? s : s.slice(0, nl);
  const rest = nl < 0 ? '' : s.slice(nl).replace(/^\n+/, '');
  return `> ${lead}${rest ? `\n\n${rest}` : ''}`;
}

// Prefix for a transcript the bot itself produced (agents that cannot read audio): every line quoted.
export function voiceTranscriptPrefix(transcript) {
  const lines = `🎤 ${String(transcript ?? '').trim()}`.split(/\r?\n/);
  return `${lines.map((line) => (line ? `> ${line}` : '>')).join('\n')}\n\n`;
}
