process.env.ORBIT_LANG = 'en';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cutText, isStatement, parseReport, reportSignals } from '../src/orchestra/intake.mjs';
import { createBacklog } from '../src/orchestra/backlog.mjs';
import { proposalPage, proposalText } from '../src/orchestra/autonomy-view.mjs';
import { createChatActions, proposalProvider } from '../src/miniapp/chat-actions.mjs';

const texts = report => parseReport(report).map(x => x.text);
const visible = () => true;

test('a cut heading, its tail or a single word never becomes a proposal', () => {
  assert.deepEqual(texts('**Needs decision** merge the branch'), []);
  assert.deepEqual(texts('Needs decision: owner'), []);
  assert.deepEqual(texts('### Questions for the owner about billing\n- owner'), []);
  assert.deepEqual(texts('Next steps for the whole team:\n1. Add retries to the webhook client'), ['Add retries to the webhook client']);
  assert.equal(isStatement('Decide whether to keep:'), false);
});

test('a wrapped item is joined, marks go, the advice stays with its item', () => {
  const [first, second] = parseReport('Needs decision\n- **Keep the old payment form** for Germany? It breaks\n  the address check every week.\nRecommendation: remove it in January.\n\nNext steps:\n- cache the exchange rates locally');
  assert.deepEqual(first, { kind: 'decision', text: 'Keep the old payment form for Germany? It breaks the address check every week.', recommend: 'Remove it in January.' });
  assert.equal(second.text, 'Cache the exchange rates locally');
  assert.deepEqual(texts('Next steps\n\nAdd retries to the webhook client\nand log every failure.\n\nUnrelated text here.'), ['Add retries to the webhook client and log every failure.']);
});

test('a long text is cut at a sentence or a word and the cut is visible', () => {
  assert.equal(cutText('First sentence is here. Second one is much longer than allowed', 40), 'First sentence is here.');
  assert.equal(cutText('one two three four five six', 14), 'one two three…');
});

test('one report does not offer the same thing twice', () => {
  const report = 'Not done:\n- Add retries to the webhook client\nNext steps:\n- Add retries for the webhook client calls';
  assert.equal(reportSignals(report).length, 1);
});

function fixture(items = []) {
  let clock = 1_800_000_000_000;
  const store = createBacklog({ autonomy: { enabled: true, items, decisions: [] } }, { save() {}, now: () => clock });
  const offer = (title, extra = {}) => store.ingest({ kind: 'report', project: 'app', title, ...extra }, visible);
  return { store, offer, tick: ms => { clock += ms; } };
}

test('a repeat from another report is glued to the row; a dismissed one is not offered again for a month', () => {
  const f = fixture();
  const { id } = f.offer('Add a retry when the network drops in the catalogue');
  assert.equal(f.offer('Add retries when the network drops, in the catalogue', { brief: 'Users see an empty screen instead of the products they were looking for.' }).id, id);
  assert.equal(f.store.list(visible).items[0].seen, 2);
  f.store.dismiss(id, visible);
  assert.equal(f.offer('Add a retry when the network drops in the catalogue').status, 'dismissed');
  f.tick(31 * 86_400_000);
  assert.equal(f.offer('Add a retry when the network drops in the catalogue').status, 'proposed');
});

const row = (id, title, extra = {}) => ({ id: id.repeat(36), project: 'app', status: 'todo', triage: 'proposed', dependsOn: [], source: { kind: 'report' }, seen: 1, createdAt: 1, updatedAt: 1, title, brief: `next: ${title}`, ...extra });
test('rows saved by an older version are cleaned once: fragments go, cut titles are restored, repeats are merged', () => {
  const full = 'Decide whether to keep the old payment form for customers in Germany, because it breaks the address check and brings about ten support requests each week, while the new one is ready.';
  const f = fixture([row('a', '** merge the branch'), row('b', 'owner'), row('c', full.slice(0, 160), { brief: `decision: ${full}` }),
    row('d', 'Add a retry when the network drops'), row('e', 'Add retries when the network drops', { seen: 3 }), row('f', 'owner', { source: { kind: 'manual' } })]);
  assert.equal(f.store.tidy(), 3);
  const left = f.store.list(visible, { status: 'todo' }).items;
  assert.deepEqual(left.map(x => x.id[0]).sort(), ['c', 'd', 'f'], 'a row the owner added himself is not touched');
  assert.match(left.find(x => x.id[0] === 'c').title, /…$/);
  assert.equal(proposalText(left.find(x => x.id[0] === 'c')).title, full, 'the owner reads the whole sentence');
  assert.equal(left.find(x => x.id[0] === 'd').seen, 4);
  assert.equal(f.store.tidy(), 0);
});

test('the page shows the project, the matter, the advice and one row of buttons per proposal', () => {
  const items = [row('a', 'Keep <b> the old form?', { about: 'decision', recommend: 'Remove it.', brief: 'It breaks the address check.' }), row('b', 'Publish the page', { triage: 'owner', guard: 'deploy' }), row('c', 'Three words here'), row('d', 'On the second page')];
  const p = proposalPage(items);
  for (const part of ['Proposals: 4', '<b>1. app</b> · Needs your decision', 'Keep &lt;b&gt; the old form?', 'It breaks the address check.', '👉 Remove it.', 'deploy or publish']) assert.ok(p.text.includes(part), part);
  assert.deepEqual(p.reply_markup.inline_keyboard.map(r => r.length), [2, 1, 2, 3], 'an owner item can only be closed');
  assert.ok(p.reply_markup.inline_keyboard.flat().every(b => Buffer.byteLength(b.callback_data) <= 64));
  assert.match(proposalPage(items, 9).text, /On the second page/);
  assert.match(proposalPage([], 0, 'Closed: <x>').text, /Closed: &lt;x&gt;[\s\S]*No proposals/);
});

test('Mini App: a proposal is taken or closed once, against the text that was shown', async () => {
  let items = [row('a', 'Add a retry when the network drops')];
  const done = [];
  const actions = createChatActions({ providers: [proposalProvider({ list: () => items, describe: proposalText, accept: id => { done.push(['yes', id]); items = []; }, dismiss: id => { done.push(['no', id]); items = []; } })] });
  const [card] = actions.cards().cards;
  assert.equal(card.kind, 'proposal');
  assert.ok(card.advice);
  await assert.rejects(actions.run({ card: card.id, button: 'yes', revision: 'other' }), { status: 409 });
  assert.equal((await actions.run({ card: card.id, button: 'yes', revision: card.revision })).card.status, 'approved');
  await assert.rejects(actions.run({ card: card.id, button: 'yes', revision: card.revision }), { status: 404 });
  assert.equal(done.length, 1);
});
