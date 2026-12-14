// Repository root and well-known locations. Code lives under src/; runtime state (.env, data/, tmp/)
// stays at the root so existing installs keep working after the move from the flat layout.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const APP_ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
export const appPath = (...parts) => path.join(APP_ROOT, ...parts);
export const BOT_ENTRY = appPath('src', 'bot', 'bot.mjs');
export const WEB_DIR = appPath('src', 'miniapp', 'web');
