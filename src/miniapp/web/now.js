// The "Now" screen: what waits for the owner, what works and on which account, what is queued and why, what is ready.
// Every row opens its result with one tap. Server text is inserted as text, never as HTML.
import { t } from './i18n.js';

const make = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
export const hue = (str) => { let x = 0; for (const c of String(str)) x = (x * 31 + c.charCodeAt(0)) % 360; return x; };
export function avatar(project, label, small = false) {
  const node = make('div', `pavatar${small ? ' small' : ''}`, String(label || project || '').replace(/[^\p{L}\p{N}]/gu, '')[0] || '•');
  node.style.setProperty('--h', hue(project));
  return node;
}
const QUESTION = { prompt: () => t('Asks for your answer in Telegram'), question: () => t('Asked you a question'), failed: () => t('Ended with an error'), pause: () => t('Paused') };

export function mountNow(root, { open, dur, rel, haptic = () => {} }) {
  const parts = {};
  for (const key of ['accounts', 'idle', 'questions', 'working', 'waiting', 'results']) root.append(parts[key] = make('div', `now-${key}`));
  // The approval cards live between the account line and the questions; proposals close the screen.
  const cards = make('div', 'acards'), offersHead = make('div', 'sec'), offers = make('div', 'acards');
  parts.questions.before(cards);
  offersHead.hidden = true;
  root.append(offersHead, offers);
  let sig = '';
  // Until the first answer the screen shows placeholders, as the session list does, instead of looking empty.
  const loading = make('div', 'list-skeleton');
  for (let i = 0; i < 3; i++) loading.append(make('div', 'skeleton'));
  parts.idle.append(loading);

  const head = (text, n, className = '') => { const node = make('div', `sec ${className}`); if (className === 'live') node.append(make('span', 'live-dot')); node.append(`${text} · ${n}`); return node; };
  function row({ item, title, sub, note, meta, className = '', onTap }) {
    const node = make(onTap ? 'button' : 'div', `srow nrow ${className}`);
    const body = make('div', 'sbody');
    body.append(make('div', 'stitle', title), make('div', 'ssub', sub));
    if (note) body.append(make('div', 'snote', note));
    const side = make('div', 'smeta');
    if (meta) side.append(meta);
    node.append(avatar(item.project, item.projectLabel), body, side);
    if (onTap) node.onclick = () => { haptic(); onTap(); };
    return node;
  }
  const since = (at) => { const node = make('span', 'tick', dur(Date.now() - at)); node.dataset.since = at; return node; };
  const where = (x) => [x.projectLabel || x.project, x.account ? `${x.agentShort} · ${x.account}` : x.agentShort].filter(Boolean).join(' · ');
  const target = (x) => (x.conv ? () => open({ id: x.conv, project: x.project, agent: x.agent, title: x.title, projectLabel: x.projectLabel, agentShort: x.agentShort, updatedAt: x.at || 0 }, x) : null);
  const list = (box, title, rows, className) => { box.replaceChildren(...(rows.length ? [head(title, rows.length, className), ...rows] : [])); box.hidden = !rows.length; };

  return {
    cards, offers,
    // decisions: how many approval cards are open; offered: how many proposals.
    counts({ decisions, offered }) {
      offersHead.hidden = !offered;
      offersHead.textContent = `${t('Proposals')} · ${offered}`;
      root.dataset.decisions = decisions;
      if (sig) parts.idle.hidden = decisions > 0 || root.dataset.busy === '1';
    },
    update({ sessions, now }) {
      const working = sessions.filter((s) => s.running), data = now || { questions: [], results: [], waiting: [], accounts: [] };
      const next = JSON.stringify([working.map((s) => [s.id, s.title, s.action, s.account]), data, Math.floor(Date.now() / 60000)]);
      if (next === sig) return;
      sig = next;
      parts.accounts.replaceChildren(...data.accounts.map((a) => {
        const chip = make('span', `account${a.limited ? ' limited' : ''}`);
        chip.append(make('b', '', a.id), ` ${a.state}`);
        if (a.used !== null && !a.limited) { const bar = make('i'); bar.style.setProperty('--used', `${Math.round(a.used * 100)}%`); chip.append(bar); }
        return chip;
      }));
      if (data.shift) parts.accounts.append(make('p', 'now-shift', data.shift));
      parts.accounts.hidden = !data.accounts.length && !data.shift;
      list(parts.questions, t('Waits for you'), data.questions.map((x) => row({ item: x, title: x.title, sub: `${x.projectLabel} · ${QUESTION[x.kind]?.() || ''}`, note: x.text, meta: x.at ? make('span', '', rel(x.at)) : null, className: `ask ${x.kind}`,
        onTap: target(x) })), 'ask');
      list(parts.working, t('Working now'), working.map((s) => row({ item: s, title: s.title, sub: where(s), note: s.action || t('Working…'), meta: since(s.runningSince), className: 'running', onTap: () => open(s) })), 'live');
      list(parts.waiting, t('In the queue'), data.waiting.map((x) => row({ item: x, title: x.title, sub: where(x), note: x.reason, className: 'queued', onTap: target(x) })));
      list(parts.results, t('Ready'), data.results.map((x) => row({ item: x, title: x.title, sub: where(x), note: x.text, meta: make('span', '', rel(x.at)), className: 'ready', onTap: target(x) })));
      root.dataset.busy = data.shift || data.questions.length || working.length || data.waiting.length || data.results.length ? '1' : '0';
      const idle = make('div', 'now-calm');
      idle.append(make('strong', '', t('All quiet')), make('p', '', t('Nothing works and nothing waits for you. Give the orchestrator a task or start a chat with +.')));
      parts.idle.replaceChildren(idle);
      parts.idle.hidden = root.dataset.busy === '1' || Number(root.dataset.decisions || 0) > 0;
    },
    // Nothing has been loaded yet and the bot does not answer: say it instead of an empty screen.
    failed(retry) {
      if (sig) return;
      const note = make('div', 'now-calm'), again = make('button', 'more', t('Try again'));
      again.onclick = () => { haptic(); retry(); };
      note.append(make('strong', '', t('Could not load')), make('p', '', t('Check the internet connection. The tasks on the server keep working.')), again);
      parts.idle.replaceChildren(note);
      parts.idle.hidden = false;
    },
    attention: (now) => (now?.questions?.length || 0) + Number(root.dataset.decisions || 0),
  };
}
