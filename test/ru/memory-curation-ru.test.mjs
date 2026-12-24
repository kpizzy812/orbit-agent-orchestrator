// Private: Russian card text exercises the Russian stemmer hook (src/locales/ru/memory-text.mjs); it works whatever ORBIT_LANG is.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createMemory } from '../../src/orchestra/memory-core.mjs';

process.env.ORBIT_LANG = 'en'; // the replies checked here are the English ones; only the card text is Russian

const DAY = 86400000;
function fixture(t, extra = {}) {
  const clock = { at: Date.UTC(2026, 11, 1) };
  const dir = mkdtempSync(join(tmpdir(), 'memory-cur-'));
  const m = createMemory(dir, { now: () => clock.at, log: () => {}, ...extra });
  t.after(() => { m.close(); rmSync(dir, { recursive: true, force: true }); });
  const run = (n, answer, ok = true, agent = 'alpha') => m.finish({ project: 'A', agent, taskId: n, ok, answer });
  return { dir, m, clock, run, cmd: text => m.command('A', text) };
}
const LESSON = 'Lesson: перезапуск сервиса внутри агентской сессии делать отдельным последним вызовом';
const PARAPHRASE = 'Lesson: агент рестартует сервис, внутри которого сам работает: сделать рестарт отдельным последним вызовом';

test('one lesson repeated by different runs becomes one active card, not a card per run', t => {
  const { m, run, cmd } = fixture(t);
  run(1, LESSON);
  assert.match(cmd('list lesson'), /\[pending\]/);
  run(2, PARAPHRASE);
  run(3, LESSON);
  run(4, PARAPHRASE, true, 'beta');
  const lines = cmd('list lesson').split('\n');
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /\[/); // active
  assert.match(cmd('history 1'), /auto-approve/);
  assert.match(m.context({ project: 'A', agent: 'x', query: 'перезапуск сервиса в агентской сессии' }), /отдельным последним вызовом/);
  assert.equal(JSON.parse(cmd('stats')).curation['auto-approve'], 1);
});

test('paraphrases inside one run are one signal and never self-activate', t => {
  const { run, cmd } = fixture(t);
  run(1, `${LESSON}\n${PARAPHRASE}`);
  run(1, LESSON); // retry of the same run is idempotent
  assert.equal(cmd('list').split('\n').length, 1);
  assert.match(cmd('show 1'), /\[pending\].*×1/);
});

test('an agent repeating a suggestion does not activate it by itself', t => {
  const { m, clock, cmd } = fixture(t);
  const suggest = text => m.tool('A', { action: 'suggest', text });
  const first = suggest('Деплой только после согласования владельца');
  suggest('Деплой только после согласования владельца');
  assert.equal(first.state, 'pending');
  clock.at += 2 * 3600000; // a later hour is an independent signal
  assert.equal(suggest('Деплой только после согласования владельца').state, 'active');
  assert.match(cmd('history 1'), /auto-approve/);
});

