#!/usr/bin/env node
// Extra machines for agent sessions (docs/specs/multi-host.md).
//   node scripts/hosts.mjs [check]          read-only: load, disk, what is missing
//   node scripts/hosts.mjs install <id>     claude (a copy of this machine's binary) and node into the runner folder
// Nothing else is written there, and no token is copied: it is sent with each run.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { loadEnv } from '../src/config.mjs';
import { appPath } from '../src/paths.mjs';
import { findBinary } from '../src/agents/agents.mjs';
import { parseHosts } from '../src/remote/hosts.mjs';
import { createRemoteHosts, remoteCommand, sshArgs } from '../src/remote/remote-hosts.mjs';

const env = { ...loadEnv(appPath('.env')), ...process.env };
const config = parseHosts(env), sshBin = env.ORBIT_SSH_BIN || 'ssh';
for (const error of config.errors) { console.error(error); process.exitCode = 1; }
const service = createRemoteHosts({ config, getState: () => ({}), sshBin });
const [cmd = 'check', id] = process.argv.slice(2);

async function check(only) {
  if (!config.hosts.length) console.log('No hosts: set ORBIT_HOSTS in .env');
  for (const row of await service.snapshot()) {
    if (only && row.id !== only) continue;
    const p = row.probe;
    console.log(`${row.id}: ${row.refusal ? `NOT READY (${row.refusal})` : 'ready'}${p ? `; load ${p.load}/${p.cores} cores, ${p.memMb} MB free, disk ${p.diskPct}%${p.claude ? `, claude ${p.claude}` : ''}` : ''}`);
    if (row.refusal) process.exitCode = 1;
  }
}

if (cmd === 'check') await check();
else if (cmd === 'install' && config.hosts.some(h => h.id === id)) {
  const host = config.hosts.find(h => h.id === id), probe = await service.probe(host);
  // A new folder has no claude yet; with RUN_AS the probe already reports the session uid.
  if (!probe || !(probe.uid > 0)) { console.error(`${id}: ${probe ? 'the ssh user is root; use a separate user' : 'unreachable'}`); process.exit(1); }
  const bin = findBinary(env.CLAUDE_BIN || 'claude');
  if (!bin) { console.error('claude is not installed on this machine'); process.exit(1); }
  const child = spawn(sshBin, [...sshArgs(host), remoteCommand(host, 'install')], { stdio: ['pipe', 'inherit', 'inherit'] });
  child.stdin.on('error', () => {});
  fs.createReadStream(fs.realpathSync(bin)).pipe(child.stdin);
  const code = await new Promise(done => { child.once('close', done); child.once('error', () => done(1)); });
  if (code) process.exit(code);
  const node = spawn(sshBin, [...sshArgs(host), remoteCommand(host, 'node', [process.version])], { stdio: ['ignore', 'inherit', 'inherit'] });
  if (await new Promise(done => { node.once('close', done); node.once('error', () => done(1)); })) process.exit(1);
  await service.probe(host, { fresh: true });
  await check(id);
} else { console.error('usage: hosts.mjs [check] | install <id>'); process.exitCode = 2; }
