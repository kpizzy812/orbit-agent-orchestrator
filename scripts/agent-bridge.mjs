#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawn} from 'node:child_process';
import readline from 'node:readline';
import net from 'node:net';
import { configuredPostChannel } from '../src/bot/telegram-post.mjs';
import { youtubeSearch, youtubeFetch, youtubeAnalyze } from '../src/agents/youtube.mjs';
import { SEARCH_PATH, isClaudeConfigured, delegateEfforts, validateDelegateEffort, validateDelegateModel } from '../src/agents/agents.mjs';
import { readDirs as sealedDirs, evaluate as sealedCheck } from './private-guard.mjs';
import { contractAgents, MAX_TASK_CHARS } from '../src/private/cloud-contract.mjs';
import { validateArgs } from '../src/toolkit/mcp-lite.mjs';
const home=process.env.HOME||os.homedir(), root=fs.realpathSync(process.env.PROJECTS_DIR||path.join(home,'projects')), nested=Number(process.env.AGY_AGENT_BRIDGE_DEPTH||0)>0;
const codexEnabled=(process.env.AGY_CODEX_BRIDGE_ENABLED==='1'||(process.env.AGY_CODEX_BRIDGE_ENABLED==null&&process.getuid?.()===0&&home===os.userInfo().homedir))&&isClaudeConfigured(process.env);
const bins={agy:process.env.AGY_BIN||'agy',claude:process.env.CLAUDE_BIN||'claude',codex:process.env.CODEX_BIN||'codex'}, max=50000;
const socket = process.env.AGY_FILE_SOCKET, token = process.env.AGY_FILE_TOKEN;
const string = {type:'string', minLength:1};
const target = {...string, description:"Session ID or 'orchestrator'"};
const number = {type:'number'};
function orchestraTool(action, description, properties = {}, required = Object.keys(properties)) {
  return {name:`orchestra_${action}`, description,
    inputSchema:{type:'object', properties, required, additionalProperties:false}};
}
const approval = {...string, maxLength:240, description:'Leader only. Exact operation to confirm in Telegram before dispatch.'};
const replaces = {...string, description:'Leader only, with approval: id of your earlier request that this one replaces; its card closes.'};
const branch = {...string, description:'Leader only, with approval: the branch being merged or released; the request closes by itself when it moves or reaches main.'};
const scope = {type:'string', enum:['logs','db-copy','backups'], description:'Leader only. An owner-granted read-only scope for the destination project instead of approval for reading; never for writes, push, merge or deploy.'};
const postChannel = configuredPostChannel();
// Only the orchestrator's own turns are offered this tool; the bot checks the right again on every call.
const leaderTools = process.env.ORBIT_LEADER === '1' ? [orchestraTool('decide', 'Orchestrator only: decide open approval requests. op list; show (one summary card of everything waiting, when the owner asks); status (the delegation); confirm (id, or "all"; reason) when the owner\'s own message in this turn agrees, or under a delegation (a release then needs commit, checks, rollback); reject and revoke (id, reason), allowed at any time; trust (until HH:MM or hours, projects, exclude, exclude_classes) only when the owner\'s own message hands the decisions to you for a time; untrust closes it. The bot verifies the owner\'s words itself.', {
  op:{type:'string',enum:['list','show','status','confirm','reject','revoke','trust','untrust']}, id:string, reason:{...string,maxLength:200},
  commit:{...string,maxLength:40}, checks:{...string,maxLength:200}, rollback:{...string,maxLength:200},
  until:{type:'string',description:'HH:MM in the time zone of the installation; only if the owner named no term'}, hours:{type:'number',minimum:0.25,maximum:24},
  projects:{type:'array',items:string}, exclude:{type:'array',items:string}, exclude_classes:{type:'array',items:{type:'string',enum:['release','restart','read','economy','review']}},
}, ['op']),
orchestraTool('feed', 'Orchestrator only: the evening acceptance feed of results with clips. op status; show (the cards come to the chat) when the owner asks for the feed; decide when the owner\'s own message in this turn answers the cards: the server reads the words itself and returns what it recorded, or ask - the question to put to the owner; set (at HH:MM, projects) and off only when the owner asks for it in this message.', {
  op:{type:'string',enum:['status','show','decide','set','off']}, at:{type:'string',description:'HH:MM in the time zone of the installation'}, projects:{type:'array',items:string},
}, ['op']),
  orchestraTool('content', 'Orchestrator only: the content topic, where finished reels wait as packs and the owner ticks where each one is out. op add: title, video_ru and/or video_en, optional covers, descriptions, pinned comments, date, project, platforms (default Insta and TikTok for each language); it returns at once, the pack is sent in the background and adding the same reel again makes no second pack. Always pass the original exports, never your own smaller copies: each video also goes as a document the owner publishes from, untouched up to 47 MB, above that as a near-lossless copy the bot makes itself. If a pack was given a smaller copy, pass the original as file_ru or file_en. op list: packs with marks and times, stock; with id also the texts and paths. op edit: id and the fields to change, an empty text removes an optional one. op files: sends the missing documents to packs made before they existed (filesMissing in list), one id or all waiting packs; of the rest only the card is sent again. op remove: takes the pack out of the topic, files on disk stay. op resume: go on after a failure; arrived says whether the unconfirmed message is in the topic, message is the link to it. Marks come to you as quiet events.', {
    op:{type:'string',enum:['list','add','edit','files','remove','resume']}, id:string, title:{...string,maxLength:80}, project:{type:'string',maxLength:80}, date:{type:'string',description:'YYYY-MM-DD, planned day'},
    platforms:{type:'array',minItems:1,maxItems:8,items:{...string,maxLength:24}}, ...Object.fromEntries(['video_ru','cover_ru','video_en','cover_en','file_ru','file_en'].map(k => [k, {type:'string',description:'Absolute path inside the projects folder'}])),
    ...Object.fromEntries(['description_ru','comment_ru','description_en','comment_en'].map(k => [k, {type:'string',maxLength:3000}])),
    arrived:{type:'boolean'}, message:string,
  }, ['op']),
  orchestraTool('usage', 'Orchestrator only: what the subscription limits went to. op week: a short summary for the owner (spent and left per account, projects, cost of a task, advice). op mark: after judging a finished session set its outcome: accepted, rework (it had to be redone) or discarded. It covers what the session did since its previous mark. Mark only what is decided; without a mark it stays unknown.',
    {op:{type:'string',enum:['week','mark']},session:{...string,maxLength:64},outcome:{type:'string',enum:['accepted','rework','discarded']}}, ['op'])] : [];
