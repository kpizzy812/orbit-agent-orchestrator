import test from 'node:test';
import assert from 'node:assert/strict';
import { readUsers, validateUsers, validateEndpoint } from '../src/gateway/tenant-registry.mjs';
import { lifecycle } from '../scripts/provision-user.mjs';

const admin = { telegramId: 123, uid: 0, gid: 0, home: '/root', admin: true };
const client = { telegramId: 456, uid: 901, gid: 901, home: '/home/old', defaultAgent: 'agy' };
const other = { telegramId: 457, uid: 902, gid: 902, home: '/home/older' };
const endpoint = { tmaDomain: 'A.Example.org', tmaPort: 1024 };

test('legacy records and root admin remain valid; endpoint normalization is pure', () => {
  assert.deepEqual(validateUsers([admin, client, other]), [admin, client, other]);
  assert.deepEqual(validateEndpoint({}), {});
  const input = Object.freeze({ ...client, ...endpoint });
  assert.equal(validateUsers([input])[0].tmaDomain, 'a.example.org');
  assert.throws(() => validateUsers([{ ...admin, ...endpoint }]));
  for (const bad of [null, {}, [null], [[]], [client, admin, admin]]) assert.throws(() => validateUsers(bad));
});

test('reject malformed fields, conflicting identities and nested homes in either order', () => {
  for (const [field, values] of Object.entries({
    telegramId: [0, -1, 1.5, '123', 2 ** 52], uid: [0, -1, 0xffffffff, '1'], gid: [0, -1, 2.5],
    home: ['/', 'a', '/a/', '/a//b', '/a/../b', '/a\0b', '/a:b'], admin: [true, 'false'],
    BOT_TOKEN: ['not-allowed'], disabled: ['false', null], defaultAgent: ['', null, 'shell'],
  })) for (const value of values) assert.throws(() => validateUsers([{ ...client, [field]: value }]));
  const disabled = { ...client, disabled: true, ...endpoint };
  for (const key of ['uid', 'gid', 'telegramId', 'home']) {
    assert.throws(() => validateUsers([disabled, { ...other, [key]: disabled[key] }]), /Duplicate/);
  }
  const nested = { ...other, home: client.home + '/a/b' };
  for (const pair of [[disabled, nested], [nested, disabled]]) assert.throws(() => validateUsers(pair), /Nested/);
  for (const extra of [{ tmaPort: 1024, tmaDomain: 'b.example.org' }, { tmaPort: 65535, tmaDomain: 'a.example.org' }]) {
    assert.throws(() => validateUsers([disabled, { ...other, ...extra }]), /Duplicate/);
  }
});

test('tenant endpoints require both a numeric high port and a plain DNS name', () => {
  for (const tmaPort of [null, undefined, '1024', 1023, 65536, 1024.5]) {
    assert.throws(() => validateEndpoint({ ...endpoint, tmaPort }));
  }
  for (const tmaDomain of [null, undefined, 'https://a.org', 'a.org/path', 'a.org:42', 'a@b.org',
    '127.0.0.1', 'localhost', 'a..example.org', '-a.example.org', 'a-.example.org', 'a_b.example.org', 'a.org.', 'a.org\n', 'x'.repeat(64) + '.org']) {
    assert.throws(() => validateEndpoint({ ...endpoint, tmaDomain }));
  }
});

// Entirely in memory: no real passwd/group, filesystem mutations or processes.
function mockHost() {
  const file = '/etc/private/users.json';
  const nodes = new Map();
  const calls = [];
  const node = (mode, kind = 'dir') => ({ mode, uid: 0, gid: 0, nlink: 1,
    isFile: () => kind === 'file', isDirectory: () => kind === 'dir' });
  for (const dir of ['/etc', '/home']) nodes.set(dir, node(0o755));
  let passwd = '', group = '';
  const io = {
    lstatSync(p, options) {
      if (!nodes.has(p) && !options) throw new Error(`ENOENT ${p}`);
      return nodes.get(p);
    },
    mkdirSync(p, { mode }) {
      if (nodes.has(p)) throw new Error('EEXIST');
      nodes.set(p, node(mode));
    },
    chownSync(p, uid, gid) { Object.assign(nodes.get(p), { uid, gid }); },
    readFileSync(p) {
      if (p === '/etc/passwd') return passwd;
      if (p === '/etc/group') return group;
      return nodes.get(p).text;
    },
    openSync(p, flags, mode) {
      if (flags === 'wx') { assert.ok(!nodes.has(p)); nodes.set(p, node(mode, 'file')); }
      return p;
    },
    writeFileSync(fd, text) { nodes.get(fd).text = text; },
    fsyncSync() {}, closeSync() {},
    renameSync(a, b) { nodes.set(b, nodes.get(a)); nodes.delete(a); },
    unlinkSync: p => nodes.delete(p), rmdirSync: p => nodes.delete(p),
  };
  function run(binary, args, opts) {
    assert.equal(binary, '/usr/sbin/useradd');
    assert.ok(args.includes('--no-create-home'));
    assert.deepEqual(Object.keys(opts.env), ['PATH']);
    const login = args.at(-1);
    calls.push(login);
    const id = 900 + calls.length;
    passwd += `${login}:x:${id}:${id}::/home/${login}:/usr/sbin/nologin\n`;
    group += `${login}:x:${id}:\n`;
  }
  return { file, io, nodes, calls, cli: (...args) => lifecycle(args, { file, io, run }) };
}

