// Single place to maintain Claude model choices. To add a new model: append to CLAUDE_VERSIONS
// (and move the alias in CLAUDE_ALIASES when an alias starts pointing to it).
export const CLAUDE_ALIASES = {
  fable: 'claude-fable-5-2',
  opus: 'claude-opus-5-5',
  sonnet: 'claude-sonnet-5-5',
  haiku: 'claude-haiku-5-5',
};

// Explicit versions (the CLI has no "list models" command, so this list is curated).
export const CLAUDE_VERSIONS = [
  { id: 'claude-fable-5-2', label: 'Claude Fable 5.2' },
  { id: 'claude-opus-5-6', label: 'Claude Opus 5.6' },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
  { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
];

const FAMILY = { fable: 'Fable', opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku' };

export function versionOf(id) {
  const m = String(id || '').match(/^claude-[a-z]+-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/i);
  return m ? `${m[1]}${m[2] ? `.${m[2]}` : ''}` : '';
}

export function claudeModelList() {
  const aliases = Object.entries(CLAUDE_ALIASES).map(([alias, id]) => {
    const v = versionOf(id);
    return { id: alias, label: `Claude ${FAMILY[alias]}${v ? ` (${v})` : ''}` };
  });
  return [...aliases, ...CLAUDE_VERSIONS.map(m => ({ ...m }))];
}
