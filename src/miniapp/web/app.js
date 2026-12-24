import { updatePanel } from './checklist.js';
import { t, data as i18nData } from './i18n.js';
import { icon, orb } from './orbit.js';
import { replayButton, stopReplay } from './replay.js';
import { isFishVoice, rtcVoice } from './rtc.js';
import { channelEntry, voiceEntry } from './launch.js';
import { mountChannel } from './channel.js';
import { hue, mountNow } from './now.js';
import { renderMarkdown } from './markdown.js';
import { createCards } from './cards.js';
import { createTray, renderTray } from './attach.js';

const tg = window.Telegram?.WebApp;
const $ = (id) => document.getElementById(id);
const el = {
  app: $('app'), chatView: $('chat-view'), bar: $('bar'), listBar: $('list-bar'), feed: $('feed'), scroller: $('scroller'), input: $('input'),
  send: $('send'), composer: $('composer'), titleMain: $('title-main'), titleSub: $('title-sub'), jump: $('jump'), strip: $('strip'),
  scrim: $('scrim'), sheet: $('sheet'), sheetTitle: $('sheet-title'), sheetBody: $('sheet-body'), toast: $('toast'),
  listScroll: $('list-scroll'), sessions: $('sessions'), chips: $('chips'), search: $('search'),
};
const ICON = {
  spark: '<svg viewBox="0 0 24 24"><path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6L5.6 18.4"/></svg>',
  copy: '<svg viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M5 15V6.5A2.5 2.5 0 017.5 4H15"/></svg>',
  branch: '<svg viewBox="0 0 24 24"><circle cx="6" cy="5.5" r="2.3"/><circle cx="6" cy="18.5" r="2.3"/><circle cx="18" cy="8.5" r="2.3"/><path d="M6 8v8M18 10.8c0 4-6 3-11 6.2"/></svg>',
  check: '<svg class="check" viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
};
const wide = () => matchMedia('(min-width: 880px)').matches;
const store = { get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } }, set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} } };

const S = {
  sessions: [], current: null, snap: null, branch: '',
  cur: null,            // { project, agent, conv, job, title, projectLabel, agentShort }; job: id of a running session that has no conv yet
  openThink: new Set(), // reasoning blocks the user has expanded (by position), kept across live redraws
  entries: [], total: 0, pending: [], run: { running: false, runningSince: 0, action: '', queued: 0, queue: [] },
  sig: '', gen: 0, chatBusy: -1, listBusy: false, stick: true, sheet: null, authError: false,
  filter: 'all', q: '', tab: 'now', archive: null, archived: 0, now: null, expanded: new Set(), seen: store.get('seen', null), prevRunning: new Set(), chatOpen: false,
};

