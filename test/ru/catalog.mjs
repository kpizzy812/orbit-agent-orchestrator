// The Russian catalog as the bot sees it at runtime: src/i18n.mjs merges every file of the locale folder.
import fs from 'node:fs';

const dir = new URL('../../src/locales/ru/', import.meta.url);

export async function runtimeCatalog() {
  const merged = {};
  if (!fs.existsSync(dir)) return merged;
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.mjs')).sort()) {
    Object.assign(merged, (await import(new URL(file, dir).href)).default);
  }
  return merged;
}
