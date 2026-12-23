// Pure helpers for the "Sync topics" button: which project folders get a topic,
// and which saved contexts belong to topics that no longer exist in Telegram.
const SPECIAL = new Set(['_root']);

// ORBIT_SYNC_EXCLUDE (legacy AGY_SYNC_EXCLUDE): extra folders to skip ("name" or "prefix*"). ORBIT_SYNC_INCLUDE: folders to keep even if
// they start with "_" or are excluded. Comma or whitespace separated.
export function parseList(value) {
  return String(value || '').split(/[\s,]+/).filter(Boolean);
}
const matches = (name, patterns) => patterns.some((p) => (p.endsWith('*') ? name.startsWith(p.slice(0, -1)) : name === p));

// Service folders ("_archive", "_secrets"...) and anything excluded by env get no topic. "_root" is the
// special key for the projects root and is always kept.
export function topicCandidates(projects, { exclude = [], include = [] } = {}) {
  const wanted = [], skippedService = [];
  for (const name of ['_root', ...projects]) {
    const service = !SPECIAL.has(name) && (name.startsWith('_') || matches(name, exclude));
    if (service && !matches(name, include)) skippedService.push(name); else wanted.push(name);
  }
  return { wanted, skippedService };
}

export function isDeletedTopicError(error) {
  const text = `${error?.message || ''} ${error?.tgData?.description || ''}`;
  return /message thread not found|thread not found|TOPIC_DELETED|topic (?:was )?deleted/i.test(text);
}

// "chatId:thread,chatId:thread" -> [{chatId, threadId}]
export function parsePurgeSpec(value) {
  return parseList(value).map((item) => item.split(':').map(Number))
    .filter(([chatId, threadId]) => Number.isSafeInteger(chatId) && Number.isSafeInteger(threadId) && threadId > 1)
    .map(([chatId, threadId]) => ({ chatId, threadId }));
}