/* ---------- Telegram ---------- */
const haptic = (kind = 'light') => { try { kind === 'ok' ? tg?.HapticFeedback?.notificationOccurred('success') : tg?.HapticFeedback?.impactOccurred(kind); } catch {} };
// Fullscreen (Bot API 8.0+). Unsupported clients, a refused request and a voice launch keep the normal header.
// The system insets arrive as CSS variables from Telegram; they are mirrored here from the API values so the layout
// also works where the variables are missing, and on every change (rotation, entering or leaving fullscreen).
// telegram-web-app.js restores `isFullscreen` from sessionStorage, so that flag can be stale on a fresh load: the
// request is therefore always sent, and the layout switches only once the client has confirmed fullscreen. The
// request can be dropped when it is sent before the client finishes opening the app, so it is repeated once after
// a short delay and once more on the first touch (a user gesture), and the outcome is kept in data-fs for diagnosis.
function setupFullscreen() {
  const supported = typeof tg.requestFullscreen === 'function' && (tg.isVersionAtLeast?.('8.0') ?? false);
  const root = document.documentElement.style;
  const px = (name, value) => { if (Number.isFinite(value)) root.setProperty(name, `${value}px`); };
  const insets = () => {
    const d = tg.safeAreaInset || {}, c = tg.contentSafeAreaInset || {};
    for (const side of ['top', 'right', 'bottom', 'left']) { px(`--tg-safe-area-inset-${side}`, d[side]); px(`--tg-content-safe-area-inset-${side}`, c[side]); }
  };
  // A launch with mode=fullscreen (or the BotFather default) reports itself in the launch parameters.
  let confirmed = /[#&?]tgWebAppFullscreen=(1|true)\b/.test(location.hash + location.search);
  let answered = false;
  const mark = (state) => { document.documentElement.dataset.fs = state; };
  const apply = () => {
    insets();
    const on = Boolean(supported && confirmed && tg.isFullscreen);
    document.body.classList.toggle('fs', on);
    if (on && !(parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--tg-content-safe-area-inset-top')) > 0)) root.setProperty('--tg-content-safe-area-inset-top', '44px');
  };
  const request = () => {
    if (!supported || voiceEntry() || (confirmed && tg.isFullscreen)) return;
    try { tg.requestFullscreen(); } catch (e) { mark(`error:${e?.message || e}`); }
  };
  const run = (id) => () => $(id)?.click();
  $('fs-theme').onclick = run('theme');
  $('fs-voice').onclick = () => $(S.chatOpen ? 'voice-new' : 'voice-compose').click();
  $('fs-new').onclick = () => $(S.chatOpen ? 'btn-new' : 'btn-compose').click();
  tg.onEvent('fullscreenChanged', () => { answered = true; confirmed = Boolean(tg.isFullscreen); mark(confirmed ? 'on' : 'off'); apply(); });
  tg.onEvent('fullscreenFailed', (e) => {
    answered = true;
    const error = e?.error || 'unknown';
    confirmed = error === 'ALREADY_FULLSCREEN'; // the client says it already is fullscreen
    mark(confirmed ? 'on' : `failed:${error}`);
    if (!confirmed) console.warn('[orbit] requestFullscreen failed:', error);
    apply();
  });
  for (const name of ['safeAreaChanged', 'contentSafeAreaChanged']) tg.onEvent(name, apply);
  if (!supported) mark(`unsupported:${tg.version || '?'}/${tg.platform || '?'}`);
  else {
    mark('pending');
    request();
    setTimeout(() => { if (!answered) request(); }, 600);
    // The first touch is a user gesture: request again unless the client has refused for good (UNSUPPORTED).
    const gesture = () => {
      if (document.documentElement.dataset.fs === 'failed:UNSUPPORTED') return;
      if (!(confirmed && tg.isFullscreen)) request();
    };
    addEventListener('pointerup', gesture, { once: true, capture: true });
  }
  apply();
}
function setupTelegram() {
  if (!tg) return;
  // A voice launch keeps the height Telegram chose (half-screen for a compact link or a keyboard button); the rest of
  // the app opens full height. Telegram has no API to set an intermediate height, so we only avoid forcing expand().
  tg.ready();
  if (!voiceEntry()) tg.expand();
  setupFullscreen();
  // Vertical swipes in the content would minimise or close the app and cut a live call. The header drag still works
  // (documented Telegram behaviour). Re-apply on viewport and activity changes in case the client resets it.
  const noSwipes = () => { try { tg.disableVerticalSwipes?.(); } catch {} };
  noSwipes(); tg.onEvent('viewportChanged', noSwipes); tg.onEvent('activated', noSwipes);
  function theme() {
    const mode = store.get('orbit.theme', 'auto');
    const light = mode === 'light' || (mode === 'auto' && tg.colorScheme === 'light');
    document.documentElement.classList.add('switching');
    document.documentElement.dataset.theme = light ? 'light' : 'dark';
    $('theme').title = mode === 'auto' ? t('Telegram theme') : light ? t('Light theme') : t('Dark theme');
    const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
    requestAnimationFrame(() => requestAnimationFrame(() => document.documentElement.classList.remove('switching')));
    try { tg.setHeaderColor(bg); tg.setBackgroundColor(bg); tg.setBottomBarColor?.(bg); } catch {}
  }
  theme(); tg.onEvent('themeChanged', theme);
  $('theme').onclick = () => {
    const light = document.documentElement.dataset.theme === 'light';
    const next = light ? 'dark' : 'light';
    store.set('orbit.theme', next === tg.colorScheme ? 'auto' : next);
    theme(); haptic();
  };
  const fit = () => { el.app.style.height = `${Math.min(tg.viewportHeight || Infinity, window.innerHeight)}px`; };
  fit(); tg.onEvent('viewportChanged', fit);
  tg.BackButton.onClick(() => (S.sheet ? closeSheet() : closeChat()));
}
const syncBackButton = () => { if (!tg) return; (S.sheet || (S.chatOpen && !wide())) ? tg.BackButton.show() : tg.BackButton.hide(); };

/* ---------- API ---------- */
async function api(path, body, { stream = false, audio = false, signal, keepalive = false } = {}) {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    signal, keepalive, redirect:'error',
    headers: { authorization: `tma ${tg?.initData || ''}`, ...(stream ? { accept: 'text/event-stream' } : {}), ...(body !== undefined ? { 'content-type': body instanceof Blob ? body.type : 'application/json' } : {}) },
    body: body instanceof Blob ? body : JSON.stringify(body),
  });
  if (res.status === 401) { S.authError = true; throw Object.assign(new Error(t('No access')), {status:401}); }
  if (audio && res.ok) return res.arrayBuffer();
  if (stream) {
    if (!res.ok || !res.headers.get('content-type')?.startsWith('text/event-stream')) throw Error('SSE unavailable');
    return res.body;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || t('Error {status}', { status: res.status })), { replayMessage:data.error, status:res.status });
  return data;
}
function toast(text) {
  el.toast.textContent = text; el.toast.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => { el.toast.hidden = true; }, 2600);
}
/* ---------- interactive cards (approvals and other actions) ---------- */
function navigate(nav) {
  if (nav?.type === 'session' && nav.conv) {
    const known = S.sessions.find((x) => x.id === nav.conv && x.project === nav.project && x.agent === nav.agent);
    openSession(known || { id: nav.conv, project: nav.project, agent: nav.agent, title: nav.conv.slice(0, 8), projectLabel: nav.project, agentShort: nav.agent, updatedAt: 0 });
  } else if (nav?.type === 'project' && nav.project) {
    if (S.chatOpen) closeChat();
    S.filter = nav.project; S.q = ''; $('search').value = ''; S.tabChosen = true; showTab('sessions'); renderList();
  } else if (nav?.type === 'url' && /^https:\/\/t\.me\//.test(nav.url)) {
    (tg?.openTelegramLink || tg?.openLink)?.call(tg, nav.url);
  }
}
const cardDeps = { api: (path, body) => api(path, body), navigate, haptic: (k) => haptic(k), toast: (m) => toast(m), t, onChange: (what) => { syncCards(); if (what === 'refresh') loadCards(); } };
const now = mountNow($('now-view'), { dur, rel, haptic: (k) => haptic(k), open: (s, item) => {
  if (item?.kind === 'result') api('/api/seen', { id: item.id }).catch(() => {});
  openSession(S.sessions.find((x) => x.id === s.id) || s);
} });
const listCards = createCards(now.cards, cardDeps), offerCards = createCards(now.offers, cardDeps), chatCards = createCards($('cards-chat'), cardDeps);
function syncCards() { $('chat-view').style.setProperty('--cards-h', `${$('cards-chat').hidden ? 0 : $('cards-chat').offsetHeight + 8}px`); }
const OPEN = new Set(['pending', 'reviewing', 'queued', 'publishing']);
function showCards() {
  const cards = S.cards || [], open = cards.filter((c) => c.kind !== 'proposal' && (OPEN.has(c.status) || listCards.decided(c.id)));
  listCards.update(open);
  // A decision that has just been made on a proposal leaves the server's list at once: keep its row until the next visit.
  offerCards.update(cards.filter((c) => c.kind === 'proposal'));
  // Above the chat only what belongs to this project: requests of other projects wait on the "Now" screen.
  chatCards.update(S.cur ? open.filter((c) => c.status === 'pending' && c.fields?.some((f) => f.value === S.cur.project)) : []);
  now.counts({ decisions: open.filter((c) => c.status === 'pending').length, offered: cards.filter((c) => c.kind === 'proposal').length });
  badge();
}
function badge() {
  const n = now.attention(S.now), node = $('now-count');
  node.hidden = !n; node.textContent = n > 99 ? '99+' : String(n);
}
async function loadCards() {
  try {
    const { cards } = await api('/api/actions');
    S.cards = cards;
    showCards();
    if (S.stick && S.chatOpen) scrollBottom();
  } catch { /* The list and chat polls report auth problems. */ }
}
const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const h = (html) => Object.assign(document.createElement('div'), { innerHTML: html }).firstElementChild;
function dur(ms) { const s = Math.max(0, Math.round(ms / 1000)); return s >= 3600 ? t('{h}h {m}m', { h: Math.floor(s / 3600), m: Math.floor(s % 3600 / 60) }) : s >= 60 ? t('{m}m {s}s', { m: Math.floor(s / 60), s: s % 60 }) : t('{s}s', { s }); }
function rel(ts) {
  if (!ts) return '';
  const m = Math.round((Date.now() - ts) / 60000);
  if (m < 1) return t('now'); if (m < 60) return t('{m} min', { m }); if (m < 1440) return t('{h} h', { h: Math.floor(m / 60) });
  const d = Math.floor(m / 1440); return d < 7 ? t('{d} d', { d }) : new Date(ts).toLocaleDateString(i18nData('app.dateLocale', 'en-US'), { day: 'numeric', month: 'short' });
}
function bucket(ts) {
  const day = (x) => Math.floor(new Date(x.getFullYear(), x.getMonth(), x.getDate()) / 864e5);
  const diff = day(new Date()) - day(new Date(ts));
  return diff <= 0 ? t('Today') : diff === 1 ? t('Yesterday') : diff < 7 ? t('This week') : diff < 31 ? t('This month') : t('Earlier');
}

