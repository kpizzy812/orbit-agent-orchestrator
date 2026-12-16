import test from 'node:test';
import assert from 'node:assert/strict';
import { createCards } from '../src/miniapp/web/cards.js';

// A tiny DOM, enough for the card renderer.
class Node {
  constructor(tag, doc) { this.tag = tag; this.ownerDocument = doc; this.children = []; this.parent = null; this.dataset = {}; this.listeners = {}; this._text = ''; this.className = ''; this.hidden = false; this.disabled = false;
    this.classList = { add: c => { this.className += ` ${c}`; }, remove: c => { this.className = this.className.split(' ').filter(x => x !== c).join(' '); } }; }
  set textContent(v) { this._text = String(v); }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
  append(...items) { for (const i of items) { i.parent?.detach(i); i.parent = this; this.children.push(i); } }
  detach(n) { this.children = this.children.filter(c => c !== n); }
  remove() { this.parent?.detach(this); this.parent = null; }
  replaceWith(n) { const p = this.parent, i = p.children.indexOf(this); n.parent = p; p.children[i] = n; this.parent = null; }
  insertBefore(n, ref) { n.parent?.detach(n); n.parent = this; const i = ref ? this.children.indexOf(ref) : this.children.length; this.children.splice(i, 0, n); }
  get firstChild() { return this.children[0] || null; }
  get nextSibling() { const i = this.parent?.children.indexOf(this); return this.parent?.children[i + 1] || null; }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  querySelectorAll() { const out = []; const walk = n => n.children.forEach(c => { if (c.tag === 'button') out.push(c); walk(c); }); walk(this); return out; }
  find(pred) { const out = []; const walk = n => n.children.forEach(c => { if (pred(c)) out.push(c); walk(c); }); walk(this); return out; }
}
function rig(responses = []) {
  const doc = { createElement: tag => new Node(tag, doc) };
  const container = new Node('div', doc);
  const calls = { api: [], nav: [], toast: [], haptic: [], change: [] };
  const cards = createCards(container, {
    api: async (path, body) => { calls.api.push([path, body]); const r = responses.shift(); if (r instanceof Error) throw r; return r; },
    navigate: nav => calls.nav.push(nav), toast: m => calls.toast.push(m), haptic: k => calls.haptic.push(k), onChange: what => calls.change.push(what),
  });
  const buttons = () => container.find(n => n.tag === 'button');
  const tap = (label, event = {}) => buttons().find(b => b.textContent === label).listeners.click({ isTrusted: true, ...event });
  return { cards, container, calls, buttons, tap };
}
const card = (extra = {}) => ({ id: 'approval:1', kind: 'approval', status: 'pending', title: 'Awaiting a decision', revision: 'r1', summary: 'Deploy demo to production', detail: 'full text',
  fields: [{ label: 'Project', value: 'demo' }], expiresAt: null, error: '',
  buttons: [{ id: 'yes', kind: 'decide', style: 'primary', label: 'Confirm' }, { id: 'no', kind: 'decide', style: 'danger', label: 'Reject' },
    { id: 'session', kind: 'nav', style: 'plain', label: 'Open session', nav: { type: 'session', project: 'demo', agent: 'agy', conv: 'c1' } }], ...extra });

test('a card shows the exact action text and its buttons; server text is never parsed as HTML', () => {
  const r = rig();
  r.cards.update([card({ summary: '<img src=x onerror=alert(1)> Deploy' })]);
  assert.equal(r.container.hidden, false);
  assert.match(r.container.textContent, /<img src=x onerror=alert\(1\)> Deploy/); // kept as text
  assert.deepEqual(r.buttons().map(b => b.textContent), ['Confirm', 'Reject', 'Open session']);
});

test('confirm sends only card, button and revision, then shows the result without buttons to decide again', async () => {
  const r = rig([{ card: card({ status: 'approved', title: 'Confirmed', revision: 'r2', buttons: [card().buttons[2]] }) }]);
  r.cards.update([card()]);
  await r.tap('Confirm');
  assert.deepEqual(r.calls.api, [['/api/actions/run', { card: 'approval:1', button: 'yes', revision: 'r1' }]]);
  assert.deepEqual(r.buttons().map(b => b.textContent), ['Open session']);
  assert.match(r.container.textContent, /Confirmed/);
  assert.ok(r.calls.haptic.includes('ok'));
});

test('only a trusted tap decides, and a second tap while the request is in flight is ignored', async () => {
  let release;
  const r = rig();
  const doc = r.container.ownerDocument, host = new Node('div', doc), api = [];
  const slow = createCards(host, { api: (path, body) => { api.push(body); return new Promise(res => { release = () => res({ card: card({ status: 'rejected', buttons: [] }) }); }); }, navigate() {}, onChange() {} });
  slow.update([card()]);
  const tap = (label, event = {}) => host.find(n => n.tag === 'button' && n.textContent === label)[0].listeners.click({ isTrusted: true, ...event });
  await tap('Confirm', { isTrusted: false });
  assert.equal(api.length, 0, 'a synthetic event never decides');
  const first = tap('Reject');
  await tap('Reject'); // the same card, while the first request is pending
  await tap('Confirm');
  assert.equal(api.length, 1);
  release();
  await first;
  assert.equal(host.find(n => n.tag === 'button').length, 0);
});

test('an error keeps the card, tells the owner and asks for a refresh', async () => {
  const r = rig([Object.assign(new Error('The request changed. Review it again.'), { status: 409 })]);
  r.cards.update([card()]);
  await r.tap('Confirm');
  assert.deepEqual(r.calls.toast, ['The request changed. Review it again.']);
  assert.ok(r.calls.change.includes('refresh'));
  assert.equal(r.container.find(n => n.tag === 'section').length, 1);
});

test('navigation buttons hand the target to the app and change nothing on the server', async () => {
  const r = rig();
  r.cards.update([card()]);
  await r.tap('Open session');
  assert.deepEqual(r.calls.nav, [{ type: 'session', project: 'demo', agent: 'agy', conv: 'c1' }]);
  assert.equal(r.calls.api.length, 0);
});

test('a poll rebuilds only changed cards, drops vanished ones and hides the tray when empty', () => {
  const r = rig();
  r.cards.update([card(), card({ id: 'approval:2', summary: 'Merge' })]);
  const [a, b] = r.container.children;
  r.cards.update([card(), card({ id: 'approval:2', summary: 'Merge', status: 'rejected', buttons: [] })]);
  assert.equal(r.container.children[0], a, 'unchanged card keeps its node');
  assert.notEqual(r.container.children[1], b);
  r.cards.update([card()]);
  assert.equal(r.container.children.length, 1);
  r.cards.update([]);
  assert.equal(r.container.hidden, true);
});
