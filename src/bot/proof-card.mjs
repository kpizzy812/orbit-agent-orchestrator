// Proof card: the compact end of a coding task. What changed (the agent's words), what the bot itself verified in git,
// in the files and in the exit codes of the commands that ran, what nobody checked, and what the owner has to decide.
// Nothing the agent says is presented as a fact, and no button here is a permission to push, merge or deploy.
import { execFile } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { data, t } from '../i18n.mjs';
import { critique, stripEvidence } from '../orchestra/result-critic.mjs';
import { secretLookingFile } from './agent-artifacts.mjs';
import { closingQuestion } from './inbox.mjs';
import { formatMarkdownToHtml } from './telegram-format.mjs';
import { hasCopyBlock } from './copy-blocks.mjs';

const exec = promisify(execFile);
const DAY = 86_400_000;
export const PROOF_LIMITS = { keep: 40, keepMs: 7 * DAY, text: 3900, summary: 320, facts: 6, details: 20, files: 60, dirty: 2000, patch: 1_500_000, inlinePatch: 3000 };

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const clip = (s, max) => {
  const text = String(s ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd()}…` : text;
};
const visible = (html) => html.replace(/<[^>]+>/g, '').length;
const some = (list, max, show = (x) => x) => list.slice(0, max).map(show).join(', ') + (list.length > max ? t(' and {n} more', { n: list.length - max }) : '');

// ---------------------------------------------------------------- git: read only, no hooks, filters, pagers or network
const gitEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  LC_ALL: 'C', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
async function git(cwd, args, { maxBuffer = 8 * 1024 * 1024, codes = [] } = {}) {
  try {
    return (await exec('git', ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args],
      { cwd, env: gitEnv, timeout: 5000, maxBuffer, encoding: 'utf8' })).stdout;
  } catch (error) {
    if (codes.includes(error.code)) return error.stdout;
    throw error;
  }
}
const maybe = (cwd, args) => git(cwd, args).then((s) => s.trim(), () => '');
const zlist = (s) => s.split('\0').filter(Boolean);
// Reading the working tree may start a clean filter from the repository's own config: every configured one is switched off.
async function noFilters(cwd) {
  const names = await git(cwd, ['config', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|process|required)$'], { codes: [1] });
  return [...new Set(names.split('\n').filter(Boolean))].flatMap((key) => ['-c', `${key}=${key.endsWith('.required') ? 'false' : ''}`]);
}
const DIFF = ['--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=dirty'];

// ctime moves on every write, rename or permission change and cannot be set back by a tool.
async function stamp(top, file) {
  try { const s = await lstat(path.join(top, file)); return `${s.ctimeMs}:${s.size}`; } catch { return 'gone'; }
}
// When a file last changed; for a deleted one, when its folder did.
async function changedAt(top, file) {
  for (let p = path.join(top, file); ; p = path.dirname(p)) {
    try { return (await lstat(p)).ctimeMs; } catch { if (p === path.dirname(p)) return 0; }
  }
}
async function dirtyFiles(top, filters) {
  const out = zlist(await git(top, [...filters, 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=dirty']));
  return out.map((row) => ({ path: row.slice(3), untracked: row.startsWith('??') }));
}

// Taken before the agent starts: edits that were already in the folder are not its work. null: not a readable repository.
export async function snapshot(cwd, { now = Date.now } = {}) {
  const at = now();
  try {
    const top = (await git(cwd, ['rev-parse', '--show-toplevel'])).trim();
    const [head, filters] = await Promise.all([maybe(top, ['rev-parse', '--verify', '--quiet', 'HEAD']), noFilters(top)]);
    const dirty = await dirtyFiles(top, filters);
    if (dirty.length > PROOF_LIMITS.dirty) return null;
    return { at, top, base: head || (await git(top, ['hash-object', '-t', 'tree', '/dev/null'])).trim(), empty: !head,
      dirty: Object.fromEntries(await Promise.all(dirty.map(async (f) => [f.path, await stamp(top, f.path)]))) };
  } catch { return null; }
}

// Only a github.com address becomes a link, and never with the credentials a remote may carry.
export function commitLink(remoteUrl, commit) {
  const m = /^(?:https?:\/\/(?:[^/@]*@)?|ssh:\/\/git@|git@)github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(String(remoteUrl || '').trim());
  return m && commit ? `https://github.com/${m[1]}/${m[2]}/commit/${commit}` : null;
}