/* ================= SESSION LIST ================= */
const isUnread = (s) => S.seen && !s.running && !(S.chatOpen && sameSession(s, S.cur)) && (s.updatedAt || 0) > (S.seen[s.id] ?? Infinity);
const sameSession = (s, c) => c && s.project === c.project && s.agent === c.agent && (s.id === c.conv || (!c.conv && s.id.startsWith('new:') && s.running));
function markSeen(s) { if (!S.seen) S.seen = {}; if (s?.id) { S.seen[s.id] = Math.max(S.seen[s.id] || 0, s.updatedAt || Date.now()); store.set('seen', S.seen); } }

// The last list is painted at once on the next start, before the server answers. Private projects are never stored.
const cacheList = () => store.set('orbit.list', S.sessions.filter((s) => !s.private).slice(0, 60).map(({ id, project, projectLabel, agent, agentShort, title, updatedAt }) => ({ id, project, projectLabel, agent, agentShort, title, updatedAt })));
function offline(error) {
  const box = $('offline');
  box.hidden = !error;
  if (error) box.textContent = t('No connection to the bot. Trying again…');
}
async function loadSessions() {
  if (S.listBusy) { S.listAgain = true; return; } // a tap during a poll is not lost
  S.listBusy = true; S.listAgain = false;
  try {
    const d = await api(S.archive ? '/api/sessions?archive=1' : '/api/sessions');
    offline(null);
    S.archive = S.archive ? d.sessions.filter((s) => s.archived) : null;
    S.sessions = d.sessions.filter((s) => !s.archived); S.current = d.current; S.archived = d.archived || 0; S.now = d.now; S.loaded = true;
    S.fish = d.fish === true;
    updatePanel($('setup-panel'), d.readiness, store);
    $('hub-detail').textContent = d.orchestrator === false ? t('Disabled') : d.leader ? t('Answering now…') : t('Voice and text');
    updateNotice();
    showUpdate(d.update);
    if (!S.seen) { S.seen = Object.fromEntries(S.sessions.map((s) => [s.id, s.updatedAt || 0])); store.set('seen', S.seen); }
    const nowRunning = new Set(S.sessions.filter((s) => s.running).map((s) => s.id));
    for (const s of S.sessions) {
      if (S.prevRunning.has(s.id) && !s.running && !(S.chatOpen && sameSession(s, S.cur))) { toast(t('✓ Done: {title}', { title: s.title.slice(0, 40) })); haptic('ok'); }
    }
    S.prevRunning = nowRunning;
    now.update(d); badge();
    renderList(); renderStrip(); cacheList();
  } catch (e) { if (S.authError) showAuthError(); else { offline(e); now.failed(loadSessions); } } finally { S.listBusy = false; if (S.listAgain) loadSessions(); }
}

function showTab(tab) {
  S.tab = tab;
  for (const name of ['now', 'sessions']) { $(`tab-${name}`).setAttribute('aria-selected', String(name === tab)); $(`${name}-view`).hidden = name !== tab; }
  el.listScroll.scrollTop = 0;
}
// The tab the owner chose last is opened again, but a decision that waits for them comes first (openFirstScreen).
for (const name of ['now', 'sessions']) $(`tab-${name}`).onclick = () => { haptic(); S.tabChosen = true; store.set('orbit.tab', name); showTab(name); };
function openFirstScreen() {
  const asked = (S.cards || []).some((c) => c.kind !== 'proposal' && c.status === 'pending') || (S.now?.questions || []).some((q) => q.kind !== 'failed');
  if (asked && !S.tabChosen && !S.chatOpen) showTab('now');
}

const PER_PROJECT = 3;
let listSig = '';
function renderList() {
  const q = S.q.trim().toLowerCase();
  const match = (s) => !q || `${s.title} ${s.projectLabel} ${s.agentShort}`.toLowerCase().includes(q);
  const pool = q && S.archive ? [...S.sessions, ...S.archive] : S.sessions;
  const counts = new Map();
  for (const s of S.sessions) { const c = counts.get(s.project) || { label: s.projectLabel, n: 0, live: 0 }; c.n++; c.live += s.running ? 1 : 0; counts.set(s.project, c); }
  if (S.filter !== 'all' && !counts.has(S.filter) && S.loaded && !S.archive?.some((s) => s.project === S.filter)) S.filter = 'all';
  // The list is polled: it is rebuilt only when something on it has changed, so a tap or a scroll is never interrupted.
  const sig = JSON.stringify([pool.map((s) => [s.id, s.title, s.updatedAt, s.running, s.action, s.account, isUnread(s)]), S.archive?.length, S.archived, S.filter, q, [...S.expanded], S.loaded, S.cur?.conv, S.chatOpen, Math.floor(Date.now() / 60000)]);
  if (sig === listSig) return;
  listSig = sig;
  const liveTotal = S.sessions.filter((s) => s.running).length;
  el.chips.hidden = counts.size < 2 && S.filter === 'all';
  el.chips.replaceChildren(
    chip('all', t('All'), S.sessions.length, liveTotal),
    ...[...counts.entries()].sort((a, b) => b[1].live - a[1].live || b[1].n - a[1].n).map(([k, c]) => chip(k, c.label, c.n, c.live)),
  );
  const inFilter = (s) => S.filter === 'all' || s.project === S.filter;
  const live = pool.filter((s) => s.running && match(s) && inFilter(s));
  const rest = pool.filter((s) => !s.running && match(s) && inFilter(s));
  const frag = document.createDocumentFragment();
  if (live.length) {
    frag.append(h(`<div class="sec live"><span class="live-dot"></span>${t('Working now')} · ${live.length}</div>`));
    live.forEach((s) => frag.append(row(s)));
  }
  const groups = new Map();
  for (const s of rest) groups.set(s.project, [...(groups.get(s.project) || []), s]);
  for (const [project, list] of groups) {
    const all = q || S.filter !== 'all' || S.expanded.has(project), shown = all ? list : list.slice(0, PER_PROJECT);
    if (S.filter === 'all') frag.append(h(`<div class="sec">${escapeHtml(list[0].projectLabel)}</div>`));
    shown.forEach((s) => frag.append(row(s)));
    if (shown.length < list.length) {
      const more = h(`<button class="more">${t('Show {n} more', { n: list.length - shown.length })}</button>`);
      more.onclick = () => { haptic(); S.expanded.add(project); renderList(); };
      frag.append(more);
    }
  }
  if (!live.length && !rest.length) {
    if (!S.loaded && !S.sessions.length) frag.append(h('<div class="list-skeleton"><div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div></div>'));
    else frag.append(h(`<div class="empty-list">${S.sessions.length || S.archived ? t('Nothing found') : t('No sessions yet.<br>Tap + to start.')}</div>`));
  }
  if (S.archive && !q) {
    const old = S.archive.filter(inFilter);
    if (old.length) frag.append(h(`<div class="sec">${t('Archive')} · ${old.length}</div>`));
    let last = '';
    old.forEach((s) => { const b = s.updatedAt ? bucket(s.updatedAt) : t('Earlier'); if (b !== last) { frag.append(h(`<div class="sec sub">${b}</div>`)); last = b; } frag.append(row(s)); });
  } else if (S.archived && !q) {
    const button = h(`<button class="more archive">${t('Archive')} · ${S.archived}</button>`);
    button.onclick = () => { haptic(); button.disabled = true; openArchive(); };
    frag.append(button);
  }
  el.sessions.replaceChildren(frag);
}
async function openArchive() { S.archive ||= []; await loadSessions(); renderList(); }
function chip(key, label, n, live) {
  const b = h(`<button class="pchip ${S.filter === key ? 'on' : ''}">${live ? '<span class="live-dot"></span>' : ''}${escapeHtml(label)} <span class="n">${n}</span></button>`);
  b.onclick = () => { haptic(); S.filter = key; renderList(); };
  return b;
}
function row(s) {
  const act = s.running, who = [s.projectLabel, s.agentShort, act && s.account].filter(Boolean).map(escapeHtml).join(' · ');
  const meta = act ? `<span class="tick" data-since="${s.runningSince}">${dur(Date.now() - s.runningSince)}</span>` : `<span>${rel(s.updatedAt)}</span>${isUnread(s) ? '<span class="unread"></span>' : ''}`;
  const b = h(`<button class="srow ${act ? 'running' : ''} ${S.chatOpen && sameSession(s, S.cur) ? 'active' : ''}">
    <div class="pavatar" style="--h:${hue(s.project)}">${escapeHtml((s.projectLabel.replace(/[^\p{L}\p{N}]/gu, '')[0] || '•'))}</div>
    <div class="sbody"><div class="stitle">${escapeHtml(s.title)}</div><div class="ssub">${who}${s.private ? ' · 🔒' : ''}</div>${act ? `<div class="snote">${escapeHtml(s.action || t('Working…'))}</div>` : ''}</div>
    <div class="smeta">${meta}</div></button>`);
  b.onclick = () => { haptic(); openSession(s); };
  return b;
}
el.search.addEventListener('input', () => { S.q = el.search.value; if (S.q.trim() && !S.archive && S.archived) openArchive(); renderList(); });

