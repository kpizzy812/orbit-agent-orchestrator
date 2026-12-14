export { readinessText } from '../miniapp/web/checklist.js';

export function readiness({ agents, selected, authenticated, projects, voice, personal } = {}) {
  const ids = Array.isArray(agents) ? agents.filter(id => typeof id === 'string' && id.trim()) : [];
  return projectStatus(ids.length > 0, ids.includes(selected), authenticated === true,
    Number.isSafeInteger(projects) && projects > 0, voice, { codex:ids.includes('codex'), claude:ids.includes('claude'), agy:ids.includes('agy') }, personal);
}

// Gateway boundary: rebuild from worker flags, never forwarding provider details.
export function sanitizeReadiness(status) {
  return projectStatus(status?.installed === true, status?.selected === true,
    status?.authenticated === true, status?.projects === true, null, status?.cli);
}

function projectStatus(installed, selected, authenticated, hasProject, voice, cli, personal = false) {
  const chosen = installed && selected;
  const signedIn = chosen && authenticated === true;
  return {
    personal: personal === true,
    cli: {codex:cli?.codex === true, claude:cli?.claude === true, agy:cli?.agy === true},
    installed,
    selected: chosen,
    authenticated: signedIn,
    projects: hasProject,
    ready: signedIn && hasProject,
    voice: {
      piper: voice?.piper === true,
      fish: voice?.fish === true,
      groq: voice?.groq === true,
    },
  };
}
