// Web search without Anthropic. Provider order: Brave (BRAVE_API_KEY), Tavily (TAVILY_API_KEY),
// self-hosted SearXNG (SEARXNG_URL, default http://127.0.0.1:8888). Keys come only from env.
import { httpGet } from './net.mjs';

export function pickProvider(env = process.env) {
  const forced = (env.TOOLKIT_SEARCH_PROVIDER || '').toLowerCase();
  if (forced) return forced;
  if (env.BRAVE_API_KEY) return 'brave';
  if (env.TAVILY_API_KEY) return 'tavily';
  return 'searxng';
}

const clean = (r) => ({ title: String(r.title || '').slice(0, 200), url: r.url, snippet: String(r.snippet || '').replace(/\s+/g, ' ').slice(0, 400) });

export async function webSearch(query, { limit = 8, env = process.env, get = httpGet, pool } = {}) {
  const provider = pickProvider(env);
  const opts = pool ? { pool } : {};
  let results;
  if (provider === 'brave') {
    if (!env.BRAVE_API_KEY) throw new Error('BRAVE_API_KEY is not set.');
    const r = await get(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${limit}`, { headers: { 'X-Subscription-Token': env.BRAVE_API_KEY, Accept: 'application/json' }, ...opts });
    ensureOk(r);
    results = (JSON.parse(r.body).web?.results || []).map((x) => ({ title: x.title, url: x.url, snippet: x.description }));
  } else if (provider === 'tavily') {
    if (!env.TAVILY_API_KEY) throw new Error('TAVILY_API_KEY is not set.');
    const r = await get('https://api.tavily.com/search', { method: 'POST', headers: { Authorization: `Bearer ${env.TAVILY_API_KEY}`, 'Content-Type': 'application/json' }, data: { query, max_results: limit }, ...opts });
    ensureOk(r);
    results = (JSON.parse(r.body).results || []).map((x) => ({ title: x.title, url: x.url, snippet: x.content }));
  } else if (provider === 'searxng') {
    const base = (env.SEARXNG_URL || 'http://127.0.0.1:8888').replace(/\/$/, '');
    // SearXNG is usually local: do not push it through the rotating proxy pool.
    const r = await get(`${base}/search?q=${encodeURIComponent(query)}&format=json`, { pool: { size: 0, next: () => null, markBad() {} }, retries: 0 });
    if (r.status === 403) throw new Error('SearXNG answered 403: enable the json format in settings.yml (see docs/vast-toolkit.md).');
    ensureOk(r);
    results = (JSON.parse(r.body).results || []).map((x) => ({ title: x.title, url: x.url, snippet: x.content }));
  } else throw new Error(`Unknown search provider: ${provider}`);
  return { provider, results: results.filter((x) => x.url).slice(0, limit).map(clean) };
}

function ensureOk(r) { if (r.status < 200 || r.status >= 300) throw new Error(`Search backend returned HTTP ${r.status}.`); }

export function formatResults({ provider, results }) {
  if (!results.length) return `No results (${provider}). Try another query.`;
  return results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`).join('\n');
}
