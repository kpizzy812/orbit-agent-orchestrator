// The night shift through a real bot process with a fake Claude CLI: account `first` is the ordinary one, `second` the reserve.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { boot } from './night-shift-boot.mjs';

test('without the permission a limited shift waits; with it the shift task goes to the reserve, an ordinary message does not', async t => {
  const bot = await boot(t, { limited: 'first' });
  bot.say(`/orchestrator shift ${bot.clock(5)} 1`);
  await bot.waitFor(() => Object.values(bot.read().limitQueue?.entries || {}).some(e => e.status === 'waiting' && e.sub === 'first'), 'the task waits for its limit');
  await delay(1500);
  assert.equal(bot.on('second').length, 0, 'the shift alone never uses the reserve');
  assert.match(bot.text(), /The reserve account second is not used by the shift/);

  bot.say(`/orchestrator shift both ${bot.clock(3)}`);
  await bot.waitFor(() => bot.on('second').length === 1, 'the waiting task of the shift moves');
  assert.match(bot.on('second')[0].input, /Task alpha/);
  assert.notEqual(bot.on('second')[0].cwd, path.join(bot.home, 'projects/app'), 'in its own working copy');
  await bot.waitFor(() => bot.read().orchestra.shift.runs.second === 1, 'the summary counts the account');

  bot.say('an ordinary question');
  await bot.waitFor(() => Object.values(bot.read().limitQueue.entries).some(e => e.status === 'waiting' && /ordinary/.test(e.title)), 'the ordinary message waits');
  await delay(1000);
  assert.equal(bot.on('second').length, 1);
});

test('taking the permission back stops the reserve run and continues the task on the ordinary account in the same folder', async t => {
  const bot = await boot(t, { limited: 'first', slow: 'second' });
  bot.say(`/orchestrator shift ${bot.clock(5)} 1`);
  await bot.waitFor(() => Object.values(bot.read().limitQueue?.entries || {}).some(e => e.status === 'waiting'), 'the first try hit the limit');
  bot.say(`/orchestrator shift both ${bot.clock(3)}`);
  await bot.waitFor(() => bot.on('second').length === 1, 'on the reserve');
  fs.writeFileSync(bot.file('limited'), '');
  bot.say('/orchestrator shift both off');
  // The ordinary account is still marked as limited; the owner's "now" button lets it try again.
  await bot.waitFor(() => Object.values(bot.read().limitQueue.entries).some(e => e.status === 'waiting' && e.sub === 'first'), 'back in the queue of the ordinary account');
  assert.equal(bot.read().claudePool.grant, undefined);
  bot.press('lq:now');
  // The probe of the limit also runs the CLI, in the data folder: only the runs in a working copy are the task.
  const work = () => bot.on('first').filter(r => r.cwd !== path.join(bot.home, 'data'));
  await bot.waitFor(() => work().length === 2, 'continued on the ordinary account');
  assert.equal(work()[1].cwd, bot.on('second')[0].cwd);
  assert.equal(bot.on('second').length, 1);
  await bot.waitFor(() => bot.read().orchestra.autonomy.items[0].status === 'blocked', 'the result arrives (the fake one has no evidence)');
});

test('the owner\'s own sessions are not the work of the shift: it still starts its task', async t => {
  const bot = await boot(t, { slow: 'first' });
  bot.say('an ordinary question');
  await bot.waitFor(() => bot.on('first').length === 1, 'the owner\'s session works');
  bot.say(`/orchestrator shift ${bot.clock(5)} 1`);
  await bot.waitFor(() => bot.on('first').some(r => /Task alpha/.test(r.input)), 'the shift task starts next to it');
  assert.equal(bot.read().orchestra.autonomy.items[0].status, 'running');
});

