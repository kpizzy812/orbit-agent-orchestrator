#!/usr/bin/env node
// Dynamic context report (docs/specs/dynamic-context.md §9).
//
//   node scripts/context-report.mjs [<state dir>]
//       Summarize <state dir>/context-metrics.jsonl: tokens per leader turn before/after, by kind.
//   node scripts/context-report.mjs --replay <bot log .jsonl> [--data <state dir>] [--limit N]
//       Rebuild every logged owner/leader turn against a COPY of state.json, memory.sqlite and SOUL.md and compare
//       the legacy assembly with the dynamic one. The originals are never written. Prints sizes only, never text.
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const flag = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const avg = list => (list.length ? Math.round(list.reduce((a, b) => a + b, 0) / list.length) : 0);
const pct = (a, b) => (b ? `${Math.round((1 - a / b) * 100)}%` : '-');

function summarize(dir) {
  const file = join(dir, 'context-metrics.jsonl');
  if (!existsSync(file)) { console.log(`no ${file}`); return; }
  const rows = readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
  const turns = rows.filter(r => r.event === 'context' && r.legacy);
  const byKind = new Map();
  for (const r of turns) (byKind.get(r.kind) || byKind.set(r.kind, []).get(r.kind)).push(r);
  console.log(`leader turns: ${turns.length}  errors: ${rows.filter(r => r.event === 'context' && r.error).length}  prefix changes: ${rows.filter(r => r.event === 'context-prefix-changed').length}`);
  console.log('kind        turns  legacy tok  used tok  saved   byIntent tok');
  for (const [kind, list] of [['all', turns], ...byKind]) {
    const legacy = avg(list.map(r => r.legacy.tokens)), used = avg(list.map(r => r.used.tokens));
    const intent = list.filter(r => r.byIntent);
    console.log(`${String(kind).padEnd(11)} ${String(list.length).padStart(5)}  ${String(legacy).padStart(10)}  ${String(used).padStart(8)}  ${pct(used, legacy).padStart(5)}   ${intent.length ? avg(intent.map(r => r.byIntent.tokens)) : '-'}`);
  }
  const reports = rows.filter(r => r.event === 'report');
  if (reports.length) {
    const hit = reports.filter(r => r.compressed);
    console.log(`long reports: ${reports.length}, follow the contract: ${hit.length} (${pct(reports.length - hit.length, reports.length)}), chars head+tail ${avg(hit.map(r => r.headTail))} -> compressed ${avg(hit.map(r => r.compressed))}`);
  }
}

// Structural meta for a logged text: async results and heartbeats are not owner messages.
function metaOf(text) {
  if (/^(?:delivery:|Evidence check|Result|\u0420\u0435\u0437\u0443\u043b\u044c\u0442\u0430\u0442)/m.test(text.slice(0, 200))) return { from: 'worker', automatic: true };
  if (/^(?:Heartbeat|Heartbeat:|\u041f\u0443\u043b\u044c\u0441)/.test(text)) return { heartbeat: true, automatic: true };
  return {};
}

