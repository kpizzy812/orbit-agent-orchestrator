import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createAgentRegistry } from '../src/agents/agents.mjs';
import { loadEnv, configErrors } from '../src/config.mjs';
import { setup } from '../scripts/setup.mjs';
import { doctor, root } from '../scripts/doctor.mjs';

const token = '123456:' + 'x'.repeat(35);
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-test-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const env = { BOT_TOKEN:token, OWNER_ID:'123', PROJECTS_DIR:dir, DEFAULT_AGENT:'codex',
    CODEX_BIN:process.execPath, CLAUDE_BIN:process.execPath, AGY_BIN:process.execPath };
  const registry = createAgentRegistry(env, dir);
  const logs = [];
  const log = line => logs.push(line);
  const run = (...answers) => setup({ dir, registry, log, lang:'en', ask: async (label, secret) => {
    assert.ok(answers.length, `Unexpected prompt: ${label}`);
    const value = answers.shift();
    if ([token,'secret'].includes(value)) assert.equal(secret,true);
    return value;
  } });
  return { dir, file:path.join(dir,'.env'), env, registry, log, logs, run };
}

test('setup retries invalid input, creates private config and refuses to replace it', async t => {
  const { dir, file, run, logs } = fixture(t);
  const projects = path.join(dir,'new projects');
  assert.equal(await run('bad',token,'-10','123','relative',projects,'codex','cli','off'), true);
  const config = loadEnv(file);
  assert.equal(config.OWNER_ID,'123');
  assert.equal(config.BOT_TOKEN,token);
  assert.equal(config.PROJECTS_DIR,projects);
  assert.equal(config.ORBIT_FOREIGN_WORKTREE_SWEEP,'0');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(fs.statSync(projects).isDirectory());
  assert.equal(await run(), false);
  assert.deepEqual(loadEnv(file), config);
  assert.ok(!logs.join('').includes(token));
  fs.unlinkSync(file);
  fs.symlinkSync('missing',file);
  assert.equal(await run(), false);
  assert.ok(!fs.existsSync(path.join(dir,'missing')));
});

test('voice and subscription settings use the actual runtime keys without echoing credentials', async t => {
  const { dir, file, run, logs, registry } = fixture(t);
  await run(token,'123',dir,'claude','token','a=b=c','fish','http://invalid','https://example.invalid','secret','bad','b'.repeat(32),'secret');
  const config = loadEnv(file);
  assert.equal(config.CLAUDE_CODE_OAUTH_TOKEN,'a=b=c');
  assert.equal(config.FISH_VOICE_ID,'b'.repeat(32));
  assert.equal(config.STT_API_KEY,'secret');
  assert.equal(config.FISH_API_KEY,'secret');
  assert.deepEqual(configErrors(config,registry),[]);
  assert.doesNotMatch(logs.join(''),/secret|a=b=c/);
});

test('Piper can stay local without an STT provider and doctor rejects missing models', async t => {
  const { dir, file, run, log, logs } = fixture(t);
  await run(token,'123',dir,'agy','piper','https://example.invalid','','',dir,'no');
  const config = loadEnv(file);
  assert.equal(config.RTC_PIPER_DIR,dir);
  assert.equal(config.STT_API_KEY,undefined);
  assert.equal(await doctor(config,{log,request:telegram,auth:()=>true}),false);
  assert.match(logs.join(''),/✗ Piper/);
});

test('config rejects malformed or unsafe identifiers, paths, URLs and incomplete providers', t => {
  const { env, registry } = fixture(t);
  assert.deepEqual(configErrors(env,registry),[]);
  for (const patch of [{OWNER_ID:'1e2'},{OWNER_ID:'0'},{OWNER_ID:'9007199254740992'},
    {BOT_TOKEN:'123:example'},{PROJECTS_DIR:'/'},{PROJECTS_DIR:path.parse(env.PROJECTS_DIR).root},
    {PROJECTS_DIR:'relative'},{DEFAULT_AGENT:'unknown'},
    {TMA_URL:'https://user:pass@example.invalid'},{TMA_PORT:'-1'},{FISH_API_KEY:'secret'},
    {RTC_PIPER_DIR:'/models'},{TELEGRAM_POST_CHANNEL:'@one,@two'}]) {
    assert.ok(configErrors({...env,...patch},registry).length > 0);
  }
});

