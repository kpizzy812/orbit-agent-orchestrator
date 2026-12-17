// Telegram screens and actions of the private contour (/private). All state lives in the privacy policy; this module
// only renders it and applies the owner's choices. Every dependency is injected so it can be tested without a bot.
import { createHash } from 'node:crypto';
import { t } from '../i18n.mjs';

const html = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const tag = project => createHash('sha1').update(String(project)).digest('hex').slice(0, 8);

// deps: privacy, listProjects(), currentProject(ctx), isTrusted, vast: { snapshot(), start(ctx, preset), stop() },
//       orchestrator: { enabled(), agent(), configure(agentId) }, fallbackAgent(), idle: { minutes, remaining() }
export function createPrivateUi({ privacy, listProjects, currentProject, isTrusted, vast, orchestrator, fallbackAgent, idle }) {
  async function vastLine() {
    const v = await vast.snapshot();
    if (!isTrusted) return t('Vast: available to the administrator only');
    if (!v.unit) return v.phase === 'failed' ? t('Vast: ❌ failed to start ({error})', { error: html(v.error || '?') }) : t('Vast: ⏹ off (no GPU rented, nothing billing)');
    if (v.phase !== 'ready') return t('Vast: ⏳ starting {preset}', { preset: html(v.unit) });
    const cost = v.spent != null ? ` · $${v.spent} / $${v.budget}` : '';
    const left = idle?.remaining?.();
    return t('Vast: ✅ ready · {preset}{cost}{left}', { preset: html(v.unit), cost, left: left != null ? ' · ' + t('auto-stop in {minutes} min', { minutes: left }) : '' });
  }

  async function menu(ctx) {
    const projects = listProjects();
    const flagged = privacy.list().filter(x => projects.includes(x.project));
    const leaderPrivate = orchestrator.enabled() && privacy.leaderPrivate(orchestrator.agent());
    const current = currentProject(ctx);
    const here = current && current !== '_root' ? flagged.find(x => x.project === current) : null;
    const lines = [
      t('🔒 <b>Private contour</b>'),
      t('Private projects are worked on only by the open model on your rented GPU. Cloud agents (Claude, Codex and others) do not get them unless you allow it.'),
      '',
      await vastLine(),
      orchestrator.enabled()
        ? t('Orchestrator: {mode}', { mode: leaderPrivate ? t('🔒 private ({agent})', { agent: html(orchestrator.agent()) }) : t('☁️ cloud ({agent})', { agent: html(orchestrator.agent()) }) })
        : t('Orchestrator: off (/orchestrator on)'),
      leaderPrivate ? t('Private orchestrator may call cloud agents: {state}', { state: privacy.cloudWorkers() ? t('yes') : t('no') }) : '',
      '',
      flagged.length
        ? t('Private projects:') + '\n' + flagged.map(x => `• 🔒 ${html(x.project)}${x.granted ? ' · ' + t('☁️ cloud allowed') : ''}`).join('\n')
        : t('No private projects yet.'),
    ].filter((line, i, all) => line !== '' || all[i - 1] !== '');
    const rows = [];
    if (current && current !== '_root') {
      rows.push([{ text: here ? t('🔓 Make "{project}" public', { project: current.slice(0, 24) }) : t('🔒 Make "{project}" private', { project: current.slice(0, 24) }), callback_data: here ? 'priv:off' : 'priv:on' }]);
    }
    for (const item of flagged.slice(0, 12)) {
      rows.push([{ text: item.granted ? t('🚫 Deny cloud for {project}', { project: item.project.slice(0, 24) }) : t('☁️ Allow cloud for {project}', { project: item.project.slice(0, 24) }), callback_data: `priv:g:${tag(item.project)}` }]);
    }
    if (orchestrator.enabled()) {
      rows.push([{ text: leaderPrivate ? t('☁️ Back to the cloud orchestrator') : t('🔒 Private orchestrator (Vast)'), callback_data: 'priv:orch' }]);
      if (leaderPrivate) rows.push([{ text: privacy.cloudWorkers() ? t('🚫 Forbid cloud agents for it') : t('☁️ Let it call cloud agents'), callback_data: 'priv:cw' }]);
    }
    if (isTrusted) {
      const v = await vast.snapshot();
      if (v.unit) rows.push([{ text: t('⏹ Stop Vast'), callback_data: 'priv:vstop' }]);
      else rows.push(['coder', 'eco', 'max'].map(preset => ({ text: t('▶️ Start {preset}', { preset }), callback_data: `priv:vs:${preset}` })));
    }
    rows.push([{ text: t('⬅️ Menu'), callback_data: 'menu' }]);
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: rows } };
  }

  // Returns { toast?, then?: 'menu' | 'none', send?: text } for the bot to apply.
  async function act(ctx, data) {
    const current = currentProject(ctx);
    if (data === 'priv:on' || data === 'priv:off') {
      if (!current || current === '_root') return { toast: t('Pick a project first'), then: 'menu' };
      privacy.setPrivate(current, data === 'priv:on');
      return { toast: data === 'priv:on' ? t('🔒 {project} is private', { project: current }) : t('🔓 {project} is public', { project: current }), then: 'menu' };
    }
    if (data.startsWith('priv:g:')) {
      const item = privacy.list().find(x => tag(x.project) === data.slice('priv:g:'.length));
      if (!item) return { toast: t('The project is no longer private'), then: 'menu' };
      const on = privacy.setCloudAccess(item.project, !item.granted);
      return { toast: on ? t('☁️ Cloud agents may now work on {project}', { project: item.project }) : t('🔒 {project} is sealed again', { project: item.project }), then: 'menu' };
    }
    if (data === 'priv:orch') {
      if (!orchestrator.enabled()) return { toast: t('Turn the orchestrator on first: /orchestrator on'), then: 'menu' };
      if (privacy.leaderPrivate(orchestrator.agent())) {
        const back = privacy.returnAgent() || fallbackAgent();
        if (!back) return { toast: t('No cloud agent is available to switch back to'), then: 'menu' };
        try { orchestrator.configure(back); } catch (error) {
          return { toast: String(error.message).slice(0, 150), then: 'menu' };
        }
        privacy.setReturnAgent(null);
        return { toast: t('☁️ Cloud orchestrator: {agent}', { agent: back }), then: 'menu' };
      }
      if (!isTrusted) return { toast: t('Vast is available to the administrator only'), then: 'menu' };
      privacy.setReturnAgent(orchestrator.agent());
      try { orchestrator.configure(privacy.privateLeaderAgent()); } catch (error) {
        privacy.setReturnAgent(null);
        return { toast: String(error.message).slice(0, 150), then: 'menu' };
      }
      return { toast: t('🔒 The orchestrator now runs on Vast'), then: 'menu' };
    }
    if (data === 'priv:cw') {
      const on = privacy.setCloudWorkers(!privacy.cloudWorkers());
      return { toast: on ? t('☁️ The private orchestrator may call cloud agents') : t('🚫 The private orchestrator uses private agents only'), then: 'menu' };
    }
    if (data === 'priv:vstop') {
      await vast.stop();
      return { toast: t('⏹ Vast stopped'), then: 'menu' };
    }
    if (data.startsWith('priv:vs:')) {
      const phase = await vast.start(ctx, data.slice('priv:vs:'.length));
      return { toast: phase === 'ready' ? t('✅ Vast is already ready') : t('⏳ Starting Vast'), then: 'menu' };
    }
    return { toast: t('Unknown action'), then: 'none' };
  }

  // Text form: /private [on|off|allow-cloud|deny-cloud|orchestrator|workers on|workers off]
  async function command(ctx, arg) {
    const word = String(arg || '').trim().toLowerCase();
    const map = { on: 'priv:on', off: 'priv:off', orchestrator: 'priv:orch', 'workers on': null, 'workers off': null };
    if (!word || word === 'status') return { payload: await menu(ctx) };
    if (word in map && map[word]) { const r = await act(ctx, map[word]); return { text: r.toast, payload: await menu(ctx) }; }
    if (word === 'allow-cloud' || word === 'deny-cloud') {
      const current = currentProject(ctx);
      if (!privacy.isPrivate(current)) return { text: t('The current project is not private.') };
      privacy.setCloudAccess(current, word === 'allow-cloud');
      return { text: word === 'allow-cloud' ? t('☁️ Cloud agents may now work on {project}', { project: current }) : t('🔒 {project} is sealed again', { project: current }) };
    }
    if (word === 'workers on' || word === 'workers off') {
      privacy.setCloudWorkers(word === 'workers on');
      return { text: word === 'workers on' ? t('☁️ The private orchestrator may call cloud agents') : t('🚫 The private orchestrator uses private agents only') };
    }
    return { text: t('Usage: /private, /private on, /private off, /private allow-cloud, /private deny-cloud, /private orchestrator, /private workers on|off') };
  }

  return { menu, act, command };
}

// Why a cloud agent was refused in a sealed project, with the two ways forward as buttons.
export function sealedNotice(project) {
  return {
    text: t('🔒 Project {project} is private: a cloud agent was not started and nothing was sent to it. The private model on Vast works on it. You can also allow cloud agents for this project explicitly.', { project: html(project) }),
    reply_markup: { inline_keyboard: [[{ text: t('🔒 Use Vast'), callback_data: 'priv:use' }, { text: t('⚙️ Private contour'), callback_data: 'priv:menu' }]] },
  };
}

// Plain-language reason why the private model cannot answer right now.
export function vastDownNotice({ unit, session }) {
  if (session?.phase === 'starting' || (unit && session?.phase !== 'ready')) {
    return t('⏳ Vast is still starting. Nothing was run; I will message you here when the model answers.');
  }
  if (session?.phase === 'failed') return t('❌ Vast failed to start: {error}. Nothing was run. Try /vast coder again.', { error: String(session.error || '?').slice(0, 200) });
  return t('⏹ Vast is off: the private model is not running (it may have been stopped for inactivity), so nothing was run. Start it with /vast coder or the button below; the first start can take several minutes.');
}
