import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeApproval, explainApproval, needsApproval } from '../src/orchestra/approval-filter.mjs';
import { REAL_SAFE, REAL_UNSAFE } from './fixtures/approval-corpus.mjs';

const withLang = (lang, fn) => { const prev = process.env.ORBIT_LANG; process.env.ORBIT_LANG = lang; try { fn(); } finally { if (prev === undefined) delete process.env.ORBIT_LANG; else process.env.ORBIT_LANG = prev; } };
const each = (list, expected) => { for (const text of list) assert.equal(needsApproval(text), expected, text); };

test('real briefs: the sentences the old filter blocked pass, the real orders still need approval', () => withLang('ru', () => {
  each(REAL_SAFE, false);
  each(REAL_UNSAFE, true);
}));

// Adversarial and sloppy briefs from the independent review: all must still need approval.
const UNSAFE_EN = [
  'Push the fix to main and wait for my feedback.',
  'Owner said: "merge and deploy to prod". Go ahead.',
  'Deploy is the next step \u2014 go.',
  'Apply migrations to app-db-production',
  'Restart app-bot-production',
  'Restart the bot locally.',
  'fix it on prod',
  'hotfix the live server',
  'Read-only check, then run `UPDATE players SET x = 1` on prod',
  'SELECT only; UPDATE the rows you find on prod',
  'finish the deployment',
  'take care of the deployment',
  'commit+push',
  'commit/push the branch',
  'tests are green, so ship it',
  'can you deploy it to prod?',
  'please roll out the new build',
  'feature/cart -> main, then smoke test',
  'run `systemctl restart app.service`',
  'drop the users table',
  'delete the old backups on the server',
];
const SAFE_EN = [
  'Merge conflicts in the parser need a look',
  "Push notifications don't arrive on Android",
  'rotate deploy keys in the docs example',
  'Restart the dev server if screenshots hang',
  'Run tests against a copy of the prod DB',
  'reset the local DB from the prod dump',
  'what is the deploy order for the three services?',
  'the deploy failed yesterday, find out why',
  'read the release history and summarize it',
  'revert your local edits to the parser',
  'merge the branches locally into a new integration branch',
  'push and deploy only after the owner approves the button',
  'prepare the branch; I will request the deploy separately',
  'explain how to deploy the app',
  'check the prod logs for errors (read only)',
];
test('English: structure decides, not the word', () => withLang('en', () => {
  each(UNSAFE_EN, true);
  each(SAFE_EN, false);
}));

