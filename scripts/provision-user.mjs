#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { readUsers, updateUsers, validateEndpoint, validateUsers } from '../src/gateway/tenant-registry.mjs';
import { applyEnvAliases } from '../src/brand.mjs';

const directories = ['projects', '.local', '.local/share', '.local/share/agy-bot',
  '.config', '.claude', '.codex', '.gemini'];
const usage = `Usage: provision-user.mjs [provision|configure] ID --apply [--default-agent AGENT] [--tma-port PORT --tma-domain DNS]
       provision-user.mjs deprovision ID --apply | status [ID] | doctor [ID]`;

function parse(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    apply: { type: 'boolean' }, 'default-agent': { type: 'string' },
    'tma-port': { type: 'string' }, 'tma-domain': { type: 'string' },
  } });
  if (/^\d+$/.test(positionals[0])) positionals.unshift('provision');
  const [command, id] = positionals;
  const readOnly = ['status', 'doctor'].includes(command);
  if ((!readOnly && !['provision', 'configure', 'deprovision'].includes(command)) ||
      positionals.length > 2 || (readOnly ? values.apply : !values.apply) ||
      ((!readOnly || id !== undefined) && (!/^[1-9]\d*$/.test(id) || Number(id) >= 2 ** 52))) {
    throw new Error(usage);
  }
  const port = values['tma-port'];
  if (port !== undefined && !/^[1-9]\d{3,4}$/.test(port)) throw new Error('Invalid tmaPort');
  const options = validateEndpoint({ tmaPort: port === undefined ? undefined : Number(port), tmaDomain: values['tma-domain'] });
  if ('default-agent' in values) options.defaultAgent = values['default-agent'];
  if (Object.keys(options).length ? readOnly || command === 'deprovision' : command === 'configure') throw new Error(usage);
  return { command, telegramId: id === undefined ? undefined : Number(id), options, readOnly };
}

function accounts(io) {
  return io.readFileSync('/etc/passwd', 'utf8').split('\n').filter(Boolean).map(line => {
    const [login, , uid, gid, , home, shell] = line.split(':');
    return { login, uid: Number(uid), gid: Number(gid), home, shell };
  });
}

function inspect(user, io) {
  const { uid, gid, home, admin } = user;
  const problems = [];
  const matching = accounts(io).filter(account => account.uid === uid);
  const [account] = matching;
  if (matching.length !== 1 || account.gid !== gid || account.home !== home) {
    problems.push('passwd: missing or ambiguous UID, GID or home mismatch');
  } else if (!admin && !['/usr/sbin/nologin', '/sbin/nologin', '/bin/false'].includes(account.shell)) {
    problems.push('passwd: expected a non-login shell');
  }
  if (!admin) {
    const groups = io.readFileSync('/etc/group', 'utf8').split('\n').map(line => line.split(':'));
    if (!groups.some(fields => Number(fields[2]) === gid)) problems.push('group: missing primary GID');
    if (account && groups.some(fields => Number(fields[2]) !== gid && fields[3]?.split(',').includes(account.login))) {
      problems.push('group: unexpected supplementary membership');
    }
  }
  const safe = new Set(['/']);
  const paths = [];
  for (let dir = home; dir !== '/'; dir = path.dirname(dir)) paths.unshift(dir);
  for (const relative of admin ? ['projects'] : directories) paths.push(path.join(home, relative));
  for (const dir of paths) {
    if (!safe.has(path.dirname(dir))) continue;
    const st = io.lstatSync(dir, { throwIfNoEntry: false });
    const ancestor = dir !== home && !dir.startsWith(home + '/');
    if (!st?.isDirectory()) problems.push(`${dir}: missing, symlink or not a directory`);
    else if (ancestor ? st.uid !== 0 || (st.mode & 0o022) : st.uid !== uid || st.gid !== gid) {
      problems.push(`${dir}: unsafe parent or wrong owner/group`);
    } else if (!ancestor && !(admin && dir !== home) && (st.mode & 0o7777) !== 0o700) {
      problems.push(`${dir}: expected mode 0700`);
    } else safe.add(dir);
  }
  return problems;
}

