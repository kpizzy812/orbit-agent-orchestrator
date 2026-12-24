process.env.ORBIT_LANG = 'en';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { archiveSessions, relayTitle, isGenericRelay } from '../src/miniapp/session-list.mjs';
import { createSessionTitles, isNoiseTitle, readRequests, titleFromText } from '../src/miniapp/session-title.mjs';
import { cleanTitle } from '../src/miniapp/auto-title.mjs';

const DAY = 86_400_000, now = 100 * DAY;
const s = (id, title, extra = {}) => ({ id, project: 'p', agent: 'claude', title, updatedAt: now - Number(id.replace(/\D/g, '')) * 60_000, running: false, ...extra });
const open = list => archiveSessions(list, now).filter(x => !x.archived).map(x => x.id);

test('old sessions, repeats of a name and the long tail of a project go to the archive; nothing is lost', () => {
  const list = [s('a1', 'Fix the login'), s('a2', 'fix the login'), s('a3', 'Other work'), s('a4', 'Ancient', { updatedAt: now - 6 * DAY }), s('b5', 'Fix the login', { project: 'q' })];
  assert.deepEqual(open(list), ['a1', 'a3', 'b5']);
  assert.equal(archiveSessions(list, now).length, 5);
  assert.equal(open(Array.from({ length: 30 }, (_, i) => s(`c${i}`, `Task number ${i}`))).length, 8);
});

test('a running or selected session is never archived, and the order is kept', () => {
  const old = { updatedAt: 1 };
  assert.deepEqual(open([s('a2', 'Two'), s('r1', 'Same', { running: true, ...old }), s('r2', 'Same', { active: true, ...old }), s('a1', 'One')]), ['a2', 'r1', 'r2', 'a1']);
});

test('service text is not a name: a bare sender, a limit message, an error, an id, raw JSON', () => {
  for (const x of ['', '↪ orchestrator', "You've hit your 5-hour limit · resets 4pm", 'You have hit your weekly limit', 'Continue after the limit reset', '{"type":"system"}', 'API Error: 500', '3f2a9c1e-aaaa', 'Chat'])
    assert.equal(isNoiseTitle(x), true, x);
  for (const x of ['↪ run the tests', 'Rate limit for the public API', 'Fix the 5-hour limit banner', 'Orchestrator menu']) assert.equal(isNoiseTitle(x), false, x);
  assert.equal(cleanTitle("You've hit your 5-hour limit · resets 4:20pm (UTC)"), '', 'the title model answered with a limit');
});

test('a name is taken from the request: the first line that says something, without markup', () => {
  assert.equal(titleFromText("An orchestrator assignment within a turn started by the owner. Carry it out.\n\n**Fix the cart total** on phones. Then show the check."), 'Fix the cart total on phones');
  assert.equal(titleFromText('Task: speed up the main page'), 'Speed up the main page');
  assert.equal(titleFromText('```\ncode only\n```'), '');
  assert.ok(titleFromText('word '.repeat(60)).length <= 61);
});

test('a stored service name is replaced from the log once; without a log the row gets a date', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'titles-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'logs'));
  fs.writeFileSync(path.join(dir, 'logs', 'c1.jsonl'), `${JSON.stringify({ role: 'user', text: 'Translate the letters' })}\n${JSON.stringify({ role: 'assistant', text: 'x'.repeat(100_000) })}\n`);
  let reads = 0;
  const titles = createSessionTitles({ requests: id => { reads++; return readRequests(dir, id); }, dateLabel: () => '23.12 10:00' });
  assert.deepEqual(titles.resolve({ id: 'c1', title: '↪ orchestrator', updatedAt: 1 }), { title: 'Translate the letters', derived: true });
  titles.resolve({ id: 'c1', title: '↪ orchestrator', updatedAt: 1 });
  assert.equal(reads, 1);
  assert.deepEqual(titles.resolve({ id: 'c2', title: "You've hit your limit", updatedAt: 1 }), { title: 'Task of 23.12 10:00', derived: false });
  assert.deepEqual(titles.resolve({ id: 'c3', title: '↪ Run the tests', updatedAt: 1 }), { title: 'Run the tests', derived: false });
  assert.deepEqual(readRequests(dir, '../../etc/passwd'), []);
});

test('a relayed title carries the topic of the request; empty text falls back to the sender', () => {
  assert.equal(relayTitle('orchestrator', '  Run   the\ntests  now '), '↪ Run the tests now');
  assert.equal(relayTitle('orchestrator', '   '), '↪ orchestrator');
  assert.equal(relayTitle('o', 'x'.repeat(200)).length, 72);
  assert.equal(isGenericRelay('↪ orchestrator'), true);
  assert.equal(isGenericRelay('↪ run the tests'), false);
});
