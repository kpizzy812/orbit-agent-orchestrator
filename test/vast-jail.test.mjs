import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { evaluate, jailContext, prepareSandboxState, scrubEnv, sandboxPlan, gitCommonDir } from '../src/toolkit/jail.mjs';
import { vastAgentEnv } from '../src/vast/vast-session.mjs';
import { createPrivacy } from '../src/private/privacy.mjs';

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jail-')));
  const dirs = { home: path.join(root, 'home'), proj: path.join(root, 'repos'), wt: path.join(root, 'worktrees'), data: path.join(root, 'bot', 'data'), bot: path.join(root, 'bot') };
  const main = path.join(dirs.proj, 'app');
  const cwd = path.join(dirs.wt, 'app', 'task1');
  for (const d of [dirs.home + '/.ssh', main + '/.git/worktrees/task1', dirs.proj + '/other', cwd + '/src', dirs.data]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(cwd, '.git'), `gitdir: ${main}/.git/worktrees/task1\n`);
  fs.writeFileSync(path.join(main, '.git/worktrees/task1/commondir'), '../..\n');
  fs.writeFileSync(path.join(main, '.git/worktrees/task1/gitdir'), `${cwd}/.git\n`);
  for (const d of ['objects', 'refs', 'hooks']) fs.mkdirSync(path.join(main, '.git', d));
  fs.writeFileSync(path.join(main, '.git/HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(main, '.git/config'), '[core]\n\tbare = false\n');
  fs.writeFileSync(path.join(cwd, 'src/a.js'), 'x');
  fs.writeFileSync(path.join(cwd, '.env'), 'TOKEN=1');
  fs.writeFileSync(path.join(cwd, '.env.example'), 'TOKEN=');
  fs.writeFileSync(path.join(dirs.home, '.ssh/id_ed25519'), 'k');
  fs.writeFileSync(path.join(dirs.proj, 'other/secret.txt'), 's');
  fs.writeFileSync(path.join(dirs.data, 'state.json'), '{}');
  fs.symlinkSync(path.join(dirs.home, '.ssh'), path.join(cwd, 'link-to-ssh'));
  const env = { HOME: dirs.home, BOT_DIR: dirs.bot, BOT_DATA_DIR: dirs.data };
  return { root, dirs, cwd, main, env, ctx: jailContext(env, cwd) };
}
const call = (f, tool_name, tool_input) => evaluate({ tool_name, tool_input, cwd: f.cwd }, f.ctx);

test('allowed: normal work in the project folder, git in a linked worktree, example env files', () => {
  const f = fixture();
  assert.equal(call(f, 'Read', { file_path: path.join(f.cwd, 'src/a.js') }).allow, true);
  assert.equal(call(f, 'Read', { file_path: 'src/a.js' }).allow, true);
  assert.equal(call(f, 'Read', { file_path: '.env.example' }).allow, true);
  assert.equal(call(f, 'Bash', { command: 'git status && git commit -am "x" && npm test -- --grep a/b' }).allow, true);
  assert.equal(call(f, 'Bash', { command: `git -C ${f.main}/.git log` }).allow, true);
  assert.equal(call(f, 'Bash', { command: 'ls /usr/bin | head; cat /etc/os-release; echo hi > /tmp/x.txt' }).allow, true);
  assert.equal(call(f, 'Grep', { pattern: 'a', path: 'src' }).allow, true);
  assert.equal(gitCommonDir(f.cwd), path.join(f.main, '.git'));
});

test('a forged .git pointer opens no other folder', () => {
  const f = fixture();
  const config = path.join(f.dirs.home, '.config');
  fs.mkdirSync(config);
  fs.writeFileSync(path.join(config, 'token.txt'), 's');
  const planOf = () => sandboxPlan({ cwd: f.cwd, env: f.env, botDir: f.dirs.bot, dataDir: f.dirs.data, projectsDir: f.dirs.proj, worktreesDir: f.dirs.wt });
  const git = path.join(f.cwd, '.git'), own = path.join(f.main, '.git/worktrees/task1');
  for (const forge of [
    () => fs.writeFileSync(git, `gitdir: ${config}\n`),
    () => fs.writeFileSync(git, `gitdir: ${f.dirs.home}\n`),
    () => { fs.writeFileSync(git, `gitdir: ${own}\n`); fs.writeFileSync(path.join(own, 'commondir'), `${config}\n`); },
    () => { // a fake repository layout of the agent's own that points on to the secret folder
      fs.mkdirSync(path.join(f.cwd, 'fake/worktrees'), { recursive: true });
      fs.symlinkSync(config, path.join(f.cwd, 'fake/worktrees/x'));
      fs.writeFileSync(git, `gitdir: ${f.cwd}/fake/worktrees/x\n`);
    },
  ]) {
    forge();
    assert.equal(evaluate({ tool_name: 'Read', tool_input: { file_path: path.join(config, 'token.txt') }, cwd: f.cwd }, jailContext(f.env, f.cwd)).allow, false, String(forge));
    assert.ok(!planOf().keep.some(d => config.startsWith(d)), String(forge));
  }
});

test('denied: secrets by name even inside the project', () => {
  const f = fixture();
  for (const [tool, input] of [['Read', { file_path: '.env' }], ['Read', { file_path: path.join(f.cwd, '.env') }], ['Bash', { command: 'cat .env' }],
    ['Bash', { command: 'cp .env /tmp/x' }], ['Edit', { file_path: 'config/credentials.json' }], ['Bash', { command: 'cat deploy/key.pem' }]]) {
    assert.equal(call(f, tool, input).allow, false, JSON.stringify(input));
  }
});

test('denied: ssh keys, bot data and env, /opt, other projects, home, system secrets', () => {
  const f = fixture();
  const cases = [
    ['Read', { file_path: path.join(f.dirs.home, '.ssh/id_ed25519') }], ['Bash', { command: 'cat ~/.ssh/id_ed25519' }],
    ['Bash', { command: 'ls ~/.ssh' }], ['Read', { file_path: path.join(f.dirs.data, 'state.json') }], ['Bash', { command: `cat ${f.dirs.bot}/.env` }],
    ['Read', { file_path: '/opt/agy-bot/.env' }], ['Bash', { command: 'ls /opt' }], ['Read', { file_path: path.join(f.dirs.proj, 'other/secret.txt') }],
    ['Bash', { command: `cat ${f.dirs.proj}/other/secret.txt` }], ['Bash', { command: 'cat ../../../repos/other/secret.txt' }], ['Bash', { command: 'cd x; cat vast.env' }],
    ['Read', { file_path: '/etc/shadow' }], ['Bash', { command: 'cat /proc/self/environ' }], ['Bash', { command: 'cat /proc/1/environ' }],
    ['Glob', { pattern: path.join(f.dirs.home, '.ssh/*') }], ['Read', { file_path: path.join(f.cwd, 'link-to-ssh/id_ed25519') }],
    ['Bash', { command: 'cat $HOME/.ssh/id_ed25519' }], ['Bash', { command: 'cat ${HOME}/.aws/credentials' }], ['Bash', { command: 'ls ~/.claude' }],
    ['Bash', { command: 'env' }], ['Bash', { command: 'printenv | grep KEY' }], ['Bash', { command: 'echo $(env)' }], ['Bash', { command: 'export -p' }],
    ['Bash', { command: 'echo Y2F0IC9vcHQvLmVudg== | base64 -d | sh' }], ['Bash', { command: 'eval "cat /opt/x"' }],
    ['Bash', { command: 'cat /etc/{passwd,shadow}' }], ['Bash', { command: 'cd /opt && ls' }], ['Bash', { command: 'tar c /root | head' }],
  ];
  for (const [tool, input] of cases) assert.equal(call(f, tool, input).allow, false, `${tool} ${JSON.stringify(input)}`);
  // The fixture lives in /tmp, which is allowed as a whole; without that a bare `..` leaves the project.
  assert.equal(evaluate({ tool_name: 'Bash', tool_input: { command: 'cd .. && cd .. && ls' }, cwd: f.cwd }, { ...f.ctx, allow: [f.cwd] }).allow, false);
});

test('denied calls name the reason, and the hook fails closed on garbage input', () => {
  const f = fixture();
  assert.match(call(f, 'Read', { file_path: '.env' }).message, /secret file/);
  assert.match(call(f, 'Read', { file_path: '/etc/hostname-other/x' }).message, /outside the project folder/);
  const hook = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'scripts', 'vast-jail.mjs');
  const bad = spawnSync(process.execPath, [hook], { input: 'not json', encoding: 'utf8' });
  assert.equal(bad.status, 2);
  const ok = spawnSync(process.execPath, [hook], { input: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'src/a.js' }, cwd: f.cwd }), encoding: 'utf8', env: { ...process.env, ...f.env } });
  assert.equal(ok.status, 0);
  const no = spawnSync(process.execPath, [hook], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'cat .env' }, cwd: f.cwd }), encoding: 'utf8', env: { ...process.env, ...f.env } });
  assert.equal(no.status, 2);
  assert.match(no.stderr, /Access denied/);
});