// What is different now, by git and the file system. null: unknown.
export async function changesSince(before) {
  if (!before) return null;
  const { top, base } = before;
  try {
    const [filters, headRaw, branch] = await Promise.all([noFilters(top), maybe(top, ['rev-parse', '--verify', '--quiet', 'HEAD']), maybe(top, ['symbolic-ref', '--quiet', '--short', 'HEAD'])]);
    const head = headRaw || base, moved = head !== base;
    const [stat, dirty, committed, ancestor, log] = await Promise.all([
      git(top, [...filters, 'diff', '--numstat', '-z', ...DIFF, base, '--']),
      dirtyFiles(top, filters),
      moved ? git(top, ['diff', '--name-only', '-z', ...DIFF, base, head, '--']).then(zlist) : [],
      moved && !before.empty ? git(top, ['merge-base', '--is-ancestor', base, head]).then(() => true, () => false) : true,
      moved ? git(top, ['log', '-z', '--max-count=200', '--format=%H%x09%ct%x09%s', ...(before.empty ? [head] : [`${base}..${head}`]), '--']).then(zlist) : [],
    ]);
    const inCommits = new Set(committed), dirtyNow = new Set(dirty.map((f) => f.path));
    const stamps = new Map(await Promise.all(Object.keys(before.dirty).map(async (p) => [p, await stamp(top, p)])));
    const own = (p) => inCommits.has(p) || !(p in before.dirty) || before.dirty[p] !== stamps.get(p);
    const files = [];
    for (const row of zlist(stat)) {
      const [added, removed, ...name] = row.split('\t'), p = name.join('\t');
      if (own(p)) files.push({ path: p, added: added === '-' ? null : Number(added), removed: removed === '-' ? null : Number(removed) });
    }
    const tracked = new Set(files.map((f) => f.path));
    for (const f of dirty) if (f.untracked && own(f.path) && !tracked.has(f.path)) files.push({ path: f.path, added: null, removed: null, untracked: true });
    await Promise.all(files.map(async (f) => { f.changedAt = await changedAt(top, f.path); if (f.path in before.dirty) f.mixed = true; }));
    const commits = log.map((row) => { const [id, ct, ...subject] = row.split('\t'); return { id, at: Number(ct) * 1000, subject: subject.join('\t') }; });
    // Committed here during the run; anything older came with a pull, a merge or a branch switch.
    const fresh = commits.filter((c) => c.at >= Math.floor(before.at / 1000) * 1000);
    let remote = null, url = null;
    if (fresh.length) {
      const refs = (await maybe(top, ['for-each-ref', '--contains', head, '--format=%(refname:short)', '--count=5', 'refs/remotes'])).split('\n').filter((r) => r.includes('/') && !r.endsWith('/HEAD'));
      remote = refs[0] || null;
      if (remote) url = commitLink(await maybe(top, ['config', '--get', `remote.${remote.split('/')[0]}.url`]), head);
    }
    return { top, base, head, branch: branch || null, moved, rewritten: moved && !ancestor, foreign: commits.length - fresh.length, commits: fresh, remote, url, files,
      uncommitted: files.filter((f) => dirtyNow.has(f.path)).map((f) => f.path),
      // Uncommitted edits that were here before the run and are neither in the folder nor in its commits any more.
      lost: Object.keys(before.dirty).filter((p) => before.dirty[p] !== 'gone' && !dirtyNow.has(p) && !inCommits.has(p)) };
  } catch { return null; }
}

