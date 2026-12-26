// Agent sessions on other machines over ssh (docs/specs/multi-host.md). The bot asks for a place before a run,
// starts the CLI there through an ssh process that behaves like the local one, and collects the result afterwards.
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { Writable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { appPath } from '../paths.mjs';
import { choose, localProbe, needs, refusal, RECENT_MS } from './scheduler.mjs';
import * as sync from './git-sync.mjs';
import { mentioned } from '../agents/task-bases.mjs';
import { t } from '../i18n.mjs';

const READY = 'ORBIT-READY';
const PING_MS = 10_000;              // the host gives up after 45 s without a line
const PROBE_TTL_MS = 20_000;
const MAX_FILE = 45 * 1024 * 1024;
const quote = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
const packed = list => Buffer.from(list.map(s => `${s}\0`).join('')).toString('base64');
// The stdio MCP client on the host: a pipe between the CLI and the bridge that runs on the master.
// In the sandbox of runner/host-sandbox.py no unix stream socket opens: two FIFOs lead to the broker of the run instead.
const RELAY = `import socket,sys,threading,os,tempfile
def put(fd,b):
    while b: b=b[os.write(fd,b):]
try:
    s=socket.socket(socket.AF_UNIX);s.connect(sys.argv[1])
    send,recv,end=s.sendall,lambda:s.recv(65536),lambda:s.shutdown(socket.SHUT_WR)
except PermissionError:
    d=os.path.dirname(sys.argv[1]);t=tempfile.mkdtemp(prefix='new-',dir=d);c=os.path.join(d,'conn-'+os.path.basename(t)[4:])
    os.mkfifo(t+'/up',0o600);os.mkfifo(t+'/down',0o600)
    r=os.open(t+'/down',os.O_RDONLY|os.O_NONBLOCK);os.rename(t,c)
    w=os.open(c+'/up',os.O_WRONLY);os.set_blocking(r,True)
    send,recv,end=lambda b:put(w,b),lambda:os.read(r,65536),lambda:os.close(w)
def up():
    while True:
        b=os.read(0,65536)
        if not b: break
        send(b)
    end()
threading.Thread(target=up,daemon=True).start()
while True:
    b=recv()
    if not b: break
    put(1,b)
os._exit(0)`;
// The only variables of the master a session may see. Everything else (keys, chat ids, paths) stays here.
const PASS_ENV = ['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS', 'TZ'];

export function sshArgs(host, extra = []) {
  return ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
    '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '-o', 'PermitLocalCommand=no', '-o', 'ControlMaster=no', '-o', 'ControlPath=none', ...extra, host.ssh];
}
export function remoteCommand(host, op, args = [], script = fs.readFileSync(appPath('runner', 'session-host.sh'), 'utf8')) {
  const drop = host.runAs ? ['env', `ORBIT_RUN_AS=${host.runAs}`, `ORBIT_HIDE=${host.hide.join(':')}`] : [];
  return [...drop, 'bash', '-c', script, 'orbit-host', op, host.root, ...args].map(quote).join(' ');
}

// stdin of the CLI, one JSON message per line, framed so that "end of input" differs from "the link is gone".
function framedStdin(raw) {
  let rest = '';
  const ping = setInterval(() => { if (raw.writable) raw.write('P\n'); }, PING_MS);
  ping.unref();
  raw.on('error', () => {});
  const framed = new Writable({
    decodeStrings: false,
    autoDestroy: false, // destroying the pipe after end() would tell the host to stop the agent
    write(chunk, _enc, done) {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop();
      raw.write(lines.map(line => `D${line}\n`).join(''), done);
    },
    final(done) { raw.write(`${rest ? `D${rest}\n` : ''}E\n`, done); }, // the pipe itself stays open: closing it means "stop"
    destroy(error, done) { clearInterval(ping); raw.destroy(); done(error); },
  });
  framed.stopPing = () => clearInterval(ping);
  return framed;
}

/**
 * config: { hosts, projects } from parseHosts(). getState/save: the bot state, state.remote = { pins, workspaces }.
 * bridge: path of agent-bridge.mjs. claudeDir: folder with the local CLI sessions.
 */
export function createRemoteHosts({ config, getState, save = () => {}, dataDir, bridge, log = console.error, now = Date.now,
  sshBin = 'ssh', local = localProbe, spawnImpl = spawn }) {
  const hosts = new Map(config.hosts.map(h => [h.id, h]));
  const leases = new Map();   // job -> { host, at, key }
  const probes = new Map();   // host id -> { at, value, fails, task }
  const chains = new Map();   // worktree key -> last sync step (sending and collecting never overlap)
  const gitEnv = { GIT_SSH_VARIANT: 'ssh', GIT_SSH_COMMAND: [sshBin, ...sshArgs({ ssh: '' }).slice(0, -1)].map(quote).join(' ') };

  const store = () => {
    const state = getState();
    if (!state.remote || typeof state.remote !== 'object') state.remote = {};
    state.remote.pins ||= {};             // session id -> host id
    state.remote.workspaces ||= {};       // key -> { host, cwd, repo, project, root, branch, sent, pending, job, bases }
    return state.remote;
  };
  const serial = (key, fn) => {
    const next = (chains.get(key) || Promise.resolve()).then(fn, fn);
    const tail = next.catch(() => {}).finally(() => { if (chains.get(key) === tail) chains.delete(key); });
    chains.set(key, tail);
    return next;
  };
  const urlOf = (host, dir) => `${host.ssh}:${dir}`;

  function call(host, op, args = [], { timeout = 60_000 } = {}) {
    return new Promise((resolve, reject) => {
      execFile(sshBin, [...sshArgs(host), remoteCommand(host, op, args)], { timeout, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
        if (error) return reject(Object.assign(new Error(String(stderr || error.message).trim().split('\n').at(-1).slice(0, 200)), { code: error.code }));
        resolve(Object.fromEntries(stdout.split('\n').filter(l => l.includes('=')).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])));
      }).stdin?.end();
    });
  }

  // One measurement serves parallel starts; an unreachable host is asked again after 1, 2, 4 ... 10 minutes.
  function probe(host, { fresh = false } = {}) {
    const hit = probes.get(host.id) || { at: 0, value: null, fails: 0 };
    probes.set(host.id, hit);
    if (hit.task) return hit.task;
    const ttl = hit.fails ? Math.min(10, 2 ** (hit.fails - 1)) * 60_000 : PROBE_TTL_MS;
    if (!fresh && hit.at && now() - hit.at < ttl) return Promise.resolve(hit.value);
    hit.task = call(host, 'probe', [], { timeout: 15_000 }).then(raw => {
      const value = { missing: raw.missing || '', root: raw.root, claude: raw.claude || '', tools: raw.tools || '' };
      for (const key of ['uid', 'cores', 'load', 'memMb', 'diskPct', 'diskFreeMb']) value[key] = raw[key] ? Number(raw[key]) : NaN;
      Object.assign(hit, { value, fails: 0 });
    }, error => { Object.assign(hit, { value: null, fails: hit.fails + 1 }); log(`Remote host ${host.id}: ${error.message}`); })
      .then(() => { hit.at = now(); hit.task = null; return hit.value; });
    return hit.task;
  }
  const loadOf = id => {
    const list = [...leases.values()].filter(l => l.host === id);
    return { sessions: list.length, recent: list.filter(l => now() - l.at < RECENT_MS).length, heavySessions: list.filter(l => l.counted).length };
  };

  async function apply(ws, key, answer) {
    if (!answer.snapshot) return null;
    const host = hosts.get(ws.host);
    const result = await sync.receive({ cwd: ws.cwd, key, url: urlOf(host, `${ws.root}/work/${key}`), env: gitEnv,
      pack: remoteCommand(host, 'git', ['git-upload-pack']), sent: ws.sent, sentBranch: ws.branch, snap: answer.snapshot, branch: answer.branch || '' });
    ws.sent = answer.snapshot;
    if (answer.branch) ws.branch = answer.branch;
    return result;
  }
  const collect = (key, job) => serial(key, async () => {
    const ws = store().workspaces[key];
    if (!ws || !hosts.has(ws.host)) throw new Error('the host is no longer in the registry');
    const result = await apply(ws, key, await call(hosts.get(ws.host), 'collect', [key, job], { timeout: 180_000 }));
    if (![...leases.values()].some(l => l.key === key && l.job !== job)) ws.pending = false;
    save();
    return result;
  });

  // The bases of a session: those sent before plus what the new text names. Commits gone from the repository are dropped.
  async function basesFor(cwd, known, text, branch) {
    const { refs, missing, held, blocked } = await mentioned(cwd, text);
    const fresh = refs.filter(r => r.name !== branch);
    const all = { ...known };
    for (const { name, sha } of fresh) { delete all[name]; all[name] = sha; }
    for (const [name, sha] of Object.entries(all)) if (!await sync.hasCommit(cwd, sha)) delete all[name];
    for (const old of Object.keys(all).slice(0, -50)) delete all[old];
    return { all, list: Object.entries(all).map(([name, sha]) => ({ name, sha })), fresh, missing, held, blocked };
  }
  const named = list => list.map(({ name, sha }) => `orbit/base/${name} (${sha.slice(0, 8)})`).join(', ');
  const absent = ({ missing, held }) => (missing.length ? ` ${t('Named in the task but not found in the repository: {names}. Do not substitute another base silently: say so.', { names: missing.join(', ') })}` : '') +
    (held.length ? ` ${t('Not sent to this host (not on any branch or tag, or the history adds files that look like secrets): {names}. Do not substitute another base silently: say so.', { names: held.map(h => h.name).join(', ') })}` : '');

  // The transcript comes home after every run: the history works, and the session can go on here if the host is lost.
  function fetchTranscript(host, convId, cwd, remoteCwd, claudeDir) {
    const dir = path.join(claudeDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const target = path.join(dir, `${convId}.jsonl`), temp = `${target}.${randomBytes(4).toString('hex')}.tmp`;
    return new Promise((resolve, reject) => {
      const child = spawnImpl(sshBin, [...sshArgs(host), remoteCommand(host, 'transcript', [convId])], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 120_000 });
      const out = fs.createWriteStream(temp, { mode: 0o600 });
      const gunzip = child.stdout.pipe(createGunzip());
      const lines = readline.createInterface({ input: gunzip, crlfDelay: Infinity });
      let failed = null, code;
      const exited = new Promise(done => { child.once('error', e => { failed = e; done(); }); child.once('close', c => { code = c; done(); }); });
      gunzip.on('error', e => { failed = e; lines.close(); });
      lines.on('error', e => { failed = e; }); // readline repeats the error of its input
      out.on('error', e => { failed = e; });
      lines.on('line', line => { if (!out.write(`${line.replaceAll(remoteCwd, cwd)}\n`)) { lines.pause(); out.once('drain', () => lines.resume()); } });
      lines.once('close', () => out.end(async () => {
        await exited;
        try {
          if (failed || code !== 0) throw failed || new Error(`transcript: exit ${code}`);
          fs.renameSync(temp, target); resolve();
        } catch (error) { fs.rmSync(temp, { force: true }); reject(error); }
      }));
    });
  }

  // A per-run socket on the master. Every connection from the host gets its own bridge process here.
  function serveBridge(file, env, cwd) {
    const children = new Set();
    const server = net.createServer({ allowHalfOpen: true }, conn => {
      conn.on('error', () => conn.destroy());
      if (children.size >= 8) return conn.destroy();
      const child = spawnImpl(process.execPath, [bridge], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
      children.add(child);
      child.stdin.on('error', () => {});
      conn.pipe(child.stdin); child.stdout.pipe(conn);
      child.once('error', () => { children.delete(child); conn.destroy(); });
      child.once('close', () => { children.delete(child); conn.end(); });
      conn.once('close', () => child.kill('SIGTERM'));
    });
    server.on('error', error => log(`Remote bridge: ${error.message}`));
    const listening = new Promise((resolve, reject) => { server.once('error', reject); server.listen(file, () => { fs.chmodSync(file, 0o600); resolve(); }); });
    return { listening, close() { server.close(); for (const child of children) child.kill('SIGTERM'); } };
  }

  /**
   * Called before every run in a worktree, also for tasks that must stay here: leftover work of an earlier remote run is
   * brought in first. Returns { placement|null, notice }; notice is { kind, host, branch? } for the owner.
   */
  // `accountFor(allowed)`: the subscription a run would get on a host that allows these accounts, or null.
  async function place({ cwd, project, repo, convId = null, eligible = false, heavy = false, busyHere = false, text = '', reserve = null, counted = false, inOrder = false, localFull = false, accountFor = () => 'default' }) {
    const s = store(), key = sync.nameFor(cwd), notices = [];
    const live = [...leases.values()].filter(l => l.key === key);
    let ws = s.workspaces[key];
    if (ws?.pending && !live.length) {
      try {
        const result = await collect(key, ws.job || 'recover');
        if (result?.conflict) notices.push({ kind: 'conflict', host: ws.host, branch: result.conflict });
      } catch (error) { log(`Remote host ${ws.host}: leftover work was not collected: ${error.message}`); notices.push({ kind: 'uncollected', host: ws.host }); eligible = false; }
    }
    const stay = why => {
      if (why && eligible) log(JSON.stringify({ event: 'remote_local', project, why }));
      if (convId && s.pins[convId]) { delete s.pins[convId]; save(); }
      return { placement: null, notices };
    };
    const need = needs(text, heavy);
    if (!eligible || !(config.projects.has('*') || config.projects.has(project)) || !hosts.size) return stay();
    if (busyHere && !live.length) return stay('another session works in this folder');
    // A session lives where its transcript is: one that started here stays here.
    const pinned = convId ? s.pins[convId] : null;
    if (convId && !hosts.has(pinned)) return stay();
    const forced = live[0]?.host || pinned;
    if (live.length && pinned && live[0].host !== pinned) return stay('the folder is in use on another host');
    const words = String(text).toLowerCase();
    const equipped = (forced ? [hosts.get(forced)] : config.hosts).filter(host => !host.lacks?.some(word => words.includes(word)));
    if (!equipped.length) return stay('the task needs a tool no host has');
    // A task on the reserve account goes only where the owner allowed that account to be sent.
    const pool = equipped.filter(host => reserve ? host.accounts.includes(reserve) : accountFor(host.accounts));
    if (!pool.length) return stay('no allowed account');
    const measured = await Promise.all(pool.map(async host => ({ host, probe: await probe(host) })));
    let host;
    if (forced) {
      const reason = refusal(measured[0].host, measured[0].probe, { ...loadOf(forced), heavy: heavy || counted, need });
      // A session of that host waits for a slot there instead of moving to a master that has none either.
      if (reason === 'heavy limit' && localFull) return { placement: null, notices, wait: true };
      if (reason) return stay({ [forced]: reason });
      host = measured[0].host;
    } else {
      const verdict = choose({ heavy: heavy || counted, need, inOrder: inOrder || localFull || heavy || counted || need.length > 0, candidates: measured.map(c => ({ ...c, ...loadOf(c.host.id) })), local: { probe: local(cwd), recent: 0 } });
      if (!verdict.host) return stay(verdict.why);
      host = verdict.host;
    }
    const job = randomBytes(6).toString('hex');
    leases.set(job, { host: host.id, at: now(), key, job, counted }); // taken before any wait, so parallel starts see it
    const root = measured.find(c => c.host === host).probe.root;
    const release = () => leases.delete(job);
    let note = '';
    try {
      const why = await sync.blocker(cwd);
      if (why) { release(); return stay(why); }
      if (!/^\/[\w./-]+$/.test(root) || root.length > 70) throw new Error('unsupported runner folder');
      const repoName = sync.nameFor(repo);
      const gone = Object.entries(s.workspaces).filter(([k, w]) => w.host === host.id && !w.pending && k !== key && !fs.existsSync(w.cwd)).map(([k]) => k).slice(0, 50);
      await serial(key, async () => {
        const found = await call(host, 'open', [repoName, key, job, ...gone], { timeout: 120_000 });
        for (const k of gone) { await sync.forget(s.workspaces[k]?.repo || repo, k); delete s.workspaces[k]; }
        if (live.length) { // joins the session that already works in this checkout
          note = ws ? await deliver(host, ws, key, repoName, text) : '';
          return;
        }
        // Work the bot does not remember (lost state): bring it in as a branch before the checkout is reset.
        if (found.snapshot && !(ws?.host === host.id && ws.sent === found.snapshot)) {
          const known = ws?.host === host.id ? ws : { host: host.id, cwd, root, branch: '', sent: '' };
          const result = await apply(known, key, found);
          if (result?.conflict) notices.push({ kind: 'conflict', host: host.id, branch: result.conflict });
        }
        const [snap, branch, name, email] = await Promise.all([sync.snapshot(cwd), sync.currentBranch(cwd),
          sync.git(cwd, ['config', 'user.name']).catch(() => ''), sync.git(cwd, ['config', 'user.email']).catch(() => '')]);
        const bases = await basesFor(cwd, ws?.repo === repo ? ws.bases : null, text, branch);
        // The base the task itself asks for may not leave: here the task has it.
        if (bases.blocked) throw new Error('the base the task names may not be sent to a host');
        await sync.send({ cwd, key, snap, bases: bases.list, url: urlOf(host, `${root}/repos/${repoName}.git`), env: gitEnv, pack: remoteCommand(host, 'git', ['git-receive-pack']) });
        await call(host, 'prepare', [repoName, key, branch, snap, name, email, ...bases.list.map(b => b.sha)], { timeout: 300_000 });
        ws = s.workspaces[key] = { host: host.id, cwd, repo, project, root, branch, sent: snap, pending: false, bases: bases.all };
        note = t('[Git on this host: your folder is branch {branch} at {head}.', { branch, head: (await sync.git(cwd, ['rev-parse', 'HEAD'])).slice(0, 8) }) +
          (bases.list.length ? ` ${t('Other bases available as git refs: {list}.', { list: named(bases.list) })}` : ` ${t('No other bases were sent: branches of the main server are not here.')}`) +
          `${absent(bases)}]`;
        save();
      });
    } catch (error) {
      release();
      log(`Remote host ${host.id}: the session stays here: ${error.brief || error.message}`);
      return stay({ [host.id]: 'start failed' });
    }
    return { notices, placement: createPlacement({ host, job, key, cwd, repo, root, release, note, accounts: host.accounts, cores: heavy && host.heavyCpus || host.cpus }) };
  }

  // Sends what a later message names into the checkout of a session that is there already. Returns the line for the agent.
  async function deliver(host, ws, key, repoName, text) {
    const bases = await basesFor(ws.cwd, ws.bases, text, ws.branch);
    const added = bases.fresh.filter(b => ws.bases?.[b.name] !== b.sha);
    if (added.length) {
      await sync.sendBases({ cwd: ws.cwd, key, bases: added, url: urlOf(host, `${ws.root}/repos/${repoName}.git`), env: gitEnv, pack: remoteCommand(host, 'git', ['git-receive-pack']) });
      await call(host, 'bases', [repoName, key, ...added.map(b => b.sha)], { timeout: 300_000 });
      ws.bases = bases.all;
      save();
    }
    const line = `${bases.fresh.length ? t('Bases available as git refs: {list}.', { list: named(bases.fresh) }) : ''}${absent(bases)}`.trim();
    return line ? `[${line}]` : '';
  }

  function createPlacement({ host, job, key, cwd, repo, root, release, cores, accounts, note }) {
    const remoteCwd = `${root}/work/${key}`, remoteSocket = host.runAs ? `${root}/sock/${job}.sock` : `${root}/run/${job}/b.sock`;
    let bridgeServer = null, socketDir = null, started = false;
    const cleanup = () => { bridgeServer?.close(); bridgeServer = null; if (socketDir) fs.rmSync(socketDir, { recursive: true, force: true }); socketDir = null; };
    return {
      host: host.id, cwd: remoteCwd, job, accounts, note,
      toRemote: text => typeof text === 'string' ? text.replaceAll(cwd, remoteCwd) : text,
      mcpServer: { command: 'python3', args: ['-c', RELAY, remoteSocket] },
      // Before a further message reaches the running agent. Never rejects: a failure is said in the line itself.
      update: text => serial(key, async () => {
        const ws = store().workspaces[key];
        return ws ? deliver(host, ws, key, sync.nameFor(repo), text) : '';
      }).catch(error => {
        log(`Remote host ${host.id}: the bases of a message were not sent: ${error.brief || error.message}`);
        return `[${t('The git bases this message names could not be sent to this host. Say so before doing work that needs them.')}]`;
      }),
      release() { cleanup(); release(); },

      // Resolves to a child process that looks like the local CLI, or null when nothing was started on the host.
      async launch({ args, env, detached = false }) {
        let child = null;
        try {
          socketDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-b-'));
          const socket = path.join(socketDir, 's');
          bridgeServer = serveBridge(socket, env, cwd);
          await bridgeServer.listening;
          child = spawnImpl(sshBin, [...sshArgs(host, ['-o', 'ExitOnForwardFailure=yes', '-R', `${remoteSocket}:${socket}`]),
            remoteCommand(host, 'run', [key, job, String(cores), String(host.maxHours)])], { detached, stdio: ['pipe', 'pipe', 'pipe'], cwd: dataDir });
          const errors = [];
          const keepError = d => { if (errors.length < 20) errors.push(d); };
          child.stderr.on('data', keepError);
          child.stdin.on('error', () => {});
          await new Promise((resolve, reject) => {
            let head = Buffer.alloc(0);
            const fail = why => { clearTimeout(timer); child.stdout.off('data', onData); reject(new Error(why)); };
            const timer = setTimeout(() => fail('no answer in 25 s'), 25_000);
            const onData = chunk => {
              head = Buffer.concat([head, chunk]);
              const nl = head.indexOf(10);
              if (nl < 0) { if (head.length > 4096) fail('unexpected answer'); return; }
              if (head.toString('utf8', 0, nl) !== READY) return fail('unexpected answer');
              clearTimeout(timer);
              child.stdout.off('data', onData);
              child.stdout.pause(); // nothing may be lost until the caller listens; a paused stream does not resume by itself
              child.stdout.on('newListener', function wake(event) {
                if (event !== 'data') return;
                child.stdout.off('newListener', wake);
                process.nextTick(() => child.stdout.resume());
              });
              if (nl + 1 < head.length) child.stdout.unshift(head.subarray(nl + 1));
              resolve();
            };
            child.stdout.on('data', onData);
            child.once('error', e => fail(e.message));
            child.once('close', code => fail(`ssh exit ${code}: ${Buffer.concat(errors).toString().trim().slice(-200)}`));
          });
          child.stderr.off('data', keepError);
          const vars = PASS_ENV.filter(name => env[name]).map(name => `${name}=${env[name]}`);
          vars.push('LANG=C.UTF-8', 'LC_ALL=C.UTF-8', 'DISABLE_AUTOUPDATER=1');
          const ws = store().workspaces[key];
          if (ws) { ws.pending = true; ws.job = job; save(); } // from here on the host may hold work the master does not have
          started = true;
          child.stdin.write(`${packed(vars)}\n${packed(args)}\n`);
          const raw = child.stdin;
          child.stdin = framedStdin(raw);
          child.once('close', () => child.stdin.stopPing());
          log(JSON.stringify({ event: 'remote_start', host: host.id, job }));
          return child;
        } catch (error) {
          log(`Remote host ${host.id}: the session stays here: ${error.message}`);
          try { child?.kill('SIGKILL'); } catch { /* gone */ }
          cleanup(); release();
          return null;
        }
      },

      bind(convId) {
        const { pins } = store();
        if (!convId || pins[convId] === host.id) return;
        pins[convId] = host.id;
        for (const old of Object.keys(pins).slice(0, -2000)) delete pins[old];
        save();
      },

      // After the CLI has ended: code first, then the transcript. Returns a notice for the owner, or null.
      async finish({ convId, claudeDir }) {
        if (!started) return null;
        let notice = null;
        try {
          const result = await collect(key, job);
          if (result?.conflict) notice = { kind: 'conflict', host: host.id, branch: result.conflict };
          else if (result?.skipped.length) notice = { kind: 'skipped', host: host.id, branch: result.skipped.join(', ') };
        } catch (error) {
          log(`Remote host ${host.id}: the result was not collected: ${error.brief || error.message}`);
          notice = { kind: 'uncollected', host: host.id };
        } finally { cleanup(); release(); }
        if (convId && /^[A-Za-z0-9-]{8,64}$/.test(convId)) {
          this.bind(convId);
          await fetchTranscript(host, convId, cwd, remoteCwd, claudeDir).catch(error => log(`Remote host ${host.id}: transcript: ${error.message}`));
        }
        return notice;
      },

      // Copies files named by the agent into `dir` for send_files; unknown paths are returned unchanged and fail there.
      async fetchFiles(files, dir) {
        const out = [];
        for (const [index, item] of (Array.isArray(files) ? files : []).slice(0, 10).entries()) {
          const wanted = typeof item?.path === 'string' ? path.posix.normalize(item.path) : '';
          if (!wanted.startsWith(`${remoteCwd}/`)) { out.push(item); continue; }
          const relative = wanted.slice(remoteCwd.length + 1);
          const target = path.join(dir, String(index), relative);
          fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
          const bytes = await new Promise(resolve => execFile(sshBin, [...sshArgs(host), remoteCommand(host, 'file', [key, relative])],
            { encoding: 'buffer', timeout: 120_000, maxBuffer: MAX_FILE + 1 }, (error, stdout) => resolve(error ? null : stdout)).stdin?.end());
          if (bytes) fs.writeFileSync(target, bytes, { mode: 0o600 });
          out.push({ ...item, path: target });
        }
        return out;
      },
    };
  }

  return {
    enabled: hosts.size > 0, place, probe,
    // Heavy slots: how many are taken on hosts, and how many a task of this project could still take.
    heavyBusy: () => [...leases.values()].filter(l => l.counted).length,
    pinnedTo: convId => hosts.size ? store().pins[convId] || null : null,
    heavyRoom({ project = null, text = '', only = null, account = 'default' } = {}) {
      if (project && !(config.projects.has('*') || config.projects.has(project))) return 0;
      let free = 0;
      for (const host of config.hosts) {
        if ((only && host.id !== only) || !host.maxHeavy || !host.accounts.includes(account)) continue;
        if (host.lacks?.some(word => String(text).toLowerCase().includes(word))) continue;
        probe(host); // refreshes in the background within its own time to live
        const load = loadOf(host.id);
        if (!refusal(host, probes.get(host.id)?.value, { ...load, heavy: true, need: needs(text, true) })) free += host.maxHeavy - load.heavySessions;
      }
      return free;
    },
    // Worktrees with work that is still on a host must not be cleaned up here.
    pendingDirs: () => hosts.size ? Object.values(store().workspaces).filter(w => w.pending).map(w => w.cwd) : [],
    async snapshot() {
      return Promise.all(config.hosts.map(async host => {
        const value = await probe(host);
        return { id: host.id, ...loadOf(host.id), limit: host.maxSessions, probe: value, refusal: refusal(host, value, loadOf(host.id)) };
      }));
    },
  };
}
