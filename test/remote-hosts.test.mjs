import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { parseHosts } from '../src/remote/hosts.mjs';
import { choose, needs, refusal } from '../src/remote/scheduler.mjs';
import { createRemoteHosts } from '../src/remote/remote-hosts.mjs';
import { snapshot } from '../src/remote/git-sync.mjs';
import { fakeHost } from './fixtures/remote-host.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 15_000) { for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (fn()) return true; return false; }
const g = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

test('registry: defaults, limits and refusal of unsafe values', () => {
  assert.deepEqual(parseHosts({}).hosts, []);
  const ok = parseHosts({ ORBIT_HOSTS: 'alpha, big-one', ORBIT_REMOTE_PROJECTS: 'demo', ORBIT_HOST_BIG_ONE_SSH: 'worker@box', ORBIT_HOST_BIG_ONE_MAX_SESSIONS: '5' });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.hosts[0].ssh, 'alpha');
  assert.equal(ok.hosts[1].ssh, 'worker@box');
  assert.equal(ok.hosts[1].maxSessions, 5);
  assert.ok(ok.projects.has('demo'));
  for (const bad of [{ SSH: '-oProxyCommand=x' }, { ROOT: '../etc' }, { ROOT: 'a/../b' }, { CPUS: '0' }, { DISK_MAX: 'x' }, { MAX_SESSIONS: '1.5' }]) {
    const env = { ORBIT_HOSTS: 'alpha' };
    for (const [k, v] of Object.entries(bad)) env[`ORBIT_HOST_ALPHA_${k}`] = v;
    const parsed = parseHosts(env);
    assert.equal(parsed.hosts.length, 0, JSON.stringify(bad));
    assert.equal(parsed.errors.length, 1);
  }
});

test('registry: a run-as uid needs a folder the session can still see', () => {
  const env = extra => ({ ORBIT_HOSTS: 'a', ORBIT_HOST_A_RUN_AS: '61234', ...extra });
  const ok = parseHosts(env({ ORBIT_HOST_A_ROOT: '/var/lib/orbit-runner', ORBIT_HOST_A_HEAVY_CPUS: '4' }));
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.hosts[0].heavyCpus, 4);
  assert.ok(ok.hosts[0].hide.includes('/data'));
  for (const extra of [{}, { ORBIT_HOST_A_ROOT: '/data/runner' }, { ORBIT_HOST_A_ROOT: '/var/lib/r', ORBIT_HOST_A_RUN_AS: '5' }]) assert.equal(parseHosts(env(extra)).hosts.length, 0);
});

test('only allowed accounts go to a host', async () => {
  const { createClaudePool } = await import('../src/agents/claude-pool.mjs');
  const state = {};
  const pool = createClaudePool({ subs: [{ id: 'default' }, { id: 'other', token: 't' }], priority: ['other', 'default'], getState: () => state });
  const [host] = parseHosts({ ORBIT_HOSTS: 'a' }).hosts;
  assert.deepEqual(host.accounts, ['default']);
  assert.equal(pool.acquire({}).sub.id, 'other');
  assert.equal(pool.accountFor({ only: host.accounts }), 'default');
  assert.equal(pool.acquire({ only: host.accounts }).sub.id, 'default');
  pool.acquire({}).bind('session-of-other');
  assert.equal(pool.accountFor({ convId: 'session-of-other', only: host.accounts }), null);
  pool.markExhausted('default');
  assert.equal(pool.accountFor({ only: host.accounts }), null);
});

