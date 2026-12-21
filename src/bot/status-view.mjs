// Compact live status message (Telegram HTML): title, one facts line, the agent's last words.
// No worktree paths or auto-generated branch ids: those are noise in a chat.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { t } from '../i18n.mjs';
import { CLAUDE_ALIASES } from '../agents/claude-models.mjs';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const oneLine = (s, max) => {
  const text = String(s ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
};

export function humanDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return t('{n} sec', { n: s });
  const m = Math.floor(s / 60);
  if (m < 60) return t('{n} min', { n: m });
  return t('{h} h {m} min', { h: Math.floor(m / 60), m: String(m % 60).padStart(2, '0') });
}

// "claude-opus-4-7-20260101" -> "Claude Opus 4.7"; unknown ids stay as they are.
export function prettyModel(id) {
  const raw = String(id || '').trim().replace(/\[.*\]$/, '');
  const m = raw.match(/^(?:claude-)?(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/i);
  if (m) return `Claude ${m[1][0].toUpperCase()}${m[1].slice(1).toLowerCase()} ${m[2]}${m[3] ? `.${m[3]}` : ''}`;
  const alias = raw.match(/^(opus|sonnet|haiku|fable)$/i);
  if (alias) return `Claude ${alias[1][0].toUpperCase()}${alias[1].slice(1).toLowerCase()}`;
  return oneLine(raw, 40);
}

// What the CLI really uses when no model was picked: Claude reports it itself (acc.model); Codex keeps it in its config.
let codexCache = null;
export function codexDefaults(home = os.homedir()) {
  if (codexCache && codexCache.home === home) return codexCache.value;
  const value = {};
  try {
    const text = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8');
    const top = text.split(/^\s*\[/m)[0];
    value.model = top.match(/^\s*model\s*=\s*"([^"]+)"/m)?.[1];
    value.effort = top.match(/^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m)?.[1];
  } catch {}
  codexCache = { home, value };
  return value;
}

// Alias ("opus") -> concrete id from the models config; any other id stays as is.
export const aliasTarget = id => CLAUDE_ALIASES[String(id || '').toLowerCase()] || id;

export function resolveModel({ agent, model, acc }) {
  const id = aliasTarget(model) || acc?.model || (agent?.id === 'codex' ? codexDefaults().model : '') || '';
  return id ? prettyModel(id) : t('default model');
}

export function resolveEffort({ agent, effort }) {
  if (!agent?.supportsEffort) return '';
  return effort || (agent.id === 'codex' ? codexDefaults().effort : '') || '';
}

// Branch only when a person chose it; auto topic ids and detached heads are hidden.
export function visibleBranch(branch) {
  const b = String(branch || '');
  if (!b || b === '—' || b.startsWith('detached ') || /^agy\/(?:topic|task)-[0-9a-f]{8,}/i.test(b) || /^agy\/[0-9a-f]{12,}/i.test(b)) return '';
  return oneLine(b, 32);
}

export function statusTitle({ topicTitle, displayTitle, prompt }) {
  const fromTopic = String(topicTitle || '').trim();
  if (fromTopic) return oneLine(fromTopic, 60);
  return oneLine(displayTitle || prompt || '', 60) || t('Task');
}

// Compact HTML status. `last` is the agent's latest words (or current action when it has none yet).
export function renderStatus({ title, project, agentName, model, effort, elapsedSec, branch, parallelTag = '', action = '', last = '', helpers = [], note = '' }) {
  const agentLabel = agentName ? agentName[0].toUpperCase() + agentName.slice(1) : '';
  const who = agentLabel && !String(model).toLowerCase().includes(agentLabel.toLowerCase()) ? `${agentLabel} ${model}`.trim() : model;
  const facts = [project, who, effort, humanDuration(elapsedSec)].filter(Boolean);
  const br = visibleBranch(branch);
  const lines = [`⏳ <b>${esc(title)}</b>${parallelTag ? ` ${esc(parallelTag)}` : ''}`, `🏎 ${facts.map(esc).join(' · ')}${br ? ` · 🌿 ${esc(br)}` : ''}`];
  if (action) lines.push(esc(oneLine(action, 120)));
  for (const h of helpers.slice(0, 4)) lines.push(`↳ ${esc(oneLine(h, 100))}`);
  if (note) lines.push(esc(oneLine(note, 160)));
  const tail = String(last || '').trim();
  if (tail) lines.push(`\n💬 ${esc(tail.length > 350 ? `…${tail.slice(-349).trimStart()}` : tail)}`);
  return lines.join('\n').slice(0, 3900);
}

// Plain one-line header for live replies of a long loop.
export function liveHeader({ title, project, elapsedSec }) {
  return `⏳ ${title} · ${project} · ${humanDuration(elapsedSec)}`;
}