const invite = ['12345', '--apply'];
const flags = ['--tma-port', '8443', '--tma-domain', 'Client.Example.org'];

test('legacy invite, explicit configuration, repeat calls and soft revocation', () => {
  const { cli, nodes, calls, file } = mockHost();
  cli(...invite);
  const original = nodes.get(file);
  assert.equal(original.mode, 0o600);
  cli(...invite);
  assert.equal(nodes.get(file), original);
  assert.match(calls[0], /^agy_[0-9a-f]{20}$/);
  assert.equal(calls.length, 1);
  assert.deepEqual(cli('doctor')[0].problems, []);
  assert.throws(() => cli(...invite, ...flags), /configure/);
  cli('configure', ...invite, ...flags, '--default-agent', 'codex');
  const [record] = cli('status', invite[0]);
  assert.equal(record.tmaDomain, 'client.example.org');
  assert.equal(record.defaultAgent, 'codex');
  cli('deprovision', ...invite);
  cli('deprovision', ...invite);
  assert.deepEqual(cli('status')[0], { ...record, disabled: true });
  assert.throws(() => cli(...invite), /disabled/);
  assert.throws(() => cli('configure', ...invite, ...flags), /disabled/);
  assert.throws(() => cli('54321', '--apply', ...flags), /Duplicate/);
  assert.equal(calls.length, 1);
  nodes.get(record.home + '/.codex').mode = 0o755;
  nodes.get(record.home + '/projects').isDirectory = () => false;
  assert.match(cli('doctor')[0].problems.join(' '), /projects.*symlink.*codex.*0700/);
});

test('bad inputs fail before account creation; cannot mutate admin', () => {
  const { cli, calls, file, nodes } = mockHost();
  for (const args of [['123'], ['0', '--apply'], ['doctor', '--apply'], [...invite, '--tma-port', '8443'],
    [...invite, '--default-agent', 'bad'], [...invite, '--admin'], ['deprovision', '123']]) assert.throws(() => cli(...args));
  assert.equal(calls.length, 0);
  cli(...invite, ...flags);
  nodes.get(file).text = JSON.stringify([admin]);
  assert.throws(() => cli('deprovision', '123', '--apply'), /admin/);
});

test('never publish an incomplete home or follow a replaced parent', () => {
  const { cli, io, nodes, file, calls } = mockHost();
  nodes.get('/home').isDirectory = () => false;
  assert.throws(() => cli(...invite), /Unsafe/);
  assert.equal(calls.length, 0);
  nodes.get('/home').isDirectory = () => true;
  io.chownSync = () => {}; // simulate broken ownership assignment
  assert.throws(() => cli(...invite), /manual inspection.*wrong owner/);
  assert.equal(nodes.has(file), false);
  assert.equal(nodes.has(file + '.lock'), false);
});

test('map protection, exclusive lock and failed rename preserve the old snapshot', () => {
  const { cli, file, nodes, io } = mockHost();
  cli(...invite);
  const original = nodes.get(file);
  io.mkdirSync(file + '.lock', { mode: 0o700 });
  assert.throws(() => cli('deprovision', ...invite), /EEXIST/);
  assert.ok(nodes.delete(file + '.lock'));
  io.renameSync = () => { throw new Error('rename failed'); };
  assert.throws(() => cli('deprovision', ...invite), /rename failed/);
  assert.equal(nodes.get(file), original);
  assert.ok(![...nodes.keys()].some(p => /\.(tmp|lock)$/.test(p)));
  for (const patch of [{ uid: 1 }, { nlink: 2 }, { mode: 0o644 }, { isFile: () => false }]) {
    nodes.set(file, { ...original, ...patch });
    assert.throws(() => readUsers(file, io), /private/);
  }
  nodes.set(file, original);
  nodes.get('/etc/private').mode = 0o755;
  assert.throws(() => cli('status'), /Unsafe/);
});
