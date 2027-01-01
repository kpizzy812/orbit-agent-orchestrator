// One place that hides credentials in text leaving the bot: agent reports, events, approvals errors, CLI stderr, Telegram.
// It is a safety net for accidents (an agent that printed a config file), not a boundary: text can always be encoded.
const HIDDEN = '[hidden]';
const NAMED = /(?:Bearer\s+|(?:token|secret|password|passwd|api[_-]?key|private[_-]?key)["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s]+)/gi;
const SHAPES = [
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY[A-Z ]{0,10}-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY[A-Z ]{0,10}-----|$)/g,
  /\b\d{6,12}:[\w-]{30,}/g, // Telegram bot token
  /\b(?:sk-|gsk_|hf_|npm_|glpat-|gh[pousr]_|github_pat_|xox[abeprs]-|AIza|AKIA|ASIA)[\w-]{16,}/g,
  /\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{5,}/g, // JWT
];
const URL_LOGIN = /(\b[a-z][a-z0-9+.-]{1,20}:\/\/)[^\s/:@]{1,256}:[^\s/@]{1,512}@/gi;

export function redact(text) {
  let out = String(text ?? '');
  for (const re of SHAPES) out = out.replace(re, HIDDEN);
  return out.replace(URL_LOGIN, `$1${HIDDEN}@`).replace(NAMED, HIDDEN);
}

/** What in this text has the shape of a token or a private key. */
export const secretShapes = text => SHAPES.flatMap(re => String(text).match(re) || []);

// The installation's own secrets by exact value, whatever text surrounds them: the last check before a message leaves for
// Telegram, where a chat may have other members. Exact values only, so ordinary code and logs are never changed.
const SECRET_KEY = /TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_KEY|API_HASH|SESSION_KEY/i;
const NOT_VALUE = /(?:_FILE|_DIR|_PATH|_URL|_ENV|_ID|_MODEL)$/i;
const secretValues = env => [...new Set(Object.entries(env).filter(([key, value]) => SECRET_KEY.test(key) && !NOT_VALUE.test(key) &&
    typeof value === 'string' && value.trim().length >= 12).map(([, value]) => value.trim()))].sort((a, b) => b.length - a.length);
/** Whether a text holds one of these secrets, without copying it (a file may be large). */
export function createSecretFinder(env = {}) {
  const values = secretValues(env);
  return text => values.some(value => text.includes(value));
}
export function createSecretMask(env = {}) {
  const values = secretValues(env);
  const hide = text => values.reduce((out, value) => out.split(value).join(HIDDEN), text);
  // Strings anywhere in an outgoing request body (text, caption, rich blocks, button labels); the same object when nothing matched.
  function mask(value) {
    if (typeof value === 'string') return hide(value);
    if (Array.isArray(value)) { const next = value.map(mask); return next.some((x, i) => x !== value[i]) ? next : value; }
    if (value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
      const entries = Object.entries(value).map(([key, item]) => [key, mask(item)]);
      return entries.some(([key, item]) => item !== value[key]) ? Object.fromEntries(entries) : value;
    }
    return value;
  }
  return values.length ? mask : value => value;
}

/** Keys that belong to the bot itself. No agent process gets them: one Claude account per run is put back explicitly. */
export const BOT_ONLY_ENV = /^(BOT_TOKEN|OWNER_ID|STT_API_KEY|OPENAI_LIVE_API_KEY|FISH_API_KEY|CLAUDE_SUB_\w+_OAUTH_TOKEN|VAST_.*|HF_TOKEN|HUGGING_?FACE.*)$/i;