function telegram(url, options) {
  assert.equal(options.redirect,'error');
  assert.match(url,/\/(getMe|getWebhookInfo)$/);
  return Response.json({ok:true,result:url.endsWith('getMe') ? {is_bot:true} : {url:''}});
}

test('doctor verifies selected CLI and Telegram without sending messages or logging sensitive output', async t => {
  const { env, dir, logs, log } = fixture(t);
  const cli = path.join(dir,'codex');
  fs.writeFileSync(cli,'#!/bin/sh\n[ "$*" = "login status" ] && [ -z "$BOT_TOKEN$STT_API_KEY$FISH_API_KEY" ] || exit 1\necho secret\n',{mode:0o700});
  env.CODEX_BIN = cli;
  assert.equal(await doctor(env,{log,request:telegram}),true);
  assert.equal(await doctor(env,{log,request:url=>{throw Error('secret'+url);}}),false);
  assert.equal(await doctor(env,{log,request:(url,opts)=>url.endsWith('getMe') ? telegram(url,opts) : Response.json({ok:true,result:{url:'https://example.invalid'}})}),false);
  fs.chmodSync(cli,0o600);
  assert.equal(await doctor(env,{log,request:telegram}),false);
  assert.equal(await doctor({...env,BOT_TOKEN:''},{log,request:()=>assert.fail()}),false);
  assert.ok(!logs.join('').includes(token));
  assert.doesNotMatch(logs.join(''),/secret/);
});

test('doctor says when an agent would run without any permission checks', async t => {
  const { env, dir, logs, log } = fixture(t);
  const cli = path.join(dir,'claude');
  fs.writeFileSync(cli,'#!/bin/sh\nexit 1\n',{mode:0o700});
  Object.assign(env,{CLAUDE_BIN:cli, BOT_TOKEN:''});
  await doctor({...env, CLAUDE_EXTRA_ARGS:' '},{log,auth:()=>true});
  assert.match(logs.join('\n'),/^! CLAUDE_EXTRA_ARGS is empty: claude runs every command without asking \(--dangerously-skip-permissions\)/m);
  logs.length = 0;
  await doctor({...env, CLAUDE_EXTRA_ARGS:'--permission-mode acceptEdits'},{log,auth:()=>true});
  assert.doesNotMatch(logs.join('\n'),/CLAUDE_EXTRA_ARGS/);
});

function copyApp(dir) {
  fs.mkdirSync(path.join(dir,'scripts'));
  for (const name of ['package.json', 'scripts/setup.mjs', 'scripts/doctor.mjs']) {
    fs.copyFileSync(path.join(root,name),path.join(dir,name));
  }
  fs.cpSync(path.join(root,'src'),path.join(dir,'src'),{recursive:true});
}

test('real standalone bot shows /setup only to its owner and never prints credentials', t => {
  const {dir} = fixture(t);
  copyApp(dir);
  fs.writeFileSync(path.join(dir,'.env'),`BOT_TOKEN=${token}\nOWNER_ID=123\nPROJECTS_DIR=${dir}\nDEFAULT_AGENT=codex\n`);
  const preload = path.join(dir,'mock.mjs');
  fs.writeFileSync(preload,`let count = 0;
    globalThis.fetch = async (url, opts) => {
      let result = true;
      if (url.endsWith('/getUpdates')) {
        if (count++) return new Promise(() => {});
        result = [999,123].map((id,i)=>({update_id:i+1,message:{text:'/setup',from:{id},chat:{id,type:'private'},message_id:i+1}}));
      }
      if (url.endsWith('/sendMessage')) {
        console.log('reply:', opts.body);
        setTimeout(() => process.exit(0),100);
      }
      return Response.json({ok:true,result});
    };`);
  const result = spawnSync(process.execPath,['--import',pathToFileURL(preload).href,'src/bot/bot.mjs'],{cwd:dir, env:{HOME:dir,PATH:'/usr/bin:/bin'},encoding:'utf8',timeout:6000});
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/npm run doctor/);
  assert.equal(result.stdout.match(/reply:/g)?.length,1);
  assert.doesNotMatch(result.stdout+result.stderr,/999|x{35}/);
});