function renderStrip() {
  const others = S.sessions.filter((s) => s.running && !(S.chatOpen && sameSession(s, S.cur)));
  el.strip.hidden = !(S.chatOpen && others.length);
  el.chatView.classList.toggle('has-strip', !el.strip.hidden);
  if (el.strip.hidden) return;
  el.strip.replaceChildren(...others.map((s) => {
    const b = h(`<button class="spill"><span class="live-dot"></span><span>${escapeHtml(s.projectLabel)} · ${escapeHtml(s.title)}</span></button>`);
    b.onclick = () => { haptic(); openSession(s); };
    return b;
  }));
}

/* ================= CHAT ================= */
function showChat(on) {
  S.chatOpen = on;
  el.app.classList.toggle('chat-open', on);
  syncBackButton();
  renderStrip(); showCards();
}
function closeChat() {
  if (!S.chatOpen) return;
  haptic();
  stopReplay();
  showChat(false);
  S.gen++; // drop in-flight chat responses
  loadSessions();
}
$('btn-back').onclick = closeChat;

async function openSession(s) {
  const gen = ++S.gen;
  S.cur = { project: s.project, agent: s.agent, conv: s.id.startsWith('new:') ? null : s.id, job: s.id.startsWith('new:') ? s.id.slice(4) : null, title: s.title, projectLabel: s.projectLabel, agentShort: s.agentShort };
  resetChat();
  markSeen(s);
  showChat(true);
  renderList();
  try {
    const snap = await api('/api/select', S.cur.conv ? { project: s.project, agent: s.agent, conv: S.cur.conv } : { project: s.project, agent: s.agent });
    if (gen === S.gen) { S.snap = snap; S.branch = snap.branch || ''; renderHeader(); }
    await loadChat(gen);
  } catch (e) { toast(e.message); }
}
async function newChat(project, agent, meta = {}) {
  const gen = ++S.gen;
  S.cur = { project, agent, conv: null, job: null, title: t('New chat'), projectLabel: meta.projectLabel || project, agentShort: meta.agentShort || agent };
  resetChat();
  showChat(true);
  try {
    const snap = await api('/api/select', { project, agent, newChat: true });
    if (gen === S.gen) { S.snap = snap; S.branch = snap.branch || ''; renderHeader(); }
    await loadChat(gen);
  } catch (e) { toast(e.message); }
}
function resetChat() {
  stopReplay();
  S.branch = ''; S.entries = []; S.total = 0; S.openThink.clear(); S.pending = []; S.sig = ''; S.stick = true; S.run = { running: false, runningSince: 0, action: '', queued: 0, queue: [] };
  el.feed.replaceChildren(thinkingNode(), queueNode(), skeleton());
  renderHeader(); updateThinking();
}
const skeleton = () => Object.assign(h('<div class="msg" id="skel"><div class="skeleton" style="width:60%"></div><div class="skeleton"></div><div class="skeleton" style="width:80%"></div></div>'));

async function loadChat(gen) {
  const c = S.cur;
  if (!c || gen !== S.gen || S.chatBusy === gen) return;
  S.chatBusy = gen;
  try {
    let data;
    if (!c.conv && c.job) {
      // A session started by the orchestrator has no conversation id until the CLI reports one: follow it by job.
      data = await api(`/api/transcript?job=${encodeURIComponent(c.job)}&project=${encodeURIComponent(c.project)}&agent=${encodeURIComponent(c.agent)}`);
      if (gen !== S.gen) return;
      if (data.convId) { c.conv = data.convId; c.job = null; }
    } else if (!c.conv) {
      const snap = await api('/api/state');
      if (gen !== S.gen) return;
      S.snap = snap;
      if (snap.project === c.project && snap.agent.id === c.agent && snap.convId) c.conv = snap.convId;
      data = c.conv ? await api(`/api/transcript?conv=${encodeURIComponent(c.conv)}&project=${encodeURIComponent(c.project)}&agent=${encodeURIComponent(c.agent)}`)
        : { entries: [], total: 0, convId: null, running: snap.running, runningSince: snap.runningSince, action: snap.action, queued: snap.queued, queue: snap.queue };
    } else {
      data = await api(`/api/transcript?conv=${encodeURIComponent(c.conv)}&project=${encodeURIComponent(c.project)}&agent=${encodeURIComponent(c.agent)}`);
    }
    if (gen !== S.gen) return;
    applyChat(data);
  } catch (e) {
    if (S.authError) showAuthError(); else if (gen === S.gen && !loadChat.warned) { loadChat.warned = true; toast(e.message); }
  } finally { if (S.chatBusy === gen) S.chatBusy = -1; }
}