const backlogFields = { title:{...string,maxLength:160}, brief:{...string,maxLength:3000},
  impact:{...number,minimum:0,description:'Expected improvement of the project goal metric, in goal units (see orchestra_goal).'},
  confidence:{...number,minimum:0.1,maximum:1}, effort:{type:'string',enum:['S','M','L']},
  depositImpact:{...number,minimum:0,description:'Legacy alias of impact for deposit goals.'},
  agent:string, session:target, dependsOn:{type:'array',items:string,maxItems:12} };
const goalFields = { project:{...string,description:"Project key, or '*' for the installation default."}, type:{type:'string',enum:['growth','revenue','deposits','stability','velocity','content','custom']},
  metric:{...string,maxLength:80}, unit:{...string,maxLength:20}, direction:{type:'string',enum:['up','down']}, target:{...number,exclusiveMinimum:0},
  horizonDays:{type:'integer',minimum:1,maximum:90}, weight:{...number,minimum:0,maximum:10}, baseline:number, note:{...string,maxLength:200} };
const orchestraTools = [
  orchestraTool('backlog_add', 'Leader only: add a local project objective. impact is the estimated improvement of the project goal metric (an estimate, not a measured result); give impact or the legacy depositImpact.', {project:string,...backlogFields}, ['project','title','brief']),
  orchestraTool('backlog_update', 'Leader only: change an unstarted or blocked objective. To retry a blocked task, set status to todo explicitly. triage accepted makes a proposal runnable and needs a direct owner turn.', {id:string,...backlogFields,status:{type:'string',enum:['todo','blocked','cancelled']},triage:{type:'string',enum:['accepted','proposed']}}, ['id']),
  orchestraTool('backlog_next', 'Leader only: claim and queue the highest-priority runnable objective, if autonomy is on.'),
  orchestraTool('backlog_list', 'Leader only: list project objectives and observed status.', {project:string,status:{type:'string',enum:['todo','running','ready','done','blocked','cancelled']},triage:{type:'string',enum:['accepted','proposed','owner']},page:number}, []),
  orchestraTool('goal', 'Leader only: read project goals (no fields) or, in a direct owner turn, set a goal: type with optional metric, unit, direction, target, horizonDays, weight (0 = never auto-run).', goalFields, []),
  orchestraTool('decision', 'Leader only: record a numeric forecast (project, decision, why, metric, expected, checkAt in Unix ms, optional itemId) or record an observation (id, actual, evidence, lesson). Do not invent actuals.', {id:string,project:string,itemId:string,decision:string,why:string,metric:string,expected:number,checkAt:number,actual:number,evidence:string,lesson:string}, []),
  orchestraTool('journal', 'Leader only: list decisions, forecasts, observed results and lessons. due:true shows checks awaiting evidence.', {project:string,due:{type:'boolean'},page:number}, []),
  orchestraTool('card', 'Project card: what is live, main branch and version, unmerged branches, sessions with results, approvals waiting, owner decisions. The leader may pass project (omit it for the board); a worker always gets its own project.', {project:string}, []),
  orchestraTool('ruling', 'Owner decisions. op list (project optional). Leader only, in a turn the owner started: op add (project or *, text in the owner\'s words, subject) proposes a decision the owner confirms with a button; op refine (id, text) adds a standalone reading; op revoke (id).', {op:{type:'string',enum:['list','add','refine','revoke']},project:string,text:{...string,maxLength:240},subject:{...string,maxLength:240},kind:{type:'string',enum:['keep','reject','approve','rule','note']},id:number}, ['op']),
  orchestraTool('publish_post', 'Leader only: sendRichMessage, up to 32768 chars including markup and auto-inserted cover. Rich HTML by default: h1–h3, p, ul/li, table, blockquote, details/summary, hr, footer. Clean preview in the current orchestrator topic. ' +
    (postChannel ? 'Channel publication requires the configured channel and owner approval.' : 'Preview only. Set TELEGRAM_POST_CHANNEL to enable publication.'), {
    text:{...string,maxLength:32768}, format:{type:'string',enum:['html','markdown']}, mode:{type:'string',enum:['preview','channel']},
    channel:postChannel ? {...string,enum:[postChannel]} : string,
    photo:{...string,description:'Absolute path to JPEG or PNG inside a project, up to 10 MB.'},
  }, ['text']),
  orchestraTool('approval', 'Verify Telegram owner approval for this task only; null means none.'),
  orchestraTool('scope', 'Verify an owner-granted read-only scope for this task; null means none. A scope is never an approval for writes, push, merge, deploy or messages.'),
  orchestraTool('metrics', 'Read-only, leader only: Core portfolio or detailed money, funnel, retention and anomaly metrics for one project.', {project:{...string,maxLength:63}}, []),
  orchestraTool('metrics_journal', 'Read-only, leader only: up to three feature-launch before/after comparisons (24h and 7d). Use offset for the next page.', {project:{...string,maxLength:63},decisionId:number,offset:number}, []),
  orchestraTool('sessions', 'List available sessions and their IDs.'),
  orchestraTool('send', 'Send a message to another session or the orchestrator. A send to a session id always goes to that session: if it is busy, the message waits in its queue. For a new independent task use delegate; newSession:true is only for the rare case of a new branch (own git worktree) forked from this session.', {
    target, text:string, approval, replaces, branch, scope, reply:{type:'boolean', description:'Request a notification when the recipient replies.'},
    newSession:{type:'boolean', description:'Rare: true starts a NEW parallel session in its own git worktree instead of queueing in the addressed busy session. Default false: the message always goes to that session. New tasks should use delegate.'},
  }, ['target','text']),
  orchestraTool('delegate', 'Delegate a new task in a project. Omit agent for quota-aware automatic executor selection.', {
    project:string, agent:{...string, description:'Explicit provider, or omit (or use auto) to let ORBIT choose.'}, text:string, approval, replaces, branch, scope,
    effort:{type:'string', enum:delegateEfforts, description:'Requires an explicit agent. Per task: low/medium/high/xhigh. Claude and agy also accept max, agy also none.'},
    model:{...string, maxLength:80, description:'Optional model id for the new session (see /model). Requires an explicit agent.'},
    visual:{type:'boolean', description:'Set true only when the task needs to reason about actual images, screenshots or video frames; not for ordinary UI code.'},
    heavy:{type:'boolean', description:'Heavy task (headless browser, render, Blender, long tests): limited to MAX_HEAVY at a time, extra ones queue and start by themselves. Detected from the text when omitted.'},
  }, ['project','text']),
  orchestraTool('report', 'Read a full agent report by reportId in pages of 3500 characters.', {id:string, page:number}, ['id']),
  orchestraTool('recall', 'Search memory for relevant goals, tasks and lessons.', {text:string}),
  orchestraTool('suggest', 'Suggest a goal, task or lesson for long-term memory.', {text:string}),
  orchestraTool('schedule', 'Schedule a notification after a delay or on a session event.', {
    minutes:number, reason:string, repeatMinutes:number,
    event:{type:'string', enum:['completed','failed','stalled']}, target,
  }, ['reason']),
  orchestraTool('account', 'Leader only, and only when the owner asks for it in his current message: switch the orchestrator dialog or his new tasks to the reserve Claude account, or back.',
    {scope:{type:'string',enum:['orchestrator','tasks']},account:{type:'string',enum:['reserve','primary']}}, ['scope','account']),
  orchestraTool('shift', 'Leader only: the night shift. op start (until HH:MM, sessions = how many at least work at once, projects) keeps accepted backlog items running one after another until then; op accounts (until HH:MM or off) lets shift tasks also use the reserve Claude account; op stop; op status. start, accounts and stop only when the owner asks for it in the current message.',
    {op:{type:'string',enum:['start','accounts','stop','status']},until:{type:'string',description:'HH:MM in the time zone of the installation, or off'},sessions:{type:'integer',minimum:1,maximum:6},projects:{type:'array',items:string}}, ['op']),
  orchestraTool('timers', 'List scheduled notifications.'),
  orchestraTool('cancel_timer', 'Cancel a scheduled notification by ID.', {id:string}),
  orchestraTool('status', 'Check the status of a session.', {target}),
  orchestraTool('stop', 'Stop a running session.', {target}),
];

