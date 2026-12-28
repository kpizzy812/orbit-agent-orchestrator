import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../runner/host-sandbox.py', import.meta.url));
const run = (home, command) => new Promise(resolve => execFile('python3', ['-I', script], { encoding: 'utf8', timeout: 60_000,
  env: { PATH: '/usr/bin:/bin', ORBIT_SANDBOX_HOME: home, SSH_ORIGINAL_COMMAND: command } },
(error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr })));
const landlock = process.platform === 'linux' && process.arch === 'x64' && fs.existsSync('/sys/kernel/security/lsm') &&
  fs.readFileSync('/sys/kernel/security/lsm', 'utf8').includes('landlock');

test('the sandbox of a shared host: only the runner folder, no sockets out, nothing of other processes', { skip: !landlock, timeout: 100_000 }, async t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-sb-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(home, 'secret'), 'SECRET-OF-ANOTHER');
  fs.mkdirSync(path.join(home, '.ssh'));
  fs.writeFileSync(path.join(home, '.ssh', 'authorized_keys'), 'key\n');
  const unix = path.join(home, 'orbit-runner', 's.sock');
  fs.mkdirSync(path.dirname(unix), { recursive: true });
  const server = net.createServer(c => c.end('OUTSIDE'));
  await new Promise(done => server.listen(unix, done));
  t.after(() => server.close());
  const ok = await run(home, 'echo "$HOME"; echo made > made && cat made; python3 -c "import socket;socket.socket(socket.AF_INET)" && echo inet');
  assert.equal(ok.code, 0, ok.stderr);
  assert.match(ok.stdout, /orbit-runner\/home\nmade\ninet/);
  // Every socket call by number of its outcome: a wrong jump in the filter shows here.
  const table = await run(home, `python3 -c "
import socket as s
def t(n,f,*a):
    try: f(*a); print(n,'ok')
    except OSError as e: print(n,e.errno)
for n,fam,kind in (('inet',2,1),('inet6',10,2),('netlink',16,3),('stream',1,1),('dgram',1,2),('seq',1,5),('packet',17,3),('vsock',40,1)): t(n,s.socket,fam,kind)
for n,kind in (('pairstream',1),('pairdgram',2),('pairseq',5)): t(n,s.socketpair,1,kind)
"`);
  assert.equal(table.stdout.trim().replace(/\n/g, ';'), 'inet ok;inet6 ok;netlink ok;stream 1;dgram 1;seq ok;packet 1;vsock 1;pairstream ok;pairdgram 1;pairseq ok', table.stderr);
  // Root with CAP_PERFMON reads other processes past Landlock on kernels from 6.15 on, so no capability may be left.
  // Checked directly: an older kernel would not show it below.
  const caps = await run(home, 'grep ^Cap /proc/self/status');
  const sets = Object.fromEntries([...caps.stdout.matchAll(/^Cap(\w+):\s*([\da-f]+)$/gm)].map(([, name, bits]) => [name, BigInt(`0x${bits}`)]));
  assert.deepEqual([sets.Inh, sets.Prm, sets.Eff, sets.Amb], [0n, 0n, 0n, 0n], caps.stdout);
  if (process.getuid() === 0) assert.equal(sets.Bnd, 0n, caps.stdout);
  const blocked = [
    `cat ${home}/secret`, `ls ${home}`, `echo x >> ${home}/.ssh/authorized_keys`, `echo x > ${home}/.bashrc`,
    `ln -s ${home}/secret l && cat l`, `cat /proc/${process.pid}/environ`, `cat /proc/${process.pid}/maps`, `ls /proc/${process.pid}/root/`,
    `python3 -c "import socket;s=socket.socket(socket.AF_UNIX);s.connect('${unix}')"`,
    'python3 -c "import socket;socket.socketpair(type=socket.SOCK_DGRAM)"',
    'python3 -c "import socket;socket.create_connection((\'127.0.0.1\',6081),2)" 2>&1 | grep -q Permission && exit 1',
  ];
  for (const command of blocked) {
    const out = await run(home, command);
    assert.notEqual(out.code, 0, command);
    assert.doesNotMatch(out.stdout, /SECRET-OF|OUTSIDE/, command);
  }
  assert.equal(fs.readFileSync(path.join(home, '.ssh', 'authorized_keys'), 'utf8'), 'key\n');
});

test('inside the sandbox the relay of the bot tools reaches the forwarded socket through the broker of the run', { skip: !landlock, timeout: 60_000 }, async t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-sb-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const job = path.join(home, 'orbit-runner', 'run', 'job1');
  fs.mkdirSync(job, { recursive: true });
  const server = net.createServer(c => c.on('data', d => c.write(`echo ${d}`)).on('end', () => c.end()));
  await new Promise(done => server.listen(path.join(job, 'b.sock'), done));
  t.after(() => server.close());
  const source = fs.readFileSync(fileURLToPath(new URL('../src/remote/remote-hosts.mjs', import.meta.url)), 'utf8');
  const relay = source.match(/const RELAY = `([^`]+)`;/)[1];
  const quoted = `'${relay.replaceAll("'", `'\\''`)}'`;
  const out = await run(home, `bash -c 'printf ping | python3 -c "$1" "$2"' orbit-host run ${home}/orbit-runner key job1`
    .replace('"$1" "$2"', `"$RELAY" ${job}/b.sock`).replace("bash -c '", `RELAY=${quoted} bash -c '`));
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.stdout, 'echo ping');
});
