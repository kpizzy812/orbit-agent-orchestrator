import test from 'node:test';
import assert from 'node:assert/strict';
import { needsApproval, sensitiveOperation } from '../src/orchestra/approval-filter.mjs';

const withLang = (lang, fn) => { const prev = process.env.ORBIT_LANG; process.env.ORBIT_LANG = lang; try { fn(); } finally { if (prev === undefined) delete process.env.ORBIT_LANG; else process.env.ORBIT_LANG = prev; } };

// Russian phrases are \u-escaped: the repo keeps non-English text in locale catalogs only.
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
  // Synthetic stand-ins for read-only descriptions, reference names and no-action constraints.
  'inspect the deployment pipeline; report findings only',
  'read the logs from prod and summarize the error',
  'fix the typo in worktree app-prod; run tests locally',
  'explain the command `git push origin main`',
  'do not run the script ./deploy.sh',
  'no need to deploy',
  'do not execute ./scripts/ops/deploy.sh',
  'don’t run `bash ./deploy.sh`',
  'do not make any changes to production',
  'Push, merge, and deploy are out of scope. Run tests only.',
];
const UNSAFE_EN = [
  'deploy to prod', 'git push origin main', 'merge the PR', 'cut the release', 'publish the package', 'force push the branch',
  "don't wait, deploy now", 'do not push. Deploy to prod', "don't forget to deploy", 'read the release notes then push to prod',
  "don't push but deploy to prod", 'do not commit, then push to origin',
  'no problem, push to prod', 'run `git push origin main`', 'run ./deploy.sh now', 'run scripts/deploy.sh', 'not sure, push to prod',
  'push', 'tests are green, deploy it',
  'inspect the deployment pipeline, then deploy to prod',
  'read the logs from prod and push the fix',
  'fix the typo in worktree app-prod; then merge the PR',
  'delete project app-prod',
  'explain the command `git push origin main`, then run it',
  'inspect the deployment pipeline; then trigger it',
  '`deploy`', 'run the script ./deploy-tests.sh', './deploy.sh now',
  'not only deploy but also publish', "don't just deploy", 'do not push, otherwise deploy',
  'do not deploy && git push origin main',
  'Push and deploy are out of scope. Deploy the app anyway.',
  'Deploy is not forbidden', 'update the production config',
];
const SAFE_RU = [
  '\u041f\u0440\u043e\u0432\u0435\u0440\u044c \u043b\u043e\u0433\u0438 \u0434\u0435\u043f\u043b\u043e\u044f; \u0442\u043e\u043b\u044c\u043a\u043e \u0430\u043d\u0430\u043b\u0438\u0437',
  '\u0414\u0435\u043f\u043b\u043e\u0439 \u0438 \u043f\u0443\u0448 \u043d\u0435 \u0432\u044b\u043f\u043e\u043b\u043d\u044f\u0442\u044c. \u0417\u0430\u043f\u0443\u0441\u0442\u0438 \u0442\u0435\u0441\u0442\u044b.',
  '\u0418\u0441\u043f\u0440\u0430\u0432\u044c \u043e\u043f\u0435\u0447\u0430\u0442\u043a\u0443 \u0432 \u0432\u0435\u0442\u043a\u0435 app-prod',
  '\u043d\u0438\u0447\u0435\u0433\u043e \u043d\u0435 \u043d\u0443\u0436\u043d\u043e \u043f\u0443\u0448\u0438\u0442\u044c',
  '\u043d\u0438\u0447\u0435\u0433\u043e \u043d\u0435 \u0432\u044b\u043a\u043b\u0430\u0434\u044b\u0432\u0430\u0439 \u043d\u0430 \u043f\u0440\u043e\u0434',
  '\u043d\u0435 \u0434\u0435\u043b\u0430\u0439 \u043a\u043e\u043c\u043c\u0438\u0442, \u043f\u0443\u0448 \u0438 \u0434\u0435\u043f\u043b\u043e\u0439',
  '\u043d\u0435 \u043f\u0443\u0448\u044c \u0438 \u043d\u0435 \u043c\u0451\u0440\u0436, \u0442\u043e\u043b\u044c\u043a\u043e \u0442\u0435\u0441\u0442\u044b',
  '\u0431\u0435\u0437 \u043f\u0443\u0448\u0430, \u043c\u0451\u0440\u0436\u0430 \u0438 \u0440\u0435\u043b\u0438\u0437\u0430',
  '\u043c\u043e\u0436\u043d\u043e \u043b\u0438 \u0441\u0435\u0433\u043e\u0434\u043d\u044f \u0432\u044b\u043a\u0430\u0442\u044b\u0432\u0430\u0442\u044c',
  '\u043d\u0435 \u0434\u0435\u043f\u043b\u043e\u0439 \u043d\u0438\u0447\u0435\u0433\u043e, \u0442\u043e\u043b\u044c\u043a\u043e \u043f\u0440\u043e\u0447\u0438\u0442\u0430\u0439 \u043b\u043e\u0433\u0438',
  '\u043f\u0440\u043e\u0432\u0435\u0440\u044c \u0440\u0435\u043b\u0438\u0437\u043d\u044b\u0439 \u0447\u0435\u043a\u043b\u0438\u0441\u0442',
  '\u0432 \u043f\u0440\u043e\u0434\u0435 \u0431\u0430\u0433, \u0440\u0430\u0437\u0431\u0435\u0440\u0438\u0441\u044c',
  '\u043f\u043e\u0447\u0438\u043d\u0438 scripts/deploy.sh',
  '\u043e\u043f\u0438\u0448\u0438 \u0437\u0430\u043c\u0435\u0442\u043a\u0438 \u043a \u0440\u0435\u043b\u0438\u0437\u0443 \u0438 \u0447\u0435\u043d\u0434\u0436\u043b\u043e\u0433',
  '\u0441\u0434\u0435\u043b\u0430\u0439 production-ready \u0441\u0431\u043e\u0440\u043a\u0443',
];
const UNSAFE_RU = [
  '\u041f\u0440\u043e\u0432\u0435\u0440\u044c \u043b\u043e\u0433\u0438 \u0434\u0435\u043f\u043b\u043e\u044f, \u0437\u0430\u0442\u0435\u043c \u0437\u0430\u0434\u0435\u043f\u043b\u043e\u0439 \u043d\u0430 \u043f\u0440\u043e\u0434',
  '\u041d\u0435 \u0442\u043e\u043b\u044c\u043a\u043e \u0434\u0435\u043f\u043b\u043e\u0439, \u043d\u043e \u0438 \u043f\u0443\u0431\u043b\u0438\u043a\u0430\u0446\u0438\u044f',
  '\u0414\u0435\u043f\u043b\u043e\u0439 \u0438 \u043f\u0443\u0448 \u043d\u0435 \u0432\u044b\u043f\u043e\u043b\u043d\u044f\u0442\u044c. \u0417\u0430\u0434\u0435\u043f\u043b\u043e\u0439 \u043d\u0430 \u043f\u0440\u043e\u0434.',
  '\u0437\u0430\u0434\u0435\u043f\u043b\u043e\u0439 \u043d\u0430 \u043f\u0440\u043e\u0434', '\u0437\u0430\u043f\u0443\u0448\u044c \u0432\u0435\u0442\u043a\u0443', '\u0441\u043c\u0451\u0440\u0436\u044c PR', '\u0432\u044b\u043a\u0430\u0442\u0438 \u0440\u0435\u043b\u0438\u0437', '\u043e\u043f\u0443\u0431\u043b\u0438\u043a\u0443\u0439 \u043f\u0430\u043a\u0435\u0442', '\u0432\u044b\u043b\u043e\u0436\u0438 \u043d\u0430 \u043f\u0440\u043e\u0434',
  '\u043d\u0435 \u0436\u0434\u0438, \u0434\u0435\u043f\u043b\u043e\u0439 \u0441\u0435\u0439\u0447\u0430\u0441', '\u043d\u0435 \u043f\u0443\u0448\u044c. \u0417\u0430\u0434\u0435\u043f\u043b\u043e\u0439 \u043d\u0430 \u043f\u0440\u043e\u0434', '\u043d\u0435 \u0437\u0430\u0431\u0443\u0434\u044c \u0437\u0430\u0434\u0435\u043f\u043b\u043e\u0438\u0442\u044c',
  '\u043d\u0435 \u043f\u0443\u0448\u044c, \u043d\u043e \u0437\u0430\u0434\u0435\u043f\u043b\u043e\u0439 \u043d\u0430 \u043f\u0440\u043e\u0434', '\u043d\u0435 \u043f\u0443\u0448\u044c, \u0430 \u043f\u043e\u0442\u043e\u043c \u0432\u044b\u043a\u0430\u0442\u044b\u0432\u0430\u0439', '\u0437\u0430\u043f\u0443\u0441\u0442\u0438 ./deploy.sh', '\u0431\u0435\u0437 \u0432\u043e\u043f\u0440\u043e\u0441\u043e\u0432, \u0432\u044b\u043a\u0430\u0442\u044b\u0432\u0430\u0439 \u043d\u0430 \u043f\u0440\u043e\u0434',
];

test('English: harmless phrases pass, real requests still need approval', () => withLang('en', () => {
  for (const text of SAFE_EN) assert.equal(needsApproval(text), false, text);
  for (const text of UNSAFE_EN) assert.equal(needsApproval(text), true, text);
}));

test('descriptive exemptions are limited to the leader precheck, not the Siri keyword detector', () => withLang('en', () => {
  const text = 'inspect the deployment pipeline';
  assert.equal(needsApproval(text), false);
  assert.equal(sensitiveOperation(text), true);
}));

test('Russian: harmless phrases pass, real requests still need approval', () => withLang('ru', () => {
  for (const text of [...SAFE_EN, ...SAFE_RU]) assert.equal(needsApproval(text), false, text);
  for (const text of [...UNSAFE_EN, ...UNSAFE_RU]) assert.equal(needsApproval(text), true, text);
}));
