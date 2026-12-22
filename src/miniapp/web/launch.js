// Does this launch open the voice call? Hints only select a screen; API authorization still needs signed initData.
// Telegram passes the hint via the URL, the fragment or the signed start_param.
export function voiceEntry(win = globalThis) {
  const query = new URLSearchParams(win.location?.search || '');
  const webApp = win.Telegram?.WebApp;
  let signed = '';
  try { signed = new URLSearchParams(webApp?.initData || '').get('start_param') || ''; } catch { /* No initData */ }
  return query.get('voice') === '1' || [webApp?.initDataUnsafe?.start_param, signed, query.get('startapp'),
    query.get('tgWebAppStartParam'), new URLSearchParams((win.location?.hash || '').slice(1)).get('tgWebAppStartParam')].includes('voice');
}

// Does this launch open the channel feed? Same hints as the voice call; only the screen is chosen here, access needs signed initData.
export function channelEntry(win = globalThis) {
  const query = new URLSearchParams(win.location?.search || '');
  const webApp = win.Telegram?.WebApp;
  let signed = '';
  try { signed = new URLSearchParams(webApp?.initData || '').get('start_param') || ''; } catch { /* No initData */ }
  return query.get('channel') === '1' || [webApp?.initDataUnsafe?.start_param, signed, query.get('startapp'),
    query.get('tgWebAppStartParam'), new URLSearchParams((win.location?.hash || '').slice(1)).get('tgWebAppStartParam')].includes('channel');
}
