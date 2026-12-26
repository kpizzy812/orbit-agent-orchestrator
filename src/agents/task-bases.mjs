// Which git bases a task names: where a new working copy starts from, and what another host must receive for it.
import { data } from '../i18n.mjs';
import { git } from './safe-git.mjs';

const MAX_NAMED = 20;
const TOKEN = '[A-Za-z0-9](?:[A-Za-z0-9._/-]*[A-Za-z0-9_])?';
const SHA = /^[0-9a-f]{7,40}$/;
const escape = word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+');
const words = (key, english) => `(?:${data(key, english).map(escape).join('|')})`;
const EDGE = '(?<![\\p{L}\\p{N}_-])';
const lines = text => String(text || '').slice(0, 20_000);

const ask = (repo, args) => git(repo, args, { timeout: 60_000 }).then(out => out.trim(), () => '');
const commitOf = (repo, rev) => ask(repo, ['rev-parse', '--verify', '-q', `${rev}^{commit}`]);
const contains = (repo, older, newer) => git(repo, ['merge-base', '--is-ancestor', older, newer], { timeout: 60_000 }).then(() => true, () => false);

/** name -> full ref, for local branches, tags and remote branches ("origin/x"). */
async function refNames(repo) {
  const names = new Map();
  const list = await ask(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/tags', 'refs/remotes/origin']);
  for (const full of list.split('\n').filter(Boolean)) {
    const name = full.replace(/^refs\/(heads|tags|remotes)\//, '');
    if (name !== 'origin/HEAD' && !(full.startsWith('refs/tags/') && names.has(name))) names.set(name, full);
  }
  return names;
}
const refFor = (names, token) => names.get(token) || names.get(`origin/${token}`) || null;

// "Branch: x from y abc1234" first, then every "from y [abc1234]" that is not negated.
function clauses(text) {
  const from = words('bases.from', ['from', 'based on']);
  const not = new RegExp(`${EDGE}${words('bases.not', ['not'])}\\s+$`, 'iu');
  const tail = `\\s*[\`"'«]?(${TOKEN})[\`"'»]?(?:[\\s,(@]+[\`"']?([0-9a-f]{7,40})(?![A-Za-z0-9_]))?`;
  const branchLine = new RegExp(`${EDGE}${words('bases.branch', ['branch'])}\\s*:?\\s*[\`"']?${TOKEN}[\`"']?\\s+${from}(?![\\p{L}\\p{N}_])${tail}`, 'iu');
  const any = new RegExp(`${EDGE}${from}(?![\\p{L}\\p{N}_])${tail}`, 'giu');
  const value = lines(text), first = branchLine.exec(value);
  const rest = [...value.matchAll(any)].filter(m => !not.test(value.slice(Math.max(0, m.index - 20), m.index)));
  return [...(first ? [first] : []), ...rest].map(m => ({ name: m[1], sha: m[2] || null }));
}

/** The base the text asks for: { commit, label, missing }; commit is null when none of the named ones exists. */
export async function namedBase(repo, text) {
  const missing = new Set(), found = clauses(text);
  let base = null;
  const names = found.length ? await refNames(repo) : null;
  for (const { name, sha } of found) { // every clause is looked at: each absent base is reported
    const exact = sha ? await commitOf(repo, sha) : '';
    if (sha && !exact) missing.add(sha);
    const full = exact ? null : refFor(names, name);
    const commit = exact || (full ? await commitOf(repo, full) : SHA.test(name) ? await commitOf(repo, name) : '');
    // An ordinary word after "from" is not a missing base: only what looks like a branch or a commit is reported.
    if (!commit) { if (name.includes('/') || (SHA.test(name) && /\d/.test(name) && /[a-f]/.test(name))) missing.add(name); }
    else base ||= { commit: exact || await newest(repo, full, commit), label: exact ? `${name} ${sha}` : name };
  }
  return { commit: null, label: null, ...base, missing: [...missing] };
}

async function defaultRemote(repo) {
  return await ask(repo, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD']) ||
    ask(repo, ['for-each-ref', '--count=1', '--format=%(refname)', 'refs/remotes/origin/main', 'refs/remotes/origin/master']);
}

// The default branch may exist twice: the local one wins only while it holds everything of the remote one and more.
async function newest(repo, full, commit) {
  const remote = await defaultRemote(repo);
  if (!remote || !full || full !== `refs/heads/${remote.replace('refs/remotes/origin/', '')}`) return commit;
  const theirs = await commitOf(repo, remote);
  return theirs && !await contains(repo, theirs, commit) ? theirs : commit;
}

/**
 * Where a new working copy starts: the base named in the task; else, for work continued in a branch somebody opened
 * (`opened`, or the words "current branch"), HEAD; else the default branch of origin, or main/master without origin.
 */
export async function startPoint(repo, { text = '', opened = false } = {}) {
  const named = await namedBase(repo, text);
  if (named.commit) return named;
  const result = (commit, label) => ({ commit, label, missing: named.missing });
  const current = new RegExp(`${EDGE}${words('bases.current', ['current branch', 'open branch'])}(?![\\p{L}\\p{N}_])`, 'iu');
  if (opened || current.test(lines(text))) return result(await commitOf(repo, 'HEAD'), 'HEAD');
  const remote = await defaultRemote(repo);
  if (remote) {
    const name = remote.replace('refs/remotes/origin/', ''), local = await commitOf(repo, `refs/heads/${name}`);
    const theirs = await commitOf(repo, remote);
    if (local && theirs && await contains(repo, theirs, local)) return result(local, name);
    if (theirs) return result(theirs, `origin/${name}`);
  }
  for (const name of ['main', 'master']) {
    const commit = await commitOf(repo, `refs/heads/${name}`);
    if (commit) return result(commit, name);
  }
  return result(await commitOf(repo, 'HEAD'), 'HEAD');
}

/** Branches, tags and commits of this repository that the text mentions, and named bases it does not have. */
export async function mentioned(repo, text) {
  const tokens = [...new Set(lines(text).match(new RegExp(TOKEN, 'g')) || [])];
  const { missing } = await namedBase(repo, text);
  if (!tokens.length) return { refs: [], missing };
  const names = await refNames(repo), refs = new Map();
  let commits = 0;
  for (const token of tokens) {
    if (refs.size >= MAX_NAMED) break;
    const full = refFor(names, token);
    if (full) {
      const sha = await commitOf(repo, full);
      if (sha) refs.set(token, sha);
    } else if (SHA.test(token) && commits++ < 2 * MAX_NAMED) {
      const sha = await commitOf(repo, token);
      if (sha && ![...refs.values()].includes(sha)) refs.set(`commit-${sha.slice(0, 12)}`, sha);
    }
  }
  return { refs: [...refs].map(([name, sha]) => ({ name, sha })), missing };
}