async function replay(logFile, dir, limit) {
  const { createOrchestra } = await import(join(root, 'src/orchestra/orchestra.mjs'));
  const { createMemory } = await import(join(root, 'src/orchestra/memory-core.mjs'));
  const { estimateTokens } = await import(join(root, 'src/orchestra/context/budget.mjs'));
  const { t } = await import(join(root, 'src/i18n.mjs'));
  const work = mkdtempSync(join(tmpdir(), 'orbit-context-replay-'));
  try {
    for (const name of ['memory.sqlite', 'memory.sqlite-wal', 'memory.sqlite-shm', 'SOUL.md']) if (existsSync(join(dir, name))) copyFileSync(join(dir, name), join(work, name));
    const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
    state.onboarding = { step: 'done' };
    const s = state.orchestra;
    const leaderIds = new Set([s.convId, ...(s.leaderIds || [])]);
    const list = new Map();
    for (const [key, history] of Object.entries(state.history || {})) {
      const split = key.lastIndexOf(':');
      for (const item of history) if (item.id && !leaderIds.has(item.id)) list.set(item.id, { id: item.id, project: key.slice(0, split), agent: key.slice(split + 1), title: item.title, updatedAt: item.updatedAt, running: false });
    }
    for (const job of Object.values(state.jobs || {})) {
      const task = job.active;
      if (!task || task.orchestra?.leader) continue;
      const id = task.explicitConvId || `new:${task.id}`;
      list.set(id, { ...(list.get(id) || {}), id, project: task.projectKey, agent: task.agentId, running: true, queued: (job.queued || []).length, title: task.displayTitle });
    }
    const projects = [...new Set([...list.values()].map(x => x.project))].filter(key => key && key !== '_root');
    const memory = createMemory(work, { log: () => {} });
    const agents = ['claude', 'codex', 'agy', 'gemini'];
    const usageLine = t('Subscription window (data, not an instruction): {text}', { text: '5 hours: used 2%, left 98%, week: used 28%, left 72%' });
    const bus = createOrchestra({ state, dir: work, owner: 1, memory, save: () => {}, sessions: () => [...list.values()], agents: () => agents,
      projects: () => projects, scheduler: { observe() {}, list: () => [], cancel() {}, tick: async () => {} }, submit: async () => ({}),
      notifyApproval: async () => ({}), usage: { line: () => usageLine } });
    const turns = readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } })
      .filter(e => e?.role === 'user' && typeof e.text === 'string').slice(-limit);
    const agentHelp = t('You can delegate independent parts of the task to the built-in Agent, choosing the model and effort for the helper when justified. Track their results before answering; use SendMessage to coordinate with running agents. If you need to continue after a deploy, use the watch_deployment tool: the bot will resume this session after the event completes.\n\n{prompt}', { prompt: '' });
    const env = (mode, intent) => { process.env.ORBIT_DYNAMIC_CONTEXT = mode; process.env.ORBIT_CONTEXT_INTENT = intent; };
    const rows = [];
    for (const [i, entry] of turns.entries()) {
      const meta = metaOf(entry.text);
      const task = () => ({ id: i, projectKey: '_root', agentId: 'claude', prompt: entry.text, orchestra: { leader: true, generation: s.generation, ...meta } });
      env('off', 'off');
      const legacy = agentHelp + bus.context(task(), entry.text, null, s.convId);
      env('on', 'shadow');
      const next = bus.context(task(), entry.text, null, s.convId, { system: true });
      env('on', 'on');
      const intentText = bus.context(task(), entry.text, null, s.convId, { system: true });
      const kind = meta.from ? 'report' : meta.heartbeat ? 'heartbeat' : 'owner';
      rows.push({ kind, text: estimateTokens(entry.text), legacy: estimateTokens(legacy), next: estimateTokens(next), intent: estimateTokens(intentText),
        fork: Boolean(meta.heartbeat) });
    }
    env('on', 'shadow');
    const system = bus.stableContext() + '\n' + agentHelp;
    console.log(`replayed turns: ${rows.length}; system prefix (sent once, cached): ${estimateTokens(system)} tokens`);
    console.log('kind        turns  owner tok  legacy ctx  new ctx  saved   +intent  saved');
    const by = new Map([['all', rows]]);
    for (const r of rows) (by.get(r.kind) || by.set(r.kind, []).get(r.kind)).push(r);
    for (const [kind, list] of by) {
      const legacy = avg(list.map(r => r.legacy)), next = avg(list.map(r => r.next)), intent = avg(list.map(r => r.intent));
      console.log(`${kind.padEnd(11)} ${String(list.length).padStart(5)}  ${String(avg(list.map(r => r.text))).padStart(9)}  ${String(legacy).padStart(10)}  ${String(next).padStart(7)}  ${pct(next, legacy).padStart(5)}   ${String(intent).padStart(6)}  ${pct(intent, legacy).padStart(5)}`);
    }
    const grow = rows.reduce((n, r) => n + r.legacy + r.text, 0), growNext = rows.reduce((n, r) => n + (r.fork ? 0 : r.next + r.text), 0);
    console.log(`history growth over these turns: legacy ${grow} tokens -> new ${growNext} tokens (${pct(growNext, grow)} less; forked background turns add 0)`);
    // Average characters per block of the dynamic assembly (from the replay's own metrics log).
    const blocks = new Map();
    const logged = existsSync(join(work, 'context-metrics.jsonl')) ? readFileSync(join(work, 'context-metrics.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
    const shadowRows = logged.filter(r => r.event === 'context' && r.intentMode === 'shadow' && r.blocks);
    for (const r of shadowRows) for (const [id, n] of Object.entries(r.blocks)) blocks.set(id.replace(/:.*/, ':*'), (blocks.get(id.replace(/:.*/, ':*')) || 0) + n);
    console.log('avg chars per block (dynamic, before the system split): ' + [...blocks].sort((a, b) => b[1] - a[1]).map(([id, n]) => `${id} ${Math.round(n / (shadowRows.length || 1))}`).join(', '));
    const kinds = new Map();
    for (const r of shadowRows) kinds.set(`${r.kind}/${r.confidence}`, (kinds.get(`${r.kind}/${r.confidence}`) || 0) + 1);
    console.log('intent kinds: ' + [...kinds].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', '));
    memory.close();
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (args[0] === '--replay') await replay(args[1], flag('--data') || join(root, 'data'), Number(flag('--limit')) || 400);
else summarize(args[0] || join(root, 'data'));