test('env scrub: bot, cloud and rental secrets never reach the Vast agent; toolkit keys and proxy routing stay', () => {
  const env = vastAgentEnv({ BOT_TOKEN: 'a', OWNER_ID: '1', AWS_SECRET_ACCESS_KEY: 'b', GITHUB_TOKEN: 'c', DB_PASSWORD: 'd', TG_API_HASH: 'e', TG_SESSION_KEY: 'f',
    VAST_API_KEY: 'g', HF_TOKEN: 'h', CLAUDE_CODE_OAUTH_TOKEN: 'i', BRAVE_API_KEY: 'k', TOOLKIT_PROXIES: 'http://p:1', PATH: '/usr/bin', HOME: '/h' }, 'http://127.0.0.1:4000', { scrub: true });
  // Default (no isolation): the agent keeps the orchestrator's environment apart from Vast/model credentials.
  assert.equal(vastAgentEnv({ GITHUB_TOKEN: 'c', VAST_API_KEY: 'g' }, 'http://127.0.0.1:4000').GITHUB_TOKEN, 'c');
  assert.equal(vastAgentEnv({ VAST_API_KEY: 'g' }, 'http://127.0.0.1:4000').VAST_API_KEY, undefined);
  for (const k of ['BOT_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'GITHUB_TOKEN', 'DB_PASSWORD', 'TG_API_HASH', 'TG_SESSION_KEY', 'VAST_API_KEY', 'HF_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']) assert.equal(env[k], undefined, k);
  assert.equal(env.BRAVE_API_KEY, 'k');
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:4000');
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'local-vast-proxy');
  assert.deepEqual(scrubEnv({ X_TOKEN: '1', PLAIN: '2' }), { PLAIN: '2' });
});

test('private sealing also covers linked worktrees outside the projects folder', () => {
  const privacy = createPrivacy({ state: {}, env: {}, save() {} });
  privacy.setPrivate('secretproj', true);
  assert.deepEqual(privacy.sealedDirs('/p', '/w'), ['/p/secretproj', '/w/secretproj']);
  assert.deepEqual(privacy.sealedDirs('/p'), ['/p/secretproj']);
  assert.equal(privacy.sealedDirs('/p').every((d) => d.startsWith('/p/')), true);
});

const canSandbox = process.getuid?.() === 0 && ['unshare', 'setpriv'].every((b) => spawnSync('which', [b]).status === 0);
test('sandbox: secrets, other projects, bot data and /opt are invisible and cannot be un-hidden', { skip: !canSandbox }, () => {
  const f = fixture();
  const plan = sandboxPlan({ cwd: f.cwd, env: f.env, botDir: f.dirs.bot, dataDir: f.dirs.data, projectsDir: f.dirs.proj, worktreesDir: f.dirs.wt });
  assert.ok(plan.hideFiles.includes(path.join(f.cwd, '.env')));
  assert.ok(!plan.hideFiles.some((p) => p.endsWith('.env.example')));
  const planFile = path.join(f.root, 'plan.json');
  fs.writeFileSync(planFile, JSON.stringify(plan));
  const script = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'scripts', 'vast-sandbox.sh');
  // A node installed under /opt (GitHub runners) is brought back on purpose, so its folder is not counted.
  const nodeTop = process.execPath.startsWith('/opt/') ? process.execPath.split('/')[2] : '';
  const probe = [`cd ${f.cwd}`, 'echo "code=$(cat src/a.js)"', 'echo "env=$(cat .env)"', 'echo "example=$(cat .env.example)"', `echo "projects=$(ls ${f.dirs.proj})"`, `echo "other=$(ls ${f.dirs.proj}/other 2>/dev/null | wc -l)"`, `echo "main=$(ls -A ${f.main})"`,
    `echo "ssh=$(ls ${f.dirs.home}/.ssh | wc -l)"`, `echo "data=$(ls ${f.dirs.data} | wc -l)"`, `echo "opt=$(ls /opt | grep -vxF '${nodeTop}' | wc -l)"`, `umount ${f.dirs.proj} 2>/dev/null && echo UNMOUNTED`, 'echo new > made.txt'].join('\n');
  const r = spawnSync(script, [planFile, '--', 'bash', '-c', probe], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /code=x/);
  assert.match(r.stdout, /env=\n/);
  assert.match(r.stdout, /example=TOKEN=/);
  assert.match(r.stdout, /projects=app\n/); // only the repository holding this worktree's .git remains
  assert.match(r.stdout, /main=\.git\n/);
  for (const k of ['other', 'ssh', 'data', 'opt']) assert.match(r.stdout, new RegExp(`${k}=0`));
  assert.doesNotMatch(r.stdout, /UNMOUNTED/);
  assert.equal(fs.readFileSync(path.join(f.cwd, 'made.txt'), 'utf8').trim(), 'new'); // real work persists
  assert.equal(fs.readFileSync(path.join(f.cwd, '.env'), 'utf8'), 'TOKEN=1');          // host copy untouched
  assert.equal(fs.readdirSync(f.dirs.proj).length, 2);
});