function applyChat(data) {
  const first = S.sig === '';
  const prevLen = S.entries.length;
  const wasRunning = S.run.running;
  const prevLast = S.entries.at(-1)?.text.length;
  S.run = { running: data.running, runningSince: data.runningSince, action: data.action, queued: data.queued || 0, queue: data.queue || [] };
  S.entries = data.entries; S.total = data.total;
  confirmPending();
  const sig = `${data.convId}|${data.total}|${data.entries.at(-1)?.text.length || 0}`;
  if (first || sig !== S.sig) {
    // The last entry of a running turn grows while the agent writes: only a feed whose old entries are unchanged can be appended to.
    const append = !first && data.entries.length > prevLen && S.sig.startsWith(`${data.convId}|`) && data.entries[prevLen - 1]?.text.length === prevLast;
    S.sig = sig;
    if (append) {
      appendOnly(prevLen);
      if (data.entries.at(-1)?.role === 'assistant' && !S.run.running) haptic('ok');
    } else renderFeed();
    if (S.stick) scrollBottom(first ? false : true);
  } else if (!S.entries.length && wasRunning !== S.run.running) renderFeed();
  renderHeader(); updateThinking(); renderQueue();
}

const chatTitle = () => {
  if (S.cur?.conv && S.cur.title && S.cur.title !== t('New chat')) return S.cur.title; // the name from the list
  const first = S.entries.find((e) => e.role === 'user')?.text || S.pending[0]?.text;
  return (first ? first.replace(/\s+/g, ' ').slice(0, 60) : S.cur?.title) || t('New chat');
};
function renderHeader() {
  el.titleMain.textContent = chatTitle();
  const c = S.cur;
  $('sub-text').textContent = c ? `${c.projectLabel} · ${c.agentShort}` : '';
  const chipEl = $('branch-chip');
  chipEl.hidden = !(c && S.branch && S.branch !== '—');
  if (!chipEl.hidden) chipEl.innerHTML = `${ICON.branch}<span>${escapeHtml(S.branch)}</span>`;
}
function playback() {
  const { neural, rate } = store.get('voice.playback', {});
  return { voice:rtcVoice(neural, S.fish), rate, error:toast, hold:call?.holdPlayback };
}
function showUpdate(u) {
  const a = $('update-banner');
  const ok = u && typeof u.version === 'string' && /^https:\/\/github\.com\//.test(u.url || '');
  a.hidden = !ok;
  if (ok) { a.textContent = t('Version {version} is available', { version: u.version }); a.href = u.url; }
}
function updateNotice() {
  $('replay-notice').hidden = !isFishVoice(playback().voice);
}
function aiNode(text, last) {
  const n = document.createElement('div');
  n.className = `msg ai${last ? ' last' : ''}`;
  n.innerHTML = `<div class="avatar">${ICON.spark}</div><div><div class="body">${renderMarkdown(text)}</div><div class="tools"><button class="tool" data-copy-msg aria-label="${t('Copy')}">${ICON.copy}</button></div></div>`;
  n.querySelector('.tools').prepend(replayButton(api, () => text, playback));
  n._text = text;
  return n;
}
function thoughtNode(text, index) {
  const n = document.createElement('details');
  n.className = 'msg thought';
  n.open = S.openThink.has(index);
  const sum = document.createElement('summary');
  sum.textContent = t('Reasoning');
  const body = document.createElement('div');
  body.className = 'thought-body';
  body.textContent = text;
  n.append(sum, body);
  n.addEventListener('toggle', () => { if (n.open) S.openThink.add(index); else S.openThink.delete(index); });
  return n;
}
const entryNode = (e, i) => e.role === 'user' ? userNode(e.text) : e.role === 'thinking' ? thoughtNode(e.text, i) : aiNode(e.text, i === S.entries.length - 1);
function userNode(text, pending) {
  const n = document.createElement('div');
  n.className = `msg user${pending ? ' pending' : ''}`;
  n.textContent = text;
  n.append(replayButton(api, () => text, playback));
  return n;
}
function emptyNode() {
  const n = document.createElement('div');
  n.className = 'empty'; n.id = 'empty';
  const ideas = [t('Explain the project structure'), t('Find and fix bugs'), t('Show git status and recent commits'), t('Write tests for key modules')];
  const noLog = S.cur?.conv && !S.run.running;
  n.innerHTML = noLog
    ? `<div class="no-log">${t('This chat has no messages in the log.<br>You can continue the conversation — just write.')}</div>`
    : `<div class="logo">${ICON.spark}</div><h1>${t('What shall we work on?')}</h1><p>${escapeHtml(S.cur?.projectLabel || '')} · ${escapeHtml(S.cur?.agentShort || '')}</p><div class="chips">${ideas.map((idea) => `<button class="chip">${idea}</button>`).join('')}</div>`;
  return n;
}
function thinkingNode() {
  const n = document.createElement('div');
  n.id = 'thinking'; n.hidden = true;
  n.innerHTML = `<div class="think"><div class="avatar">${ICON.spark}</div><span class="shimmer" id="think-label">${t('Agent is thinking…')}</span></div><div class="queued" id="queued" hidden></div>`;
  return n;
}
function queueNode() { const n = document.createElement('div'); n.id = 'queue'; return n; }
function renderQueue() {
  const box = $('queue'); if (!box) return;
  const items = S.run.queue || [];
  const sig = JSON.stringify(items.map((i) => [i.id, i.canLive]));
  if (box.dataset.sig === sig) return;
  box.dataset.sig = sig;
  box.replaceChildren(...items.map((i) => h(`<div class="qitem" data-id="${i.id}"><div class="msg user queued">${escapeHtml(i.text)}</div>
    <div class="qcap">${t('Agent is busy — your message is queued')}</div>
    <div class="qactions"><button class="qbtn primary" data-act="steer">${i.canLive ? t('💬 Add to run') : t('⚡ Interrupt')}</button><button class="qbtn" data-act="parallel">${t('🔀 In parallel')}</button><button class="qbtn danger" data-act="cancel" aria-label="${t('Cancel message')}">✕</button></div></div>`)));
  box.querySelectorAll('.msg').forEach((el, i) => el.append(replayButton(api, () => items[i].text, playback)));
  if (items.length && S.stick) scrollBottom(true);
}
async function queueAction(id, action) {
  haptic('medium');
  const gen = S.gen;
  const box = document.querySelector(`.qitem[data-id="${id}"]`);
  box?.querySelectorAll('button').forEach((b) => { b.disabled = true; });
  try {
    const r = await api('/api/queue', { id, action });
    toast({ steered: t('Interrupting the current step…'), injected: t('Passed to the active session'), parallel: t('Started in parallel — see “Working now”'), cancelled: t('Cancelled') }[r.result] || t('Done'));
  } catch (e) { toast(e.message); }
  await loadChat(gen); loadSessions();
}
function renderFeed() {
  const thinking = $('thinking') || thinkingNode();
  const queueEl = $('queue') || queueNode();
  const frag = document.createDocumentFragment();
  if (!S.entries.length && !S.pending.length) frag.append(emptyNode());
  S.entries.forEach((e, i) => frag.append(entryNode(e, i)));
  S.pending.forEach((p) => frag.append(userNode(p.text, true)));
  frag.append(thinking, queueEl);
  el.feed.replaceChildren(frag);
  delete queueEl.dataset.sig; renderQueue();
}
function appendOnly(from) {
  const thinking = $('thinking');
  el.feed.querySelectorAll('.msg.user.pending, #skel').forEach((n) => n.remove());
  const frag = document.createDocumentFragment();
  for (let i = from; i < S.entries.length; i++) frag.append(entryNode(S.entries[i], i));
  S.pending.forEach((p) => frag.append(userNode(p.text, true)));
  $('empty')?.remove();
  el.feed.insertBefore(frag, thinking);
  el.feed.querySelectorAll('.msg.ai.last').forEach((n, k, all) => { if (k < all.length - 1) n.classList.remove('last'); });
}
const isRunning = () => S.run.running || S.pending.length > 0;
function updateThinking() {
  const box = $('thinking'); if (!box) return;
  const run = isRunning();
  box.hidden = !run;
  const since = S.run.runningSince || S.pending[0]?.at || 0;
  const label = S.run.action && S.run.action !== i18nData('app.thinkingAction', 'Thinking...') ? S.run.action : t('Agent is thinking…');
  $('think-label').textContent = since && Date.now() - since > 3000 ? `${label} · ${dur(Date.now() - since)}` : label;
  const q = $('queued'); q.hidden = !S.run.queued; q.textContent = S.run.queued ? t('Queued: {n}', { n: S.run.queued }) : '';
  el.send.classList.toggle('running', run);
  el.input.placeholder = run ? t('Agent is busy · you can interrupt') : t('Message');
  el.send.disabled = !el.input.value.trim() && !tray.ready.length && !run;
}
function confirmPending() {
  if (!S.pending.length) return;
  const base = S.total - S.entries.length;
  S.pending = S.pending.filter((p) => !S.entries.some((e, i) => e.role === 'user' && e.text.trim() === p.text && base + i >= p.baseTotal)
    && Date.now() - p.at < (S.run.running ? 3600e3 : 25e3));
}
function showAuthError() {
  el.app.innerHTML = `<div class="empty" style="position:absolute;inset:0;display:grid;place-content:center"><div class="logo" style="margin:0 auto 18px">${ICON.spark}</div><h1>${t('Open from Telegram')}</h1><p>${t('The app is available only to the bot owner and only inside Telegram.')}</p></div>`;
}

