import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

// Check from the root down so a writable ancestor cannot swap the private
// directory. Never create through a symlink, including on first provisioning.
function checkParent(file, io, create = false) {
  if (!path.isAbsolute(file) || path.resolve(file) !== file || path.dirname(file) === '/') {
    throw new Error('Expected canonical absolute map path inside a private directory');
  }
  const parent = path.dirname(file);
  let dir = '/';
  for (const component of parent.slice(1).split('/')) {
    dir = path.join(dir, component);
    if (create && dir === parent && !io.lstatSync(dir, { throwIfNoEntry: false })) {
      io.mkdirSync(dir, { mode: 0o700 });
    }
    const st = io.lstatSync(dir);
    if (!st.isDirectory() || st.uid !== 0 || (st.mode & (dir === parent ? 0o077 : 0o022))) {
      throw new Error(`Unsafe map directory: ${dir}`);
    }
  }
}

export function readUsers(file, io = fs) {
  checkParent(file, io);
  const st = io.lstatSync(file);
  if (!st.isFile() || st.nlink !== 1 || st.uid !== 0 || (st.mode & 0o077)) {
    throw new Error('Mapping must be a private root-owned regular file');
  }
  return validateUsers(JSON.parse(io.readFileSync(file, 'utf8')));
}

// Only writers lock. Readers see either complete snapshot via atomic rename.
export function updateUsers(file, change, { create = false, io = fs } = {}) {
  checkParent(file, io, create);
  const lock = `${file}.lock`;
  io.mkdirSync(lock, { mode: 0o700 });
  try {
    const users = create && !io.lstatSync(file, { throwIfNoEntry: false }) ? [] : readUsers(file, io);
    const before = JSON.stringify(users);
    const next = validateUsers(change(users));
    if (JSON.stringify(next) === before) return;
    const tmp = `${file}.${randomUUID()}.tmp`;
    const fd = io.openSync(tmp, 'wx', 0o600);
    try {
      try {
        io.writeFileSync(fd, JSON.stringify(next, null, 2) + '\n');
        io.fsyncSync(fd);
      } finally { io.closeSync(fd); }
      io.renameSync(tmp, file);
    } catch (error) {
      io.unlinkSync(tmp);
      throw error;
    }
    const dir = io.openSync(path.dirname(file), 'r');
    try { io.fsyncSync(dir); } finally { io.closeSync(dir); }
  } finally { io.rmdirSync(lock); }
}

const agents = new Set(['agy', 'claude', 'codex', 'gemini']);
const osId = n => Number.isInteger(n) && n >= 0 && n < 0xffffffff;

function dnsName(value) {
  if (typeof value !== 'string' || value.length > 253 || !/^[a-zA-Z0-9.-]+$/.test(value)) {
    throw new Error('Invalid tmaDomain: expected a DNS name, not a URL');
  }
  const labels = value.toLowerCase().split('.');
  if (labels.length < 2 || !/^[a-z]/.test(labels.at(-1)) ||
      labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new Error('Invalid tmaDomain DNS labels');
  }
  return labels.join('.');
}

export function validateEndpoint({ tmaPort, tmaDomain }) {
  if (tmaPort === undefined && tmaDomain === undefined) return {};
  if (!Number.isInteger(tmaPort) || tmaPort < 1024 || tmaPort > 65535 || tmaDomain === undefined) {
    throw new Error('Expected tmaPort (1024–65535) and tmaDomain together');
  }
  return { tmaDomain: dnsName(tmaDomain), tmaPort };
}

// Pure schema validation. Authorization of the root exception, passwd and
// filesystem checks belong to the gateway. Never drop disabled reservations.
export function validateUsers(entries) {
  if (!Array.isArray(entries)) throw new Error('User mapping must be an array');
  const fields = new Set(['telegramId','uid','gid','home','defaultAgent','admin','disabled','tmaPort','tmaDomain']);
  const used = new Map();
  function reserve(field, value) {
    if (!used.has(field)) used.set(field, new Set());
    const values = used.get(field);
    if (values.has(value)) throw new Error(`Duplicate ${field}`);
    values.add(value);
  }
  const homes = new Set();
  const result = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Invalid user entry');
    if (Object.keys(entry).some(k => !fields.has(k))) throw Error('Unknown tenant field; do not put credentials in the registry');
    const { telegramId, uid, gid, home, admin } = entry;
    if (!Number.isSafeInteger(telegramId) || telegramId <= 0 || telegramId >= 2 ** 52) {
      throw new Error('Invalid telegramId');
    }
    for (const key of ['admin', 'disabled']) {
      if (Object.hasOwn(entry, key) && typeof entry[key] !== 'boolean') throw new Error(`Invalid ${key}`);
    }
    if (!osId(uid) || !osId(gid) || (admin ? uid !== 0 || gid !== 0 : !uid || !gid)) {
      throw new Error('Invalid uid/gid: only admin may use root');
    }
    if (typeof home !== 'string' || !path.isAbsolute(home) || path.resolve(home) !== home ||
        home === '/' || /[\x00-\x1f\x7f:]/.test(home)) throw new Error('Invalid home');
    if (Object.hasOwn(entry, 'defaultAgent') && !agents.has(entry.defaultAgent)) throw new Error('Invalid defaultAgent');
    reserve('telegramId', telegramId);
    reserve('uid', uid);
    reserve('gid', gid);
    reserve('home', home);
    homes.add(home);
    const user = { ...entry };
    const endpoint = validateEndpoint(entry);
    if (endpoint.tmaPort !== undefined) {
      if (admin) throw new Error('Admin cannot use a tenant endpoint');
      user.tmaDomain = endpoint.tmaDomain;
      reserve('tmaPort', user.tmaPort);
      reserve('tmaDomain', user.tmaDomain);
    }
    result.push(user);
  }
  for (const home of homes) {
    for (let parent = path.dirname(home); parent !== '/'; parent = path.dirname(parent)) {
      if (homes.has(parent)) throw new Error('Nested home directories');
    }
  }
  return result;
}
