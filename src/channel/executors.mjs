// Who runs a channel model call, in order: the ordinary Claude accounts, then Codex and Antigravity. The reserve Claude
// account comes first only while the owner has switched new tasks to it, and only for a draft he asked for himself:
// background rating never spends it, and nothing here ever switches it on.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CliRunError, agyTextRunner, claudeTextRunner, codexImageRunner, codexTextRunner, createFallbackRunner } from './rewriter.mjs';
import { COVER_EFFORT, COVER_MODEL } from './cover.mjs';
import { CODEX_CODE_MODEL } from '../agents/agents.mjs';
import { quotaHeldUntil, recordQuotaHold } from '../bot/quota-pause.mjs';

export function createChannelExecutors({ env = {}, cwd, pool, state, save = () => {}, agentEnv, binary, routed = () => false, models, launch, now = Date.now, log = () => {} }) {
  const extra = launch ? { launch } : {};
  // Claude accounts in the order the pool spends them. Behind a local router there are no accounts to choose from.
  function accounts(ownerAsked) {
    if (routed()) return [null];
    const ordinary = [...new Set([...pool.priority(), ...pool.enabled.map((s) => s.id)])];
    const reserve = ownerAsked && pool.manual().tasks ? pool.reserveId() : null;
    return reserve ? [reserve, ...ordinary] : ordinary;
  }
  function claude(options, ownerAsked) {
    const bin = binary('claude');
    if (!bin) return [];
    return accounts(ownerAsked).map((id) => ({
      id: id ? `claude:${id}` : 'claude', label: id && pool.multi ? `Claude (${id})` : 'Claude',
      until: id ? pool.exhaustedUntil(id) : quotaHeldUntil(state, 'claude', now()),
      run: (prompt, opts = {}) => claudeTextRunner({ bin, cwd, ...extra, ...options, system: opts.system || '', env: () => agentEnv({}, 'claude', id ? pool.get(id) : null) })(prompt),
      limited: (error) => { if (id && !error.modelOnly) { pool.markExhausted(id, error.until); save(); } },
    }));
  }
  function other(id, label, make, options) {
    const bin = binary(id);
    if (!bin) return [];
    return [{
      id, label, until: quotaHeldUntil(state, id, now()),
      run: make({ bin, cwd, ...extra, ...options, env: () => agentEnv({}, id) }),
      limited: (error) => { if (recordQuotaHold(state, id, error.until, now())) save(); },
    }];
  }
  function chain(options, ownerAsked) {
    return [
      ...claude(options, ownerAsked),
      ...other('codex', 'Codex', codexTextRunner, { model: env.CHANNEL_CODEX_MODEL || CODEX_CODE_MODEL, timeoutMs: options.timeoutMs }),
      ...other('agy', 'Antigravity', agyTextRunner, { model: env.CHANNEL_AGY_MODEL || '', timeoutMs: options.timeoutMs }),
    ];
  }
  const runner = (list) => createFallbackRunner({ now, log, executors: (opts) => {
    const found = list(opts);
    if (!found.length) log({ event: 'channel_no_cli' });
    return found;
  } });
  // A cover is one request to one model: no fallback and no second try, the owner presses again if he wants to.
  async function draw(prompt, reference) {
    const bin = binary('codex');
    if (!bin) throw new CliRunError('no_cli');
    const until = quotaHeldUntil(state, 'codex', now());
    if (until > now()) throw new CliRunError('limit', { until });
    const empty = mkdtempSync(join(tmpdir(), 'cover-run-'));
    try {
      return await codexImageRunner({ bin, cwd: empty, ...extra, model: COVER_MODEL, effort: COVER_EFFORT, env: () => agentEnv({}, 'codex') })(prompt, reference);
    } catch (error) {
      if (error.code === 'limit' && recordQuotaHold(state, 'codex', error.until, now())) save();
      throw error;
    } finally { rmSync(empty, { recursive: true, force: true }); }
  }
  return {
    draw,
    run: runner((o) => chain({ model: models.claude, timeoutMs: 180_000 }, o.ownerAsked)),
    score: runner((o) => chain({ model: models.score, timeoutMs: 90_000 }, o.ownerAsked)),
    // Web search is the only tool it gets, so only Claude can take it.
    find: runner(() => claude({ model: models.claude, timeoutMs: 150_000, tools: 'WebSearch' }, true)),
  };
}
