// Telegram 429 handling shared by every Bot API call: wait retry_after (+ jitter) and try again.
export const MAX_ATTEMPTS = 4;
export const MAX_RETRY_AFTER = 180;

export function retryAfterOf(data) {
  const fromParams = Number(data?.parameters?.retry_after);
  if (fromParams > 0) return fromParams;
  const m = /retry after (\d+)/i.exec(String(data?.description || ''));
  return m ? Number(m[1]) : 0;
}

export const isRateLimited = (data) => !data?.ok && (data?.error_code === 429 || /too many requests/i.test(String(data?.description || '')));

// call() resolves to the parsed Bot API response ({ok, result | description, parameters}).
// Returns the last response; the caller decides how to report a failure.
export async function withRetry(call, { attempts = MAX_ATTEMPTS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), jitter = () => Math.random() * 400, onWait = () => {} } = {}) {
  let data;
  for (let attempt = 0; attempt < attempts; attempt++) {
    data = await call();
    if (data?.ok || !isRateLimited(data)) return data;
    const wait = retryAfterOf(data);
    if (attempt === attempts - 1 || wait <= 0 || wait > MAX_RETRY_AFTER) return data;
    const ms = wait * 1000 + Math.round(jitter());
    onWait(ms, attempt + 1);
    await sleep(ms);
  }
  return data;
}
