#!/usr/bin/env node
// What the disk rules of Orbit would remove, with sizes. Without --apply nothing is touched.
//   node scripts/disk-clean.mjs [copies] [tmp] [journals] [--apply] [--brief] [--data <bot data folder>]
//   node scripts/disk-clean.mjs --restore <session id>     put a packed journal back (before `claude --resume` in a terminal)
// The bot runs `tmp` and `journals` itself once a day. `copies` is only listed here: the bot, which knows what is running, cleans them.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { diskRoom, formatGb, heldByProcess, worktreeIdleMs, worktreeList, worktreesRoot } from '../src/agents/git-workspaces.mjs';
import { folderSize, inspectWorktree, scratchBudget, scratchSize, tidyWorktree } from '../src/agents/worktree-gc.mjs';
import { journalNames, projectPrefixes, removeStaleTmp, staleTmp } from '../src/agents/tmp-gc.mjs';
import { expiredJournals, oldJournals, packJournal, restoreJournal } from '../src/agents/journals.mjs';
import { diskTarget } from '../src/agents/disk-watch.mjs';

const args = process.argv.slice(2), what = [], claude = [], opt = {};
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--claude') claude.push(args[++i]);
  else if (['--cache', '--projects', '--data', '--restore', '--log', '--keep-days'].includes(args[i])) opt[args[i].slice(2)] = args[++i];
  else if (['--apply', '--brief'].includes(args[i])) opt[args[i].slice(2)] = true;
  else if (['copies', 'tmp', 'journals'].includes(args[i])) what.push(args[i]);
  else { console.error(`Unknown argument: ${args[i]}`); process.exit(2); }
}
const run = what.length ? what : ['copies', 'tmp', 'journals'];
const dirs = claude.length ? claude : [path.join(os.homedir(), '.claude')];
const projects = opt.projects || path.join(os.homedir(), 'projects');
const size = (bytes) => (bytes < 1024 ** 3 ? `${Math.round(bytes / 1024 ** 2)} MB` : formatGb(bytes));
const days = (at) => `${((Date.now() - at) / 86400e3).toFixed(1)} d`;
const sum = (rows) => rows.reduce((all, r) => all + r.bytes, 0);
const say = (line) => { if (!opt.brief) console.log(line); };
// Every removed entry by name, one JSON line each.
const note = (what, row) => { if (opt.log) fs.appendFileSync(opt.log, `${JSON.stringify({ at: new Date().toISOString(), what, path: row.path || row.file, bytes: row.bytes })}\n`, { mode: 0o600 }); };
const keepDays = Number(opt['keep-days'] ?? 90);
const would = opt.apply ? 'removed' : 'would be removed';
const pool = async (items, n, work) => { const left = [...items]; await Promise.all(Array.from({ length: n }, async () => { while (left.length) await work(left.shift()); })); };

if (opt.restore) {
  let back = false;
  for (const dir of dirs) back = await restoreJournal(dir, opt.restore) || back;
  console.log(back ? 'The journal is back in place.' : 'No packed journal of this session.');
  process.exit(back ? 0 : 1);
}

