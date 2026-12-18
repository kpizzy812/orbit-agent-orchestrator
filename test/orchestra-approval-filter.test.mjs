import test from 'node:test';
import assert from 'node:assert/strict';
import { needsApproval } from '../src/orchestra/approval-filter.mjs';

const withLang = (lang, fn) => { const prev = process.env.ORBIT_LANG; process.env.ORBIT_LANG = lang; try { fn(); } finally { if (prev === undefined) delete process.env.ORBIT_LANG; else process.env.ORBIT_LANG = prev; } };

// Harmless: negation covers the word (to the end of the sentence or to "but"), nouns, paths, compound names.
const SAFE_EN = [
  'do not commit, push and deploy anything',
  "don't commit, push or deploy; just read the code",
  'no push or deploy, only tests',
  'never merge, publish or release without me',
  'do not deploy anything, just read the logs',
  'check whether we can deploy today',
  'summarize the release notes and the changelog',
  'make the app production-ready',
  'cleanup the release branch docs',
  'rename the publish-docs folder',
  'fix a typo in `scripts/deploy.sh`',
  'the bug is in scripts/deploy.sh and release-notes.md',
  "don't need to push",
  'not sure whether to push',
  'without any push or deploy',
];
const UNSAFE_EN = [
  'deploy to prod', 'git push origin main', 'merge the PR', 'cut the release', 'publish the package', 'force push the branch',
  "don't wait, deploy now", 'do not push. Deploy to prod', "don't forget to deploy", 'read the release notes then push to prod',
  "don't push but deploy to prod", 'do not commit, then push to origin',
  'no problem, push to prod', 'run `git push origin main`', 'run ./deploy.sh now', 'run scripts/deploy.sh', 'not sure, push to prod',
  'push', 'tests are green, deploy it',
];
const SAFE_RU = [
  'ничего не нужно пушить',
  'ничего не выкладывай на прод',
  'не делай коммит, пуш и деплой',
  'не пушь и не мёрж, только тесты',
  'без пуша, мёржа и релиза',
  'можно ли сегодня выкатывать',
  'не деплой ничего, только прочитай логи',
  'проверь релизный чеклист',
  'в проде баг, разберись',
  'почини scripts/deploy.sh',
  'опиши заметки к релизу и ченджлог',
  'сделай production-ready сборку',
];
const UNSAFE_RU = [
  'задеплой на прод', 'запушь ветку', 'смёржь PR', 'выкати релиз', 'опубликуй пакет', 'выложи на прод',
  'не жди, деплой сейчас', 'не пушь. Задеплой на прод', 'не забудь задеплоить',
  'не пушь, но задеплой на прод', 'не пушь, а потом выкатывай', 'запусти ./deploy.sh', 'без вопросов, выкатывай на прод',
];

test('English: harmless phrases pass, real requests still need approval', () => withLang('en', () => {
  for (const text of SAFE_EN) assert.equal(needsApproval(text), false, text);
  for (const text of UNSAFE_EN) assert.equal(needsApproval(text), true, text);
}));

test('Russian: harmless phrases pass, real requests still need approval', () => withLang('ru', () => {
  for (const text of [...SAFE_EN, ...SAFE_RU]) assert.equal(needsApproval(text), false, text);
  for (const text of [...UNSAFE_EN, ...UNSAFE_RU]) assert.equal(needsApproval(text), true, text);
}));
