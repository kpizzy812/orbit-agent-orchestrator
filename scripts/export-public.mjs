#!/usr/bin/env node
// Build a clean tree for the public repo from COMMITTED files only (git ls-files), so local
// uncommitted notes never leak. Never pushes and never creates a remote. Usage:
//   node scripts/export-public.mjs <emptyOutDir>            plain tree
//   node scripts/export-public.mjs <emptyOutDir> --git      FIRST publication only: git init + one initial commit
//   node scripts/export-public.mjs --sync <publicRepoDir>   later updates: an ordinary commit on top of the existing
//                                                           public repo (its history, PRs and contributions are kept)
// Same privacy/secret checks in every mode. `.orbit-sync.json` (path -> sha256 of the last synced export) lets --sync
// tell upstream changes from changes made in the public repo; it never overwrites those (see docs/architecture.md).
// Public name lives in scripts/public-repo.json (override: PUBLIC_REPO_NAME, PUBLIC_REPO_OWNER, PUBLIC_REPO_TITLE).
// Optional: PRIVATE_NEEDLES_FILE=/path (one private string per line) fails the export on any match.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { applyPublicName, publicRepo } from './public-repo.mjs';
import { fileURLToPath } from 'node:url';
import { rulesFor, localeFile, privateProjectNeedles, mentionsPrivateProject } from './privacy-lint.mjs';

const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const args = process.argv.slice(2);
const withGit = args.includes('--git');
const syncMode = args.includes('--sync');
const target = args.find((a) => !a.startsWith('--'));
const dest = resolve(target || '');
if (!target || dest === root || dest.startsWith(root + '/') || (withGit && syncMode)) {
  console.error('usage: export-public.mjs <emptyOutDir> [--git] | --sync <publicRepoDir>   (directories outside this repo)'); process.exit(2);
}
if (!syncMode && existsSync(dest) && readdirSync(dest).length) { console.error('outDir must be empty'); process.exit(2); }
// --sync builds into a throw-away staging dir first and only then touches the public repo.
const out = syncMode ? mkdtempSync(join(tmpdir(), 'orbit-sync-')) : dest;
const MANIFEST = '.orbit-sync.json';
const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const GIT_ID = ['-c', 'user.name=Orbit', '-c', 'user.email=noreply@users.noreply.github.com', '-c', 'commit.gpgsign=false'];

// Never exported: owner notes and local state. Public docs replace README/LICENSE-adjacent files.
// Root bot.mjs/gateway.mjs/notify-hook.mjs are thin compatibility entry points (systemd units, agent hooks) and ARE exported.
const EXCLUDE = [/^docs\/(memory|orchestration-plan|scheduler|voice|client-first-run-acceptance)\.md$/, /^docs\/public\//, /^tmp\//, /^data\//,
  /^\.claude\//, /^deploy\/users\.json$/, 
  /^docs\/ru\/(?:deploy-git|deploy-private|client-first-run-acceptance|owner-queue)\.md$/];  // private operations docs; Russian locale files are public
// Public file -> private source. The private README stays the owner's; the public one is written for newcomers.
const OVERLAY = { 'README.md': 'docs/public/README.md', 'docs/architecture.md': 'docs/public/ARCHITECTURE-public.md' };
const SECRETS = [/\b\d{8,10}:[\w-]{30,}\b/, /\b(?:sk-|gsk_|ghp_|github_pat_|xox[bp]-|AKIA)[\w-]{16,}/, /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/];

const files = execFileSync('git', ['ls-files', '-z'], { cwd: root }).toString().split('\0').filter(Boolean)
  .filter((f) => !EXCLUDE.some((re) => re.test(f)) && !(f in OVERLAY));
mkdirSync(out, { recursive: true });
for (const f of files) { mkdirSync(dirname(join(out, f)), { recursive: true }); cpSync(join(root, f), join(out, f)); }
for (const [dst, src] of Object.entries(OVERLAY)) { mkdirSync(dirname(join(out, dst)), { recursive: true }); cpSync(join(root, src), join(out, dst)); }

// One place decides the public name: replace placeholders and patch package.json.
const repo = publicRepo(root);
const BINARY = /\.(png|jpe?g|gif|webp|ico|woff2?)$/i;   // copied byte for byte, never decoded or scanned as text
const textFile = (f) => !BINARY.test(f);
for (const f of [...files, ...Object.keys(OVERLAY)]) {
  if (!textFile(f)) continue;
  const path = join(out, f);
  const text = readFileSync(path, 'utf8');
  const next = f === 'package.json' ? applyPublicName.packageJson(text, repo) : applyPublicName.text(text, repo);
  if (next !== text) writeFileSync(path, next);
}