/* scrolling */
const nearBottom = () => el.scroller.scrollHeight - el.scroller.scrollTop - el.scroller.clientHeight < 120;
function scrollBottom(smooth = false) { el.scroller.scrollTo({ top: el.scroller.scrollHeight, behavior: smooth ? 'smooth' : 'auto' }); }
el.scroller.addEventListener('scroll', () => { S.stick = nearBottom(); el.jump.hidden = S.stick; el.bar.classList.toggle('scrolled', el.scroller.scrollTop > 6); }, { passive: true });
el.listScroll.addEventListener('scroll', () => el.listBar.classList.toggle('scrolled', el.listScroll.scrollTop > 6), { passive: true });
el.jump.onclick = () => { haptic(); S.stick = true; scrollBottom(true); };

/* ---------- actions ---------- */
function uploadFile(file, { name, progress, signal }) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/attach');
    xhr.setRequestHeader('authorization', `tma ${tg?.initData || ''}`);
    xhr.setRequestHeader('x-file-name', encodeURIComponent(name));
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) progress(e.loaded / e.total); };
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch { /* not json */ }
      if (xhr.status === 200 && data.id) return resolve(data);
      reject(new Error(data.error || (xhr.status === 413 ? t('The file is too large (limit {mb} MB)', { mb: 20 }) : t('Error {status}', { status: xhr.status }))));
    };
    xhr.onerror = () => reject(new Error(t('Upload failed')));
    signal?.addEventListener('abort', () => { xhr.abort(); reject(new Error('aborted')); });
    xhr.send(file);
  });
}
const tray = createTray({
  upload: uploadFile, t,
  discard: (ids) => { api('/api/attach/discard', { ids }).catch(() => {}); },
  change: () => { renderTray($('att-tray'), tray, { t }); autosize(); },
  error: (message) => { toast(message); haptic('heavy'); },
  preview: (file) => URL.createObjectURL(file), release: (url) => URL.revokeObjectURL(url),
});
function attachFiles(files) { if (S.cur && files?.length) { haptic('light'); tray.add(files); } }
$('attach').onclick = () => $('file').click();
$('file').onchange = (e) => { attachFiles(e.target.files); e.target.value = ''; };
el.input.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) { e.preventDefault(); attachFiles(files); }
});
{
  let depth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  el.chatView.addEventListener('dragenter', (e) => { if (hasFiles(e)) { e.preventDefault(); depth++; el.chatView.classList.add('dropping'); } });
  el.chatView.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  el.chatView.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; el.chatView.classList.remove('dropping'); } });
  el.chatView.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault(); depth = 0; el.chatView.classList.remove('dropping');
    attachFiles(e.dataTransfer.files);
  });
}
async function sendMessage(text) {
  text = text.trim();
  if (tray.busy) return toast(t('Wait for the upload to finish'));
  if (tray.failed) return toast(t('Remove or retry the files that failed'));
  const attachments = tray.ids();
  if ((!text && !attachments.length) || !S.cur) return;
  haptic('light');
  const gen = S.gen;
  const shown = text || tray.ready.map((i) => `📎 ${i.name}`).join(', ');
  S.pending.push({ text: shown, at: Date.now(), baseTotal: S.total });
  S.stick = true;
  el.input.value = ''; autosize();
  appendOnly(S.entries.length); renderHeader(); updateThinking(); scrollBottom(true);
  try {
    const r = await api('/api/send', { text, attachments, target: { project: S.cur.project, agent: S.cur.agent, conv: S.cur.conv } });
    if (attachments.length) tray.clear(); // the server owns the files now
    if (r.queued) {
      // The server now owns this message (it sits in the queue with its own actions): drop the optimistic copy.
      S.pending = S.pending.filter((p) => p.text !== shown);
      el.feed.querySelectorAll('.msg.user.pending').forEach((n) => n.remove());
    }
  } catch (e) {
    S.pending = S.pending.filter((p) => p.text !== shown);
    el.feed.querySelectorAll('.msg.user.pending').forEach((n) => n.remove());
    if (e.status === 409) tray.clear(); // an attachment expired: the user attaches again
    el.input.value = text; autosize(); toast(e.message); haptic('heavy');
  }
  await loadChat(gen); loadSessions();
}
async function stopRun() {
  haptic('medium');
  const gen = S.gen;
  try { await api('/api/stop', { target: { project: S.cur.project, agent: S.cur.agent, conv: S.cur.conv } }); S.pending = []; toast(t('Stopped')); } catch (e) { toast(e.message); }
  await loadChat(gen); loadSessions();
}
el.composer.addEventListener('submit', (e) => {
  e.preventDefault();
  if (el.send.classList.contains('running') && !el.input.value.trim() && !tray.ready.length) return stopRun();
  sendMessage(el.input.value);
});
function autosize() { el.input.style.height = 'auto'; el.input.style.height = `${Math.min(el.input.scrollHeight, 168)}px`; el.send.disabled = !el.input.value.trim() && !tray.ready.length && !isRunning(); }
el.input.addEventListener('input', autosize);
el.input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(hover: hover)').matches) { e.preventDefault(); el.composer.requestSubmit(); }
});
el.input.addEventListener('focus', () => setTimeout(() => { if (S.stick) scrollBottom(); }, 250));

