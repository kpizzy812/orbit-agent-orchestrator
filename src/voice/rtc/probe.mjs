// Explicit --live mode of latency.py only. Do not send project context or log content.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtempSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStt } from '../voice-stt.mjs';
import { createAgentRegistry } from '../../agents/agents.mjs';
import { turnEffort, voiceTurn } from '../voice-turn.mjs';
import { turnReader } from '../../miniapp/web/voice.js';
import { t } from '../../i18n.mjs';

if (process.argv[2] !== '--live' || !process.env.STT_API_KEY) throw Error('Explicit --live and STT_API_KEY required');
let input = '';
for await (const chunk of process.stdin) input += chunk;
const audio = [Buffer.from(input,'base64')];
audio.headers = {'content-type':'audio/wav'};
const now = () => Math.round(performance.now());
const start = now();
const {text} = await createStt(process.env.STT_API_KEY)(audio);
const metrics = {stt_ms:now()-start};
if (!text) throw Error('No speech detected');
const agent = createAgentRegistry().getExact('agy');
const task = {id:1,orchestra:{voice:true,leader:true}};
const effort = process.argv.includes('--default-effort') ? null : turnEffort(agent,task);
const args = agent.buildArgs({prompt:t('No tools, answer briefly. {text}', { text }),effort});
const cwd = mkdtempSync(join(tmpdir(),'voice-probe-'));
const launched = now();
const cli = spawn(agent.resolvedBin,args,{cwd,env:{HOME:process.env.HOME,PATH:process.env.PATH,LANG:'C.UTF-8'},stdio:['ignore','pipe','ignore'],timeout:60000});
const reader = turnReader(()=>()=>{}, phrase => {
  if (metrics.phrase_ms != null) return;
  metrics.phrase_ms = now()-launched;
  process.stdout.write(JSON.stringify({...metrics,phrase})+'\n');
  cli.kill();
},()=>false);
const turn = voiceTurn(task, event=>reader.update(event,t('Orchestrator'),0));
const acc = {streamed:'',finalText:'',onInit(){metrics.cli_init_ms ??= now()-launched;}};
for await (const line of createInterface({input:cli.stdout})) {
  const before = acc.streamed.length;
  agent.parseLine(line,acc);
  if (before !== acc.streamed.length || acc.finalText) metrics.ttft_ms ??= now()-launched;
  if (before !== acc.streamed.length) turn.block(acc.streamed);
  if (acc.finalText) turn.finish(acc.finalText);
}
try { rmdirSync(cwd); } catch { /* Leave any CLI-created files alone. */ }
if (!metrics.phrase_ms) throw Error('No spoken sentence');