// ---------------------------------------------------------------- commands: the last word on every check
const runKey = (c) => `${c.dir || ''}\0${c.command}`;
const passed = (c) => c.exitCode === 0 && !c.tests?.failed;
const failed = (c) => (Number.isInteger(c.exitCode) && c.exitCode !== 0) || c.tests?.failed > 0;

export function judgeRuns(commands, files = []) {
  const after = (c) => files.filter((f) => f.changedAt > c.at).map((f) => f.path);
  const last = new Map();
  commands.forEach((c, i) => {
    const run = { ...c, i, state: failed(c) ? 'failed' : passed(c) ? 'passed' : 'unknown', stale: after(c) };
    const prev = last.get(runKey(c));
    // "npm test" passed, then "npm test | tail" with no edits in between: the first result still stands.
    if (run.state === 'unknown' && prev?.state === 'passed' && !prev.stale.length) return;
    last.delete(runKey(c));
    last.set(runKey(c), run);
  });
  const runs = [...last.values()];
  // An old failure is settled when the same checks, or the whole suite of that kind, passed later in the same folder.
  const settled = (f) => {
    const later = runs.filter((r) => r.state === 'passed' && r.i > f.i && (r.dir || '') === (f.dir || ''));
    return later.some((r) => r.broad && r.kind === f.kind && f.parts?.length === 1) || (f.parts || [f.command]).every((p) => later.some((r) => r.command === p));
  };
  return { passed: runs.filter((r) => r.state === 'passed'), unknown: runs.filter((r) => r.state === 'unknown'),
    failed: runs.filter((r) => r.state === 'failed' && !settled(r)), settled: runs.filter((r) => r.state === 'failed' && settled(r)) };
}

// ---------------------------------------------------------------- the reply: quoted, never trusted
const SERVICE_LINE = /^(?:MEMORY|CARD|ORBIT_EVIDENCE|ORBIT_FOLLOWUP|ORBIT_SHOW) ?\{.*\}\s*$/gm;
const BULLET = /^\s*(?:[-*•]|\d{1,2}[.)])\s+/;
const plain = (line) => line.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/(?<![\w])[*_]+|[*_]+(?![\w])|[`~#>|]/g, '').replace(/\s+/g, ' ').trim();
const UNCHECKED = /^(?:(?:what (?:is|was) )?not (?:yet )?(?:checked|verified|tested)|unverified|untested)\b/i;
const NEEDED = /^(?:needs? (?:from )?you|(?:needed |required )?from you|your (?:decision|action)|(?:what )?(?:i|is) needs? from you|decision needed)\b/i;

// A risk, a failure or a request for consent anywhere in a long reply: it must not stay folded out of sight.
const ALERT = /\b(?:risks?|warning|careful|caution|fail(?:s|ed|ure|ures|ing)?|errors?|broken|not (?:fixed|done|working)|could not|couldn't|cannot|can't|blocked|approv(?:e|al)|confirm(?:ation)?|permission|data loss)\b/i;
const CALM = /\b(?:no|without|zero|0) (?:errors?|risks?|failures?|warnings?)\b|\b(?:errors?|failures?|fail(?:ed)?): ?0\b|(?:passed|tests?)\W+0 fail|^0 fail/i;

export const isAlert = (text) => (ALERT.test(text) || data('proof.alert', ALERT).test(text)) && !CALM.test(text) && !data('proof.calm', CALM).test(text);

function alertLines(lines, taken) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!isAlert(lines[i].text)) continue;
    // A heading such as "Risks" only names what follows it.
    const found = lines[i].heading ? lines.slice(i + 1, i + 3).filter((l) => !l.heading) : [lines[i]];
    for (const line of found) if (!taken.has(clip(line.text, 220)) && !taken.has(clip(line.text, 300))) out.push(clip(line.text, 220));
  }
  return [...new Set(out)];
}

function section(lines, english, local) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const title = [english, local].find((re) => re.test(lines[i].text));
    if (!title) continue;
    const colon = lines[i].text.indexOf(':');
    const rest = colon >= 0 ? lines[i].text.slice(colon + 1).trim() : '';
    if (rest) out.push(rest);
    else for (let k = i + 1; k < lines.length && lines[k].item; k++) out.push(lines[k].text);
    if (!rest && !out.length && !lines[i].heading) out.push(lines[i].text);
  }
  return [...new Set(out)].filter((x) => /[\p{L}\p{N}]/u.test(x)).slice(0, 3).map((x) => clip(x, 220));
}
export function readReply(reply) {
  const body = String(reply || '').replace(SERVICE_LINE, '').replace(/```[\s\S]*?(?:```|$)/g, '');
  const parts = body.split(/^\s*-{3,}\s*$/m);
  const parse = (text) => text.split('\n').map((raw) => ({ item: BULLET.test(raw), heading: /^\s*(?:#{1,6}\s|\*\*[^*]+\*\*:?\s*$)/.test(raw), text: plain(raw.replace(BULLET, '')) }))
    .filter((l) => /[\p{L}\p{N}]/u.test(l.text));
  const all = parse(body), question = clip(closingQuestion(body), 300);
  const unchecked = section(all, UNCHECKED, data('proof.unchecked', UNCHECKED)), needs = section(all, NEEDED, data('proof.needed', NEEDED));
  const taken = new Set([...unchecked, ...needs, question].filter(Boolean));
  const titles = [UNCHECKED, NEEDED, data('proof.unchecked', UNCHECKED), data('proof.needed', NEEDED)];
  const summary = [];
  let size = 0;
  for (const line of parse(parts.length > 1 && visible(parts[0]) > 40 ? parts[0] : body)) {
    if (line.heading || taken.has(clip(line.text, 220)) || taken.has(clip(line.text, 300)) || titles.some((re) => re.test(line.text))) continue;
    if (summary.length === 3 || (summary.length && size + line.text.length > PROOF_LIMITS.summary)) break;
    summary.push(`${line.item ? '• ' : ''}${clip(line.text, PROOF_LIMITS.summary)}`);
    size += line.text.length;
  }
  const alerts = alertLines(all, new Set([...taken, ...summary.map((x) => x.replace(/^• /, ''))]));
  return { summary, question, unchecked, needs, alerts, links: new Set(body.match(/\bhttps?:\/\/[^\s)>\]"'`]+/g) || []).size };
}