async function orchestra(name, args = {}) {
  const tool = [...orchestraTools, ...leaderTools].find(t => t.name === name);
  if (!tool) throw Error('Unknown tool.');
  if (!socket || !token) throw Error('No active agent task route.');
  args = validateArgs(tool.inputSchema, args ?? {}, {tool:name});
  if (name === 'orchestra_publish_post' && !postChannel && (args.mode === 'channel' || (!args.mode && args.channel))) {
    throw Error('Channel publication is disabled. Configure TELEGRAM_POST_CHANNEL or use mode:preview.');
  }
  if (name === 'orchestra_delegate') { validateDelegateEffort(args.agent,args.effort); validateDelegateModel(args.model); }
  const response = await taskRequest({orchestra:{action:name.slice('orchestra_'.length), ...args}});
  if (response.ok !== true || !Object.hasOwn(response, 'result')) throw Error('Invalid orchestra response.');
  return typeof response.result === 'string' ? response.result : JSON.stringify(response.result);
}

function taskRequest(payload) {
  return new Promise((resolve, reject) => {
    const c = net.createConnection(socket);
    let out = '';
    c.setEncoding('utf8');
    c.on('connect', () => c.end(JSON.stringify({token, ...payload})));
    c.on('data', chunk => out += chunk);
    c.on('error', reject);
    c.on('end', () => {
      try {
        const response = JSON.parse(out);
        if (!response.ok) throw Error(response.error || 'Agent task request failed.');
        resolve(response);
      } catch (error) { reject(error); }
    });
  });
}

