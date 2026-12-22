// "Channel" section: the candidates of the channel assistant as a phone-first feed (list -> post -> next/previous post).
// Actions go to the server, which runs the same code as the buttons under the cards in the topic. Publishing needs a confirmation.
import { t } from './i18n.js';

const TABS = [['important', () => t('Important')], ['maybe', () => t('Maybe interesting')], ['noise', () => t('Filtered out')], ['drafts', () => t('Drafts')], ['published', () => t('Published')]];
const BUTTONS = {
  tr: [() => t('✍️ Make a draft'), 'primary'], rw: [() => t('✏️ Rewrite with a note'), ''], pub: [() => t('✅ Publish'), 'primary'], alt: [() => t('🔁 Another variant'), ''],
  sk: [() => t('⏭ Skip'), ''], cx: [() => t('✖️ Cancel draft'), 'danger'],
};
const STATUS = { drafting: () => t('Writing the draft…'), publishing: () => t('Publishing…') };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const age = (ms) => {
  const m = Math.max(0, Math.round((Date.now() - ms) / 60000));
  if (m < 60) return t('{n} min', { n: m });
  if (m < 48 * 60) return t('{n} h', { n: Math.round(m / 60) });
  return t('{n} d', { n: Math.round(m / 1440) });
};
const rel = (r) => (r == null ? '·' : `⭐${Number.isInteger(r) ? r : r.toFixed(1)}`);
const safeUrl = (u) => (/^https?:\/\//i.test(u || '') ? u : '');

export function mountChannel({ root, api, tg, toast, haptic = () => {} }) {
  const S = { tab: 'important', q: '', items: [], next: null, counts: {}, total: 0, loading: false, gen: 0, scroll: {}, idx: -1, post: null, poll: 0, rewrite: false, busy: false, open: false };
  root.innerHTML = `
    <div class="ch-list">
      <header class="ch-bar"><div class="ch-title">📣 ${esc(t('Channel'))}</div><button class="icon-btn ch-close" aria-label="${esc(t('Close'))}"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button></header>
      <div class="ch-search"><input type="search" placeholder="${esc(t('Search posts'))}" autocomplete="off"></div>
      <nav class="ch-tabs"></nav>
      <div class="ch-scroll"><div class="ch-rows"></div><div class="ch-more"></div></div>
    </div>
    <div class="ch-post" hidden>
      <header class="ch-bar">
        <button class="icon-btn ch-back" aria-label="${esc(t('Back to the list'))}"><svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg></button>
        <div class="ch-pos"></div>
        <button class="icon-btn ch-prev" aria-label="${esc(t('Previous post'))}"><svg viewBox="0 0 24 24"><path d="M6 14l6-6 6 6"/></svg></button>
        <button class="icon-btn ch-next" aria-label="${esc(t('Next post'))}"><svg viewBox="0 0 24 24"><path d="M6 10l6 6 6-6"/></svg></button>
      </header>
      <div class="ch-body"></div>
      <footer class="ch-actions"></footer>
    </div>`;
  const $ = (sel) => root.querySelector(sel);
  const el = { list: $('.ch-list'), post: $('.ch-post'), tabs: $('.ch-tabs'), rows: $('.ch-rows'), scroll: $('.ch-scroll'), more: $('.ch-more'),
    search: $('.ch-search input'), body: $('.ch-body'), actions: $('.ch-actions'), pos: $('.ch-pos') };

  /* ---------- list ---------- */
  function renderTabs() {
    el.tabs.innerHTML = TABS.map(([id, label]) => `<button data-tab="${id}" class="${id === S.tab ? 'on' : ''}">${esc(label())}<b>${S.counts[id] ?? 0}</b></button>`).join('');
  }
  function row(it) {
    return `<button class="ch-row" data-id="${esc(it.id)}"><span class="ch-rate${it.rel != null && it.rel >= 7 ? ' hi' : ''}">${rel(it.rel)}</span>
      <span class="ch-main"><span class="ch-meta"><span class="ch-src">${esc(it.source)}</span><span>${esc(age(it.date))}</span>${it.media ? '<span class="ch-media" title="media">🖼</span>' : ''}${it.draft ? '<span>📝</span>' : ''}</span>
      <span class="ch-text">${esc(it.text)}</span></span></button>`;
  }
  function renderRows() {
    el.rows.innerHTML = S.items.length ? S.items.map(row).join('') : `<div class="ch-empty">${esc(S.loading ? t('Loading…') : S.q ? t('Nothing found') : t('Nothing here yet'))}</div>`;
    el.more.textContent = S.next != null ? t('Loading…') : '';
  }
  async function load(reset) {
    if (S.loading && !reset) return;
    const gen = ++S.gen;
    S.loading = true;
    if (reset) { S.items = []; S.next = null; el.scroll.scrollTop = 0; renderRows(); }
    try {
      const qs = new URLSearchParams({ tab: S.tab, q: S.q, offset: String(reset ? 0 : S.next ?? 0), limit: '20' });
      const r = await api(`/api/channel/list?${qs}`);
      if (gen !== S.gen) return;
      S.items = reset ? r.items : [...S.items, ...r.items]; S.next = r.next; S.counts = r.counts; S.total = r.total;
    } catch (e) { if (gen === S.gen) toast(e.message); }
    finally { if (gen === S.gen) { S.loading = false; renderTabs(); renderRows(); fill(); } }
  }
  // Infinite scroll: load the next page when the end is near (and while the list does not even fill the screen).
  const fill = () => { if (S.next != null && !S.loading && el.scroll.scrollHeight - el.scroll.scrollTop - el.scroll.clientHeight < 400) load(false); };
  el.scroll.addEventListener('scroll', fill, { passive: true });
  el.tabs.addEventListener('click', (e) => {
    const b = e.target.closest('[data-tab]'); if (!b || b.dataset.tab === S.tab) return;
    S.scroll[S.tab] = el.scroll.scrollTop; S.tab = b.dataset.tab; haptic(); load(true);
  });
  let typing;
  el.search.addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(() => { S.q = el.search.value.trim(); load(true); }, 250); });
  el.rows.addEventListener('click', (e) => { const b = e.target.closest('[data-id]'); if (b) show(S.items.findIndex((x) => x.id === b.dataset.id)); });

  /* ---------- post ---------- */
  async function show(index) {
    if (index < 0 || index >= S.items.length) return;
    if (index >= S.items.length - 2 && S.next != null) load(false);
    S.idx = index; S.post = null; S.rewrite = false; clearInterval(S.poll);
    el.list.hidden = true; el.post.hidden = false; el.body.scrollTop = 0;
    drawPost(S.items[index]);
    const id = S.items[index].id;
    try {
      const post = await api(`/api/channel/post?id=${encodeURIComponent(id)}`);
      if (S.items[S.idx]?.id !== id) return;
      S.post = post; drawPost(post); watch(post);
    } catch (e) { toast(e.message); }
    syncBack();
  }
  function drawPost(p) {
    const full = Boolean(S.post);
    const link = safeUrl(p.url);
    el.pos.textContent = `${S.idx + 1} / ${S.items.length}${S.next != null ? '+' : ''}`;
    $('.ch-prev').disabled = S.idx <= 0; $('.ch-next').disabled = S.idx >= S.items.length - 1 && S.next == null;
    const status = STATUS[p.status]?.();
    el.body.innerHTML = `<div class="ch-head"><span class="ch-rate${p.rel != null && p.rel >= 7 ? ' hi' : ''}">${rel(p.rel)}</span><span class="ch-src">${esc(p.source)}</span><span>${esc(age(p.date))}</span>${p.media ? '<span>🖼</span>' : ''}</div>
      ${status ? `<div class="ch-status"><i></i>${esc(status)}</div>` : ''}
      ${p.why ? `<div class="ch-why"><small>${esc(t('Why it matters'))}</small>${esc(p.why)}</div>` : ''}
      <div class="ch-full">${esc(p.text)}</div>
      ${link ? `<a class="ch-link" href="${esc(link)}" target="_blank" rel="noopener noreferrer">🔗 ${esc(t('Open the source'))}</a>` : ''}
      ${p.publishedUrl && safeUrl(p.publishedUrl) ? `<a class="ch-link" href="${esc(p.publishedUrl)}" target="_blank" rel="noopener noreferrer">✅ ${esc(t('Open the published post'))}</a>` : ''}
      ${p.draft && typeof p.draft === 'object' ? `<div class="ch-draft"><small>${esc(t('Draft {n}', { n: p.draft.n }))}${p.draft.uncertain ? ` · ⚠️ ${esc(t('The previous attempt may have gone through'))}` : ''}</small><div>${esc(p.draft.body)}</div></div>` : ''}
      ${S.rewrite ? `<div class="ch-rewrite"><textarea rows="3" placeholder="${esc(t('What should I change?'))}"></textarea><div><button class="ch-btn primary" data-act="rwgo">${esc(t('Send'))}</button><button class="ch-btn" data-act="rwno">${esc(t('Cancel'))}</button></div></div>` : ''}`;
    const acts = full && !['drafting', 'publishing'].includes(p.status) ? p.actions || [] : [];
    el.actions.innerHTML = acts.map((a) => `<button class="ch-btn ${BUTTONS[a]?.[1] || ''}" data-act="${a}" ${S.busy ? 'disabled' : ''}>${esc(BUTTONS[a]?.[0]() || a)}</button>`).join('');
    el.actions.hidden = !acts.length;
    if (S.rewrite) el.body.querySelector('textarea')?.focus();
  }
  // A draft is written in the background: the screen follows the status until it settles.
  function watch(p) {
    clearInterval(S.poll);
    if (!['drafting', 'publishing'].includes(p.status)) return;
    const id = p.id; let n = 0;
    S.poll = setInterval(async () => {
      if (S.items[S.idx]?.id !== id || ++n > 70) return clearInterval(S.poll);
      try {
        const fresh = await api(`/api/channel/post?id=${encodeURIComponent(id)}`);
        if (S.items[S.idx]?.id !== id) return;
        S.post = fresh; sync(fresh); drawPost(fresh);
        if (!['drafting', 'publishing'].includes(fresh.status)) { clearInterval(S.poll); haptic('ok'); }
      } catch { /* retry on the next tick */ }
    }, 3000);
  }
  function sync(p) { const i = S.items.findIndex((x) => x.id === p.id); if (i >= 0) S.items[i] = { ...S.items[i], status: p.status, tab: p.tab, draft: Boolean(p.draft), rel: p.rel }; }
  function confirmPublish() {
    return new Promise((ok) => (tg?.showConfirm ? tg.showConfirm(t('Publish this post to the channel?'), ok) : ok(globalThis.confirm(t('Publish this post to the channel?')))));
  }
  async function act(name) {
    const p = S.post; if (!p || S.busy) return;
    const body = { id: p.id, act: name };
    if (name === 'rw') { S.rewrite = true; drawPost(p); return; }
    if (name === 'rwno') { S.rewrite = false; drawPost(p); return; }
    if (name === 'rwgo') {
      body.act = 'rw'; body.instruction = el.body.querySelector('textarea')?.value.trim() || '';
      if (!body.instruction) return toast(t('What should I change?'));
    }
    if (name === 'pub' && !(await confirmPublish())) return;
    S.busy = true; S.rewrite = false; drawPost(p);
    try {
      const r = await api('/api/channel/act', body);
      S.post = r.post; sync(r.post); if (r.message) toast(r.message); haptic('ok');
      drawPost(r.post); watch(r.post);
    } catch (e) { toast(e.message); }
    finally { S.busy = false; if (S.post) drawPost(S.post); refreshCounts(); }
  }
  async function refreshCounts() { try { S.counts = (await api('/api/channel/list?limit=1&tab=' + S.tab)).counts; renderTabs(); } catch { /* the next load fixes it */ } }
  el.actions.addEventListener('click', (e) => { const b = e.target.closest('[data-act]'); if (b) act(b.dataset.act); });
  el.body.addEventListener('click', (e) => { const b = e.target.closest('[data-act]'); if (b) act(b.dataset.act); });

  /* ---------- navigation ---------- */
  function back() {
    clearInterval(S.poll);
    S.items = S.items.filter((x) => x.tab === S.tab);          // a post that changed its tab leaves this list
    el.post.hidden = true; el.list.hidden = false; S.idx = -1; S.post = null;
    renderRows(); renderTabs(); syncBack();
    const keep = S.scroll[`pos:${S.tab}`] ?? 0;
    requestAnimationFrame(() => { el.scroll.scrollTop = keep; });
  }
  const step = (d) => { if (S.idx >= 0) show(S.idx + d); };
  $('.ch-back').onclick = back; $('.ch-prev').onclick = () => step(-1); $('.ch-next').onclick = () => step(1);
  $('.ch-close').onclick = () => close();
  el.scroll.addEventListener('scroll', () => { S.scroll[`pos:${S.tab}`] = el.scroll.scrollTop; }, { passive: true });
  // swipe between posts
  let sx = 0, sy = 0;
  el.post.addEventListener('touchstart', (e) => { sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
  el.post.addEventListener('touchend', (e) => {
    if (e.target.closest('textarea')) return;
    const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy;
    if (Math.abs(dx) > 70 && Math.abs(dx) > Math.abs(dy) * 1.6) step(dx < 0 ? 1 : -1);
  }, { passive: true });
  document.addEventListener('keydown', (e) => {
    if (!S.open || S.idx < 0 || e.target.closest?.('textarea,input')) return;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') step(1); else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') step(-1); else if (e.key === 'Escape') back();
  });
  const onBack = () => { if (!S.open) return; if (S.idx >= 0) back(); else close(); };
  tg?.BackButton?.onClick(onBack);
  function syncBack() { if (S.open) tg?.BackButton?.show(); }

  function open() {
    S.open = true; root.hidden = false; document.body.classList.add('ch-open'); syncBack();
    renderTabs(); load(true);
  }
  function close() {
    S.open = false; clearInterval(S.poll); root.hidden = true; document.body.classList.remove('ch-open');
    if (S.idx >= 0) { el.post.hidden = true; el.list.hidden = false; S.idx = -1; }
    tg?.BackButton?.hide();
  }
  return { open, close, get isOpen() { return S.open; } };
}