test('a delegated result handed over is not produced again when its message cannot be sent, also after a restart', async t => {
  for (const refused of ['gone', 'hang']) {
    let tried = 0;
    const bot = await boot(t, { items: [], refuse: m => /^send/.test(m.method) && /answer from first/.test(JSON.stringify(m.payload)) ? (tried++, refused) : null });
    // The worker runs in the project; the orchestrator, which later quotes the task, does not.
    const work = () => bot.runs().filter(r => /[\\/]app([\\/]|$)/.test(r.cwd) && /Improve alpha locally/.test(r.input));
    const call = { action: 'delegate', project: 'app', agent: 'claude', text: 'Improve alpha locally' };
    bot.say(`/o CALL ${Buffer.from(JSON.stringify(call)).toString('base64')} END`);
    await bot.waitFor(() => work().length === 1 && tried >= 2, 'the worker answered and its message was not sent');
    await delay(1000);
    if (refused === 'gone') assert.ok(!Object.values(bot.read().jobs).some(j => j.active?.orchestra?.replyTo === 'orchestrator'), 'the task is not left in work');
    await bot.crash();
    bot.again();
    await delay(4000);
    assert.equal(work().length, 1, `${refused}: the task ran once`);
  }
});

test('a stranger can press nothing; the owner starts, sees and ends the shift with buttons and gets one summary', async t => {
  const bot = await boot(t, { items: [] });
  bot.say('/orchestrator');
  await bot.waitFor(() => bot.labelled(/🌙 Night shift/), 'the menu');
  bot.press(bot.labelled(/🌙 Night shift/).callback_data, 666);
  bot.say(`/orchestrator shift both ${bot.clock(3)}`, 666);
  await delay(700);
  assert.equal(bot.read().claudePool?.grant, undefined);
  await bot.click(/🌙 Night shift/);
  await bot.click(/^\+$/);
  await bot.waitFor(() => bot.labelled(/Sessions: 4/), 'four sessions');
  await bot.click(/Start the shift/);
  await bot.waitFor(() => bot.read().orchestra.shift?.floor === 4 && /The shift is set/.test(bot.text()), 'started');
  await bot.click(/Use both accounts until/);
  await bot.waitFor(() => bot.read().claudePool.grant?.account === 'second', 'the permission is stored');
  await bot.waitFor(() => bot.labelled(/Take second back/), 'and can be taken back');
  await bot.click(/End the shift/);
  await bot.waitFor(() => /Night shift \d\d:\d\d–\d\d:\d\d/.test(bot.text()), 'the summary');
  assert.equal(bot.read().claudePool.grant, undefined, 'the end of the shift closes the reserve');
  assert.match(bot.text(), /No task was started/);
});

// ---- Found by the independent review ----
const HOUR = 3_600_000;
const waiting = bot => Object.values(bot.read().limitQueue?.entries || {}).filter(e => e.status === 'waiting');

test('at the named second the reserve run stops and nothing starts there any more', async t => {
  const bot = await boot(t, { limited: 'first', slow: 'second' });
  bot.say(`/orchestrator shift ${bot.clock(5)} 1`);
  await bot.waitFor(() => waiting(bot).length === 1, 'the first try hit the limit');
  bot.say(`/orchestrator shift both ${bot.clock(3)}`);
  await bot.waitFor(() => bot.on('second').length === 1, 'on the reserve');
  const { until } = bot.read().claudePool.grant;
  bot.shiftClock(until - Date.now() - 4000);
  await delay(2000);
  assert.deepEqual(bot.lines('killed'), [], 'two seconds before the end it still works');
  await delay(4000);
  assert.deepEqual(bot.lines('killed'), ['second'], 'stopped within two seconds after the end');
  await delay(1500);
  assert.equal(bot.on('second').length, 1);
  assert.equal(bot.read().orchestra.autonomy.items[0].status, 'running', 'the task goes on, it did not fail');
});

test('after a crash the saved permission counts by the clock: over means over, and one task runs once', async t => {
  for (const late of [false, true]) {
    const bot = await boot(t, { limited: 'first', slow: 'second' });
    bot.say(`/orchestrator shift ${bot.clock(5)} 1`);
    await bot.waitFor(() => waiting(bot).length === 1, 'the first try hit the limit');
    bot.say(`/orchestrator shift both ${bot.clock(3)}`);
    await bot.waitFor(() => bot.on('second').length === 1, 'on the reserve');
    await bot.waitFor(() => bot.read().claudePool.grant && Object.keys(bot.read().jobs).length === 1, 'saved');
    await bot.crash();
    if (late) bot.shiftClock(3 * HOUR + 60_000);
    const before = bot.on('first').length;
    bot.again();
    if (late) await bot.waitFor(() => bot.on('first').length > before || waiting(bot).length, 'back on the ordinary account');
    else await bot.waitFor(() => bot.on('second').length === 2, 'the permission still holds');
    await delay(2500);
    assert.equal(bot.on('second').length, late ? 1 : 2);
    assert.equal(Object.keys(bot.read().jobs).length, 1, 'one job for the task');
    assert.equal(bot.read().orchestra.autonomy.items[0].status, 'running');
  }
});