test('scheduler: limits, headroom for heavy tasks, least loaded host, the master as fallback', () => {
  const [a, b] = parseHosts({ ORBIT_HOSTS: 'a,b' }).hosts;
  const free = { uid: 1000, cores: 16, load: 2, memMb: 32000, diskPct: 40, missing: '' };
  const busyMaster = { probe: { cores: 16, load: 75, diskPct: 90 } }, idleMaster = { probe: { cores: 16, load: 1, diskPct: 40 } };
  assert.equal(refusal(a, null), 'unreachable');
  assert.equal(refusal(a, { ...free, uid: 0 }), 'root login');
  assert.equal(refusal(a, { ...free, uid: NaN }), 'unreadable probe');
  assert.equal(refusal(a, { ...free, missing: 'claude' }), 'missing: claude');
  assert.equal(refusal(a, free, { sessions: 2 }), 'session limit');
  assert.equal(refusal(a, { ...free, diskPct: 85 }), 'disk');
  assert.equal(refusal(a, { ...free, load: 12 }), 'load');
  assert.equal(refusal(a, { ...free, load: 10 }, { recent: 2 }), 'load', 'fresh sessions count before the load average shows them');
  for (const tight of [{ diskPct: 82 }, { memMb: 6000 }, { load: 9 }]) {
    assert.equal(refusal(a, { ...free, ...tight }), null);
    assert.ok(refusal(a, { ...free, ...tight }, { heavy: true }), JSON.stringify(tight));
  }
  assert.equal(choose({ local: busyMaster, candidates: [{ host: a, probe: { ...free, load: 8 } }, { host: b, probe: free }] }).host, b);
  assert.equal(choose({ local: busyMaster, candidates: [{ host: a, probe: { ...free, diskPct: 84 } }, { host: b, probe: free }] }).host, b);
  assert.equal(choose({ local: idleMaster, candidates: [{ host: a, probe: free }] }).host, null);
  assert.equal(choose({ local: busyMaster, candidates: [{ host: a, probe: null }] }).host, null);
});