test('CLI entrypoint sends Codex key only on stdin and checks the new installation', t => {
  const { dir, file } = fixture(t);
  copyApp(dir);
  const preload = path.join(dir,'mock.mjs');
  fs.writeFileSync(preload, `import assert from 'node:assert/strict'; globalThis.fetch = ${telegram.toString()};`);
  const cli = path.join(dir,'codex');
  fs.writeFileSync(cli,`#!/bin/sh
case "$*" in
  'login --with-api-key') read -r key; [ "$key" = secret ] && touch "$HOME/received" ;;
  'login status') test -f "$HOME/received" ;;
  *) exit 1 ;;
esac\n`,{mode:0o700});
  const cmd = path.join(dir,'orbit-setup');
  fs.symlinkSync('scripts/setup.mjs',cmd);
  const env = { HOME:dir, PATH:process.env.PATH, CODEX_BIN:cli };
  const run = (input='') => spawnSync(process.execPath,['--import',pathToFileURL(preload).href,cmd],{env,input,encoding:'utf8',timeout:6000});
  const result = run([token,'123','','codex','key','secret','off',''].join('\n'));
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/npm start/);
  assert.doesNotMatch(result.stdout+result.stderr,/secret|x{35}/);
  assert.ok(!fs.readFileSync(file,'utf8').includes('secret'));
  assert.match(run().stdout,/not changed/);
});

test('voice doctor checks model access without synthesis or exposing keys', async t => {
  const {env,log,logs} = fixture(t);
  Object.assign(env,{TMA_URL:'https://example.invalid', FISH_VOICE_ID:'a'.repeat(32),FISH_API_KEY:'fish-secret',STT_API_KEY:'groq-secret'});
  const requests = [];
  const request = (url, opts) => {
    if (url.startsWith('https://api.telegram.org/')) return telegram(url,opts);
    requests.push([url,opts.headers.Authorization,opts.redirect,opts.method]);
    return Response.json({_id:env.FISH_VOICE_ID,state:'trained'});
  };
  assert.equal(await doctor(env,{log,request,auth:()=>true}),true);
  assert.deepEqual(requests,[
    ['https://api.groq.com/openai/v1/models','Bearer groq-secret','error',undefined],
    [`https://api.fish.audio/model/${env.FISH_VOICE_ID}`,'Bearer fish-secret','error',undefined],
  ]);
  assert.doesNotMatch(logs.join(''),/secret|a{32}/);
});

test('setup and doctor speak English by default', async t => {
  const { dir, file, registry, env } = fixture(t);
  const out = [];
  const answers = [token,'123',dir,'codex','cli','off'];
  await setup({ dir, registry, lang:'en', log:line => out.push(line), ask: async label => { out.push(label); return answers.shift(); } });
  assert.equal(loadEnv(file).ORBIT_LANG, undefined);
  await doctor({...env, BOT_TOKEN:''}, {log:line => out.push(line), request:telegram, auth:()=>true});
  const en = out.join('\n');
  assert.match(en, /Bot token from @BotFather/);
  assert.match(en, /Created \.env/);
  assert.match(en, /BOT_TOKEN: a token from @BotFather is required/);
  assert.match(en, /Node\.js with node:sqlite/);
  assert.doesNotMatch(en, /\p{Script=Cyrillic}/u);
});

test('CLI setup speaks English when ORBIT_LANG is unset', t => {
  const { dir } = fixture(t);
  copyApp(dir);
  const cmd = path.join(dir,'scripts','setup.mjs');
  fs.writeFileSync(path.join(dir,'.env'),'');
  const result = spawnSync(process.execPath,[cmd],{env:{HOME:dir,PATH:process.env.PATH},input:'',encoding:'utf8',timeout:6000});
  assert.match(result.stdout, /already exists/);
});
