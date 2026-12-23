import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { evaluate, jailContext, scrubEnv, sandboxPlan, gitCommonDir } from '../src/toolkit/jail.mjs';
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
    ['Bash', { command: `cat ${f.dirs.proj}/other/secret.txt` }], ['Bash', { command: 'cat ../../../repos/other/secret.txt' }],
    ['Read', { file_path: '/etc/shadow' }], ['Bash', { command: 'cat /proc/self/environ' }], ['Bash', { command: 'cat /proc/1/environ' }],
    ['Glob', { pattern: path.join(f.dirs.home, '.ssh/*') }], ['Read', { file_path: path.join(f.cwd, 'link-to-ssh/id_ed25519') }],
    ['Bash', { command: 'cat $HOME/.ssh/id_ed25519' }], ['Bash', { command: 'cat ${HOME}/.aws/credentials' }], ['Bash', { command: 'ls ~/.claude' }],
    ['Bash', { command: 'env' }], ['Bash', { command: 'printenv | grep KEY' }], ['Bash', { command: 'echo $(env)' }], ['Bash', { command: 'export -p' }],
    ['Bash', { command: 'echo Y2F0IC9vcHQvLmVudg== | base64 -d | sh' }], ['Bash', { command: 'eval "cat /opt/x"' }],
    ['Bash', { command: 'cat /etc/{passwd,shadow}' }], ['Bash', { command: 'cd /opt && ls' }], ['Bash', { command: 'tar c /root | head' }],
  ];
  for (const [tool, input] of cases) assert.equal(call(f, tool, input).allow, false, `${tool} ${JSON.stringify(input)}`);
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
  const probe = [`cd ${f.cwd}`, 'echo "code=$(cat src/a.js)"', 'echo "env=$(cat .env)"', 'echo "example=$(cat .env.example)"', `echo "projects=$(ls ${f.dirs.proj})"`, `echo "other=$(ls ${f.dirs.proj}/other 2>/dev/null | wc -l)"`, `echo "main=$(ls -A ${f.main})"`,
    `echo "ssh=$(ls ${f.dirs.home}/.ssh | wc -l)"`, `echo "data=$(ls ${f.dirs.data} | wc -l)"`, 'echo "opt=$(ls /opt | wc -l)"', `umount ${f.dirs.proj} 2>/dev/null && echo UNMOUNTED`, 'echo new > made.txt'].join('\n');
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
