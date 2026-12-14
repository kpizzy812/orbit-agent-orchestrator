import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createSoul, defaultSoulPath, DEFAULT_SOUL_PATH, SOUL_LIMITS } from '../src/orchestra/soul.mjs';
import { locale } from '../src/i18n.mjs';
import { createOrchestra } from '../src/orchestra/orchestra.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'soul-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  return {dir, file:join(dir,'SOUL.md')};
}

test('private seed, hot reload, bounded prompts and secret filtering', t => {
  const {dir,file} = fixture(t);
  const soul = createSoul({dir});
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.match(soul.context(), /Truth and facts/);
  assert.match(soul.context({compact:true}), /Separate facts/);
  writeFileSync(file, 'Own distinctive style. token=SECRET123 {"api_key":"two words"}\n' + '🎧'.repeat(8000));
  for (const compact of [false,true]) {
    const text = soul.context({compact,mode:'chill'});
    assert.ok(text.length <= (compact ? SOUL_LIMITS.voiceChars : SOUL_LIMITS.textChars));
    assert.ok(text.isWellFormed());
    assert.match(text,/Own distinctive style/);
    assert.doesNotMatch(text,/SECRET123|two words/);
    assert.match(text,/Chill/);
  }
});

test('invalid, oversized or linked files fall back without overwriting local data', t => {
  const {dir,file} = fixture(t);
  const soul = createSoul({dir});
  for (const invalid of ['', 'bad\0'.repeat(10), Buffer.alloc(100,255), 'x'.repeat(65537)]) {
    writeFileSync(file,invalid);
    assert.match(soul.context(), /Truth and facts/);
  }
  unlinkSync(file);
  const other = join(dir,'other');
  writeFileSync(other,'Never read linked private files');
  symlinkSync(other,file);
  assert.match(soul.context(), /Truth and facts/);
  assert.match(createSoul({dir,defaultPath:null}).context(), /Separate facts/);
});

test('only the enabled leader gets the persisted style across Telegram, Siri and RTC', t => {
  const {dir,file} = fixture(t);
  writeFileSync(file,'Own test profile.');
  let saved;
  const start = state => createOrchestra({dir, state, sessions:()=>[], agents:()=>['agy'],
    memory:{context:()=>'',tool:()=>({items:[]})},save:()=>{ saved = structuredClone(state); }});
  const bus = start({onboarding:{step:'done'}});
  assert.throws(()=>bus.setSoulMode('chill'));
  bus.configure({chatId:1,threadId:1,agent:'agy'});
  assert.equal(bus.snapshot().soulMode,'work');
  for (const invalid of ['other',null,['chill'],{},'CHILL']) assert.throws(()=>bus.setSoulMode(invalid));
  const before = saved.orchestra;
  bus.setSoulMode('chill');
  assert.deepEqual(saved.orchestra,{...before,soulMode:'chill'});
  const next = start(saved);
  assert.equal(next.snapshot().soulMode,'chill');
  assert.doesNotMatch(JSON.stringify(next.snapshot()),/test profile/);
  assert.doesNotMatch(next.context({orchestra:{}},''),/test profile/);
  for (const prompt of [next.context({orchestra:{leader:true}},''),next.voiceContext(''),
      next.context({orchestra:{leader:true,shortcutId:'s'}},'')]) {
    assert.match(prompt,/test profile/);
    assert.match(prompt,/Chill/);
    assert.match(prompt,/approval/);
  }
  next.setSoulMode('work');
  assert.match(next.voiceContext(''),/Cofounder/);
});

test('default SOUL is English unless ORBIT_LANG=ru selects the Russian locale', t => {
  assert.equal(locale({}), 'en');
  assert.equal(locale({ORBIT_LANG:'de'}), 'en');
  for (const value of ['ru','RU','ru_RU.UTF-8',' ru-RU ']) assert.equal(locale({ORBIT_LANG:value}), 'ru');
  assert.match(DEFAULT_SOUL_PATH, /SOUL\.default\.md$/);
  assert.match(defaultSoulPath({ORBIT_LANG:'ru'}), /SOUL\.default\.ru\.md$/);
  const en = fixture(t);
  assert.match(createSoul({dir:en.dir, env:{}}).context(), /Reply in the user's language/);
  assert.match(readFileSync(en.file,'utf8'), /Truth and facts over people-pleasing/);
  assert.match(createSoul({env:{}, defaultPath:null}).context(), /Reply in the user's language/);
});
