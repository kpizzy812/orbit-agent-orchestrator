import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// A fake `ssh` runs the command on this machine with another HOME, so the real host script and real git are tested.
export const FAKE_CLAUDE = `#!/usr/bin/env python3
import json, os, signal, subprocess, sys, time
if '--version' in sys.argv: print('9.9.9 (fake)'); sys.exit()
sid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
say = lambda o: print(json.dumps(o), flush=True)
d = os.path.join(os.environ['CLAUDE_CONFIG_DIR'], 'projects', 'x'); os.makedirs(d, exist_ok=True)
open(os.path.join(d, sid + '.jsonl'), 'a').write(json.dumps({'cwd': os.getcwd()}) + '\\n')
sh = lambda c: subprocess.run(c, shell=True, check=True, stdout=subprocess.DEVNULL)
say({'type': 'system', 'session_id': sid, 'cwd': os.getcwd(), 'args': sys.argv[1:], 'token': os.environ.get('CLAUDE_CODE_OAUTH_TOKEN'),
     'leak': os.environ.get('MASTER_SECRET'), 'cpus': len(os.sched_getaffinity(0)), 'status': subprocess.getoutput('git status --porcelain'), 'branch': subprocess.getoutput('git branch --show-current')})
for line in sys.stdin:
    text = json.loads(line)['message']['content']
    said = text.split('\\n') # the bot puts its context before the words of the user
    for cmd in said:
        if cmd.startswith('sh '): sh(cmd[3:])
    if 'hang' in said:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        subprocess.Popen(['setsid', 'sleep', '300'])
        say({'type': 'hanging'}); time.sleep(300)
    if 'bridge' in said:
        cfg = json.loads(sys.argv[sys.argv.index('--mcp') + 1])
        p = subprocess.run([cfg['command'], *cfg['args']], input=b'hello', stdout=subprocess.PIPE); say({'type': 'bridge', 'out': p.stdout.decode()})
    for cmd in said:
        if cmd.startswith('send '):
            cfg = list(json.loads(sys.argv[sys.argv.index('--mcp-config') + 1])['mcpServers'].values())[0]
            p = subprocess.Popen([cfg['command'], *cfg['args']], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
            p.stdin.write((json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call', 'params': {'name': 'send_files', 'arguments': {'files': [{'path': os.path.join(os.getcwd(), cmd[5:])}]}}}) + '\\n').encode()); p.stdin.flush()
            text = p.stdout.readline().decode(); p.kill()
    say({'type': 'result', 'session_id': sid, 'result': 'REMOTE ' + os.getcwd() + ' ' + text[-600:] + (' RESUMED' if '--resume' in sys.argv else '')})
sys.exit(7 if '--fail' in sys.argv else 0)
`;
export function fakeHost(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-rh-')));
  t.after(() => { spawnSync('pkill', ['-KILL', '-f', dir]); fs.rmSync(dir, { recursive: true, force: true }); });
  const remote = path.join(dir, 'h'), bin = path.join(dir, 'bin'), root = path.join(remote, 'orbit-runner');
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true }); fs.mkdirSync(bin);
  const script = (file, text) => fs.writeFileSync(file, text, { mode: 0o755 });
  script(path.join(root, 'bin', 'claude'), FAKE_CLAUDE);
  script(path.join(bin, 'id'), '#!/bin/sh\necho 1001\n');
  script(path.join(bin, 'nproc'), '#!/bin/sh\necho 2\n');
  script(path.join(bin, 'cut'), '#!/bin/sh\ncase "$*" in */proc/loadavg*) echo 0.50 ;; *) exec /usr/bin/cut "$@" ;; esac\n'); // not the load of the test machine
  // Like the real client: the command runs in a session of its own, killing the client only closes its pipes.
  script(path.join(dir, 'ssh'), `#!/usr/bin/env python3
import os, subprocess, sys, threading
D = ${JSON.stringify(dir)}
a = sys.argv[1:]
open(D + '/ssh.log', 'a').write(' '.join(a) + '\\n')
if os.path.exists(D + '/down'): sys.stderr.write('connect: no route\\n'); sys.exit(255)
fwd = None
while a and a[0].startswith('-'):
    if a[0] == '-R': fwd = a[1]
    a = a[2:] if a[0] in ('-R', '-o') else a[1:]
if fwd:
    if os.path.exists(D + '/noforward'): sys.exit(255)
    os.symlink(*reversed(fwd.split(':')))
p = subprocess.Popen(['/bin/bash', '-c', ' '.join(a[1:])], stdin=subprocess.PIPE, stdout=subprocess.PIPE, start_new_session=True,
    env={'HOME': ${JSON.stringify(remote)}, 'PATH': ${JSON.stringify(`${bin}:/usr/bin:/bin`)}})
def up():
    while True:
        b = os.read(0, 65536)
        if not b: break
        try: p.stdin.write(b); p.stdin.flush()
        except OSError: return
    p.stdin.close()
threading.Thread(target=up, daemon=True).start()
while True:
    b = os.read(p.stdout.fileno(), 65536)
    if not b: break
    while b: b = b[os.write(1, b):]
os._exit(p.wait())
`);
  return { dir, remote, root, sshBin: path.join(dir, 'ssh') };
}
