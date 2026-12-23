import { randomBytes } from 'node:crypto';
import { t } from '../i18n.mjs';

// Owner-granted, time-limited, per-project READ-ONLY permissions that replace a button for routine reading
// ("read the game DB copy for tickets", "read logs"). A scope is never an approval: it does not satisfy the
// approval filter and never allows writes, push, merge, deploy, restarts or messages to people.
// Only the leader attaches a scope to a delegate/send hop; it is re-checked when the worker prompt is built and
// by the orchestra_scope tool. See docs/specs/frictionless-approvals.md, section 5.

const HOUR = 3_600_000;
const MAX_RECORDS = 50;
export const SCOPE_KINDS = Object.freeze({
  logs: 'read service and application logs',
  'db-copy': 'read a backup or a copy of the project database (never the live database)',
  backups: 'read backup files',
});
const kindText = kind => t(SCOPE_KINDS[kind]);
const until = at => new Date(at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

export function createScopes({ s, owner, now, save, projects = () => [] }) {
  const records = () => s.scopes || []; // reading never creates state
  const live = (x, at = now()) => !x.revokedAt && x.expiresAt > at;
  function prune() {
    const at = now();
    const kept = records().filter(x => live(x, at) || at - Math.max(x.revokedAt || 0, x.expiresAt) < 7 * 24 * HOUR);
    s.scopes = kept.slice(-MAX_RECORDS);
  }
  function grant({ kind, project, hours = 24, actor, note = '' }) {
    if (actor !== owner) throw new Error(t('Owner only.'));
    if (!Object.hasOwn(SCOPE_KINDS, kind)) throw new Error(t('Unknown scope. Available: {kinds}.', { kinds: Object.keys(SCOPE_KINDS).join(', ') }));
    if (project !== '*' && !projects().includes(project)) throw new Error(t('Unknown project {project}.', { project }));
    if (!Number.isInteger(hours) || hours < 1 || hours > 720) throw new Error(t('Hours: a whole number from 1 to 720.'));
    prune();
    const at = now();
    const record = { id: randomBytes(4).toString('hex'), kind, project, grantedAt: at, expiresAt: at + hours * HOUR, uses: 0,
      note: String(note).replace(/[\p{Cc}\p{Cf}]+/gu, ' ').slice(0, 120) };
    s.scopes = [...records(), record];
    save();
    return record;
  }
  function revoke(id, actor) {
    if (actor !== owner) throw new Error(t('Owner only.'));
    const at = now();
    const hit = records().filter(x => live(x, at) && (id === 'all' || x.id === id));
    for (const x of hit) x.revokedAt = at;
    if (hit.length) save();
    return hit.length;
  }
  // The live grant that covers a project for a kind, if any.
  const active = (project, kind) => records().find(x => live(x) && x.kind === kind && (x.project === project || x.project === '*')) || null;
  // Re-check a scope reference carried by a task: still live, same kind, still covering the task's project.
  function check(ref, project) {
    if (!ref || typeof ref !== 'object') return null;
    const x = records().find(r => r.id === ref.id);
    return x && live(x) && x.kind === ref.kind && (x.project === '*' || x.project === project) && ref.project === project ? x : null;
  }
  function use(x) { x.uses = (x.uses || 0) + 1; x.lastUsedAt = now(); save(); }
  const list = project => records().filter(x => live(x) && (!project || x.project === project || x.project === '*'));
  // For the leader: which reading needs no button right now.
  function leaderLine() {
    const items = list().map(x => `${x.kind}@${x.project} (#${x.id}, ${t('until {time}', { time: until(x.expiresAt) })})`);
    return items.length ? t('Owner-granted read-only scopes (pass scope:"<kind>" in delegate/send instead of approval for reading only; they never cover writes, push, merge, deploy, restarts or messages): {items}', { items: items.join('; ') }) : '';
  }
  function workerLine(x) {
    return t('The owner pre-approved the read-only scope {kind} for project {project} until {time} (#{id}): you may {what} without asking. Reading only: writes, push, merge, deploy, restarts and messages to people still need an owner approval. Verify with orchestra_scope.', {
      kind: x.kind, project: x.project, time: until(x.expiresAt), id: x.id, what: kindText(x.kind) });
  }
  const proof = x => ({ id: x.id, kind: x.kind, project: x.project, expiresAt: x.expiresAt, readOnly: true,
    note: t('A read-only scope, not an approval: it never allows writes, push, merge, deploy, restarts or messages.') });
  function command(arg, actor) {
    const [action, a, b, c] = arg.trim().split(/\s+/u);
    if (action === 'grant') {
      const x = grant({ kind: a, project: b, hours: c === undefined ? 24 : Number(c), actor });
      return t('✅ Scope #{id}: {kind} for {project} until {time}. Revoke: /orchestrator scope revoke {id}', { id: x.id, kind: x.kind, project: x.project, time: until(x.expiresAt) });
    }
    if (action === 'revoke') {
      if (!a) return '/orchestrator scope revoke <id|all>';
      const n = revoke(a, actor);
      return n ? t('Revoked: {count}.', { count: n }) : t('Not found.');
    }
    if (!action || action === 'list') {
      const items = list().map(x => t('#{id} · {kind} · {project} · until {time} · used {uses}×{last}', { id: x.id, kind: x.kind, project: x.project,
        time: until(x.expiresAt), uses: x.uses || 0, last: x.lastUsedAt ? t(', last {time}', { time: until(x.lastUsedAt) }) : '' }));
      return [items.length ? t('Read-only scopes:') : t('No active scopes.'), ...items,
        t('Grant: /orchestrator scope grant <{kinds}> <project|*> [hours, default 24, max 720]', { kinds: Object.keys(SCOPE_KINDS).join('|') })].join('\n');
    }
    return t('/orchestrator scope list | grant <kind> <project|*> [hours] | revoke <id|all>');
  }
  return { grant, revoke, active, check, use, list, leaderLine, workerLine, proof, command, prune };
}