let total = 0;
if (run.includes('copies') && opt.apply) { console.error('copies are cleaned by the bot only (ORBIT_DISK_CLEAN=on)'); process.exit(2); }
if (run.includes('copies')) {
  // Folders of running, queued and paused work, from the saved state of the bot.
  let state = null;
  try { state = JSON.parse(fs.readFileSync(path.join(opt.data || path.join(projects, 'agy-bot', 'data'), 'state.json'), 'utf8')); } catch {}
  if (!state) say('The state of the bot was not found (--data): only folders held by a process count as busy.');
  const inUse = new Set(), pauses = JSON.stringify(state?.quotaPauses || {}) + JSON.stringify(state?.limitQueue || {});
  for (const job of Object.values(state?.jobs || {})) for (const task of [job.active, job.steer, ...(job.queued || [])]) inUse.add(task?.workdir);
  const root = fs.existsSync(worktreesRoot()) ? fs.realpathSync(worktreesRoot()) + path.sep : null, trees = [];
  for (const name of root ? fs.readdirSync(projects) : []) {
    const base = path.join(projects, name);
    if (!fs.existsSync(path.join(base, '.git'))) continue;
    for (const tree of worktreeList(base)) if (tree.dir.startsWith(root) && !trees.some((x) => x.dir === tree.dir)) trees.push({ ...tree, base });
  }
  const rows = [];
  await pool(trees, 4, async (tree) => {
    const busy = inUse.has(tree.dir) || pauses.includes(tree.dir) || await heldByProcess(tree.dir);
    const scratch = await scratchSize(tree.dir);
    const row = { dir: path.relative(root, tree.dir), scratch, busy, bytes: 0, names: [], idle: worktreeIdleMs(tree.dir) };
    if (!busy) { row.state = (await inspectWorktree(tree.base, tree.dir)).state; Object.assign(row, await tidyWorktree(tree.dir, { dry: true })); row.whole = row.state === 'clean' ? await folderSize(tree.dir) || 0 : 0; }
    rows.push(row);
  });
  rows.sort((a, b) => b.bytes - a.bytes || b.scratch - a.scratch);
  say(`\n== Working copies: scratch, frames, builds, node_modules of finished tasks ==`);
  for (const r of rows.filter((x) => !x.busy)) say(`${size(r.bytes).padStart(8)}  ${r.dir}  [${r.state}, idle ${(r.idle / 3600e3).toFixed(0)} h]  ${r.names.join(', ')}${r.whole ? `  <- nothing unsaved: the whole copy goes, ${size(r.whole)}` : ''}`);
  say(`\n== Running or waiting: not touched; over the budget of ${size(scratchBudget())} the task is told ==`);
  for (const r of rows.filter((x) => x.busy)) say(`${size(r.scratch || 0).padStart(8)}  ${r.dir}${r.scratch > scratchBudget() ? '  <- over budget' : ''}`);
  console.log(`Copies: ${size(sum(rows))} would be removed from ${rows.filter((r) => r.bytes).length} finished ones.`);
  const whole = rows.filter((r) => r.whole);
  if (whole.length) console.log(`Of them ${whole.length} hold nothing unsaved and go as a whole: ${size(whole.reduce((all, r) => all + r.whole, 0))} instead of ${size(sum(whole))}.`);
  total += sum(rows.filter((r) => !r.whole)) + whole.reduce((all, r) => all + r.whole, 0);
}
// Before the journals are packed: the names of /tmp are read from them.
if (run.includes('tmp')) {
  const names = await journalNames(dirs.map((d) => path.join(d, 'projects')), { cache: opt.cache });
  const repos = fs.existsSync(projects) ? fs.readdirSync(projects).map((n) => path.join(projects, n)) : [];
  const { stale, kept } = await staleTmp({ names, prefixes: await projectPrefixes(repos) });
  say('\n== /tmp: made by our tasks, untouched for 3 days, open in no process ==');
  for (const r of stale.slice(0, 25)) say(`${size(r.bytes).padStart(8)}  ${r.path}  ${days(r.newest)}  (${r.by})`);
  if (stale.length > 25) say(`          and ${stale.length - 25} more, ${size(sum(stale.slice(25)))}`);
  for (const why of ['unknown', 'git', 'source', 'used', 'special']) {
    const rows = kept.filter((r) => r.why === why);
    if (rows.length) say(`stays, ${why}: ${rows.length}, ${size(sum(rows))}; largest: ${rows.slice(0, 5).map((r) => `${r.path} ${size(r.bytes)}`).join(', ')}`);
  }
  const done = opt.apply ? await removeStaleTmp(stale, { onRemoved: (row) => note('tmp', row) }) : { removed: stale.length, bytes: sum(stale) };
  console.log(`/tmp: ${size(done.bytes)} ${would}, ${done.removed} entries.`);
  total += done.bytes;
}
if (run.includes('journals')) {
  for (const dir of dirs) {
    const rows = await oldJournals(dir);
    let freed = 0, count = 0;
    if (opt.apply) for (const row of rows) {
      try { const bytes = await packJournal(dir, row); freed += bytes; if (bytes) { count++; note('journal-packed', row); } } catch (err) { console.error(`Journal ${row.id}: ${err.message}`); }
    }
    say(`\n== Session journals silent for 3 days: packed, not deleted ==`);
    for (const r of rows.slice(0, 10)) say(`${size(r.bytes).padStart(8)}  ${r.folder.slice(-60)}/${r.id}  ${days(r.newest)}`);
    if (rows.length > 10) say(`          and ${rows.length - 10} more`);
    console.log(`Journals in ${dir}: ${opt.apply ? `${count} packed, ${size(freed)} freed` : `${rows.length} would be packed, ${size(sum(rows))} now`}.`);
    const expired = await expiredJournals(dir, { keepMs: keepDays * 86400e3 });
    if (opt.apply) for (const row of expired) { fs.rmSync(row.file, { force: true }); note('journal-expired', row); }
    if (expired.length) console.log(`Packed journals silent for ${keepDays} days: ${expired.length}, ${size(sum(expired))} ${would}.`);
  }
}
const room = diskRoom();
say(`\nDisk: ${Math.round(room.used * 100)} % used, ${size(room.free)} free. Target: at most ${Math.round(diskTarget() * 100)} %. Heavy tasks start from ${size(room.heavyMin)} free, new copies from ${size(room.min)}.`);
if (run.length > 1 && !opt.apply) say(`Copies and /tmp together: ${size(total)}.`);
