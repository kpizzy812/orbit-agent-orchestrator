import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';

// One retained process per worker, never shared between calls. The normal job
// queue still owns turn ordering; a concurrent job takes the single-shot path.
export function createVoiceAgy({idleMs = 90000, closeGraceMs = 30000, launch = spawn} = {}) {
  let slot;
  const processes = new Set();
  const ended = new Set();
  function signal(p, sig) {
    if (!p.child.pid || p.exited) return;
    try { process.kill(-p.child.pid, sig); } catch { p.child.kill(sig); }
  }
  function retire(p, force = false) {
    if (slot === p) slot = null;
    clearTimeout(p.timer);
    clearTimeout(p.deadline);
    p.child.stdin.end();
    if (force) signal(p,'SIGKILL');
    else if (!p.killTimer) {
      p.termTimer = setTimeout(()=>signal(p,'SIGTERM'), 400).unref();
      p.killTimer = setTimeout(()=>signal(p,'SIGKILL'), 1800).unref();
    }
  }
  function endCall(id) {
    if (!id) return;
    ended.add(id);
    if (ended.size > 128) ended.delete(ended.values().next().value);
    if (slot?.call === id) {
      // Do not abort a tool already executing on behalf of the owner.
      if (!slot.turn) retire(slot);
      else if (!slot.retiring) {
        const p = slot;
        p.retiring = true;
        p.deadline = setTimeout(()=>retire(p),closeGraceMs).unref();
      }
    }
  }
  function shutdown() {
    for (const p of processes) retire(p, true);
  }
  function finish(p, code, reusable) {
    const turn = p.turn;
    if (!turn) return;
    p.turn = null;
    if (slot === p && reusable && p.conv && !p.retiring && !p.exited) {
      p.timer = setTimeout(()=>retire(p),idleMs).unref();
    } else retire(p);
    turn.stdout.end();
    turn.stderr.end();
    turn.emit('close',code);
  }
  function start(call, key, conv, create) {
    const token = randomBytes(32).toString('hex');
    const {command,args,options} = create(token);
    const child = launch(command,args,{...options,detached:true,stdio:['pipe','pipe','pipe']});
    const p = {child,call,key,conv,token};
    processes.add(p);
    const lines = createInterface({input:child.stdout,crlfDelay:Infinity});
    lines.on('line',line=>{
      if (!p.turn) return;
      let evt;
      try { evt = JSON.parse(line); } catch { return; }
      if (evt?.event === 'init') p.conv = evt.conversation_id || p.conv;
      p.turn.stdout.write(line+'\n');
      if (evt?.event !== 'result') return;
      p.conv = evt.result?.conversation_id || evt.conversation_id || p.conv;
      const ok = evt.result?.status === 'SUCCESS';
      finish(p,ok ? 0 : 1,ok);
    });
    child.stderr.on('data',data=>p.turn?.stderr.write(data));
    const fail = err => {
      p.turn?.stderr.write(err.message);
      if (p.turn) finish(p,1,false);
      else retire(p);
    };
    child.stdin.on('error',fail);
    child.once('error',fail);
    child.once('close',()=>{
      p.exited = true;
      if (slot === p) slot = null;
      // Never replay an ambiguous turn. The next request resumes by conv ID.
      finish(p,1,false);
      clearTimeout(p.timer);
      clearTimeout(p.termTimer);
      clearTimeout(p.killTimer);
      processes.delete(p);
    });
    return p;
  }
  function run({call,key,conv,prompt,create}) {
    if (slot?.turn) return null;
    if (!call && slot && slot.conv !== conv) return null;
    if (slot && (!call || call !== slot.call || key !== slot.key || !conv || conv !== slot.conv ||
        !slot.child.stdin.writable || slot.child.exitCode !== null)) retire(slot);
    if (!call || ended.has(call)) return null;
    const p = slot ||= start(call,key,conv,create);
    clearTimeout(p.timer);
    const turn = p.turn = new EventEmitter();
    turn.stdout = new PassThrough();
    turn.stderr = new PassThrough();
    turn.kill = sig => {
      if (p.turn !== turn) return;
      p.retiring = true;
      signal(p,sig);
      retire(p);
    };
    queueMicrotask(()=>{
      if (p.turn !== turn || p.retiring && !p.child.stdin.writable) return;
      p.child.stdin.write(JSON.stringify({event:'user',message:{content:prompt}})+'\n');
    });
    return {child:turn,token:p.token};
  }
  return {run,endCall,shutdown};
}