el.feed.addEventListener('click', async (e) => {
  const qb = e.target.closest('.qbtn');
  if (qb) return queueAction(Number(qb.closest('.qitem').dataset.id), qb.dataset.act);
  const chipEl = e.target.closest('.chip');
  if (chipEl) return sendMessage(chipEl.textContent);
  const copy = e.target.closest('[data-copy]');
  const cmsg = e.target.closest('[data-copy-msg]');
  if (copy || cmsg) {
    const text = copy ? copy.closest('.code').querySelector('code').textContent : cmsg.closest('.msg')._text;
    try { await navigator.clipboard.writeText(text); } catch {
      const ta = Object.assign(document.createElement('textarea'), { value: text }); document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove();
    }
    haptic('ok'); toast(t('Copied'));
    if (copy) { // inline confirmation on the button itself
      const label = copy.querySelector('span:last-child'), was = copy.dataset.label ||= label.textContent;
      copy.classList.add('done'); label.textContent = t('Copied');
      clearTimeout(copy._t); copy._t = setTimeout(() => { copy.classList.remove('done'); label.textContent = was; }, 1500);
    }
    return;
  }
  const a = e.target.closest('a[href]');
  if (a && tg?.openLink) { e.preventDefault(); tg.openLink(a.href); }
});

/* ---------- sheets ---------- */
let disposeSheet;
function openSheet(title, build) {
  stopReplay();
  disposeSheet?.();
  disposeSheet = null;
  S.sheet = title; el.sheetTitle.textContent = title; el.sheetBody.replaceChildren(); build(el.sheetBody);
  el.scrim.hidden = false; el.sheet.hidden = false;
  requestAnimationFrame(() => { el.scrim.classList.add('on'); el.sheet.classList.add('on'); });
  syncBackButton(); haptic('light');
}
function closeSheet() {
  if (!S.sheet) return;
  stopReplay();
  disposeSheet?.();
  disposeSheet = null;
  S.sheet = null; updateNotice();
  el.scrim.classList.remove('on'); el.sheet.classList.remove('on'); el.sheet.style.transform = '';
  syncBackButton();
  setTimeout(() => { if (!S.sheet) { el.scrim.hidden = true; el.sheet.hidden = true; } }, 420);
}
el.scrim.onclick = closeSheet; $('sheet-close').onclick = closeSheet;
(() => {
  let y0 = null, dy = 0;
  [$('grabber'), $('sheet-head')].forEach((hd) => {
    hd.addEventListener('touchstart', (e) => { y0 = e.touches[0].clientY; dy = 0; el.sheet.classList.add('drag'); }, { passive: true });
    hd.addEventListener('touchmove', (e) => { if (y0 === null) return; dy = Math.max(0, e.touches[0].clientY - y0); el.sheet.style.transform = `translateY(${dy}px)`; }, { passive: true });
    hd.addEventListener('touchend', () => { el.sheet.classList.remove('drag'); if (dy > 90) closeSheet(); else el.sheet.style.transform = ''; y0 = null; });
  });
})();

const confirmTap = (text) => new Promise((done) => { if (tg?.showConfirm && tg.isVersionAtLeast?.('6.2')) tg.showConfirm(text, done); else done(window.confirm(text)); });
async function openNewChatSheet() {
  let snap = S.snap;
  try { snap = await api('/api/state'); S.snap = snap; } catch (e) { return toast(e.message); }
  let agent = S.cur?.agent || snap.agent.id;
  openSheet(t('New chat'), (body) => {
    body.append(h(`<div class="group-title">${t('Agent')}</div>`));
    const seg = h('<div class="seg"></div>');
    snap.agents.forEach((a) => {
      const b = h(`<button class="${a.id === agent ? 'on' : ''}" ${a.available ? '' : 'disabled'}>${escapeHtml(a.shortName)}</button>`);
      b.onclick = () => { haptic(); agent = a.id; seg.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b)); };
      seg.append(b);
    });
    body.append(seg, h(`<div class="group-title">${t('Project')}</div>`));
    const g = h('<div class="group"></div>');
    const live = new Set(S.sessions.filter((s) => s.running).map((s) => s.project));
    snap.projects.forEach((p) => {
      const lock = p.private ? `<span class="lock" title="${escapeHtml(p.granted ? t('Private project, cloud agents allowed') : t('Private project: only the Vast agent'))}">${p.granted ? '☁️🔒' : '🔒'}</span>` : '';
      const r = h(`<button class="row"><div class="pavatar" style="--h:${hue(p.key)};width:32px;height:32px;border-radius:10px;font-size:14px">${escapeHtml(p.label.replace(/[^\p{L}\p{N}]/gu, '')[0] || '•')}</div><div class="grow"><div class="t">${escapeHtml(p.label)} ${lock}</div></div>${live.has(p.key) ? '<span class="live-dot"></span>' : ''}</button>`);
      // A private project is opened with the private agent: a cloud agent would be refused by the server anyway.
      const chosen = () => (p.private && !p.granted ? (snap.agents.find((a) => a.id === 'vast' && a.available)?.id || agent) : agent);
      r.onclick = () => { haptic('medium'); closeSheet(); const id = chosen(); newChat(p.key, id, { projectLabel: p.private ? `🔒 ${p.label}` : p.label, agentShort: snap.agents.find((a) => a.id === id)?.shortName }); };
      if (p.key === '_root') { g.append(r); return; }
      const toggle = h(`<button class="priv-toggle" aria-label="${escapeHtml(p.private ? t('Make public') : t('Make private'))}" title="${escapeHtml(p.private ? t('Make public') : t('Make private'))}">${p.private ? '🔓' : '🔒'}</button>`);
      toggle.onclick = async () => {
        haptic();
        // Opening a private project to cloud agents is asked first: one stray tap must not do it.
        if (p.private && !await confirmTap(t('Make “{project}” public? Cloud agents will be able to read it.', { project: p.label }))) return;
        try { S.snap = await api('/api/private', { project: p.key, private: !p.private }); closeSheet(); openNewChatSheet(); }
        catch (e) { toast(e.message); }
      };
      const line = h('<div class="priv-row"></div>');
      line.append(r, toggle);
      g.append(line);
    });
    body.append(g);
  });
}
let call, voiceModule;
// The console is the largest module: it is fetched after the first screen is on (or at the tap, whichever comes first).
const loadVoice = () => voiceModule ||= import('./voice.js').catch((e) => { voiceModule = null; throw e; });
async function openVoice(initial) {
  let mountVoice;
  try { ({ mountVoice } = await loadVoice()); } catch { return toast(t('No connection to the bot. Trying again…')); }
  openSheet(t('Voice call'), body => {
    if (call?.active) {
      call.restore(body);
      if (initial === 'orchestrator') call.home();
    }
    else {
      call?.dispose();
      call = mountVoice(body, api, initial, tg, () => openVoice());
    }
    disposeSheet = () => {
      if (call.active) call.minimize();
      else { call.dispose(); call = null; }
    };
  });
}
el.app.dataset.empty = t('Select a session or open the Orchestrator');
$('brand').innerHTML = $('home').innerHTML = icon('orbit');
$('hub').insertAdjacentHTML('afterbegin', orb());
$('hub').onclick = $('home').onclick = $('voice-compose').onclick = () => openVoice('orchestrator');
window.addEventListener('pagehide', stopReplay);
$('voice-new').onclick = () => openVoice(S.cur?.conv);
$('btn-compose').onclick = openNewChatSheet;
$('btn-new').onclick = () => { if (!S.cur) return; haptic('medium'); newChat(S.cur.project, S.cur.agent, S.cur); };