test('owner restating a proposal confirms it; a rejected paraphrase stays rejected', t => {
  const { m, run, cmd } = fixture(t);
  run(1, LESSON);
  cmd('lesson перезапуск сервиса внутри агентской сессии делать отдельным последним вызовом');
  assert.match(cmd('show 1'), /^#1 lesson v2: /);
  assert.match(cmd('history 1'), /v2 approve active/);
  assert.equal(cmd('list').split('\n').length, 1);
  run(2, 'Lesson: проверять лимиты подписок раньше чем искать баги в агентах');
  cmd('reject 2');
  run(3, 'Lesson: прежде искать баги в агентах проверять лимиты подписок');
  run(4, 'Lesson: проверять лимиты подписок раньше, чем искать баги в агентах');
  assert.match(cmd('show 2'), /rejected/);
  assert.equal(JSON.parse(cmd('stats')).counts.rejected, 1);
  assert.doesNotMatch(m.context({ project: 'A', agent: 'x', query: 'лимиты подписок баги агентов' }), /проверять лимиты/);
});

test('single-signal leftovers are archived by age; a returning signal revives them', t => {
  const { clock, run, cmd } = fixture(t);
  run(1, 'Lesson: проверить журнал планировщика перед ручным запуском задач');
  run(2, 'Lesson: сверить версию Node перед запуском тестов хранилища');
  clock.at += 10 * DAY;
  run(3, 'Fact: сервер находится в Нидерландах');
  assert.match(cmd('show 1'), /pending/);
  clock.at += 6 * DAY; // 16 days since the first two, 6 since the last
  run(4, 'Fact: резервные копии лежат на втором диске');
  assert.match(cmd('show 1'), /archived/);
  assert.match(cmd('show 3'), /pending/);
  assert.equal(JSON.parse(cmd('stats')).curation['auto-archive'], 2);
  // history is kept, nothing is deleted
  assert.match(cmd('history 1'), /auto-archive/);
  run(5, 'Lesson: проверить журнал планировщика перед ручным запуском задач');
  assert.match(cmd('history 1'), /revive/);
  assert.match(cmd('history 1'), /auto-approve/);
});

test('curate auto sweeps on demand and reports what changed', t => {
  const { clock, run, cmd } = fixture(t);
  run(1, 'Lesson: проверить журнал планировщика перед ручным запуском задач');
  clock.at += 20 * DAY;
  assert.match(cmd('curate auto'), /archived 1/);
  assert.equal(cmd('curate'), 'No entries.');
});

test('migration: legacy database is backed up first and curated once', t => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-mig-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'memory.sqlite');
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE items(id INTEGER PRIMARY KEY, scope TEXT NOT NULL, data TEXT NOT NULL);
    CREATE INDEX by_scope ON items(scope);
    CREATE TABLE outcomes(scope TEXT, run TEXT, agent TEXT, result TEXT, at INTEGER, UNIQUE(scope,run));
    CREATE TABLE impressions(scope TEXT, item INTEGER, n INTEGER, PRIMARY KEY(scope,item));
    CREATE TABLE metrics(scope TEXT PRIMARY KEY, contexts INTEGER, recalls INTEGER, hits INTEGER);`);
  const scope = createHash('sha256').update('A').digest('hex');
  const card = (text, signals) => JSON.stringify({ type: 'lesson', parent: null, source: 'reflection:alpha', signals,
    versions: [{ text, state: 'pending', pinned: false, at: 1, op: 'create' }] });
  const insert = old.prepare('INSERT INTO items(scope,data) VALUES(?,?)');
  insert.run(scope, card('перезапуск сервиса внутри агентской сессии делать отдельным последним вызовом', 1));
  insert.run(scope, card('агент рестартует сервис, внутри которого сам работает: сделать рестарт отдельным последним вызовом', 1));
  insert.run(scope, card('проверить журнал планировщика перед ручным запуском задач', 2));
  old.close();
  const at = Date.UTC(2026, 11, 16, 10, 0, 0);
  const m = createMemory(dir, { now: () => at, log: () => {} });
  const backups = readdirSync(dir).filter(name => name.includes('.bak-v0-'));
  assert.equal(backups.length, 1);
  assert.ok(statSync(join(dir, backups[0])).size > 0);
  assert.equal(statSync(join(dir, backups[0])).mode & 0o777, 0o600);
  const copy = new DatabaseSync(join(dir, backups[0]), { readOnly: true });
  assert.equal(copy.prepare('SELECT count(*) n FROM items').get().n, 3);
  assert.ok(!copy.prepare('SELECT data FROM items').all().some(r => /merge|auto-/.test(r.data))); // pre-migration state
  copy.close();
  const cmd = text => m.command('A', text);
  assert.match(cmd('show 2'), /archived/);
  assert.match(cmd('show 1'), /^#1 lesson v2: .*×2$/); // the paraphrase added its signal to the survivor, which activated
  assert.match(cmd('show 3'), /^#3 lesson v2: .*×2$/); // legacy signals ≥ 2
  m.close();
  const db = new DatabaseSync(file);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
  db.close();
  createMemory(dir, { now: () => at + 1000, log: () => {} }).close();
  assert.equal(readdirSync(dir).filter(name => name.includes('.bak-')).length, 1); // no second backup
});

test('migration is skipped, not fatal, when the backup cannot be made; fresh databases need none', t => {
  const fresh = mkdtempSync(join(tmpdir(), 'memory-fresh-'));
  const dir = mkdtempSync(join(tmpdir(), 'memory-skip-'));
  t.after(() => { rmSync(fresh, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true }); });
  createMemory(fresh, { log: () => {} }).close();
  assert.deepEqual(readdirSync(fresh).filter(n => n.includes('.bak')), []);
  const at = Date.UTC(2026, 11, 16, 10, 0, 0);
  const seed = createMemory(dir, { now: () => at, log: () => {} });
  seed.command('A', 'knowledge Старая запись');
  seed.close();
  const db = new DatabaseSync(join(dir, 'memory.sqlite'));
  db.exec('PRAGMA user_version=0');
  db.close();
  const target = join(dir, `memory.sqlite.bak-v0-20261216100000`);
  const blocker = new DatabaseSync(target); blocker.close(); // the backup name is taken
  const logs = [];
  const m = createMemory(dir, { now: () => at, log: entry => logs.push(entry) });
  assert.equal(logs[0]?.event, 'memory.migrate.skipped');
  assert.match(m.command('A', 'show 1'), /Старая запись/);
  m.close();
  assert.ok(existsSync(target));
});