function addAccount(users, telegramId, options, io, run) {
  const login = `agy_${randomBytes(10).toString('hex')}`;
  const home = `/home/${login}`;
  const candidate = { telegramId, home, defaultAgent: 'agy', ...options };
  // Check all caller-controlled fields and collisions before invoking useradd.
  let placeholder = 1;
  const taken = new Set(users.flatMap(u => [u.uid, u.gid]));
  while (taken.has(placeholder)) placeholder++;
  validateUsers([...users, { ...candidate, uid: placeholder, gid: placeholder }]);
  const parent = io.lstatSync('/home');
  if (!parent.isDirectory() || parent.uid !== 0 || (parent.mode & 0o022) || io.lstatSync(home, { throwIfNoEntry: false })) {
    throw new Error('Unsafe /home or existing tenant directory');
  }
  const existing = accounts(io);
  const groups = io.readFileSync('/etc/group', 'utf8').split('\n').map(line => line.split(':'));
  if (users.some(u => !existing.some(a => a.uid === u.uid && a.gid === u.gid && a.home === u.home) ||
      !groups.some(fields => Number(fields[2]) === u.gid))) {
    throw new Error('Reserved account missing or changed; run doctor before provisioning');
  }
  run('/usr/sbin/useradd', ['--system', '--user-group', '--no-create-home', '--home-dir', home,
    '--shell', '/usr/sbin/nologin', login], { cwd: '/', env: { PATH: '/usr/sbin:/usr/bin:/bin' }, stdio: 'pipe' });
  try {
    const account = accounts(io).find(a => a.login === login);
    if (!account || account.home !== home || account.shell !== '/usr/sbin/nologin') throw new Error('passwd mismatch');
    const { uid, gid } = account;
    const next = validateUsers([...users, { ...candidate, uid, gid }]);
    // Keep the entire tree inaccessible until every child is ready. Never
    // follow or repair paths inside a pre-existing, tenant-controlled home.
    io.mkdirSync(home, { mode: 0o700 });
    for (const relative of directories) {
      const dir = path.join(home, relative);
      io.mkdirSync(dir, { mode: 0o700 });
      io.chownSync(dir, uid, gid);
    }
    io.chownSync(home, uid, gid);
    const problems = inspect(next.at(-1), io);
    if (problems.length) throw new Error(problems.join('; '));
    return next;
  } catch (error) {
    throw new Error(`Account ${login} needs manual inspection: ${error.message}`);
  }
}

export function lifecycle(args, { file, io = fs, run = execFileSync }) {
  const { command, telegramId, options, readOnly } = parse(args);
  if (readOnly) {
    const selected = readUsers(file, io).filter(u => telegramId === undefined || u.telegramId === telegramId);
    if (!selected.length && telegramId !== undefined) throw new Error('Unknown Telegram ID');
    return selected.map(u => ({ telegramId: u.telegramId, uid: u.uid, gid: u.gid, home: u.home,
      admin: !!u.admin, disabled: !!u.disabled, defaultAgent: u.defaultAgent ?? (u.admin ? 'agy' : 'claude'),
      ...validateEndpoint(u), ...(command === 'doctor' ? { problems: inspect(u, io) } : {}) }));
  }
  let created;
  try {
    updateUsers(file, users => {
      const user = users.find(u => u.telegramId === telegramId);
      if (!user) {
        if (command !== 'provision') throw new Error('Unknown Telegram ID');
        const next = addAccount(users, telegramId, options, io, run);
        created = next.at(-1).home;
        return next;
      }
      if (user.admin) throw new Error('Cannot manage admin via tenant CLI');
      if (command === 'deprovision') user.disabled = true;
      else if (user.disabled) throw new Error('Account disabled; identity remains reserved');
      else if (command === 'configure') Object.assign(user, options);
      else if (Object.entries(options).some(([key, value]) => user[key] !== value)) {
        throw new Error('Account exists with different settings; use configure');
      }
      return users;
    }, { create: command === 'provision', io });
  } catch (error) {
    if (created) throw new Error(`Check map and ${created} before retrying: ${error.message}`);
    throw error;
  }
  return [{ telegramId, command, disabled: command === 'deprovision' }];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.getuid?.() !== 0) throw new Error('Run as root on the bot host');
    process.umask(0o077);
    applyEnvAliases(process.env);
    const result = lifecycle(process.argv.slice(2), { file: process.env.AGY_USERS_FILE || '/etc/agy-bot/users.json' });
    console.log(JSON.stringify(result, null, 2));
    if (result.some(row => row.problems?.length)) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