/* ---------- branches ---------- */
async function openBranchSheet() {
  const c = S.cur;
  if (!c) return;
  let data;
  try { data = await api(`/api/branches?project=${encodeURIComponent(c.project)}`); } catch (e) { return toast(e.message); }
  if (!data.git) return toast(t('This is not a Git repository'));
  openSheet(t('Branch · {project}', { project: c.projectLabel }), (body) => {
    const input = h(`<input class="sheet-search" placeholder="${t('Find or create a branch')}" autocapitalize="off" autocorrect="off" spellcheck="false">`);
    const list = h('<div></div>');
    body.append(input, list, h(`<div class="note">${t('The working folder is created automatically and removed once the branch is merged or long unused. Switching branches starts a new chat.')}</div>`));
    const render = () => {
      const q = input.value.trim();
      const matches = data.branches.filter((b) => b.name.toLowerCase().includes(q.toLowerCase()));
      const frag = document.createDocumentFragment();
      if (q && !data.branches.some((b) => b.name === q) && /^[\w][\w./-]*$/.test(q)) {
        const r = h(`<div class="group"><button class="row"><span class="plus"><svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg></span><div class="grow"><div class="t">${t('Create “{name}”', { name: escapeHtml(q) })}</div><div class="s">${t('new branch from origin/main')}</div></div></button></div>`);
        r.firstChild.onclick = () => checkout(q, true);
        frag.append(r);
      }
      if (matches.length) {
        const g = h('<div class="group" style="margin-top:8px"></div>');
        matches.forEach((b) => {
          const r = h(`<button class="row">${ICON.branch.replace('<svg', '<svg class="branch-ic"')}<div class="grow"><div class="t">${escapeHtml(b.name)}</div>${b.open && !b.current ? `<div class="s">${t('already open in a separate folder')}</div>` : ''}</div>${b.current ? ICON.check : ''}</button>`);
          r.onclick = () => (b.current ? closeSheet() : checkout(b.name, false));
          g.append(r);
        });
        frag.append(g);
      } else if (!frag.childNodes.length) frag.append(h(`<div class="sheet-empty">${t('No branches found')}</div>`));
      list.replaceChildren(frag);
    };
    input.addEventListener('input', render);
    render();
  });
}
async function checkout(branch, create) {
  const c = S.cur;
  haptic('medium'); closeSheet();
  const gen = ++S.gen;
  try {
    const snap = await api('/api/branch', { project: c.project, branch, create });
    S.snap = snap; S.branch = snap.branch || branch;
    S.cur = { ...c, conv: null, title: t('New chat') };
    resetChat(); S.branch = snap.branch || branch; renderHeader();
    toast(t('Branch {branch} · new chat', { branch: S.branch }));
    await loadChat(gen); loadSessions();
  } catch (e) { toast(e.message); haptic('heavy'); }
}
$('branch-chip').onclick = openBranchSheet;

/* ---------- polling ---------- */
function schedule() {
  clearTimeout(schedule.t);
  const anyLive = S.sessions.some((s) => s.running);
  const ms = S.chatOpen && isRunning() ? 1200 : anyLive ? 2500 : 5000;
  schedule.t = setTimeout(async () => {
    if (!document.hidden) {
      const tasks = [loadSessions(), loadCards()];
      if (S.chatOpen) tasks.push(loadChat(S.gen));
      await Promise.all(tasks);
    }
    schedule();
  }, ms);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) { loadSessions(); loadCards(); if (S.chatOpen) loadChat(S.gen); } });
setInterval(() => {
  if (document.hidden) return;
  if (S.chatOpen && isRunning()) updateThinking();
  el.listScroll.querySelectorAll('[data-since]').forEach((n) => { n.textContent = dur(Date.now() - Number(n.dataset.since)); });
}, 1000);
matchMedia('(min-width: 880px)').addEventListener('change', syncBackButton);

/* ---------- boot ---------- */
setupTelegram();
showTab(store.get('orbit.tab', 'now') === 'sessions' ? 'sessions' : 'now');
if (!tg?.initData) { S.authError = true; showAuthError(); }
else {
  // Telegram may pass the launch hint via signed initData, the fragment or the URL.
  // These hints select a screen only. API authorization still requires signed initData.
  const voiceLaunch = voiceEntry();
  const channelLaunch = !voiceLaunch && channelEntry();
  const feed = mountChannel({ root: $('channel-view'), api, tg, toast, haptic });
  $('channel-card').onclick = () => feed.open();
  api('/api/channel/list?limit=1').then((r) => {
    const n = Number(r?.counts?.important) || 0;
    $('channel-count').hidden = !n; $('channel-count').textContent = n > 99 ? '99+' : String(n);
    $('channel-card').hidden = false;
  }).catch(() => {});   // 404: the assistant is off in this build
  if (channelLaunch) feed.open();
  if (voiceLaunch) openVoice('orchestrator');
  const cached = store.get('orbit.list', null);
  if (Array.isArray(cached)) S.sessions = cached.filter((s) => s?.id && s.project && s.title && s.projectLabel);
  renderList();
  const cardsLoaded = loadCards();
  loadSessions().then(async () => {
    cardsLoaded.then(openFirstScreen);
    schedule(); loadVoice().catch(() => {});
    if (!voiceLaunch && !S.sheet && wide() && S.current) {
      const s = S.sessions.find((x) => x.project === S.current.project && x.agent === S.current.agent && x.id === S.current.conv);
      if (s) openSession(s);
    }
  });
}