// ---------------------------------------------------------------- facts -> a verdict and the lines of the card
const IMAGE = /\.(?:png|jpe?g|webp|gif)$/i;
const SCREEN = /\.(?:css|scss|sass|less|tsx|jsx|vue|svelte|astro|html?)$/i;

// shared: another session worked in the same folder at the same time.
export function assess({ ok = true, run = { reported: false, commands: [] }, changes = null, critic = null, receipts = [], reply = '', shared = false }) {
  const files = changes?.files || [], runs = judgeRuns(run.commands, files), said = readReply(reply);
  const work = files.length || changes?.commits.length || changes?.lost.length;
  if (!work && !run.commands.length && critic?.status !== 'mismatch') return null; // a conversation, not a task with a result to prove
  const facts = [], unchecked = [], needs = [];
  const name = (c) => `<code>${esc(clip(c.command, 80))}</code>${c.dir ? ` (${esc(clip(c.dir.split('/').slice(-2).join('/'), 40))})` : ''}`;
  const count = (c) => (c.tests ? t(' · passed {passed}, failed {failed}', c.tests) : '');

  if (!ok) facts.push(t('❌ The run itself ended with an error'));
  for (const c of runs.failed) facts.push(`❌ ${name(c)} · ${c.exitCode ? t('exit code {code}', { code: c.exitCode }) : t('the runner reported failures')}${count(c)}`);
  if (critic?.status === 'mismatch') for (const issue of critic.issues) facts.push(`❌ ${t('The reply does not match the facts: {issue}', { issue: esc(t(issue)) })}`);
  if (changes?.lost.length) facts.push(t('⚠️ Uncommitted edits that were here before the run are gone: {files}', { files: esc(some(changes.lost, 3)) }));
  for (const c of runs.passed) facts.push(`${c.stale.length ? '🟡' : '✅'} ${name(c)} · ${t('exit code 0')}${count(c)}`);
  const counted = runs.unknown.filter((c) => c.tests);
  for (const c of counted) facts.push(`🟡 ${name(c)}${count(c)} · ${t('by its own summary, the exit code is hidden')}`);
  if (files.length) {
    const lines = files.filter((f) => f.added !== null);
    facts.push(t('📝 Files changed: {n}', { n: files.length }) + (lines.length ? ` (+${lines.reduce((n, f) => n + f.added, 0)} −${lines.reduce((n, f) => n + f.removed, 0)})` : ''));
  } else if (changes && !changes.commits.length) facts.push(t('📝 No files changed'));
  if (changes?.commits.length) {
    const id = `<code>${changes.head.slice(0, 8)}</code>`, where = esc(changes.branch || t('no branch'));
    facts.push(changes.remote ? t('📦 Commit {id} on {branch}, pushed to {remote}', { id, branch: where, remote: esc(changes.remote) }) : t('📦 Commit {id} on {branch}, only on this machine', { id, branch: where }));
    if (changes.commits.length > 1) facts[facts.length - 1] += t(' · commits: {n}', { n: changes.commits.length });
  }
  if (critic && ['verified', 'noted'].includes(critic.status)) facts.push(t('✅ The commit and files named in the reply exist'));
  const images = receipts.filter((r) => Number.isSafeInteger(r?.messageId) && IMAGE.test(r.name || ''));
  if (images.length) facts.push(t('🖼 Screenshot delivered: {files}', { files: esc(some(images, 2, (r) => clip(r.name, 40))) }));

  const tests = [...runs.passed, ...runs.failed, ...runs.unknown].filter((c) => c.kind === 'test');
  if (!changes) unchecked.push(t('File changes: git could not be read in this folder'));
  if (!run.reported) unchecked.push(t('Which checks ran: this agent does not report its commands'));
  else if (!tests.length && work) unchecked.push(t('Tests: none were run'));
  const silent = runs.unknown.filter((c) => !c.tests);
  if (silent.length) unchecked.push(t('Result not visible (a pipe or another command hid the exit code): {list}', { list: some(silent, 3, name) }));
  const stale = [...new Set(runs.passed.flatMap((c) => c.stale))];
  if (stale.length) unchecked.push(t('Edits made after the checks passed: {files}', { files: esc(some(stale, 3)) }));
  if (!images.length && files.some((f) => SCREEN.test(f.path))) unchecked.push(t('How it looks: the interface changed, no screenshot was sent'));
  if (shared && files.length) unchecked.push(t('Whose edits these are: another session worked in the same folder'));
  if (changes?.rewritten) unchecked.push(t('History was rewritten or the branch was switched: the file list is the difference from the start'));
  else if (changes?.foreign) unchecked.push(t('{n} older commits came with a pull or a merge and are in the file list', { n: changes.foreign }));
  if (said.links) unchecked.push(t('Links in the reply were not opened: {n}', { n: said.links }));
  for (const x of said.unchecked) unchecked.push(t('The agent says: {text}', { text: esc(x) }));

  if (said.question) needs.push(`❓ ${esc(said.question)}`);
  for (const x of said.needs) if (!said.question || !(x.includes(said.question) || said.question.includes(x))) needs.push(esc(x));
  if (runs.failed.length || !ok) needs.push(t('Decide: let the agent fix it, or accept as is'));
  if (changes?.uncommitted.length) needs.push(t('Not committed: {files}', { files: esc(some(changes.uncommitted, 3)) }));
  if (changes?.commits.length && !changes.remote) needs.push(t('Push or merge is your decision, nothing left this machine'));

  const bad = !ok || runs.failed.length || critic?.status === 'mismatch';
  const proven = runs.passed.some((c) => c.kind === 'test' && !c.stale.length) && !stale.length && !runs.unknown.length && changes && !changes.lost.length;
  const status = bad ? 'failed' : proven ? 'verified' : runs.passed.length || counted.length ? 'partial' : 'unchecked';
  if (!needs.length && status !== 'verified') needs.push(t('Decide: is this enough, or should the checks be run'));
  return { status, facts, unchecked, needs, runs, said, changes };
}

