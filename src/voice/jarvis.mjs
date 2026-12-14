import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { silenceMp3 } from './shortcut-mp3.mjs';
import { speechText } from './fish-tts.mjs';
import { join } from 'node:path';
import { t } from '../i18n.mjs';

const secret = () => randomBytes(32).toString('base64url');
const digest = value => createHash('sha256').update(value).digest();
const fail = (status,message) => Object.assign(new Error(message),{status});
const endpoint = '/api/voice/shortcut';

// Only the private Telegram command can issue a credential. Never put it in
// state.json, the agent prompt, a link, or an HTTP response.
export function createJarvis({dir,owner,url,orchestra,tts,send,endCall,brain,onExchange,log=entry=>console.error(JSON.stringify(entry)),now=Date.now,timeout=50000}) {
  const file = join(dir,'jarvis.sha256');
  let hash, active, previous, attempts = [], scope = secret();
  // Stable only for this process and token lifetime. Never trust a client callId.
  const callId = () => `shortcut:${owner}:${digest(scope).toString('hex')}`;
  const audio = new Map();
  try { hash = readFileSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  function authorized(auth) {
    return hash?.length === 32 && /^Bearer [\w-]{43}$/.test(auth) && timingSafeEqual(hash,digest(auth.slice(7)));
  }
  function reset() {
    endCall?.(callId());
    previous = null;
    scope = secret();
    audio.clear();
    if (active) active.reject(fail(401,t('Access revoked')));
  }
  async function command(msg,arg) {
    if (msg.from?.id !== owner || msg.chat?.type !== 'private' || msg.chat.id !== owner || msg.forward_origin || msg.via_bot) return;
    if (arg === 'codes on' || arg === 'codes off') {
      orchestra.approvals.enableVoice(arg === 'codes on');
      return send(owner,0,arg === 'codes on'
        ? t('Voice codes are on. Anyone who can hear the code and has access to the call or to your Siri key can confirm the action. To turn off: /jarvis codes off.')
        : t('Voice codes are off. Only the Telegram buttons remain.'));
    }
    if (arg === 'off') {
      rmSync(file,{force:true});
      hash = null;
      reset();
      return send(owner,0,t('Siri access revoked.'));
    }
    if (!url) return send(owner,0,t('Siri needs the HTTPS address of the Mini App.'));
    const link = new URL(endpoint,url);
    if (arg && arg !== 'new') return send(owner,0,t('/jarvis — instructions, /jarvis new — replace the key, /jarvis off — revoke.'));
    let credential = t('The key has already been issued. To replace it: /jarvis new');
    if (!hash || arg === 'new') {
      const token = secret();
      const next = digest(token);
      const tmp = `${file}.${secret()}`;
      writeFileSync(tmp,next,{flag:'wx',mode:0o600});
      renameSync(tmp,file);
      hash = next;
      reset();
      credential = t(`The key is shown once. Do not forward it or share the command.
<code>Bearer {token}</code>`, { token });
    }
    const output = tts ? t('Play Sound') : t('Get Dictionary Value for reply → Speak Text');
    return send(owner,0,t(`<b>Jarvis · iPhone</b>
{credential}

1. In Shortcuts create "Orchestrator" → "Dictate Text".
2. "Get Contents of URL" → POST
<code>{href}{format}</code>
Authorization header: paste the whole value including Bearer.
3. Request body → JSON → field text (Text) → the dictation result. Then "{output}".
4. Save it, run it once and allow access. Say "Hey Siri, Orchestrator" or assign the shortcut to the action button.

Voice codes: /jarvis codes on or /jarvis codes off. Do not enable them when other people are around.
Revoke: /jarvis off`, { credential, href: link.href, format: tts ? '?format=audio' : '', output }),{parse_mode:'HTML',protect_content:true,link_preview_options:{is_disabled:true}});
  }
  function challenge(id,text) {
    if (!active || active.id !== id || active.challenge) return false;
    active.challenge = text;
    active.resolve(text);
    return true;
  }
  function complete(id,reply,ok) {
    if (!id || id !== active?.id) return;
    if (!ok || !reply || reply.trim() === '[QUIET]') active.reject(fail(502,t('No voice reply')));
    else active.resolve(reply);
  }
  async function ask(auth,body,wantsAudio,started=performance.now()) {
    const stats={event:'voice.shortcut',brain:null,ttsProvider:null,llmMs:0,ttsMs:0,totalMs:0,bytes:0,format:'error',deduped:false};
    try {
      const output=await run(auth,body,wantsAudio,stats);
      stats.format=Buffer.isBuffer(output) ? (output.toString('ascii',0,4)==='RIFF'?'wav':'mp3') : 'json';
      stats.bytes=Buffer.isBuffer(output)?output.length:Buffer.byteLength(JSON.stringify(output));
      return output;
    } finally {
      stats.totalMs=Math.round(performance.now()-started);
      log(stats);
    }
  }
  async function run(auth,body,wantsAudio,stats) {
    if (!authorized(auth)) throw fail(401,'unauthorized');
    const {text,voice} = body || {};
    if (typeof text !== 'string' || !text.trim() || text.length>2000 || (voice !== undefined && !['irina','dmitri','fish'].includes(voice))) throw fail(400,t('Expected text of up to 2000 characters and voice: fish, dmitri or irina'));
    if (!orchestra.enabled() || (wantsAudio && !tts)) throw fail(503,t('The voice service is unavailable'));
    const normalized = text.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu,' ').replace(/[.!?…]+$/u,'').trim();
    const fingerprint = digest(normalized).toString('hex');
    const at = now();
    if (previous?.fingerprint === fingerprint && at-previous.at < 90000) {
      previous.at = at;
      stats.deduped = true;
      if (wantsAudio) stats.ttsProvider='silence';
      return wantsAudio ? silenceMp3() : {reply:'',audioUrl:null,deduped:true};
    }
    attempts = attempts.filter(time=>at-time<60000);
    if (active || attempts.length>=10) throw fail(429,t('Try again later'));
    attempts.push(at);
    const accepted=previous={fingerprint,at};
    const ticket = {id:secret(),...Promise.withResolvers()};
    active = ticket;
    let llmStart;
    const timer = setTimeout(()=>ticket.reject(fail(504,t('The reply is delayed. Check the topic before retrying.'))),timeout);
    try {
      // Attach the rejection handler before awaiting a potentially slow Telegram edit.
      ticket.promise.catch(()=>{});
      const decision = await orchestra.approvals?.handleVoice(scope,text);
      if (!authorized(auth)) throw fail(401,'unauthorized');
      const quick = decision || orchestra.quickReply?.(text);
      if (quick) ticket.resolve(quick);
      else {
        llmStart=performance.now();
        const leader = () => {
          stats.brain = stats.brain ? 'fallback' : 'leader';
          return Promise.resolve().then(()=>orchestra.dispatch(orchestra.leader(),text.trim(),{
            shortcutId:ticket.id,voiceScope:scope,voice:true,automatic:true,callId:callId(),
          })).catch(()=>ticket.reject(fail(503,t('Could not start the orchestrator'))));
        };
        if (!brain) leader();
        else {
          stats.brain = 'fast';
          Promise.resolve().then(()=>brain({text:text.trim(),shortcutId:ticket.id,scope,callId:callId()})).then(result => {
            const answer = String(result?.text || '').replace(/^MEMORY .*$/gm,'').trim();
            if (!answer || answer === '[QUIET]') throw Object.assign(new Error('empty'),{usedTools:result?.usedTools});
            ticket.resolve(answer);
          }).catch(error => {
            if (active !== ticket || ticket.challenge) return;
            // Never replay a turn that may already have changed something.
            if (error?.usedTools) ticket.resolve(t('The command was handed over, but no reply was produced. Check the orchestrator topic.'));
            else leader();
          });
        }
      }
      // One answer for JSON, direct audio, deferred audio and the dialog mirror.
      const reply = speechText(await ticket.promise, {limit:1200}) || t('No reply to voice.');
      if (llmStart) stats.llmMs=Math.round(performance.now()-llmStart);
      if (!authorized(auth) || !orchestra.enabled()) throw fail(401,'unauthorized');
      const localVoice = ticket.challenge || decision ? 'dmitri' : voice;
      // Fire-and-forget: the transcript mirror must never delay or fail the reply.
      // Approval prompts and votes must never enter chat history or the next voice context.
      const exchange = () => {
        if (!decision && !ticket.challenge) Promise.resolve().then(()=>onExchange?.(text.trim(),reply)).catch(()=>{});
      };
      if (wantsAudio) {
        const start=performance.now();
        let bytes;
        const info={};
        stats.ttsProvider='error';
        try { bytes=await tts.speak(reply,localVoice,info); stats.ttsProvider=info.provider||null; }
        finally { stats.ttsMs=Math.round(performance.now()-start); }
        if (!authorized(auth)) throw fail(401,'unauthorized');
        exchange();
        return bytes;
      }
      let audioUrl = null;
      if (tts) {
        const id = secret();
        if (audio.size >= 10) audio.delete(audio.keys().next().value);
        audio.set(id,{reply,voice:localVoice,until:now()+60000});
        setTimeout(()=>audio.delete(id),60000).unref();
        audioUrl = new URL(`${endpoint}/audio/${id}`,url).href;
      }
      exchange();
      return {reply,audioUrl};
    } catch (error) {
      if (llmStart && !stats.llmMs && !stats.ttsMs) stats.llmMs=Math.round(performance.now()-llmStart);
      // Do not automatically replay a possibly executed task on an iOS retry.
      if (previous === accepted && !llmStart && !ticket.challenge) previous=null;
      throw error;
    } finally { clearTimeout(timer); if (active === ticket) active = null; }
  }
  async function sound(auth,id) {
    if (!authorized(auth) || !orchestra.enabled()) throw fail(401,'unauthorized');
    const entry = audio.get(id);
    audio.delete(id);
    if (!entry || entry.until <= now()) throw fail(404,t('Audio is unavailable'));
    const bytes = await tts.speak(entry.reply,entry.voice);
    if (!authorized(auth)) throw fail(401,'unauthorized');
    return bytes;
  }
  return {authorized,command,ask,sound,complete,challenge,waiting:id=>!!id && active?.id === id && !active.challenge};
}
