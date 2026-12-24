import { t } from '../i18n.mjs';
import { SHIFT } from './night-shift.mjs';
import { validTime } from './night.mjs';
import { escapeHtml } from './autonomy-view.mjs';
import { clock, shiftStatusLines } from './shift-view.mjs';

// The screen and the commands of the night shift. The caller has already checked that the owner is the one pressing.
const PAGE = 8;
const TIMES = ['06:00', '08:00', '10:00', '12:00'];

export function createShiftPage({ shift, projects, payload }) {
  // draft: what the owner has picked so far; it lives in the buttons of the screen, nothing is stored before the start.
  const fresh = () => {
    const v = shift.view(), tz = shift.tz();
    return v.active ? { until: clock(v.until, tz), floor: v.floor, projects: v.projects } : { until: clock(shift.moment(), tz), floor: SHIFT.floor, projects: null };
  };
  function page(button, draft = fresh(), notice = '') {
    const v = shift.view(), tz = shift.tz(), rows = [];
    const set = patch => ({ ...draft, ...patch });
    // The buttons that act carry the moment itself: pressed on an old screen, '10:00' must not mean tomorrow.
    const until = shift.moment(draft.until);
    const lines = shiftStatusLines(v, tz).map(escapeHtml);
    if (!v.active) lines.push('', escapeHtml(t('Accepted tasks run one after another until the end time, then one summary comes. Pushes, merges and deployments still wait for your button.')));
    lines.push('', escapeHtml(t('Until {until} · at least {floor} sessions · projects: {projects}', { until: draft.until, floor: draft.floor, projects: draft.projects ? draft.projects.join(', ') : t('all') })));
    const times = [...new Set([...TIMES, draft.until])].sort();
    rows.push(times.map(time => button(`${time === draft.until ? '✓ ' : ''}${time}`, 'shift', set({ until: time }))));
    rows.push([button('−', 'shift', set({ floor: Math.max(1, draft.floor - 1) })), button(t('Sessions: {count}', { count: draft.floor }), 'shift', draft), button('+', 'shift', set({ floor: Math.min(SHIFT.floorMax, draft.floor + 1) }))]);
    rows.push([button(t('📁 Projects: {projects}', { projects: draft.projects ? draft.projects.length : t('all') }), 'shiftProjects', { draft, page: 0 })]);
    rows.push([button(v.active ? t('💾 Apply') : t('▶️ Start the shift'), 'shiftStart', set({ until })), ...(v.active ? [button(t('⏹ End the shift'), 'shiftStop')] : [])]);
    if (v.reserve) rows.push([v.reserve.until ? button(t('🔑 Take {account} back', { account: v.reserve.account }), 'shiftBoth', { off: true, draft })
      : button(t('🔑 Use both accounts until {until}', { until: draft.until }), 'shiftBoth', { until, draft })]);
    rows.push([button(t('‹ Back'), 'menu')]);
    return payload([notice && escapeHtml(notice), lines.join('\n')].filter(Boolean).join('\n\n'), rows);
  }
  function projectsPage(button, { draft, page: number = 0 }) {
    const keys = projects(), rows = [];
    for (const key of keys.slice(number * PAGE, (number + 1) * PAGE)) {
      const picked = draft.projects?.includes(key);
      const next = picked ? draft.projects.filter(x => x !== key) : [...(draft.projects || []), key];
      rows.push([button(`${picked ? '✓ ' : ''}${key}`.slice(0, 60), 'shiftProjects', { draft: { ...draft, projects: next.length ? next : null }, page: number })]);
    }
    const nav = [...(number ? [button(t('← Earlier'), 'shiftProjects', { draft, page: number - 1 })] : []), ...((number + 1) * PAGE < keys.length ? [button(t('Next →'), 'shiftProjects', { draft, page: number + 1 })] : [])];
    if (nav.length) rows.push(nav);
    rows.push([button(t('All projects'), 'shift', { ...draft, projects: null }), button(t('‹ Back'), 'shift', draft)]);
    return payload(escapeHtml(t('Which projects does the shift work on? Nothing picked means all of them.')), rows);
  }
  // -> a view for the pressed button, or null when the button is not one of this screen.
  function press(button, action, value) {
    try {
      if (action === 'shift') return page(button, value || undefined);
      if (action === 'shiftProjects') return projectsPage(button, value);
      if (action === 'shiftStart') { shift.start(value, 'button'); return page(button, undefined, t('✅ The shift is set.')); }
      if (action === 'shiftStop') { shift.stop(); return page(button, undefined, t('⏹ The shift has ended. What is already running will finish, the summary follows.')); }
      if (action === 'shiftBoth') { shift.allowReserve(value.off ? null : value.until); return page(button, value.draft, value.off ? t('The reserve account is not used any more.') : ''); }
    } catch (error) { return page(button, undefined, `⚠️ ${error.message}`); }
    return null;
  }
  // /orchestrator shift [HH:MM [sessions] [project,project]] | off | both HH:MM | both off
  function command(words) {
    const usage = t('/orchestrator shift HH:MM [sessions] [project,project] | off | both HH:MM | both off');
    const [sub, ...rest] = words;
    const answer = (notice = '') => [notice, ...shiftStatusLines(shift.view(), shift.tz()), usage].filter(Boolean).join('\n');
    if (!sub || sub === 'status') return rest.length ? usage : answer();
    if (sub === 'off') { if (rest.length) return usage; return answer(shift.stop() ? t('⏹ The shift has ended. What is already running will finish, the summary follows.') : ''); }
    if (sub === 'both') {
      if (rest.length !== 1 || !(rest[0] === 'off' || validTime(rest[0]))) return usage;
      shift.allowReserve(rest[0] === 'off' ? null : rest[0]);
      return answer();
    }
    const picked = sub === 'on' ? rest : words;
    const [until, floor, keys, extra] = picked;
    if (extra || (until && !validTime(until)) || (floor && !/^\d$/.test(floor))) return usage;
    shift.start({ ...(until ? { until } : {}), ...(floor ? { floor: Number(floor) } : {}), ...(keys ? { projects: keys.split(',').filter(Boolean) } : {}) }, 'command');
    return answer(t('✅ The shift is set.'));
  }
  return { page, press, command };
}
