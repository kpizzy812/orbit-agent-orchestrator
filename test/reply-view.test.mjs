import test from 'node:test';
import assert from 'node:assert/strict';
process.env.ORBIT_LANG = 'en';
const { foldReply, replyFooter, unfold } = await import('../src/bot/reply-view.mjs');

const filler = (n) => Array.from({ length: n }, (_, i) => `Paragraph ${i} explains one more detail of the change in plain words.`).join('\n\n');

test('a short reply is sent as it is', () => {
  assert.equal(foldReply('Done. The button works.'), null);
  assert.equal(foldReply(''), null);
});

test('a long report: up to three lines of essence, the question outside the fold, the whole text inside', () => {
  const report = `# Report\n\nThe basket counts discounts correctly.\n- the total is checked twice\n- coupons work\n- a fourth point\n\n${filler(30)}\n\nShall I open it to everybody?`;
  const [text, ...more] = foldReply(report);
  assert.equal(more.length, 0);
  const [head, body] = text.split('<details>');
  assert.match(head, /The basket counts discounts correctly\./);
  assert.ok(head.trim().split(/\n+/).length <= 4, head);
  assert.match(head, /❓ Shall I open it to everybody\?/);
  assert.match(body, /^<summary>Full reply<\/summary>\n\n# Report/);
  assert.match(body, /a fourth point/);
  assert.match(body, /\n\n<\/details>$/);
});

test('the summary written by the agent above a line stays as written and is not repeated', () => {
  const own = '**The basket is fixed.** Totals match the receipt.\nNothing is needed from you.';
  const [text] = foldReply(`${own}\n\n---\n\n${filler(30)}`);
  assert.ok(text.startsWith(own));
  assert.equal(text.split('The basket is fixed').length, 2);
  assert.doesNotMatch(text, /\n---\n/);
});

test('without an essence of its own: the card that follows shows it', () => {
  const [text] = foldReply(filler(40), { lead: false });
  assert.ok(text.startsWith('<details>'));
});

test('a very long reply is cut into parts, code blocks stay closed, nothing is lost', () => {
  const code = Array.from({ length: 900 }, (_, i) => `const value${i} = ${i};`).join('\n');
  const parts = foldReply(`The table is ready for the import.\n\n\`\`\`js\n${code}\n\`\`\`\n\n${filler(100)}`);
  assert.ok(parts.length > 1);
  for (const part of parts) {
    assert.ok(part.length < 12_000);
    assert.equal((part.match(/^```/gm) || []).length % 2, 0);
    assert.equal(part.split('<details>').length, part.split('</details>').length);
  }
  const all = parts.join('\n');
  for (const needle of ['const value0 ', 'const value450 ', 'const value899 ', 'Paragraph 0 ', 'Paragraph 99 ']) assert.ok(all.includes(needle), needle);
  assert.ok(foldReply('x'.repeat(40_000)) === null || foldReply('x'.repeat(40_000)).every((p) => p.length < 12_000));
});

test('markup in a quoted line stays text, a reply with its own folds is not touched', () => {
  const [text] = foldReply(`Use a<b> and [x](y) in snake_case names.\n\n${filler(30)}`);
  assert.doesNotMatch(text.split('<details>')[0], /(?<!\\)<b/);
  assert.equal(foldReply(`<details><summary>a</summary>b</details>${filler(40)}`), null);
});

test('unfold gives plain Markdown for a client without folds', () => {
  const flat = unfold(foldReply(`The basket works again.\n\n${filler(30)}`)[0]);
  assert.doesNotMatch(flat, /details|summary/);
  assert.match(flat, /\*\*Full reply\*\*/);
});

test('the footer: no tokens and no seconds with fractions; files are named only when they did not arrive', () => {
  assert.equal(replyFooter({ tag: 'shop · claude', seconds: '63.2' }), '✅ shop · claude · 1 min');
  assert.equal(replyFooter({ ok: false, tag: 'shop · claude', seconds: 5, undelivered: 2 }), '⚠️ shop · claude · 5 sec\n📎 Files not delivered: 2');
  assert.equal(replyFooter({ tag: 'shop · claude', seconds: 5, alone: true }), '✅ Ready · shop · claude · 5 sec');
});

test('a question, a risk, an error or a request for consent in the middle of a long reply stays outside the fold', () => {
  const report = `The import works.\n\n${filler(8)}\n\nThe old export failed with a timeout.\n\n## Risks\n- old rows may be written twice\n\nI need your approval before the migration.\n\n${filler(20)}`;
  const [text] = foldReply(report);
  const head = text.split('<details>')[0];
  for (const needle of ['failed with a timeout', 'written twice', 'approval before the migration']) assert.ok(head.includes(needle), needle);
});

test('good news is not dressed up as a warning, and many warnings are counted', () => {
  const calm = foldReply(`The import works.\n\n24 tests passed, 0 failed, no errors.\n\n${filler(30)}`)[0].split('<details>')[0];
  assert.doesNotMatch(calm, /⚠️/);
  const many = foldReply(`The import works.\n\n${filler(8)}\n\n${Array.from({ length: 7 }, (_, i) => `Step ${i} failed.`).join('\n\n')}\n\n${filler(8)}`)[0].split('<details>')[0];
  assert.equal(many.split('⚠️').length - 1, 5);
  assert.match(many, /and 3 more warnings/);
});