const TITLE = { verified: () => t('🟢 <b>Checked: tests passed</b>'), partial: () => t('🟡 <b>Partly checked</b>'), unchecked: () => t('⚪ <b>Done, not checked</b>'), failed: () => t('🔴 <b>Something does not add up</b>') };

function details({ runs, changes }) {
  const out = [], cap = (list, show) => [...list.slice(0, PROOF_LIMITS.details).map(show), ...(list.length > PROOF_LIMITS.details ? [t('…and {n} more', { n: list.length - PROOF_LIMITS.details })] : [])];
  if (changes?.files.length) out.push(`<b>${t('Files')}</b>`, ...cap(changes.files, (f) => `${esc(clip(f.path, 90))} ${f.untracked ? t('(new)') : f.added === null ? t('(binary)') : `+${f.added} −${f.removed}`}${f.mixed ? t(' · had edits before the run') : ''}`));
  const all = [...runs.failed, ...runs.unknown, ...runs.passed, ...runs.settled].sort((a, b) => a.i - b.i);
  if (all.length) out.push(`<b>${t('Commands')}</b>`, ...cap(all, (c) => `${c.state === 'passed' ? '✅' : c.state === 'failed' ? '❌' : '❔'} ${esc(c.command)}${c.dir ? ` (${esc(clip(c.dir, 60))})` : ''} · ${c.exitCode === null ? t('exit code unknown') : t('exit code {code}', { code: c.exitCode })}${runs.settled.includes(c) ? t(' · passed later') : ''}`));
  if (changes?.commits.length) out.push(`<b>${t('Commits')}</b>`, ...cap(changes.commits, (c) => `${c.id.slice(0, 8)} ${esc(clip(c.subject, 90))}`));
  return out;
}

