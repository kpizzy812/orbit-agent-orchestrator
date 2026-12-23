import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { privateProjectNeedles, rulesFor, mentionsPrivateProject } from '../scripts/privacy-lint.mjs';

test('private project names come from the bot state and never from anywhere else', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'lint-'));
  try {
    const state = join(tmp, 'state.json');
    writeFileSync(state, JSON.stringify({ privacy: { projects: { 'north-star': {}, ab: {}, 'shop.api': { granted: true } } } }));
    // Both sources are explicit: the defaults read this checkout's data/ folder, which must not decide the result.
    const none = join(tmp, 'no-names.txt');
    assert.deepEqual(privateProjectNeedles(state, none).sort(), ['north-star', 'shop.api']);
    assert.deepEqual(privateProjectNeedles(join(tmp, 'missing.json'), none), []);
    const names = join(tmp, 'names.txt');
    writeFileSync(names, '# comment\nblue-harbor  # note\nab\n');
    assert.deepEqual(privateProjectNeedles(state, names).sort(), ['blue-harbor', 'north-star', 'shop.api']);
    writeFileSync(state, '{broken');
    assert.deepEqual(privateProjectNeedles(state, none), []);
    writeFileSync(state, JSON.stringify({ privacy: { projects: ['x'] } }));
    assert.deepEqual(privateProjectNeedles(state, none), [], 'an array is not a project map and must not crash');
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test('a line naming a private project is a finding, reported by rule name only', () => {
  const names = ['north-star', 'shop.api'];
  for (const line of ['see North-Star notes', '/work/north-star/src', 'repo: shop.api', '"north-star"']) {
    const rules = rulesFor(line, 'docs/notes.md', names);
    assert.ok(rules.includes('private project'), line);
    assert.ok(rules.every(rule => !rule.includes('north')));
  }
  for (const line of ['north-stars are bright', 'a-north-star', 'shop.apis', 'nothing here']) {
    assert.ok(!rulesFor(line, 'docs/notes.md', names).includes('private project'), line);
  }
  assert.ok(!rulesFor('north-star', 'docs/notes.md').includes('private project'), 'no names configured, no rule');
  assert.equal(mentionsPrivateProject('x', []), false);
});

test('special characters in a project name cannot break the matcher', () => {
  assert.equal(mentionsPrivateProject('a+b(c)', ['a+b(c)']), true);
  assert.equal(mentionsPrivateProject('aab', ['a+b']), false);
});
