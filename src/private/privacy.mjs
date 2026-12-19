// Private contour: projects that only an open model on the owner's rented GPU may work on.
//
// One small policy object decides every routing question, so the bot, the orchestrator and the Mini App cannot
// disagree. It is a routing and context policy, not an operating-system sandbox: see docs/private-mode.md.
//
// State (state.privacy, persisted with the bot state):
//   projects[key] = { granted: boolean, at }   a private project; granted=true is the owner's explicit grant
//   cloudWorkers                             a private orchestrator may call cloud agents (owner switch)
//   returnAgent                              the leader agent to restore when private orchestrator mode is turned off
import path from 'node:path';
import { t } from '../i18n.mjs';

// Agents whose model runs only on the owner's own rented GPU. Extend with ORBIT_PRIVATE_AGENTS=id,id for
// a custom agent that talks to a local model (agents.custom.json).
export const PRIVATE_AGENT_IDS = Object.freeze(['vast']);
export const LEADER_SCOPE = '@orchestrator';
export const PRIVATE_LEADER_SCOPE = '@orchestrator:private';
const KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/;

const deny = (code, text) => ({ ok: false, code, text });

export function createPrivacy({ state, save = () => {}, env = {}, now = Date.now } = {}) {
  const extra = String(env.ORBIT_PRIVATE_AGENTS || '').split(',').map(x => x.trim()).filter(x => /^[\w-]{1,40}$/.test(x));
  const privateAgents = new Set([...PRIVATE_AGENT_IDS, ...extra]);
  function root() {
    const p = state.privacy = state.privacy && typeof state.privacy === 'object' && !Array.isArray(state.privacy) ? state.privacy : {};
    if (!p.projects || typeof p.projects !== 'object' || Array.isArray(p.projects)) p.projects = {};
    return p;
  }
  const entry = project => (typeof project === 'string' && Object.hasOwn(root().projects, project) ? root().projects[project] : null);

  const isPrivateAgent = id => privateAgents.has(String(id));
  const isPrivate = project => Boolean(entry(project));
  const cloudAllowed = project => entry(project)?.granted === true;
  // Private and no grant: only a private agent may touch it, and nothing of it may reach a cloud context.
  const sealed = project => isPrivate(project) && !cloudAllowed(project);

  function setPrivate(project, on) {
    if (!KEY.test(String(project))) throw new Error(t('Only a project folder can be private, not the shared projects root.'));
    const p = root();
    if (on) { if (!Object.hasOwn(p.projects, project)) p.projects[project] = { granted: false, at: now() }; }
    else delete p.projects[project];
    save();
    return Boolean(on);
  }
  function setCloudAccess(project, on) {
    const item = entry(project);
    if (!item) throw new Error(t('Project {project} is not private.', { project }));
    item.granted = Boolean(on);
    item.at = now();
    save();
    return item.granted;
  }
  const list = () => Object.entries(root().projects).map(([project, v]) => ({ project, granted: v.granted === true })).sort((a, b) => a.project.localeCompare(b.project));
  // Forget a project that no longer exists on disk (stale flags would silently seal a future folder of the same name).
  function prune(exists) {
    let changed = false;
    for (const key of Object.keys(root().projects)) if (!exists(key)) { delete root().projects[key]; changed = true; }
    if (changed) save();
  }

  // A cloud agent must never run in a sealed project, resume its sessions or read its history.
  function check({ project, agent }) {
    if (!sealed(project) || isPrivateAgent(agent)) return { ok: true };
    return deny('private-project', t('Project {project} is private: only the Vast agent may work on it. Switch to Vast, or allow cloud agents for this project in /private.', { project }));
  }

  const leaderPrivate = leaderAgent => isPrivateAgent(leaderAgent);
  const cloudWorkers = () => root().cloudWorkers === true;
  function setCloudWorkers(on) { root().cloudWorkers = Boolean(on); save(); return cloudWorkers(); }

  // What the orchestrator may send work to. A private leader needs the owner's switch before it calls any cloud agent,
  // because its brief would leave the private contour.
  function checkDispatch({ leaderAgent, project, agent }) {
    const base = check({ project, agent });
    if (!base.ok) return base;
    if (leaderPrivate(leaderAgent) && !isPrivateAgent(agent) && !cloudWorkers()) {
      return deny('private-leader', t('The private orchestrator may not call cloud agents until the owner allows it in /private. Use the Vast agent.'));
    }
    return { ok: true };
  }

  // Roster filtering: a cloud leader or a cloud worker never learns that a sealed project or its sessions exist.
  const visibleTo = ({ viewerAgent, project }) => isPrivateAgent(viewerAgent) || !sealed(project);
  // Whether a worker's note may travel to the leader. A sealed project's note must not reach a cloud leader.
  const mayNotify = ({ leaderAgent, project }) => isPrivateAgent(leaderAgent) || !sealed(project);

  // Memory scope of the leader: a private orchestrator writes and reads its own scope, so its notes never enter
  // the cloud leader's recall (and the cloud leader's notes are not mixed into a private run).
  const leaderScope = leaderAgent => (leaderPrivate(leaderAgent) ? PRIVATE_LEADER_SCOPE : LEADER_SCOPE);
  // May this agent be given recalled memory of this project?
  const recallAllowed = ({ project, agent }) => check({ project, agent }).ok;

  // Folders the cloud agents must stay out of (for the PreToolUse guard and the ask_agent bridge).
  // Linked worktrees live outside the projects folder (<worktreesDir>/<project>/<name>): seal them too.
  function sealedDirs(projectsDir, worktreesDir) {
    return Object.keys(root().projects).filter(sealed).flatMap(key => [path.join(projectsDir, key), ...(worktreesDir ? [path.join(worktreesDir, key)] : [])]);
  }

  // Private orchestrator mode: swap the leader agent and remember the previous one.
  function privateLeaderAgent() { return [...privateAgents][0]; }
  const label = project => (isPrivate(project) ? `🔒 ${project}` : project);
  return {
    isPrivateAgent, isPrivate, cloudAllowed, sealed, setPrivate, setCloudAccess, list, prune, check, checkDispatch,
    visibleTo, mayNotify, leaderPrivate, leaderScope, recallAllowed, sealedDirs, cloudWorkers, setCloudWorkers,
    privateLeaderAgent, label,
    returnAgent: () => root().returnAgent || null,
    setReturnAgent: agent => { root().returnAgent = agent || null; save(); },
  };
}

// Permissive stand-in for code paths and tests that run without a privacy policy.
export const openPrivacy = Object.freeze({
  isPrivateAgent: () => false, isPrivate: () => false, cloudAllowed: () => true, sealed: () => false,
  list: () => [], check: () => ({ ok: true }), checkDispatch: () => ({ ok: true }), visibleTo: () => true, mayNotify: () => true,
  leaderPrivate: () => false, leaderScope: () => LEADER_SCOPE, recallAllowed: () => true, sealedDirs: () => [], cloudWorkers: () => true,
  label: project => project,
});
