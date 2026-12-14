import test from 'node:test';
import assert from 'node:assert/strict';
import { readiness, readinessText, sanitizeReadiness } from '../src/bot/readiness.mjs';
import { updatePanel } from '../src/miniapp/web/checklist.js';

const input = { agents: ['private-id'], selected: 'private-id', authenticated: true, projects: 3 };
const off = { piper: false, fish: false, groq: false };
const flags = { personal:false, cli:{codex:false, claude:false, agy:false} };
const complete = { ...flags, installed: true, selected: true, authenticated: true, projects: true, ready: true, voice: off };

test('only installed selections, completed sign-in and positive project counts qualify', () => {
  assert.deepEqual(readiness(input), complete);
  assert.deepEqual(readiness(), { ...flags, installed: false, selected: false, authenticated: false, projects: false, ready: false, voice: off });
  for (const patch of [{agents: []}, {agents: 'private-id'}, {selected: 'other'}, {authenticated: 'true'},
    {projects: '1'}, {projects: 0}, {projects: Infinity}, {projects: -1}]) {
    assert.equal(readiness({...input, ...patch}).ready, false);
  }
});

test('plain setup text uses only fixed copy and optional provider flags', () => {
  const status = readiness({...input, voice: {piper: true, fish: 'private-key', groq: true, extra: 1}});
  assert.deepEqual(status, {...complete, voice: {piper: true, fish: false, groq: true}});
  const text = readinessText({...status, extra: 'private-id'});
  assert.match(text, /All set/);
  assert.match(text, /Piper — available, Fish — unavailable/);
  assert.doesNotMatch(text, /private(?! chat| repository)|<|>/);
  const first = readinessText(readiness());
  for (const cmd of ['/onboarding', '/projects', '/git', '/setup']) assert.ok(first.includes(cmd));
  assert.match(first, /through the browser or with a code/);
  assert.match(readinessText(readiness({agents: ['a']})), /\/agent/);
});

test('worker output cannot supply readiness, secrets or voice to gateway', () => {
  assert.deepEqual(sanitizeReadiness({...complete, ready: false, token: 'private', voice: {fish: true}}), complete);
  assert.deepEqual(sanitizeReadiness({...complete, installed: 'true', projects: 42}), readiness());
  assert.deepEqual(sanitizeReadiness(null), readiness());
});

const doc = { createElement: () => ({ setAttribute() {}, append(...children) { this.children = children; } }) };
const root = () => ({ownerDocument: doc, replaceChildren(...children) { this.children = children; }});

test('optional sessions panel respects dismissal, reopening and refresh', () => {
  const store = {get(key) {return this[key];}, set(key, value) {this[key] = value;}};
  const body = root();
  const panel = {hidden: true, querySelector: () => body};
  updatePanel(panel, undefined, store);
  assert.equal(panel.hidden, true);
  updatePanel(panel, readiness(), store);
  assert.equal(panel.open, true);
  panel.open = false;
  panel.ontoggle();
  updatePanel(panel, readiness(), store);
  assert.equal(panel.open, false);
  panel.hidden = true;
  updatePanel(panel, readiness(), store);
  assert.equal(panel.open, false);
  panel.open = true;
  panel.ontoggle();
  updatePanel(panel, complete, store);
  assert.equal(panel.open, true);
  assert.match(body.children[0].textContent, /All set/);
});

test('scoped page needs Telegram auth, only loads setup, copies fixed commands and clears stale data', async t => {
  const ui = {steps: root(), notice: {}, close: {}, refresh: {}};
  let closed = false, calls = 0, copied;
  const tg = { close() { closed = true; } };
  for (const [key, value] of Object.entries({
    window: {Telegram: {WebApp: tg}}, document: {getElementById: id => ui[id]},
    navigator: {clipboard: {writeText: text => { copied = text; }}},
    fetch: async (url, opts) => {
      calls++;
      assert.equal(url, '/api/setup');
      assert.equal(opts.headers.authorization, 'tma signed');
      if (calls > 1) return {status: 403};
      return {ok: true, json: async () => ({...complete, voice: {...off, fish: true}, extra: 'private'})};
    },
  })) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, {configurable: true, value});
    t.after(() => prior ? Object.defineProperty(globalThis, key, prior) : delete globalThis[key]);
  }
  await import('../src/miniapp/web/setup.js');
  assert.equal(calls, 0);
  tg.initData = 'signed';
  await ui.refresh.onclick();
  assert.equal(calls, 1);
  assert.doesNotMatch(JSON.stringify(ui.steps.children), /private(?! chat| repository)|Fish — available|signed/);
  const buttons = ui.steps.children.flatMap(el => el.children || []).filter(el => el.onclick);
  await buttons.find(b => b.textContent === '/projects').onclick();
  assert.equal(copied, '/projects');
  ui.close.onclick();
  assert.equal(closed, true);
  await ui.refresh.onclick();
  assert.deepEqual(ui.steps.children, []);
  assert.match(ui.notice.textContent, /No access/);
});
