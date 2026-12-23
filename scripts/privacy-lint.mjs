import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const trees = new Set('deploy docs examples example lib public rtc runner scripts src test tests tma vast'.split(' '));
const ignored = /^(?:node_modules|dist|build|coverage|vendor|__pycache__|data|state|logs?|runtime|tmp|cache|sessions?|secrets?|credentials?|keys?|backups?|uploads?|storage|worktrees?)$/i;

export const localeFile = /^(?:src\/locales\/(?!en\/)|test\/ru\/|docs\/ru\/|docs\/SOUL\.default\.ru\.md$|src\/miniapp\/web\/locales\/)/;
export const hasNonEnglish = (line) => /[\u0400-\u04FF]/.test(line);

export function inScope(path) {
  const parts = path.split('/');
  const name = parts.pop();
  if (parts.length && !trees.has(parts[0])) return false;
  if (parts.some(part => part.startsWith('.') || ignored.test(part))) return false;
  if (name === '.env.example' || /^[\w-]+\.env\.example$/.test(name)) return true;
  if (name.startsWith('.') || /(?:^|\.)env(?:\.|$)/i.test(name)) return false;
  if (/^license(?:\.|$)/i.test(name)) return false;
  if (/^(?:credentials?|secrets?|tokens?|sessions?|users|state)(?:\.|$)/i.test(name) && !/\.(?:example\.json|[cm]?[jt]sx?|py|sh)$/.test(name)) return false;
  return /^(?:Dockerfile|Dockerfile\.dockerignore|ag|package\.json|requirements\.txt)$|\.(?:[cm]?[jt]sx?|py|sh|mdx?|rst|txt|css|html?|ya?ml|service|template|example|example\.json)$/i.test(name);
}

const nonIds = new Set([3_600_000, 86_400_000, 86_400_001, 4_000_000]); // timers and buffer sizes
const placeholders = /^(?:openai|anthropic-ai|google|botfather|username|botusername|your_\w+|orchestrator|media|keyframes|property|functools|playwright|unittest|param|returns?|type|typedef|example)$/i;
const fakeHandles = /^(?:(?:demo|one|another|other)_channel|another|elsewhere|test_channel)$/i;
const publicHost = /(?:^|\.)(?:example\.(?:com|org|net)|example|invalid|test|localhost|telegram\.org|t\.me|x\.com|twitter\.com|github\.com|githubusercontent\.com|npmjs\.(?:org|com)|nodejs\.org|python\.org|openai\.com|anthropic\.com|claude\.ai|google\.com|googleapis\.com|groq\.com|fish\.audio|vast\.ai|docker\.com|docker\.internal|mozilla\.org|w3\.org|shields\.io|keepachangelog\.com|semver\.org|contributor-covenant\.org|jsdelivr\.net|cloudflare\.com|youtube\.com|youtube-nocookie\.com|youtu\.be|fxtwitter\.com|vxtwitter\.com|brave\.com|tavily\.com|nodesource\.com)$/i;
const fake = /^(?:fake|test|example|dummy|fixture|placeholder|your)[_-]|^(.)\1+$/i;

