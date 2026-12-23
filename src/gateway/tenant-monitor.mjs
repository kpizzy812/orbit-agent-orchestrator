// Existing identities are immutable for the life of a gateway. Replacing an
// account in the file must never route its new identity to an old process.
function sameAccount(a,b) {
  return ['uid','gid','home','defaultAgent','tmaPort','tmaDomain','admin'].every(k => a[k] === b[k]);
}

// Startup: one client's broken account (a home opened with chmod, a deleted login) must not keep the gateway down for
// everybody. That client stays blocked until the operator fixes the account and restarts; an admin error is fatal.
export function registerAll(entries, register, log = console.error) {
  const failed = new Set();
  for (const entry of entries) {
    if (entry.disabled) continue;
    try { register(entry); }
    catch (error) {
      if (entry.admin) throw error;
      failed.add(entry.telegramId);
      log(`Client account with uid ${entry.uid} is not active: ${error.message}. Fix it and restart the gateway`);
    }
  }
  return failed;
}

export function monitorUsers({initial, load, revoke, register}) {
  const known = new Map(initial.map(u => [u.telegramId,u]));
  const blocked = new Set(initial.filter(u => u.disabled).map(u => u.telegramId));
  let available = true;
  function block(id) {
    if (blocked.has(id)) return;
    blocked.add(id);
    revoke(id);
  }
  function refresh() {
    let next;
    try { next = new Map(load().map(u => [u.telegramId,u])); }
    catch {
      if (available) console.error('Cannot validate user registry; access suspended until the map is repaired');
      available = false;
      for (const id of known.keys()) revoke(id);
      return false;
    }
    for (const [id,old] of known) {
      const current = next.get(id);
      if (!current || current.disabled || !sameAccount(old,current)) block(id);
    }
    for (const [id,entry] of next) {
      if (entry.disabled && !known.has(id)) {
        blocked.add(id);
        known.set(id,entry);
      }
      if (known.has(id) && available) continue;
      if (entry.disabled || blocked.has(id)) continue;
      // Adding or changing privileged accounts requires an operator restart.
      if (!known.has(id) && entry.admin) continue;
      if (!known.has(id) && [...known.values()].some(old => old.uid === entry.uid || old.gid === entry.gid ||
          old.home === entry.home || entry.home.startsWith(old.home + '/') || old.home.startsWith(entry.home + '/'))) {
        block(id);
        continue;
      }
      try {
        register(entry);
        known.set(id,entry);
      } catch {
        block(id);
        console.error('Client activation failed; check account and firewall before restarting the gateway');
      }
    }
    available = true;
    return true;
  }
  return { refresh, blocked:id => blocked.has(id) || !available };
}