// Verify the exported tree. Report file:line and kind only, never values.
const needles = process.env.PRIVATE_NEEDLES_FILE ? readFileSync(process.env.PRIVATE_NEEDLES_FILE, 'utf8').split('\n').filter((n) => n.length >= 5) : [];
const privateNames = privateProjectNeedles();   // private-contour project names, from the bot state when present
const problems = [];
for (const f of [...files, ...Object.keys(OVERLAY)]) {
  if (BINARY.test(f)) continue;
  const lines = readFileSync(join(out, f), 'utf8').split('\n');
  lines.forEach((line, i) => {
    if (!/^(scripts\/(export-public|public-repo)\.mjs|test\/export-public\.test\.mjs)$/.test(f) && /vps-agent-bot|github\.com\/[\w.-]+\/agy-bot|\{\{REPO_\w+\}\}/i.test(line)) problems.push(`${f}:${i + 1}: old repo name or unreplaced placeholder`);
    if (SECRETS.some((re) => { const m = line.match(re); return m && !/^(?:sk-)?Private\w{6,}/.test(m[0]) && !/test\//.test(f) || (m && !/sk-Private/.test(m[0])); })) problems.push(`${f}:${i + 1}: secret pattern`);
    if (/[\u0400-\u04FF]/.test(line) && !localeFile.test(f) && !/^scripts\/(privacy-lint|export-public)\.mjs$|^test\/(privacy-lint|export-public)\.test\.mjs$/.test(f)) problems.push(`${f}:${i + 1}: non-English text (Cyrillic)`);
    if (needles.some((n) => line.includes(n))) problems.push(`${f}:${i + 1}: private value`);
    if (privateNames.length && mentionsPrivateProject(line, privateNames)) problems.push(`${f}:${i + 1}: private project name`);
  });
}
if (problems.length) { rmSync(out, { recursive: true, force: true }); console.error(problems.join('\n')); process.exit(1); }
const exported = [...files, ...Object.keys(OVERLAY)];
const exportedHashes = Object.fromEntries(exported.map((f) => [f, sha(join(out, f))]));
if (syncMode) { try { syncInto(dest); } finally { rmSync(out, { recursive: true, force: true }); } process.exit(process.exitCode || 0); }
writeFileSync(join(out, MANIFEST), JSON.stringify({ version: 1, files: exportedHashes }, null, 2) + '\n');
if (withGit) {
  // Fixed generic identity and local config only: no personal name or e-mail, no remote.
  const git = (...a) => execFileSync('git', [...GIT_ID, ...a], { cwd: out, stdio: 'pipe' }).toString();
  git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-q', '-m', 'Initial public release');
  const count = git('rev-list', '--count', 'HEAD').trim(), remotes = git('remote').trim();
  if (count !== '1' || remotes) { console.error('unexpected git state in export'); process.exit(1); }
}
console.log(`exported ${files.length + 4} files to ${out}. ${withGit ? `Initial commit created; no remote, nothing pushed (name: ${repo.name}). Later updates: --sync.` : 'Use --git for the first publication, --sync for later updates.'}`);

// Apply the new export onto an existing public repo as one ordinary commit. Three-way per file:
// base = hash recorded at the last sync, new = this export, pub = the public repo now.
// A file changed in the public repo (a merged PR) is never overwritten: if only the public side changed it
// is kept and reported; if both changed, nothing is applied and the conflict is reported.
function syncInto(repoDir) {
  const git = (...a) => execFileSync('git', [...GIT_ID, ...a], { cwd: repoDir, stdio: 'pipe' }).toString();
  if (!existsSync(join(repoDir, '.git')) || lstatSync(join(repoDir, '.git')).isSymbolicLink()) throw new Error('--sync needs the root of an existing git clone of the public repo');
  if (git('status', '--porcelain').trim()) throw new Error('public repo has uncommitted changes; commit or stash them first');
  if (!existsSync(join(repoDir, MANIFEST))) throw new Error(`public repo has no ${MANIFEST}: it was not created by this export (use --git for the first publication)`);
  const base = JSON.parse(readFileSync(join(repoDir, MANIFEST), 'utf8')).files || {};
  const nextManifest = { ...base };
  const apply = [], conflicts = [], publicOnly = [];
  for (const f of new Set([...Object.keys(base), ...exported])) {
    const b = base[f] ?? null, n = exportedHashes[f] ?? null;
    const pubPath = join(repoDir, f);
    const p = existsSync(pubPath) && !lstatSync(pubPath).isDirectory() ? sha(pubPath) : null;
    if (n === b) { if (p !== b) publicOnly.push(f); continue; }          // upstream unchanged: keep whatever the public repo has
    if (p === n) { if (n === null) delete nextManifest[f]; else nextManifest[f] = n; continue; }   // already identical
    if (p === b) { apply.push(f); continue; }                              // public side untouched: take upstream
    conflicts.push(f);
  }
  if (conflicts.length) {
    console.error(`Sync aborted, nothing changed. Changed on both sides (merge by hand or port the public change upstream first):\n${conflicts.map((f) => `  ${f}`).join('\n')}`);
    process.exitCode = 3; return;
  }
  for (const f of apply) {
    const pubPath = join(repoDir, f);
    if (exportedHashes[f] == null) { rmSync(pubPath, { force: true }); delete nextManifest[f]; }
    else { mkdirSync(dirname(pubPath), { recursive: true }); cpSync(join(out, f), pubPath); nextManifest[f] = exportedHashes[f]; }
  }
  writeFileSync(join(repoDir, MANIFEST), JSON.stringify({ version: 1, files: nextManifest }, null, 2) + '\n');
  git('add', '-A');
  const changed = git('status', '--porcelain').trim().split('\n').filter(Boolean).length;
  if (changed) git('commit', '-q', '-m', `Sync from upstream (${apply.length} file${apply.length === 1 ? '' : 's'})`);
  console.log(changed ? `Synced ${apply.length} file(s) as one ordinary commit on top of the existing history. Not pushed.` : 'Already up to date, nothing to commit.');
  if (publicOnly.length) console.log(`Changed only in the public repo (kept; port upstream so the next sync does not diverge):\n${publicOnly.map((f) => `  ${f}`).join('\n')}`);
}