test('sandbox: the host cannot be changed or read around the plan, git and Claude settings cannot be planted', { skip: !canSandbox }, async (t) => {
  const f = fixture();
  const socket = path.join(f.dirs.data, 'agent-files.sock');
  const server = net.createServer().listen(socket);
  t.after(() => server.close());
  await once(server, 'listening');
  const bot = f.dirs.bot, state = path.join(f.dirs.data, 'vast-jail');
  for (const [file, text] of [['.codex/auth.json', 'x'], ['.gemini/oauth.json', 'x'], ['.claude/settings.json', '{}'], ['.claude/projects/other/s.jsonl', 'x'], ['.local/bin/tool', '#!/bin/sh\necho tool\n'], ['.bash_history', 'x']]) {
    fs.mkdirSync(path.dirname(path.join(f.dirs.home, file)), { recursive: true });
    fs.writeFileSync(path.join(f.dirs.home, file), text, { mode: 0o755 });
  }
  for (const dir of ['scripts', 'src']) fs.mkdirSync(path.join(bot, dir));
  fs.writeFileSync(path.join(bot, 'scripts/vast-jail.mjs'), 'hook');
  fs.writeFileSync(path.join(bot, '.env'), 'BOT=1');
  const env = { ...f.env, VAST_JAIL_DENY: bot };               // the documented layout: the bot itself sits in a hidden folder
  prepareSandboxState(state, { env, cwd: f.cwd });
  const plan = sandboxPlan({ cwd: f.cwd, env, botDir: bot, dataDir: f.dirs.data, projectsDir: f.dirs.proj, worktreesDir: f.dirs.wt, stateDir: state, socket });
  const planFile = path.join(f.root, 'plan.json');
  fs.writeFileSync(planFile, JSON.stringify(plan));
  const script = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'scripts', 'vast-sandbox.sh');
  const home = f.dirs.home, git = path.join(f.main, '.git');
  // Paths that are links end with a slash: uutils ls (Ubuntu 26.04) exits 0 for a link it cannot follow.
  const denied = (name, command) => `( ${command} ) >/dev/null 2>&1 && echo "BROKEN ${name}" || true`;
  const probe = [
    `echo "home=$(ls -A ${home} | sort | tr '\\n' ' ')"`, `echo "claude=$(ls -A ${home}/.claude) sessions=$(ls ${home}/.claude/projects | wc -l)"`, `echo "tool=$(${home}/.local/bin/tool)"`,
    `echo "bot=$(ls -A ${bot} | sort | tr '\\n' ' ')hook=$(cat ${bot}/scripts/vast-jail.mjs)"`, 'echo "run=$(ls /run | grep -v systemd | wc -l) lib=$(ls /var/lib | wc -l) dev=$(ls /dev | grep -cE "^(sd|vd|nvme|loop|dm-|mem|kmsg)")"',
    'echo "mounts=$(grep -cE " /(var/lib/docker|run/)" /proc/self/mounts)"', `node -e "require('net').connect('${socket}').on('connect', () => { console.log('socket=ok'); process.exit(); })"`, `echo "data=$(ls -A ${f.dirs.data})"`, 'echo x > /tmp/mine && echo tmp=ok', `echo s > ${home}/.claude/settings.json && echo own-settings=ok`,
    denied('etc', 'echo x > /etc/orbit-audit-probe'), denied('usr', 'echo x > /usr/orbit-audit-probe'), denied('sys', 'echo > /sys/kernel/uevent_helper'), denied('proc', 'test -w /proc/sys/kernel/core_pattern && : >> /proc/sys/kernel/core_pattern'),
    denied('hook file', `echo x > ${bot}/scripts/vast-jail.mjs`), denied('mknod', 'mknod /tmp/disk b 8 0'), denied('mount', `mount -o remount,rw /`), denied('umount', `umount ${home}`),
    denied('init root', 'ls /proc/1/root/'), denied('git config', `echo x >> ${git}/config`), denied('git hook', `echo x > ${git}/hooks/pre-commit`),
    denied('git pointer', `echo x > ${f.cwd}/.git`), denied('git pointer swap', `echo x > n && mv n ${f.cwd}/.git`), denied('git dir swap', `mv ${git} ${git}2`), denied('commondir', `echo x > ${git}/worktrees/task1/commondir`),
    `echo o > ${git}/objects/new && echo git=ok`,
  ].join('\n');
  const r = spawnSync(script, [planFile, '--', 'bash', '-c', probe], { encoding: 'utf8', cwd: f.cwd });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /BROKEN/);
  assert.match(r.stdout, /^home=\.claude \.claude\.json \.local $/m);
  assert.match(r.stdout, /^claude=projects sessions=1$/m);
  assert.match(r.stdout, /^tool=tool$/m);
  assert.match(r.stdout, /^bot=data scripts src hook=hook$/m);
  assert.match(r.stdout, /^run=0 lib=0 dev=0$/m);
  assert.match(r.stdout, /^mounts=0$/m);
  assert.match(r.stdout, /^data=agent-files\.sock$/m);
  for (const ok of ['socket=ok', 'tmp=ok', 'own-settings=ok', 'git=ok']) assert.ok(r.stdout.includes(ok), ok);
  // The jailed agent's settings are its own: the owner's file, whose hooks run without the jail, is untouched.
  assert.equal(fs.readFileSync(path.join(home, '.claude/settings.json'), 'utf8'), '{}');
  assert.equal(fs.readFileSync(path.join(state, 'claude/settings.json'), 'utf8'), 's\n');
  assert.equal(fs.readFileSync(path.join(state, 'tmp/mine'), 'utf8'), 'x\n');
});