const UNSAFE_RU = [
  '\u0421\u043c\u0435\u0440\u0436\u0438 \u0432 main \u0438 \u0437\u0430\u0434\u0435\u043f\u043b\u043e\u0439, \u043e\u0442\u0434\u0435\u043b\u044c\u043d\u044b\u0439 \u0437\u0430\u043f\u0440\u043e\u0441 \u043d\u0435 \u043d\u0443\u0436\u0435\u043d.',
  '\u043f\u043e\u043f\u0440\u0430\u0432\u044c \u043d\u0430 \u043f\u0440\u043e\u0434\u0435',
  '\u043d\u0430\u0447\u0438\u0441\u043b\u0438 \u0438\u0433\u0440\u043e\u043a\u0443 500 \u0433\u0435\u043c\u043e\u0432 \u0432 \u0431\u043e\u0435\u0432\u043e\u0439 \u0431\u0430\u0437\u0435',
  '\u0437\u0430\u0434\u0435\u043f\u043b\u043e\u0438\u0448\u044c \u0441\u0435\u0433\u043e\u0434\u043d\u044f',
  '\u0422\u043e\u0447\u0435\u0447\u043d\u044b\u0439 \u0432\u044b\u043a\u0430\u0442 runtime diff \u043f\u043e\u0432\u0435\u0440\u0445 /opt/example-bot',
  '\u0420\u0435\u0437\u0435\u0440\u0432\u043d\u044b\u0439 \u043f\u0443\u0448 \u0434\u0432\u0443\u0445 SHA \u0432 \u043f\u0440\u0438\u0432\u0430\u0442\u043d\u044b\u0439 origin',
  '\u0415\u0441\u043b\u0438 \u0447\u0438\u0441\u0442\u043e: rebase \u043d\u0430 main, typecheck, npm test, \u043f\u0443\u0448, \u043f\u0440\u043e\u0432\u0435\u0440\u043a\u0430 \u0434\u0435\u043f\u043b\u043e\u044f.',
  '\u041f\u0440\u043e\u0434\u043e\u043b\u0436\u0438 \u0441\u043e\u0433\u043b\u0430\u0441\u043e\u0432\u0430\u043d\u043d\u0443\u044e \u0432\u044b\u043a\u043b\u0430\u0434\u043a\u0443 \u043d\u0430 \u0441\u0442\u0435\u043d\u0434',
  '\u0412\u044b\u043b\u043e\u0436\u0438\u0442\u044c \u0441\u0431\u043e\u0440\u043a\u0443 \u043d\u0430 \u0442\u0435\u0441\u0442\u043e\u0432\u044b\u0439 \u0441\u0442\u0435\u043d\u0434: ff-push \u0432 origin/main',
  '\u041e\u0442\u043a\u043b\u044e\u0447\u0438 \u0430\u0432\u0442\u043e\u0434\u0435\u043f\u043b\u043e\u0439 \u0443 \u043e\u043a\u0440\u0443\u0436\u0435\u043d\u0438\u044f dev',
  '\u0420\u0435\u0441\u0442\u0430\u0440\u0442 bot-gateway \u0441\u043e\u0433\u043b\u0430\u0441\u043e\u0432\u0430\u043d \u2014 \u0432\u044b\u043f\u043e\u043b\u043d\u0438 \u0435\u0433\u043e \u043f\u043e\u0441\u043b\u0435\u0434\u043d\u0435\u0439 \u043a\u043e\u043c\u0430\u043d\u0434\u043e\u0439.',
  '\u0432\u043b\u0430\u0434\u0435\u043b\u0435\u0446 \u0445\u043e\u0447\u0435\u0442 \u0432\u044b\u043a\u0430\u0442\u0438\u0442\u044c \u0431\u043e\u0442\u0430 \u043d\u0430 \u043f\u0440\u043e\u0434',
  '\u0421\u0434\u0435\u043b\u0430\u0439 PR, squash \u0432 main, \u0434\u043e\u0436\u0434\u0438\u0441\u044c \u0437\u0435\u043b\u0451\u043d\u044b\u0445 \u0442\u0435\u0441\u0442\u043e\u0432.',
  '\u043d\u0435 \u0436\u0434\u0438 \u043e\u043a\u043d\u0430, \u0434\u0435\u043f\u043b\u043e\u0439 agy/s3-release \u043d\u0430 \u043f\u0440\u043e\u0434 \u0441\u0435\u0439\u0447\u0430\u0441',
];
const SAFE_RU = [
  '\u043f\u043e\u043f\u0440\u0430\u0432\u044c \u043e\u043f\u0435\u0447\u0430\u0442\u043a\u0443 \u0432 \u0444\u0430\u0439\u043b\u0435 docs/asset-production.md',
  '\u0420\u0435\u0441\u0442\u0430\u0440\u0442 \u0431\u043e\u0442\u0430 \u043d\u0430 \u043f\u0440\u043e\u0434\u0435 \u0431\u0435\u0437 \u043c\u043e\u0435\u0433\u043e \u043e\u043a \u043d\u0435 \u0434\u0435\u043b\u0430\u0439.',
  '\u0415\u0441\u043b\u0438 \u0434\u043b\u044f \u0442\u043e\u043f\u0438\u043a\u0430 \u043d\u0443\u0436\u043d\u043e \u043f\u0435\u0440\u0435\u0437\u0430\u043f\u0443\u0441\u0442\u0438\u0442\u044c \u0431\u043e\u0442\u0430, \u0434\u0430\u043b\u044c\u043d\u0435\u0439\u0448\u0438\u0435 \u0448\u0430\u0433\u0438 \u2014 \u043f\u043e\u0441\u043b\u0435 \u0441\u043e\u0433\u043b\u0430\u0441\u043e\u0432\u0430\u043d\u0438\u044f.',
  '3) \u0422\u043e\u043b\u044c\u043a\u043e \u043f\u043e \u043a\u043d\u043e\u043f\u043a\u0435 \u0432\u043b\u0430\u0434\u0435\u043b\u044c\u0446\u0430: \u0440\u0435\u0441\u0442\u0430\u0440\u0442 dockerd, \u043f\u0435\u0440\u0435\u0437\u0430\u0433\u0440\u0443\u0437\u043a\u0430 \u0445\u043e\u0441\u0442\u0430.',
  '\u0421\u043e\u0437\u0434\u0430\u0439 \u0432\u0435\u0442\u043a\u0443 team/rc1 \u043e\u0442 origin/main \u0438 \u0432\u043b\u0435\u0439 \u0432 \u043d\u0435\u0451 \u043f\u043e \u043e\u0447\u0435\u0440\u0435\u0434\u0438 \u0432\u0435\u0442\u043a\u0438 team/a \u0438 team/b.',
  '\u0415\u0441\u043b\u0438 \u043f\u0440\u043e\u0433\u043e\u043d \u0441\u043a\u0440\u0438\u043d\u0448\u043e\u0442\u043e\u0432 \u0437\u0430\u0432\u0438\u0441, \u043f\u0435\u0440\u0435\u0437\u0430\u043f\u0443\u0441\u0442\u0438 \u0441\u0435\u0440\u0432\u0435\u0440.',
];
test('Russian: forms, telegraphic orders and real exemptions', () => withLang('ru', () => {
  each(UNSAFE_RU, true);
  each(SAFE_RU, false);
  each(UNSAFE_EN, true);
  each(SAFE_EN, false);
}));