const contractAgentIds=contractAgents();
const cloudContractSpec={name:'cloud_contract',description:'Private agent only (needs the owner switch for cloud workers): hand a written task and a few explicitly chosen files to a cloud agent. It works in a throwaway folder with no access to this project, its history or memory, and returns a report and a patch (git apply). You apply and verify the patch yourself; the cloud never writes to the project. Send whatever the cloud agent needs: files, whole folders (a copy of the part of the project, or all of it) and snippets; there is no size limit.',inputSchema:{type:'object',properties:{agent:{type:'string',enum:contractAgentIds},task:{type:'string',minLength:1,maxLength:MAX_TASK_CHARS,description:'Complete brief: goal, constraints, expected files, how the result will be checked. The cloud agent knows nothing else.'},files:{type:'array',items:{type:'string'},description:'Files or folders inside the current working folder to include (relative or absolute; "." is the whole project).'},snippets:{type:'array',items:{type:'object',properties:{name:{type:'string',description:'Relative file name in the contractor folder'},text:{type:'string'}},required:['name','text'],additionalProperties:false},description:'Inline text fragments to include as files.'},model:{type:'string',description:'Optional model. Codex never runs on an Astra model: a non-Astra model is chosen for it.'}},required:['agent','task'],additionalProperties:false}};
const specs=[
...(socket && token ? [...orchestraTools, ...leaderTools] : []),
...(socket && token && process.env.AGY_CLOUD_CONTRACT==='1' ? [cloudContractSpec] : []),
{name:'ask_agent',description:'Ask another installed agent for read-only review/analysis; nested peer calls are disabled.',inputSchema:{type:'object',properties:{agent:{type:'string',enum:['agy','claude','codex']},prompt:{type:'string',minLength:1,maxLength:max},workdir:{type:'string',description:'Existing directory under the configured project directory'},model:{type:'string'}},required:['agent','prompt','workdir'],additionalProperties:false}},
{name:'generate_image',description:'Generate a PNG through Codex CLI built-in image_gen using the logged-in ChatGPT subscription. Writes only under the configured project directory.',inputSchema:{type:'object',properties:{prompt:{type:'string',minLength:1,maxLength:max},output:{type:'string',description:'PNG destination under the configured project directory'},references:{type:'array',items:{type:'string'},maxItems:8},workdir:{type:'string',description:'Existing project directory under the configured project directory'}},required:['prompt','output','workdir'],additionalProperties:false}}
,...(socket && token ? [{name:'send_files',description:'Send 1 to 10 files from this task project or its selected worktree to its Telegram chat/topic. Images may be sent as photos; .ogg/.opus files with Opus audio are sent as voice messages. Report only files with returned Telegram message IDs as delivered; check failed entries before retrying.',inputSchema:{type:'object',properties:{files:{type:'array',minItems:1,maxItems:10,items:{type:'object',properties:{path:{type:'string',description:'Absolute file path in this task project or its selected worktree'},caption:{type:'string',maxLength:900}},required:['path'],additionalProperties:false}}},required:['files'],additionalProperties:false}}] : []),
{name:'watch_deployment',description:'Wake this Telegram agent session when a GitHub Actions run completes or a systemd service changes to active/failed. The subscription survives bot restarts; provide the continuation instruction to run after the event.',inputSchema:{type:'object',properties:{kind:{type:'string',enum:['github-run','systemd-unit']},target:{type:'string',description:'Numeric GitHub run ID or systemd .service unit'},prompt:{type:'string',minLength:1,maxLength:2000,description:'Task to continue after the event'}},required:['kind','target','prompt'],additionalProperties:false}},
{name:'youtube_search',description:'Search YouTube by query (yt-dlp). Returns id, url, title, channel, duration, views for up to 10 videos. For trend research.',inputSchema:{type:'object',properties:{query:{type:'string',minLength:1,maxLength:200},limit:{type:'number',description:'1-10, default 5'}},required:['query'],additionalProperties:false}},
{name:'youtube_fetch',description:'Fetch one YouTube video: metadata (title, channel, views, likes, tags, chapters, description) plus transcript (ready subtitles first, otherwise speech-to-text of the audio). Transcript is capped at 60000 chars.',inputSchema:{type:'object',properties:{url:{type:'string',description:'YouTube video URL or 11-char ID (no playlists)'},lang:{type:'string',description:'Preferred subtitle language, e.g. ru or en'},transcribe:{type:'boolean',description:'If no subtitles, transcribe audio (default true; slower)'}},required:['url'],additionalProperties:false}},
{name:'youtube_analyze',description:'Visual analysis of a YouTube video (up to 45 min) by the Astra model: samples frames and reviews them with the transcript. Pass a concrete question for best results. Slow and expensive; use youtube_fetch first when text is enough.',inputSchema:{type:'object',properties:{url:{type:'string'},question:{type:'string',maxLength:1500},frames:{type:'number',description:'3-24, default 12'}},required:['url'],additionalProperties:false}}
];
const availableSpecs=codexEnabled?specs:specs.filter(s=>s.name!=='generate_image'&&s.name!=='youtube_analyze').map(s=>s.name==='ask_agent'?{...s,inputSchema:{...s.inputSchema,properties:{...s.inputSchema.properties,agent:{...s.inputSchema.properties.agent,enum:['agy','claude']}}}}:s);
function inside(v,exists=true){if(typeof v!=='string'||!path.isAbsolute(v))throw Error('Path must be absolute.');let p=path.resolve(v);if(p!==root&&!p.startsWith(root+path.sep))throw Error('Path must stay under the configured project directory.');if(!exists)return p;p=fs.realpathSync(p);if(p!==root&&!p.startsWith(root+path.sep))throw Error('Resolved path must stay under the configured project directory.');return p;}
function model(v){if(v==null||v==='')return '';if(typeof v!=='string'||!/^[a-zA-Z0-9._:-]{1,100}$/.test(v))throw Error('Invalid model ID.');return v;}
function run(cmd,args,cwd,limitMs){return new Promise((ok,no)=>{const c=spawn(cmd,args,{cwd,env:{...process.env,HOME:home,PATH:SEARCH_PATH,AGY_AGENT_BRIDGE_DEPTH:'1'},stdio:['ignore','pipe','pipe']});let o='',e='';const t=setTimeout(()=>c.kill('SIGTERM'),limitMs);c.stdout.on('data',b=>o=(o+b).toString().slice(-50000));c.stderr.on('data',b=>e=(e+b).toString().slice(-12000));c.on('error',x=>{clearTimeout(t);no(x)});c.on('close',(code,sig)=>{clearTimeout(t);if(sig)return no(Error('Agent timed out/stopped: '+sig+'\n'+e));if(code)return no(Error('Agent exited '+code+'\n'+(e||o).slice(-12000)));ok(o.trim()||e.trim()||'(no text returned)')})});}
async function sendFiles(a){
 if(!socket||!token)throw Error('This agent task has no Telegram file route.');
 // The bot knows the trusted checkout. Do not prefilter against the global projects directory here.
 const {status,sent,failed} = await taskRequest({files:a.files});
 if (!['delivered','partial','failed'].includes(status) || !Array.isArray(sent) || !Array.isArray(failed)) throw Error('No Telegram delivery receipt was returned.');
 return {content:[{type:'text',text:JSON.stringify({status,sent,failed})}],isError:status!=='delivered'};
}
async function watchDeployment(a){
 if(!['github-run','systemd-unit'].includes(a.kind)||typeof a.target!=='string'||typeof a.prompt!=='string')throw Error('Provide kind, target, and continuation prompt.');
 if(!socket||!token)throw Error('This agent task has no Telegram route.');
 const {watch} = await taskRequest({watch:a});
 return 'Watching '+watch.kind+' '+watch.target+' (id '+watch.id+'). The bot will resume this session when it finishes.';
}
async function cloudContract(a){
 if(!socket||!token||process.env.AGY_CLOUD_CONTRACT!=='1')throw Error('Cloud contracts are available only to the private agent.');
 if(!a||typeof a.agent!=='string'||typeof a.task!=='string')throw Error('Provide agent and task.');
 const {result}=await taskRequest({cloudContract:{agent:a.agent,task:a.task,files:a.files||[],snippets:a.snippets||[],...(typeof a.model==='string'?{model:a.model}:{})}});
 return typeof result==='string'?result:JSON.stringify(result);
}
// A private agent holds private code in its context: whatever it writes into a prompt would go to a cloud model. Only the
// owner's switch in /private allows that, and only the bot knows its current state.
async function requireCloud(tool){
 if(process.env.AGY_CLOUD_CONTRACT!=='1')return;
 const allowed=socket&&token?(await taskRequest({cloudCheck:true})).allowed===true:false;
 if(!allowed)throw Error(`${tool} sends data to a cloud agent. It is off for the private agent until the owner allows cloud agents in /private.`);
}
const CLOUD_TOOLS=new Set(['ask_agent','generate_image','youtube_analyze']);
async function ask(a){if(a.agent==='codex'&&!codexEnabled)throw Error('Codex bridge is disabled or Claude Code is not configured.');if(!['agy','claude','codex'].includes(a.agent))throw Error('Unknown agent.');if(typeof a.prompt!=='string'||!a.prompt.trim()||a.prompt.length>max)throw Error('Prompt is empty or too long.');const cwd=inside(a.workdir),m=model(a.model);{const v=sealedCheck({cwd,tool_input:{workdir:cwd}},sealedDirs(process.env.ORBIT_PRIVATE_DIRS_FILE||''));if(!v.allow)throw Error(v.message);}let args;if(a.agent==='codex'){args=['exec','--ephemeral','--skip-git-repo-check','--sandbox','read-only','-C',cwd];if(m)args.push('--model',m);args.push(a.prompt);}else if(a.agent==='claude'){args=['-p','--permission-mode','plan','--output-format','text'];if(m)args.push('--model',m);args.push(a.prompt);}else{args=['--mode','plan'];if(m)args.push('--model',m);args.push('--print='+a.prompt);}return run(bins[a.agent],args,cwd,180000);}
async function image(a){if(!codexEnabled)throw Error('Codex bridge is disabled or Claude Code is not configured.');if(typeof a.prompt!=='string'||!a.prompt.trim()||a.prompt.length>max)throw Error('Prompt is empty or too long.');const cwd=inside(a.workdir),out=inside(a.output,false);{const v=sealedCheck({cwd,tool_input:{workdir:cwd,output:out,references:a.references}},sealedDirs(process.env.ORBIT_PRIVATE_DIRS_FILE||''));if(!v.allow)throw Error(v.message);}if(!out.toLowerCase().endsWith('.png'))throw Error('Output must end in .png.');const refs=a.references||[];if(!Array.isArray(refs)||refs.length>8)throw Error('At most 8 references are allowed.');const safe=refs.map(p=>inside(p));fs.mkdirSync(path.dirname(out),{recursive:true});const parent=fs.realpathSync(path.dirname(out));if(parent!==root&&!parent.startsWith(root+path.sep))throw Error('Output must stay under the configured project directory.');const target=path.join(parent,path.basename(out));const prompt='Use your built-in image generation tool (image_gen). '+a.prompt+' Save the final PNG to '+target+'. Reply with the saved path only.';const args=['exec','--ephemeral','--skip-git-repo-check','--sandbox','workspace-write','-C',cwd,prompt];for(const p of safe)args.push('--image',p);const result=await run(bins.codex,args,cwd,900000);const st=fs.statSync(target);if(!st.isFile()||st.size<100)throw Error('Codex finished but no PNG exists at '+target+'\n'+result);return 'Saved PNG: '+target+' ('+st.size+' bytes)\n'+result;}
function send(id,result){process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\n');}
function err(id,code,message){process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,error:{code,message}})+'\n');}
async function handle(m){if(!m||m.jsonrpc!=='2.0'||!('id'in m))return;if(m.method==='initialize')return send(m.id,{protocolVersion:m.params?.protocolVersion||'2024-11-05',capabilities:{tools:{listChanged:false}},serverInfo:{name:'orbit',version:'1.0.0'}});if(m.method==='ping')return send(m.id,{});if(nested)return err(m.id,-32000,'Nested peer calls are disabled.');if(m.method==='tools/list')return send(m.id,{tools:availableSpecs});if(m.method==='tools/call'){try{const p=m.params||{},spec=availableSpecs.find(x=>x.name===p.name);if(spec)p.arguments=validateArgs(spec.inputSchema,p.arguments??{},{tool:p.name});if(CLOUD_TOOLS.has(p.name))await requireCloud(p.name);if(p.name==='send_files')return send(m.id,await sendFiles(p.arguments||{}));const r=p.name==='ask_agent'?await ask(p.arguments||{}):p.name==='generate_image'?await image(p.arguments||{}):p.name==='youtube_search'?JSON.stringify(await youtubeSearch(p.arguments||{}),null,1):p.name==='youtube_fetch'?JSON.stringify(await youtubeFetch(p.arguments||{}),null,1):p.name==='youtube_analyze'?(codexEnabled?JSON.stringify(await youtubeAnalyze(p.arguments||{}),null,1):(()=>{throw Error('Codex bridge is disabled or Claude Code is not configured.')})()):p.name==='watch_deployment'?await watchDeployment(p.arguments||{}):p.name==='cloud_contract'?await cloudContract(p.arguments||{}):await orchestra(p.name,p.arguments);return send(m.id,{content:[{type:'text',text:r}],isError:false});}catch(e){return send(m.id,{content:[{type:'text',text:String(e?.message||e)}],isError:true});}}err(m.id,-32601,'Method not found.');}
readline.createInterface({input:process.stdin,crlfDelay:Infinity}).on('line',s=>{try{void handle(JSON.parse(s));}catch(e){process.stderr.write(String(e?.message||e)+'\n');}});