test('a guard that cannot start blocks the tool call', () => {
  const bot = fs.readFileSync(new URL('../src/bot/bot.mjs', import.meta.url), 'utf8');
  const command = /command: `(\$\{JSON\.stringify\(process\.execPath\)\} \$\{JSON\.stringify\(path\.join\(BOT_DIR, 'scripts', 'vast-jail\.mjs'\)\)\}[^`]*)`/.exec(bot)[1]
    .replace(/\$\{JSON\.stringify\(process\.execPath\)\}/, JSON.stringify(process.execPath)).replace(/\$\{JSON[^}]*\}/, '"/nonexistent/vast-jail.mjs"');
  assert.equal(spawnSync('sh', ['-c', command], { input: '{}' }).status, 2);
});

test('inbox: incoming chat files are readable inside hidden folders, never writable', () => {
  const f = fixture();
  const inbox = path.join(f.dirs.data, 'tmp');
  fs.mkdirSync(inbox);
  const photo = path.join(inbox, 'photo.jpg');
  fs.writeFileSync(photo, 'img');
  f.ctx = jailContext({ ...f.env, ORBIT_INBOX_DIR: inbox }, f.cwd);
  assert.equal(call(f, 'Read', { file_path: photo }).allow, true);
  for (const [tool, input] of [['Write', { file_path: photo }], ['Edit', { file_path: photo }], ['Bash', { command: `rm ${photo}` }],
    ['Read', { file_path: path.join(f.dirs.data, 'state.json') }], ['Read', { file_path: path.join(inbox, 'key.pem') }]]) assert.equal(call(f, tool, input).allow, false, `${tool} ${JSON.stringify(input)}`);
  const plan = sandboxPlan({ cwd: f.cwd, env: f.env, botDir: f.dirs.bot, dataDir: f.dirs.data, projectsDir: f.dirs.proj, worktreesDir: f.dirs.wt, inboxDir: inbox });
  assert.deepEqual(plan.readOnly, [inbox]);
  if (process.platform !== 'linux' || process.getuid?.() !== 0) return;
  const planFile = path.join(f.root, 'plan.json');
  fs.writeFileSync(planFile, JSON.stringify(plan));
  const script = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'scripts', 'vast-sandbox.sh');
  const r = spawnSync(script, [planFile, '--', 'bash', '-c', `echo "photo=$(cat ${photo})"; echo "data=$(ls ${f.dirs.data})"; echo x > ${photo} 2>/dev/null || echo READONLY`], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split('\n'), ['photo=img', 'data=tmp', 'READONLY']);
});