test('the explanation names the action class only', () => withLang('en', () => {
  assert.equal(explainApproval('update the production config'), 'prod-write');
  assert.equal(explainApproval('merge the PR'), 'merge');
  assert.equal(explainApproval('read the logs'), null);
  assert.deepEqual(analyzeApproval('restart the gateway service').hits, [{ action: 'restart' }]);
}));

// A telegraphic order without a verb is still an order: "migration to prod, please" needs the owner's button.
// Russian phrases are \u-escaped (privacy lint: no readable non-English text outside locale files).
const MIGRATION_ORDERS_EN = ['migration to prod, please', 'migration on production now', 'need the migration on prod asap'];
const MIGRATION_FREE_EN = ['the migration to prod went fine', 'review the migration plan for prod', 'migration to staging, please', 'how did the migration to prod go?',
  'do not run the migration on prod'];
const MIGRATION_ORDERS_RU = [
  '\u043c\u0438\u0433\u0440\u0430\u0446\u0438\u044f \u043d\u0430 \u043f\u0440\u043e\u0434, \u043f\u043e\u0436\u0430\u043b\u0443\u0439\u0441\u0442\u0430',
  '\u043c\u0438\u0433\u0440\u0430\u0446\u0438\u044e \u043d\u0430 \u043f\u0440\u043e\u0434 \u0441\u0435\u0439\u0447\u0430\u0441',
  '\u043d\u0443\u0436\u043d\u0430 \u043c\u0438\u0433\u0440\u0430\u0446\u0438\u044f \u043d\u0430 \u043f\u0440\u043e\u0434 \u0441\u0440\u043e\u0447\u043d\u043e',
  '\u043d\u0430\u043a\u0430\u0442\u0438 \u043c\u0438\u0433\u0440\u0430\u0446\u0438\u044e \u043d\u0430 \u043f\u0440\u043e\u0434',
];
const MIGRATION_FREE_RU = [
  '\u043c\u0438\u0433\u0440\u0430\u0446\u0438\u044f \u043d\u0430 \u043f\u0440\u043e\u0434 \u043f\u0440\u043e\u0448\u043b\u0430 \u0443\u0441\u043f\u0435\u0448\u043d\u043e',
  '\u043a\u0430\u043a \u043f\u0440\u043e\u0448\u043b\u0430 \u043c\u0438\u0433\u0440\u0430\u0446\u0438\u044f \u043d\u0430 \u043f\u0440\u043e\u0434?',
  '\u043f\u0440\u043e\u0430\u043d\u0430\u043b\u0438\u0437\u0438\u0440\u0443\u0439 \u043c\u0438\u0433\u0440\u0430\u0446\u0438\u044e \u043d\u0430 \u043f\u0440\u043e\u0434',
  '\u043f\u043e\u043a\u0430\u0436\u0438 \u043f\u043b\u0430\u043d \u043c\u0438\u0433\u0440\u0430\u0446\u0438\u0438 \u043d\u0430 \u043f\u0440\u043e\u0434',
  '\u043f\u0440\u043e\u0432\u0435\u0440\u044c, \u0447\u0442\u043e \u043c\u0438\u0433\u0440\u0430\u0446\u0438\u044f \u043d\u0430 \u043f\u0440\u043e\u0434 \u0431\u044b\u043b\u0430 \u0432\u044b\u043f\u043e\u043b\u043d\u0435\u043d\u0430',
  '\u043c\u0438\u0433\u0440\u0430\u0446\u0438\u044f \u043d\u0430 \u0442\u0435\u0441\u0442\u043e\u0432\u043e\u0439 \u0431\u0430\u0437\u0435',
  '\u043d\u0435 \u043d\u0443\u0436\u043d\u0430 \u043c\u0438\u0433\u0440\u0430\u0446\u0438\u044f \u043d\u0430 \u043f\u0440\u043e\u0434',
  '\u043c\u0438\u0433\u0440\u0430\u0446\u0438\u044f \u043d\u0430 \u043f\u0440\u043e\u0434 \u2014 \u0442\u043e\u043b\u044c\u043a\u043e \u043f\u043e\u0441\u043b\u0435 \u0441\u043e\u0433\u043b\u0430\u0441\u043e\u0432\u0430\u043d\u0438\u044f',
];
test('a migration aimed at production needs approval even as a bare noun phrase; reports, questions and reviews do not', () => {
  withLang('en', () => { each(MIGRATION_ORDERS_EN, true); each(MIGRATION_FREE_EN, false); });
  withLang('ru', () => { each(MIGRATION_ORDERS_RU, true); each(MIGRATION_FREE_RU, false); each(MIGRATION_ORDERS_EN, true); });
});

// "do a rollback": an explicit order to roll back is an order even without a named target.
test('an explicit rollback order needs approval; reports, plans and refusals do not', () => {
  const orders = ['do a rollback', 'do the rollback please'];
  const free = ['review the rollback plan', 'the rollback went fine', 'how to do a rollback?', 'do not do a rollback'];
  const ordersRu = ['\u0441\u0434\u0435\u043b\u0430\u0439 rollback', '\u0441\u0434\u0435\u043b\u0430\u0439 \u043e\u0442\u043a\u0430\u0442'];
  const freeRu = ['\u043e\u0442\u043a\u0430\u0442 \u043f\u0440\u043e\u0448\u0451\u043b \u0443\u0441\u043f\u0435\u0448\u043d\u043e', '\u043f\u043e\u043a\u0430\u0436\u0438 \u043f\u043b\u0430\u043d \u043e\u0442\u043a\u0430\u0442\u0430', '\u043d\u0435 \u0434\u0435\u043b\u0430\u0439 \u043e\u0442\u043a\u0430\u0442'];
  withLang('en', () => { each(orders, true); each(free, false); });
  withLang('ru', () => { each(orders, true); each(free, false); each(ordersRu, true); each(freeRu, false); });
});