// One message. `folded` tells whether the full reply is inside it; when it is not, the caller sends the reply as before.
export function renderCard(verdict, { label = '', reply = '', footer = '', shownAbove = false } = {}) {
  const { status, facts, unchecked, needs, said } = verdict;
  const block = (title, list, mark = '') => (list.length ? ['', `<b>${title}</b>`, ...list.slice(0, PROOF_LIMITS.facts).map((x) => `${mark}${x}`), ...(list.length > PROOF_LIMITS.facts ? [t('…and {n} more', { n: list.length - PROOF_LIMITS.facts })] : [])] : []);
  const head = [`${TITLE[status]()}${label ? ` · ${esc(clip(label, 40))}` : ''}`,
    // The short reply is already the message right above: it is not repeated here.
    ...(said.summary.length && !shownAbove ? ['', ...said.summary.map(esc), `<i>${t('in the agent\'s words')}</i>`] : []),
    ...block(t('Watch out'), (said.alerts || []).map(esc), '⚠️ '),
    ...block(t('Facts'), facts), ...block(t('Not checked'), unchecked, '• '),
    ...block(t('From you'), needs.length ? needs : [t('Nothing')], '• ')].join('\n');
  const fold = (title, body) => `\n<blockquote expandable><b>${title}</b>\n${body}</blockquote>`;
  const tail = footer ? `\n${esc(footer)}` : '';
  let text = head, folded = false;
  const lines = details(verdict);
  while (lines.length > 1 && visible(text) + visible(lines.join('\n')) + visible(tail) > PROOF_LIMITS.text - 100) lines.pop();
  if (lines.length > 1) text += `\n${fold(t('Details'), lines.join('\n'))}`;
  // A block meant for copying cannot be tapped inside the card: such a reply goes as its own messages.
  if (reply.trim() && !hasCopyBlock(reply)) {
    // Telegram does not nest quotes, and a code block may not live inside one.
    const body = formatMarkdownToHtml(reply.trim()).replace(/<\/?blockquote>/g, '').replace(/<pre><code>/g, '<code>').replace(/<\/code><\/pre>/g, '</code>');
    if (visible(text) + visible(body) + visible(tail) <= PROOF_LIMITS.text - 60) { text += fold(t('Full reply'), body); folded = true; }
  }
  text += tail;
  return { text, folded, plain: text.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&') };
}

// ---------------------------------------------------------------- cards in the chat: storage and buttons
export function createProofCards({ state, save = () => {}, now = Date.now }) {
  function store() {
    if (!state.proofs || typeof state.proofs !== 'object' || Array.isArray(state.proofs)) state.proofs = {};
    const s = state.proofs;
    s.items = (Array.isArray(s.items) ? s.items : []).filter((x) => x && Number.isSafeInteger(x.id));
    if (!Number.isSafeInteger(s.seq) || s.seq < 0) s.seq = s.items.reduce((max, x) => Math.max(max, x.id), 0);
    return s;
  }
  const get = (id) => store().items.find((x) => x.id === id) || null;

  function markup(item) {
    const button = (text, action) => ({ text, callback_data: `pf:${action}:${item.id}` });
    const look = [...(item.head ? [button(t('📝 What changed'), 'd')] : []), ...(item.url ? [{ text: t('↗️ Commit'), url: item.url }] : [])];
    const next = item.used || !item.convId ? [] : item.status === 'failed' ? [button(t('🔧 Fix it'), 'f')] : item.status === 'verified' ? [] : [button(t('🧪 Run the checks'), 'c')];
    const accept = item.used ? [] : [button(item.status === 'failed' ? t('Accept as is') : t('👌 Accept'), 'a')];
    return { inline_keyboard: [[...next, ...accept], look].filter((row) => row.length) };
  }

  // before: the promise or value of snapshot(). session: { chatId, threadId, convId, projectKey, agentId, jobKey, workdir }.
  // Returns null when there is nothing to prove, else { id, text, plain, folded, status, reply_markup }.
  async function finish({ before, run, ok = true, reply = '', delivered = false, shownAbove = false, receipts = [], shared = false, session, label = '', footer = '' }) {
    try {
      const start = await before, changes = await changesSince(start);
      const critic = /^ORBIT_EVIDENCE[ \t]/m.test(reply) ? await critique({ answer: reply, cwd: session.workdir, receipts }).catch(() => null) : null;
      const clean = stripEvidence(reply);
      const verdict = assess({ ok, run, changes, critic, receipts, reply: clean, shared });
      if (!verdict) return null;
      const s = store(), paths = changes?.files.map((f) => f.path) || [];
      const item = { id: ++s.seq, at: now(), status: verdict.status, ...session, title: clip(verdict.said.summary[0], 120), messageId: null, used: null,
        failed: verdict.runs.failed.slice(0, 5).map((c) => clip(c.command, 200)),
        ...(paths.length ? { top: changes.top, base: changes.base, head: changes.head, live: changes.uncommitted.length > 0, files: paths.slice(0, PROOF_LIMITS.files), more: Math.max(0, paths.length - PROOF_LIMITS.files) } : {}),
        ...(changes?.url && paths.length ? { url: changes.url } : {}) };
      s.items = [...s.items.filter((x) => item.at - x.at < PROOF_LIMITS.keepMs), item].slice(-PROOF_LIMITS.keep);
      save();
      return { id: item.id, status: item.status, ...renderCard(verdict, { label, reply: delivered ? '' : clean, footer, shownAbove }), reply_markup: markup(item) };
    } catch (error) {
      console.error('Proof card:', error.message); // the ordinary reply is sent instead
      return null;
    }
  }
  const sent = (id, messageId) => { const item = get(id); if (item && Number.isSafeInteger(messageId)) { item.messageId = messageId; save(); } };

  // A tap. The caller has already checked that it is the owner. { toast } alone: nothing to do.
  // kind 'diff': show diff(item). 'prompt': queue `prompt` into the item's session. 'accepted': bookkeeping only.
  function tap(callbackData, chatId) {
    const m = /^pf:([dfca]):(\d{1,15})$/.exec(String(callbackData));
    const item = m && get(Number(m[2]));
    if (!item || item.chatId !== chatId) return { toast: t('This card is outdated') };
    if (m[1] === 'd') return { kind: 'diff', item };
    if (item.used) return { toast: t('Already handled') };
    if (m[1] !== 'a' && !item.convId) return { toast: t('This card is outdated') };
    item.used = m[1];
    save();
    if (m[1] === 'a') return { kind: 'accepted', item, toast: t('Accepted. Nothing was pushed, merged or deployed by this.'), reply_markup: markup(item) };
    const how = t('Run every check as its own command, without a pipe or anything after it, so that its exit code is visible. Do not push, merge or deploy.');
    const prompt = m[1] === 'f'
      ? `${item.failed.length ? t('The result card shows failed checks: {list}. Find the cause, fix it and run them again.', { list: item.failed.map((c) => `\`${c.replace(/`/g, '')}\``).join(', ') }) : t('The result card shows that your report does not match the facts, or that the run failed. Check the real state of the files and git, fix it and report again.')} ${how}`
      : `${t('Run the checks this project has (tests, build, linters) for the work you have just finished, and fix what they find in it. If the project has none, say so.')} ${how}`;
    return { kind: 'prompt', item, prompt, title: m[1] === 'f' ? t('🔧 Fix it') : t('🧪 Run the checks'), toast: t('Sent to the agent'), reply_markup: markup(item) };
  }
  // The caller could not queue the prompt: the button works again.
  const release = (id) => { const item = get(id); if (item) { item.used = null; save(); } return item && markup(item); };

  // The patch of exactly the files on the card. { html } or { html, file } when it does not fit into a message; { toast } on failure.
  async function diff(item) {
    if (!item.head) return { toast: t('No files changed') };
    try {
      const filters = await noFilters(item.top);
      const safe = item.files.filter((p) => !secretLookingFile(p)), hidden = item.files.length - safe.length;
      const range = item.live ? [item.base] : [item.base, item.head];
      let patch = safe.length ? await git(item.top, [...filters, 'diff', ...DIFF, ...range, '--', ...safe], { maxBuffer: 64 * 1024 * 1024 }) : '';
      if (item.live && safe.length) {
        const fresh = zlist(await git(item.top, ['ls-files', '-z', '--others', '--exclude-standard', '--', ...safe]));
        for (const p of fresh.slice(0, 20)) if (patch.length < PROOF_LIMITS.patch && (await lstat(path.join(item.top, p))).isFile()) patch += await git(item.top, [...filters, 'diff', '--no-index', ...DIFF.slice(0, 3), '--', '/dev/null', p], { codes: [1] });
      }
      const notes = [item.live ? t('Uncommitted files are shown as they are now.') : '', hidden ? t('Files that may hold secrets are left out: {n}', { n: hidden }) : '', item.more ? t('…and {n} more', { n: item.more }) : '',
        patch.length > PROOF_LIMITS.patch ? t('The patch is cut: it is too large.') : ''].filter(Boolean);
      patch = patch.slice(0, PROOF_LIMITS.patch);
      const head = [`📝 <b>${t('What changed')}</b> · <code>${item.base.slice(0, 8)}</code> → ${item.live ? t('now') : `<code>${item.head.slice(0, 8)}</code>`}`, ...notes.map((n) => `<i>${esc(n)}</i>`)].join('\n');
      if (!patch.trim()) return { html: `${head}\n\n${t('Nothing to show.')}` };
      if (patch.length <= PROOF_LIMITS.inlinePatch) return { html: `${head}\n<pre><code class="language-diff">${esc(patch)}</code></pre>` };
      return { html: head, file: { name: `changes-${item.head.slice(0, 8)}.diff`, text: patch } };
    } catch { return { toast: t('The folder or its history is no longer available') }; }
  }
  return { finish, sent, get, tap, release, diff, markup };
}
