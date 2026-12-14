// Configuration of the hosted gateway, read from the environment once at startup.
// Kept pure (env in, values out) so a misconfigured deployment fails fast and the rules are testable.

// The public URL is pasted into install.sh and into the /connect line users run in a shell,
// so it must be a plain https origin with an optional simple path: nothing a shell could interpret.
export function publicGatewayUrl(raw = '') {
  const value = String(raw).trim().replace(/\/+$/, '');
  if (!value) return '';
  let url;
  try { url = new URL(value); } catch { throw new Error('RUNNER_PUBLIC_URL is not a valid URL'); }
  const loopback = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !loopback) throw new Error('RUNNER_PUBLIC_URL must start with https://');
  if (url.username || url.password || url.search || url.hash) throw new Error('RUNNER_PUBLIC_URL must not contain credentials, a query or a fragment');
  if (!/^[A-Za-z0-9.:[\]/_~-]+$/.test(value.slice(url.protocol.length + 2))) throw new Error('RUNNER_PUBLIC_URL contains unsafe characters');
  return value;
}

// Bare-metal installs bind to loopback behind a reverse proxy. A container must listen on all
// interfaces so the platform proxy can reach it: set RUNNER_HOST=0.0.0.0 (the image does).
export function gatewayListen(env = process.env) {
  const host = env.RUNNER_HOST || '127.0.0.1';
  const port = Number(env.RUNNER_PORT || 8791);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('RUNNER_PORT must be a TCP port');
  if (!/^[\w.:[\]-]+$/.test(host)) throw new Error('RUNNER_HOST must be an address');
  return { host, port };
}