// Private contour: names of the owner's private projects (from the bot state) must never appear in a distributable
// file. Read from ORBIT_STATE_FILE, else <repo>/data/state.json; a missing or unreadable state yields no needles.
export function privateProjectNeedles(file = process.env.ORBIT_STATE_FILE || join(root, 'data', 'state.json'), namesFile = process.env.ORBIT_PRIVATE_NAMES_FILE || join(root, 'data', 'private-names.txt')) {
  let names = [];
  try {
    const projects = JSON.parse(readFileSync(file, 'utf8'))?.privacy?.projects;
    names = Object.keys(projects && typeof projects === 'object' && !Array.isArray(projects) ? projects : {});
  } catch { /* no state: no project needles */ }
  // Local, never committed list (data/ is git-ignored): one private name per line (games, clients, people, domains,
  // chat ids...), '#' starts a comment. Matched as whole words, case-insensitive.
  try { names.push(...readFileSync(namesFile, 'utf8').split('\n').map(line => line.replace(/#.*/, '').trim())); } catch { /* optional */ }
  return [...new Set(names.filter(name => name.length >= 3))];
}
const escapeRe = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const mentionsPrivateProject = (line, names) => names.some(name => new RegExp(`(?<![\\p{L}\\p{N}_-])${escapeRe(name)}(?![\\p{L}\\p{N}_-])`, 'iu').test(line));

// Keep only rule names, never the matched text or surrounding source.
export function rulesFor(line, path = '', privateNames = []) {
  const rules = new Set();
  if (privateNames.length && mentionsPrivateProject(line, privateNames)) rules.add('private project');
  // Code and docs are English. Russian lives only in locale catalogs, their tests and the translated docs.
  if (hasNonEnglish(line) && !localeFile.test(path) && path !== 'README.md') rules.add('non-English text');
  const test = /^(?:tests?\/)|(?:\.test\.|\/test_)/.test(path);
  for (const [, handle] of line.matchAll(/(?:(?<![\w.])@|\bt\.me\/(?:s\/)?|(?<!['"])(?:channel|username)\s*[:=]\s*["'`]|^\s*[A-Z_]*(?:CHANNEL|USERNAME)=)([a-z][\w-]{3,31})\b/gi)) {
    if (!placeholders.test(handle) && !(test && fakeHandles.test(handle))) rules.add('personal handle');
  }
  for (const [, id] of line.matchAll(/(?<![\w-])(-?\d{7,13})\b/g)) {
    if (test && (Number(id) === -100_123_456_7890 || Number(id) === 12_345_678 || /^0+1?$/.test(id))) continue;
    if (nonIds.has(Number(id))) continue;
    if (id.length <= 10 || id.startsWith('-') || /(?:telegram|owner|chat|user|admin|channel|\btg\b)/i.test(line)) rules.add('Telegram ID');
  }
  for (const [match, host] of line.matchAll(/(?:\b(?:https?|wss?|ssh):\/\/|(?<![\w.-]))((?:[\w-]+\.)+[a-z]{2,24})\b/gi)) {
    if (host === 'console.info' || publicHost.test(host) || (test && /^(?:[ab]\.org|abc\.xyz|www\.site\.ru)$/i.test(host))) continue;
    if (match.includes('://') || /\.(?:com|org|net|ru|io|dev|cloud|xyz|online|site|tech|internal|local|co|me|cc|uk|pro|link|su|space|info|biz|eu)$/i.test(host)) rules.add('private host');
  }
  const paths = test ? line.replace(/\/projects\/(?:demo|app)\b/g, '') : line;
  if (/\/(?:root|(?:home|Users)\/(?!node\/)[\w.-]+)\/[\w.-]+|(?<![\w/])(?:~|\/srv|\/opt)?\/projects\/[\w.-]+|[a-z]:\\+Users\\+[\w.-]+\\+/i.test(paths)) rules.add('private path');
  for (const [, hex, named] of line.matchAll(/\b([a-f\d]{32})\b|(?:voice_?ids?|reference_?id)["']?\s*[:=]\s*["'`]?([\w-]{16,64})/gi)) {
    if (!fake.test(hex ?? named)) rules.add('voice ID');
  }
  for (const match of line.matchAll(/\b\d{5,12}:([\w-]{20,})|\b(?:sk[-_]|gsk_|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA)([\w-]{16,})|(?:token|api_?key|secret|password)["']?\s*[:=]\s*["'`]?([\w+/.=-]{16,})|\bBearer\s+([\w+/.=-]{16,})/gi)) {
    const value = match.slice(1).find(Boolean);
    if (fake.test(value) || value === 'local-vast-proxy' || (test && /^Private\w{10}$/.test(value))) continue;
    if (!/^(?:process\.env|config|env|credentials|Promise|secrets)\./i.test(value)) rules.add('token');
  }
  if (/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----/.test(line)) rules.add('private key');
  return [...rules];
}

export function scan(privateNames = privateProjectNeedles()) {
  const findings = [];
  function walk(dir) {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if ((!dir && !trees.has(entry.name)) || entry.name.startsWith('.') || ignored.test(entry.name)) continue;
        walk(path);
      } else if (entry.isFile() && inScope(path)) {
        const lines = readFileSync(join(root, path), 'utf8').split('\n');
        lines.forEach((line, i) => {
          for (const rule of rulesFor(line, path, privateNames)) findings.push(`${path}:${i + 1}: ${rule}`);
        });
      }
    }
  }
  try { walk(''); } catch { throw new Error('Privacy lint could not scan all source files'); }
  return findings;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const findings = scan();
  if (findings.length) {
    console.error(findings.join('\n'));
    process.exitCode = 1;
  }
}