test('a forwarded message cannot open the reserve or start a shift, the same words of the owner can', async t => {
  const bot = await boot(t, { items: [], topic: 7 });
  const call = args => `CALL ${Buffer.from(JSON.stringify({ action: 'shift', ...args })).toString('base64')} END`;
  bot.inTopic(call({ op: 'accounts', until: bot.clock(3) }), { forward_origin: { type: 'hidden_user', sender_user_name: 'Someone' } });
  await bot.waitFor(() => bot.lines('calls').length === 1, 'the leader tried');
  assert.match(bot.lines('calls')[0], /only on the owner/);
  assert.equal(bot.read().claudePool?.grant, undefined);
  bot.inTopic(call({ op: 'accounts', until: bot.clock(3) }));
  await bot.waitFor(() => bot.lines('calls').length === 2, 'the owner asked');
  assert.match(bot.lines('calls')[1], /"ok":true/);
  assert.equal(bot.read().claudePool.grant.account, 'second');
});

test('the permission is for the present shift: a paused task of an earlier one does not use it', async t => {
  const bot = await boot(t, { limited: 'first', items: ['alpha'] });
  bot.say(`/orchestrator shift ${bot.clock(5)} 1`);
  await bot.waitFor(() => waiting(bot).length === 1, 'the task waits');
  bot.say('/orchestrator shift off');
  await bot.waitFor(() => bot.read().orchestra.shift.endedAt, 'ended');
  bot.say(`/orchestrator shift ${bot.clock(5)} 1`);
  await bot.waitFor(() => !bot.read().orchestra.shift.endedAt, 'a new shift');
  bot.say(`/orchestrator shift both ${bot.clock(3)}`);
  await bot.waitFor(() => bot.read().claudePool.grant, 'allowed');
  await delay(2500);
  assert.equal(bot.on('second').length, 0);
});

test('switching new tasks to the reserve by hand in the middle of a shift does not carry its tasks over when the permission is taken back', async t => {
  const bot = await boot(t, { limited: 'first', slow: 'second' });
  bot.say(`/orchestrator shift ${bot.clock(5)} 1`);
  await bot.waitFor(() => waiting(bot).length === 1, 'the first try hit the limit');
  bot.say(`/orchestrator shift both ${bot.clock(3)}`);
  await bot.waitFor(() => bot.on('second').length === 1, 'on the reserve');
  bot.say('/orchestrator');
  await bot.click(/Claude account/);
  await bot.click(/New tasks → second/);
  await bot.waitFor(() => bot.read().claudePool.manual?.tasks === true, 'switched by hand');
  await delay(1500);
  assert.deepEqual(bot.lines('killed'), [], 'the switch does not disturb the running task');
  bot.say('/orchestrator shift both off');
  await bot.waitFor(() => bot.lines('killed').length === 1, 'stopped on the reserve');
  await delay(3000);
  assert.equal(bot.on('second').length, 1, 'the manual switch is for the sessions of the owner, not for the shift');
  assert.equal(bot.read().claudePool.manual.tasks, true, 'and stays as the owner set it');
  assert.equal(Object.keys(bot.read().jobs).length, 1);
});

test('new tasks switched to the reserve by hand do not open it to a night shift: that takes its own permission', async t => {
  const bot = await boot(t, { items: ['alpha'] });
  bot.say('/orchestrator');
  await bot.click(/Claude account/);
  await bot.click(/New tasks → second/);
  await bot.waitFor(() => bot.read().claudePool.manual?.tasks === true, 'switched by hand');
  bot.say(`/orchestrator shift ${bot.clock(5)} 1`);
  await bot.waitFor(() => bot.on('first').some(r => /Task alpha/.test(r.input)), 'the shift task starts on the ordinary account');
  assert.equal(bot.on('second').length, 0);
});