function world(t, { hostEnv = {}, load = 90 } = {}) {
  const { dir, root } = fakeHost(t);
  const base = path.join(dir, 'repo'), cwd = path.join(dir, 'trees', 'topic');
  fs.mkdirSync(base);
  g(base, 'init', '-q', '-b', 'main');
  g(base, 'config', 'user.name', 'Dev'); g(base, 'config', 'user.email', 'dev@example.com');
  fs.writeFileSync(path.join(base, 'a.txt'), 'one\n'); fs.writeFileSync(path.join(base, 'gone.txt'), 'x\n'); fs.writeFileSync(path.join(base, '.gitignore'), 'cache/\n');
  g(base, 'add', '-A'); g(base, 'commit', '-qm', 'init');
  g(base, 'worktree', 'add', '-q', '-b', 'topic', cwd);
  fs.writeFileSync(path.join(dir, 'bridge.mjs'), "let b='';process.stdin.on('data',d=>b+=d).on('end',()=>console.log(b.toUpperCase()+process.env.AGY_FILE_TOKEN));");
  const state = {}, logs = [];
  const env = { ORBIT_HOSTS: 'alpha', ORBIT_REMOTE_PROJECTS: 'demo', ORBIT_HOST_ALPHA_MIN_FREE_MB: '256', ORBIT_HOST_ALPHA_DISK_MAX: '98', ORBIT_HOST_ALPHA_MAX_LOAD: '8', ORBIT_HOST_ALPHA_CPUS: '1', ...hostEnv };
  const make = () => createRemoteHosts({ config: parseHosts(env), getState: () => state, dataDir: dir, bridge: path.join(dir, 'bridge.mjs'), sshBin: path.join(dir, 'ssh'),
    log: line => logs.push(line), local: () => ({ cores: 1, load, diskPct: 90 }) });
  const service = make();
  const place = (extra = {}, svc = service) => svc.place({ cwd, repo: base, project: 'demo', eligible: true, ...extra });
  const claudeDir = path.join(dir, 'claude');
  async function start(placement, args = []) {
    const child = await placement.launch({ args, env: { PATH: process.env.PATH, CLAUDE_CODE_OAUTH_TOKEN: 'fake-token', AGY_FILE_TOKEN: 'route', MASTER_SECRET: 'no' }, detached: true });
    assert.ok(child, logs.join('\n'));
    const run = { child, events: [], err: '' };
    let buf = '';
    child.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { run.events.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
    child.stderr.on('data', d => { run.err += d; });
    run.say = text => child.stdin.write(`${JSON.stringify({ type: 'user', message: { content: text } })}\n`);
    run.done = new Promise(resolve => child.once('close', resolve));
    return run;
  }
  return { dir, base, cwd, root, env, state, logs, service, make, place, start, claudeDir };
}
const SID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

test('a run on another host: stream, bridge, commits, files and transcript come back', { timeout: 120_000 }, async t => {
  const w = world(t);
  fs.writeFileSync(path.join(w.cwd, 'a.txt'), 'one\nlocal edit\n');
  fs.writeFileSync(path.join(w.cwd, 'new local.txt'), 'n');
  fs.writeFileSync(path.join(w.cwd, '.env'), 'KEY=1');
  const { placement } = await w.place();
  assert.ok(placement, w.logs.join('\n'));
  assert.equal(placement.host, 'alpha');
  const run = await w.start(placement, ['--mcp', JSON.stringify(placement.mcpServer), "it's \"quoted\"\n$HOME", '']);
  run.say('bridge');
  run.say("sh echo two > b.txt && git add b.txt && git commit -qm 'remote \"work\"' && rm gone.txt && echo more >> a.txt && mkdir -p cache && echo big > cache/x && git branch extra");
  assert.ok(await until(() => run.events.filter(e => e.type === 'result').length === 2), run.err);
  assert.equal(run.child.exitCode, null, 'the session stays open for more messages');
  const [, answer] = [null, await placement.fetchFiles([{ path: `${placement.cwd}/b.txt` }, { path: `${placement.cwd}/../../claude/x` }], path.join(w.dir, 'staged'))];
  assert.equal(fs.readFileSync(answer[0].path, 'utf8'), 'two\n');
  assert.ok(!answer[1].path.startsWith(path.join(w.dir, 'staged')));
  run.child.stdin.end();
  assert.equal(await run.done, 0, run.err);
  const init = run.events[0];
  assert.equal(init.cwd, placement.cwd);
  assert.equal(init.branch, 'topic');
  assert.deepEqual(init.args.slice(2), ["it's \"quoted\"\n$HOME", '']);
  assert.equal(init.token, 'fake-token');
  assert.equal(init.leak, null, 'only listed variables reach the host');
  assert.equal(init.cpus, 1);
  assert.match(init.status, /M a\.txt/); assert.match(init.status, /new local/); assert.doesNotMatch(init.status, /\.env/);
  assert.equal(run.events.find(e => e.type === 'bridge').out, 'HELLOroute\n');
  assert.equal(await placement.finish({ convId: SID, claudeDir: w.claudeDir }), null, w.logs.join('\n'));

  assert.equal(g(w.cwd, 'log', '-1', '--format=%s|%an'), 'remote "work"|Dev');
  assert.equal(g(w.cwd, 'branch', '--show-current'), 'topic');
  assert.equal(g(w.cwd, 'rev-parse', 'extra'), g(w.cwd, 'rev-parse', 'topic'));
  assert.equal(fs.readFileSync(path.join(w.cwd, 'a.txt'), 'utf8'), 'one\nlocal edit\nmore\n');
  assert.equal(fs.existsSync(path.join(w.cwd, 'gone.txt')), false);
  assert.equal(fs.existsSync(path.join(w.cwd, 'cache')), false);
  assert.equal(fs.readFileSync(path.join(w.cwd, '.env'), 'utf8'), 'KEY=1', 'files that never travelled are untouched');
  assert.equal(g(w.cwd, 'diff', '--cached', '--name-only'), '');
  const transcript = path.join(w.claudeDir, 'projects', w.cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${SID}.jsonl`);
  assert.equal(JSON.parse(fs.readFileSync(transcript, 'utf8')).cwd, w.cwd);
  assert.doesNotMatch(fs.readFileSync(path.join(w.dir, 'ssh.log'), 'utf8'), /fake-token/);
  assert.equal(spawnSync('grep', ['-r', 'fake-token', w.root]).status, 1, 'the token is not stored on the host');
  assert.deepEqual(fs.readdirSync(path.join(w.root, 'run')), []);
  assert.deepEqual(w.service.pendingDirs(), []);

  // Resume: the same host and the same checkout, ignored files are still there; local changes made in between arrive.
  fs.writeFileSync(path.join(w.cwd, 'a.txt'), 'edited here\n');
  const again = await w.place({ convId: SID });
  assert.equal(again.placement?.cwd, placement.cwd, w.logs.join('\n'));
  assert.equal(fs.readFileSync(path.join(placement.cwd, 'a.txt'), 'utf8'), 'edited here\n');
  assert.ok(fs.existsSync(path.join(placement.cwd, 'cache', 'x')));
  const second = await w.start(again.placement, ['--fail']);
  second.child.stdin.end();
  assert.equal(await second.done, 7, 'the exit code of the CLI is kept');
  const before = g(w.cwd, 'status', '--porcelain');
  assert.equal(await again.placement.finish({ convId: SID, claudeDir: w.claudeDir }), null);
  assert.equal(g(w.cwd, 'status', '--porcelain'), before);

  // The host is lost: the session goes on here and is no longer tied to it.
  fs.writeFileSync(path.join(w.dir, 'down'), '');
  const lost = await w.place({ convId: SID }, w.make());
  assert.equal(lost.placement, null);
  assert.deepEqual(w.state.remote.pins, {});
});

test('stop: ending ssh ends everything on the host, the work so far is collected', { timeout: 60_000 }, async t => {
  const w = world(t);
  const { placement } = await w.place();
  const run = await w.start(placement);
  run.say('sh echo partial > p.txt'); run.say('hang');
  assert.ok(await until(() => run.events.some(e => e.type === 'hanging')));
  const alive = () => spawnSync('grep', ['-lzx', `ORBIT_REMOTE_JOB=${placement.job}`, ...fs.readdirSync('/proc').filter(p => /^\d+$/.test(p)).map(p => `/proc/${p}/environ`)], { encoding: 'utf8' }).stdout.trim();
  assert.ok(alive());
  process.kill(-run.child.pid, 'SIGTERM'); // exactly what the bot does
  await run.done;
  assert.equal(await placement.finish({ convId: SID, claudeDir: w.claudeDir }), null, w.logs.join('\n'));
  assert.equal(alive(), '', 'also a process that ignores SIGTERM or left the group');
  assert.equal(fs.readFileSync(path.join(w.cwd, 'p.txt'), 'utf8'), 'partial\n');
});

test('nothing is overwritten when the folder changed meanwhile', { timeout: 60_000 }, async t => {
  const w = world(t);
  const { placement } = await w.place();
  const run = await w.start(placement);
  run.say('sh echo remote > a.txt'); run.child.stdin.end();
  await run.done;
  fs.writeFileSync(path.join(w.cwd, 'a.txt'), 'mine\n');
  const notice = await placement.finish({});
  assert.equal(notice.kind, 'conflict');
  assert.equal(fs.readFileSync(path.join(w.cwd, 'a.txt'), 'utf8'), 'mine\n');
  assert.equal(g(w.cwd, 'show', `${notice.branch}:a.txt`), 'remote');
});

test('work left on a host by a lost connection or a restart is collected before the next run', { timeout: 60_000 }, async t => {
  const w = world(t);
  const { placement } = await w.place();
  const run = await w.start(placement);
  run.say('sh echo kept > k.txt'); run.child.stdin.end();
  await run.done;
  fs.writeFileSync(path.join(w.dir, 'down'), '');
  assert.equal((await placement.finish({ convId: SID, claudeDir: w.claudeDir })).kind, 'uncollected');
  assert.deepEqual(w.service.pendingDirs(), [w.cwd]);
  assert.equal((await w.place({ eligible: false })).notices[0].kind, 'uncollected');
  fs.rmSync(path.join(w.dir, 'down'));
  const restarted = w.make(); // a new bot process with the saved state
  assert.deepEqual(await w.place({ eligible: false }, restarted), { placement: null, notices: [] });
  assert.equal(fs.readFileSync(path.join(w.cwd, 'k.txt'), 'utf8'), 'kept\n');
  assert.deepEqual(restarted.pendingDirs(), []);
});

test('the agent may switch branches; an unfinished merge, a foreign project or a busy folder stays local', { timeout: 60_000 }, async t => {
  const w = world(t);
  const { placement } = await w.place();
  const run = await w.start(placement);
  run.say('sh git switch -qc feature/x && git commit -q --allow-empty -m on-x'); run.child.stdin.end();
  await run.done;
  assert.equal(await placement.finish({}), null, w.logs.join('\n'));
  assert.equal(g(w.cwd, 'branch', '--show-current'), 'feature/x');
  assert.equal(g(w.cwd, 'log', '-1', '--format=%s'), 'on-x');
  assert.equal((await w.place({ project: 'other' })).placement, null);
  assert.equal((await w.place({ busyHere: true })).placement, null);
  assert.equal((await w.place({ convId: 'started-on-the-master' })).placement, null);
  fs.writeFileSync(path.join(g(w.cwd, 'rev-parse', '--absolute-git-dir'), 'MERGE_HEAD'), g(w.cwd, 'rev-parse', 'HEAD'));
  assert.equal((await w.place()).placement, null);
  assert.match(w.logs.join('\n'), /unfinished merge/);
});

test('a task that names a tool the host lacks stays on the master', { timeout: 60_000 }, async t => {
  const w = world(t, { hostEnv: { ORBIT_HOST_ALPHA_LACKS: 'Blender, playwright' } });
  assert.equal((await w.place({ text: 'bake the model in blender' })).placement, null);
  const placed = await w.place({ text: 'fix the typo' });
  assert.ok(placed.placement);
  placed.placement.release();
});

test('a task on the reserve account goes only to a host that may receive it', { timeout: 60_000 }, async t => {
  const own = world(t);
  assert.equal((await own.place({ reserve: 'spare' })).placement, null);
  const both = world(t, { hostEnv: { ORBIT_HOST_ALPHA_ACCOUNTS: 'default,spare' } });
  const placed = await both.place({ reserve: 'spare' });
  assert.ok(placed.placement);
  placed.placement.release();
});

test('heavy slots: each host has its own limit, and a tool it lacks is found by the probe', () => {
  const [a, b] = parseHosts({ ORBIT_HOSTS: 'a,b', ORBIT_HOST_A_MAX_HEAVY: '2', ORBIT_HOST_B_MAX_HEAVY: '2' }).hosts;
  const probe = { uid: 1000, cores: 16, load: 1, memMb: 64_000, diskPct: 20, tools: 'blender browser' };
  assert.equal(refusal(a, probe, { heavy: true, heavySessions: 1 }), null);
  assert.equal(refusal(a, probe, { heavy: true, heavySessions: 2 }), 'heavy limit');
  assert.equal(refusal(a, { ...probe, tools: 'browser' }, { heavy: true, need: needs('', true) }), 'no blender');
  assert.equal(refusal(a, { ...probe, tools: '' }, { need: needs('open it in chromium') }), 'no browser');
  assert.equal(refusal(a, { ...probe, tools: '' }, { need: needs('fix the typo') }), null);
  assert.equal(refusal(parseHosts({ ORBIT_HOSTS: 'c' }).hosts[0], probe, { heavy: true }), 'heavy limit', 'a host takes heavy tasks only when told to');
  // In order: the first host that can, even when this server is idle.
  const candidates = [{ host: a, probe: { ...probe, tools: '' }, sessions: 0 }, { host: b, probe, sessions: 0 }];
  const local = { probe: { cores: 64, load: 0, diskPct: 0 } };
  assert.equal(choose({ candidates, local, heavy: true, need: ['blender'] }).host, null);
  assert.equal(choose({ candidates, local, heavy: true, need: ['blender'], inOrder: true }).host.id, 'b');
});

test('a full master: a free host takes the task, a lost one leaves it waiting, the count is rebuilt after a restart', { timeout: 60_000 }, async t => {
  const w = world(t, { hostEnv: { ORBIT_HOST_ALPHA_MAX_HEAVY: '1' }, load: 0 });
  fs.writeFileSync(path.join(w.root, 'bin', 'blender'), '#!/bin/sh\n', { mode: 0o755 });
  const home = path.join(path.dirname(w.root), '.cache', 'ms-playwright', 'chromium_headless_shell-1', 'linux');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'chrome-headless-shell'), '#!/bin/sh\n', { mode: 0o755 });
  const heavy = { heavy: true, counted: true, localFull: true };
  await w.service.probe(parseHosts(w.env).hosts[0]);
  assert.equal(w.service.heavyRoom({ project: 'demo' }), 1);
  const first = await w.place(heavy);
  assert.ok(first.placement, w.logs.join('\n'));
  assert.deepEqual([w.service.heavyBusy(), w.service.heavyRoom({ project: 'demo' })], [1, 0]);
  first.placement.release();
  // A restarted bot knows of no run; the one that goes on is counted again when it is placed.
  const restarted = w.make();
  assert.equal(restarted.heavyBusy(), 0);
  const again = await w.place(heavy, restarted);
  assert.equal(restarted.heavyBusy(), 1);
  again.placement.release();
  fs.writeFileSync(path.join(w.dir, 'down'), '');
  const gone = w.make();
  assert.equal((await w.place(heavy, gone)).placement, null);
  assert.equal(gone.heavyBusy(), 0);
});

test('a host that is down, full or cannot forward the bridge leaves the task on the master', { timeout: 60_000 }, async t => {
  const w = world(t, { hostEnv: { ORBIT_HOST_ALPHA_MAX_SESSIONS: '1' } });
  fs.writeFileSync(path.join(w.dir, 'noforward'), '');
  const first = (await w.place()).placement;
  assert.ok(first);
  assert.equal((await w.place({ cwd: w.cwd })).placement, null, 'the only slot is taken');
  assert.equal(await first.launch({ args: [], env: {} }), null);
  assert.deepEqual(w.service.pendingDirs(), [], 'nothing was started there');
  assert.ok((await w.place()).placement, 'the slot is free again');
  fs.writeFileSync(path.join(w.dir, 'down'), '');
  assert.equal((await w.place({}, w.make())).placement, null);
});

test('snapshots are reproducible and leave the index alone', async t => {
  const w = world(t);
  fs.writeFileSync(path.join(w.cwd, 'staged.txt'), 's'); g(w.cwd, 'add', 'staged.txt'); fs.writeFileSync(path.join(w.cwd, 'loose.txt'), 'l');
  const before = g(w.cwd, 'status', '--porcelain');
  assert.equal(await snapshot(w.cwd), await snapshot(w.cwd));
  assert.equal(g(w.cwd, 'status', '--porcelain'), before);
});

test('a link that goes silent without closing ends the session too', { timeout: 30_000 }, async t => {
  const w = world(t);
  const { placement } = await w.place();
  const run = path.join(w.root, 'run', placement.job);
  const child = spawn('bash', ['runner/session-host.sh', 'run', 'orbit-runner', path.basename(placement.cwd), placement.job, '1', '1'],
    { env: { HOME: path.dirname(w.root), PATH: process.env.PATH, ORBIT_SILENCE_SEC: '2' }, stdio: ['pipe', 'pipe', 'ignore'] });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stdin.write('\n\nP\n'); // no variables, no arguments; stdin stays open and silent
  const code = await new Promise(resolve => child.once('close', resolve));
  assert.match(out, /^ORBIT-READY\n.*"session_id"/s);
  assert.notEqual(code, 0);
  assert.equal(fs.existsSync(run), false);
});

test('bases the task names reach the host, later messages too; they leave with the checkout', { timeout: 120_000 }, async t => {
  const w = world(t);
  const branch = name => { // a local branch nobody pushed anywhere
    const sha = g(w.base, 'commit-tree', 'main^{tree}', '-p', 'main', '-m', name);
    g(w.base, 'branch', name, sha);
    return sha;
  };
  const lab = branch('swarm/lab'), two = branch('swarm/two'), three = branch('swarm/three');
  const loose = g(w.base, 'commit-tree', 'main^{tree}', '-p', 'main', '-m', 'loose'); // behind the tip of a branch nobody names
  g(w.base, 'branch', 'side', g(w.base, 'commit-tree', 'main^{tree}', '-p', loose, '-m', 'side tip'));
  const dangling = g(w.base, 'commit-tree', 'main^{tree}', '-p', 'main', '-m', 'on no branch');
  const before = g(w.base, 'for-each-ref', 'refs/heads', 'refs/tags');
  const { placement } = await w.place({ text: `Branch: x from swarm/lab ${lab.slice(0, 8)}; also ${loose.slice(0, 10)} and ${dangling.slice(0, 10)}, and from swarm/absent` });
  assert.ok(placement, w.logs.join('\n'));
  assert.match(placement.note, /branch topic at [0-9a-f]{8}/);
  assert.match(placement.note, new RegExp(`orbit/base/swarm/lab \\(${lab.slice(0, 8)}\\)`));
  assert.match(placement.note, new RegExp(`orbit/base/commit-${loose.slice(0, 12)}`));
  assert.match(placement.note, /not found in the repository: swarm\/absent/);
  assert.match(placement.note, new RegExp(`Not sent to this host[^:]*: commit-${dangling.slice(0, 12)}`));
  const run = await w.start(placement);
  run.say(`sh git rev-parse orbit/base/swarm/lab ${loose} > got.txt && ! git rev-parse -q --verify orbit/base/swarm/two`);
  assert.ok(await until(() => run.events.some(e => e.type === 'result')), run.err);
  assert.match(await placement.update('now take swarm/two'), /orbit\/base\/swarm\/two/);
  assert.equal(await placement.update('thanks'), '');
  run.say('sh git rev-parse orbit/base/swarm/two >> got.txt && git switch -qc swarm/two orbit/base/swarm/two');
  run.say('sh git switch -q topic');
  run.child.stdin.end();
  assert.equal(await run.done, 0, run.err);
  assert.equal(await placement.finish({ convId: SID, claudeDir: w.claudeDir }), null, w.logs.join('\n'));
  assert.equal(fs.readFileSync(path.join(w.cwd, 'got.txt'), 'utf8'), `${lab}\n${loose}\n${two}\n`);
  assert.equal(g(w.base, 'for-each-ref', 'refs/heads', 'refs/tags'), before, 'branches of the user are untouched');

  // The next run names something else: what was sent before stays available, and follows the branch.
  const moved = g(w.base, 'commit-tree', 'main^{tree}', '-p', lab, '-m', 'moved');
  g(w.base, 'update-ref', 'refs/heads/swarm/lab', moved);
  const again = await w.place({ convId: SID, text: 'and swarm/three' });
  assert.ok(again.placement, w.logs.join('\n'));
  const bare = fs.readdirSync(path.join(w.root, 'repos')).map(n => path.join(w.root, 'repos', n))[0];
  const hostRefs = () => g(bare, 'for-each-ref', '--format=%(refname)', 'refs/orbit');
  assert.equal(g(again.placement.cwd, 'rev-parse', 'orbit/base/swarm/three'), three);
  assert.equal(g(again.placement.cwd, 'rev-parse', 'orbit/base/swarm/two'), two);
  again.placement.release();

  // The worktree is gone: the next session on the host takes its copy and its refs away, and nothing else.
  g(bare, 'update-ref', 'refs/orbit/base/by-hand', two);
  g(w.base, 'worktree', 'remove', '--force', w.cwd);
  const next = path.join(w.dir, 'trees', 'next');
  g(w.base, 'worktree', 'add', '-q', '-b', 'next', next);
  const other = await w.place({ cwd: next });
  assert.ok(other.placement, w.logs.join('\n'));
  assert.equal(fs.existsSync(again.placement.cwd), false);
  assert.match(hostRefs(), /refs\/orbit\/base\/by-hand/);
  assert.doesNotMatch(hostRefs(), new RegExp(path.basename(again.placement.cwd)));
  other.placement.release();
});

test('a named commit that cannot be delivered: the task stays here, a running session is told', { timeout: 60_000 }, async t => {
  const w = world(t);
  g(w.base, 'branch', 'swarm/lab', g(w.base, 'commit-tree', 'main^{tree}', '-p', 'main', '-m', 'lab'));
  const first = (await w.place()).placement;
  const run = await w.start(first);
  const bare = fs.readdirSync(path.join(w.root, 'repos')).map(n => path.join(w.root, 'repos', n))[0];
  fs.writeFileSync(path.join(bare, 'hooks', 'pre-receive'), '#!/bin/sh\ngrep -q refs/orbit/named/ && exit 1\nexit 0\n', { mode: 0o755 });
  assert.match(await first.update('from swarm/lab'), /could not be sent/);
  run.child.stdin.end();
  await run.done;
  await first.finish({});
  assert.equal((await w.place({ text: 'from swarm/lab' })).placement, null);
  assert.match(w.logs.join('\n'), /the session stays here/);
  assert.deepEqual(w.service.pendingDirs(), []);
});
