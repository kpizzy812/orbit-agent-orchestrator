// Every orchestrator screen is Telegram HTML: a usage line such as "/card rule <project|*> <text>" must not close it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectOrchestra } from '../src/orchestra/orchestra-bot.mjs';
import { telegramRefuses } from './fixtures/telegram-parser.mjs';

const owner = 42;
async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'html-'));
  const state = { onboarding: { step: 'done' }, contexts: {}, jobs: {}, history: {} };
  const shown = [];
  const dm = { chatId: owner, threadId: 0, projectKey: 'app', agentId: 'a', convId: 'main' };
  const api = connectOrchestra({ state, dir, owner, save() {}, getCtx: () => dm, getJobKey: c => `topic:${c.chatId}`, getProjectDir: () => null,
    registry: { list: () => ['a', 'b'].map(id => ({ id, resolvedBin: true })) }, trusted: false, listProjects: () => ['app'], activeJobs: new Map(),
    enqueueTask: () => ({ queued: false }), stopJob: () => true,
    tgSend: async (chatId, threadId, text, opts) => { if (opts?.parse_mode === 'HTML') shown.push(text); return { message_id: 1 }; } });
  t.after(() => { api.close(); rmSync(dir, { recursive: true, force: true }); });
  await api.autoEnable(dm, 'a');
  // Presses every navigation button of a screen, some levels deep.
  const walk = async (view, depth) => {
    shown.push(view.text);
    if (!depth) return;
    for (const b of view.reply_markup.inline_keyboard.flat()) {
      if (!b.callback_data) continue;
      let next = null;
      const fresh = api.menu(dm);
      const same = fresh.reply_markup.inline_keyboard.flat().find(x => x.text === b.text) || b;
      await api.callback(dm, same.callback_data, p => { next = p; }, owner, 1);
      if (next?.reply_markup && api.enabled()) await walk(next, depth - 1);
    }
  };
  return { api, dm, shown, walk };
}

for (const lang of ['en', 'ru']) {
  test(`no orchestrator screen is refused by Telegram (${lang})`, async t => {
    const before = process.env.ORBIT_LANG;
    process.env.ORBIT_LANG = lang;
    t.after(() => { if (before === undefined) delete process.env.ORBIT_LANG; else process.env.ORBIT_LANG = before; });
    const { api, dm, shown, walk } = await setup(t);
    for (const arg of ['decisions', '', 'app', 'rule', 'rule app', 'rule * use <T> and a < b', 'decisions', 'set app nothing <x>', 'set app live <b>v2', 'app', 'revoke 99', 'nowhere']) await api.command(dm, '/card', arg);
    assert.ok(shown.length >= 12);
    await walk(api.menu(dm), 2);
    assert.ok(shown.length > 20, `screens seen: ${shown.length}`);
    for (const text of shown) assert.equal(telegramRefuses(text), null, text);
    assert.ok(shown.some(x => x.includes('&lt;T&gt; and a &lt; b')), 'the owner still reads what they wrote');
  });
}
