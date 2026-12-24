// Shared by /setup and both Mini Apps. Never interpolate API values into the copy.
import { t } from './i18n.js';

export function validStatus(s) {
  return [s?.installed, s?.selected, s?.authenticated, s?.projects, s?.ready,
    s?.voice?.piper, s?.voice?.fish, s?.voice?.groq].every(v => typeof v === 'boolean');
}

function checklist(s) {
  const available = enabled => enabled ? t('available') : t('unavailable');
  return [
    s.ready ? t('All set. Send the bot a task.') : t('Orbit setup'),
    t('Send commands in your private chat with the bot.'),
    t('CLI: Codex {codex}, Claude {claude}, Antigravity {agy}.', { codex: available(s.cli?.codex), claude: available(s.cli?.claude), agy: available(s.cli?.agy) }),
    s.personal && !s.installed ? t('1. Install the CLI on the server and run npm run doctor.') : !s.installed ? t('1. /onboarding — start the setup. If no agents are available, contact the administrator.')
      : s.selected ? t('1. Agent selected. Change it with /agent.') : t('1. /agent — choose an agent.'),
    s.personal ? t('2. Sign-in is checked on the server: npm run doctor.') : s.authenticated ? t('2. The agent connection is set up.')
      : t('2. /onboarding — sign in to your account. Follow the bot prompts to sign in through the browser or with a code.'),
    s.projects ? t('3. Project added. Pick another with /projects.') : t('3. /projects — add or choose a project.'),
    s.personal ? t('For a private repository, connect the GitHub CLI on the server.') : t('To work with a repository, open /git.'),
    !(s.voice.piper || s.voice.fish || s.voice.groq) ? (s.personal ? t('Piper, Fish and Groq are disabled. Voice is configured on the server and is optional.') : t('Piper, Fish and Groq are unavailable in shared mode. Start with text; the voice Mini App needs a personal install.'))
      : t('Voice is optional. Speech output: Piper — {piper}, Fish — {fish}. Speech recognition: Groq — {groq}.', { piper: available(s.voice.piper), fish: available(s.voice.fish), groq: available(s.voice.groq) }),
    t('Check the status with /setup. Only the administrator issues invitations. Never share passwords or codes with other people.'),
  ];
}

export function readinessText(status) {
  return validStatus(status) ? checklist(status).join('\n\n') : t('Could not check the setup. Run /setup again.');
}

export function renderChecklist(root, status, copy) {
  const lines = checklist(status);
  root.replaceChildren(...lines.map((text, i) => {
    const el = root.ownerDocument.createElement(i === 0 ? 'strong' : 'p');
    const command = copy && text.match(/\/(?:agent|onboarding|projects|git|setup)\b/);
    if (!command) el.textContent = text;
    else {
      const button = root.ownerDocument.createElement('button');
      button.type = 'button';
      button.textContent = command[0];
      button.setAttribute('aria-label', t('Copy {command}', { command: command[0] }));
      button.onclick = () => copy(command[0]);
      el.append(text.slice(0, command.index), button, text.slice(command.index + command[0].length));
    }
    return el;
  }));
}

export function updatePanel(panel, status, store) {
  // A finished setup needs no space on the first screen; /setup in the bot shows the same list.
  if (!validStatus(status) || status.ready) {
    panel.hidden = true;
    return;
  }
  if (panel.hidden) {
    panel.hidden = false;
    panel.open = !store.get('setupDismissed', false);
    panel.ontoggle = () => store.set('setupDismissed', !panel.open);
  }
  panel.querySelector('summary').textContent = t('Getting started');
  renderChecklist(panel.querySelector('.checklist'), status);
}
