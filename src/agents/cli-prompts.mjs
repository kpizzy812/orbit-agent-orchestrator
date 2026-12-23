// The CLI's own questions and permission requests, answered by a person while the same run waits.
//
// Claude Code (and every agent on its framework) started with `--input-format stream-json --permission-prompt-tool stdio`
// writes a control_request line and blocks until a control_response arrives on stdin:
//   AskUserQuestion  -> 1..n questions with options; the answers go back inside updatedInput
//   any other tool   -> allow (optionally with the rules the CLI itself suggests) or deny with a message
// So a question is recognised by the protocol, never by the wording of a reply. The one-shot modes the bot uses for the
// other CLIs (`codex exec`, `gemini -p`, `agy -p`) send no such request: feed() simply never sees one.
//
// Everything fails closed: no answer in time, an undelivered card, a malformed or unknown request, a dead process - nothing
// is allowed. Requests live in memory only: after a restart the process that asked is gone too.
import { randomBytes } from 'node:crypto';
import { t } from '../i18n.mjs';

export const PROMPT_TIMEOUT_MS = 60 * 60_000;
const MAX_QUESTIONS = 10, MAX_OPTIONS = 20;

// Extra CLI arguments. An owner who configured their own permission host (or none) keeps it; without a live stdin
// nobody could answer, so the flag is not added.
export function promptArgs(args) {
  const live = args.some((a, i) => a === '--input-format=stream-json' || (a === '--input-format' && args[i + 1] === 'stream-json'));
  const configured = args.some((a) => /^--permission-prompt(?:s|-tool)(?:=|$)/.test(a));
  return live && !configured ? ['--permission-prompt-tool', 'stdio'] : [];
}

const isObject = (x) => Boolean(x) && typeof x === 'object' && !Array.isArray(x);
const isText = (x) => typeof x === 'string' && x.trim() !== '';

// AskUserQuestion input -> prompts, or null when a person could not answer it properly.
function questionsOf(input) {
  const list = input.questions;
  if (!Array.isArray(list) || !list.length || list.length > MAX_QUESTIONS) return null;
  const out = [];
  for (const q of list) {
    const options = q?.options ?? [];
    if (!isText(q?.question) || !Array.isArray(options) || options.length > MAX_OPTIONS || !options.every((o) => isText(o?.label))) return null;
    out.push({ kind: 'question', text: q.question, header: isText(q.header) ? q.header : '', multi: q.multiSelect === true,
      options: options.map((o) => ({ label: o.label, description: isText(o.description) ? o.description : '' })) });
  }
  // The answers are keyed by the question text.
  return new Set(out.map((q) => q.text)).size === out.length ? out : null;
}

// "Until the task ends" uses only the allow rules the CLI suggested, and only for this process: nothing is written to settings.
const sessionRules = (suggestions) => (Array.isArray(suggestions) ? suggestions : [])
  .filter((s) => s?.type === 'addRules' && s.behavior === 'allow' && Array.isArray(s.rules) && s.rules.length && s.rules.every((r) => isText(r?.toolName)))
  .map((s) => ({ ...s, destination: 'session' }));

// write(object)      sends one JSON line to the CLI; it throws when the stdin is gone.
// onOpen(prompt)     shows { id, kind: 'question'|'permission', text, options, ... }; a rejection or false means "not delivered".
// onClose(id, end)   { outcome, answer? }: answered | allowed | allowed-session | denied | timeout | cancelled | undelivered | ended
export function createCliPrompts({ write, onOpen, onClose = () => {}, timeoutMs = PROMPT_TIMEOUT_MS, newId = () => randomBytes(6).toString('hex') }) {
  const requests = new Map(); // request_id -> request
  const open = new Map();     // prompt id  -> request
  let ended = false;

  function respond(requestId, response) {
    try { write({ type: 'control_response', response: { ...response, request_id: requestId } }); return true; } catch { return false; }
  }
  const decide = (requestId, response) => respond(requestId, { subtype: 'success', response });
  const deny = (message) => ({ behavior: 'deny', message });

  function closeStep(req, end) {
    clearTimeout(req.timer);
    if (!req.prompt) return;
    const { id } = req.prompt;
    req.prompt = null;
    open.delete(id);
    onClose(id, end);
  }
  // Removes the request first, so whatever happens next cannot answer it twice.
  function finish(req, response, end) {
    requests.delete(req.requestId);
    const sent = response ? decide(req.requestId, response) : true;
    closeStep(req, sent ? end : { outcome: 'ended' });
    return sent;
  }

  function ask(req) {
    const id = newId();
    const prompt = { ...req.steps[req.at], id, step: req.at + 1, of: req.steps.length };
    req.prompt = prompt;
    open.set(id, req);
    req.timer = setTimeout(() => finish(req, deny(prompt.kind === 'question'
      ? t('The owner did not answer in time. Do not choose for them: finish what does not depend on the answer, then end your turn with the question.')
      : t('The owner did not answer in time, so this was not allowed. Do not work around it: finish what does not need it and say what is left.')),
    { outcome: 'timeout' }), timeoutMs);
    req.timer.unref?.();
    const lost = () => { if (req.prompt === prompt) finish(req, deny(t('The request could not be shown to the owner, so it was not allowed.')), { outcome: 'undelivered' }); };
    Promise.resolve().then(() => onOpen(prompt)).then((ok) => { if (ok === false) lost(); }, lost);
  }

  function start(evt) {
    const requestId = evt.request_id, request = evt.request;
    if (!isText(requestId) || requests.has(requestId)) return;
    if (request?.subtype !== 'can_use_tool' || !isText(request.tool_name) || !isObject(request.input)) {
      respond(requestId, { subtype: 'error', error: 'Not supported by this host' });
      return;
    }
    const { tool_name: tool, input } = request;
    const isQuestion = tool === 'AskUserQuestion';
    const rules = isQuestion ? [] : sessionRules(request.permission_suggestions);
    const steps = isQuestion ? questionsOf(input) : [{ kind: 'permission', text: tool, tool, input, options: [],
      reason: isText(request.decision_reason) ? request.decision_reason : '',
      rules: rules.flatMap((s) => s.rules.map((r) => (isText(r.ruleContent) ? `${r.toolName}(${r.ruleContent})` : r.toolName))) }];
    if (!steps) {
      decide(requestId, deny(t('This question cannot be shown to the owner. Ask it in your reply instead.')));
      return;
    }
    const req = { requestId, input, steps, at: 0, answers: [], rules, prompt: null, timer: null };
    requests.set(requestId, req);
    ask(req);
  }

  // One stdout line. true = it belongs to this protocol and needs no other parsing.
  function feed(line) {
    if (ended || !/"control_(?:request|cancel_request)"/.test(line)) return false;
    let evt;
    try { evt = JSON.parse(line); } catch { return false; }
    if (evt?.type === 'control_request') start(evt);
    else if (evt?.type === 'control_cancel_request') { const req = requests.get(evt.request_id); if (req) finish(req, null, { outcome: 'cancelled' }); }
    else return false; // the words were inside an ordinary message
    return true;
  }

  // reply: { choice: [index, ...] } | { text } for a question; { allow: true, session? } | { allow: false, text? } for a permission.
  // false = not accepted (closed already, or the reply does not fit the prompt); nothing was sent to the CLI then.
  function answer(id, reply) {
    const req = open.get(id);
    if (!req) return false;
    const { kind, options, multi } = req.prompt;
    if (kind === 'permission') {
      if (reply?.allow === true) {
        const session = reply.session === true && req.rules.length > 0;
        return finish(req, { behavior: 'allow', updatedInput: req.input, ...(session ? { updatedPermissions: req.rules } : {}) }, { outcome: session ? 'allowed-session' : 'allowed' });
      }
      if (reply?.allow !== false) return false;
      const text = isText(reply.text) ? reply.text.trim() : '';
      return finish(req, deny(text ? t('The owner did not allow this and wrote: {text}', { text }) : t('The owner did not allow this. Do not work around it.')), { outcome: 'denied', answer: text });
    }
    let value = '';
    if (isText(reply?.text)) value = reply.text.trim();
    else if (Array.isArray(reply?.choice)) {
      const picked = [...new Set(reply.choice)].sort((a, b) => a - b);
      if (!picked.length || (!multi && picked.length > 1) || !picked.every((i) => Number.isInteger(i) && options[i])) return false;
      value = picked.map((i) => options[i].label).join(', ');
    }
    if (!value) return false;
    req.answers.push([req.prompt.text, value]);
    const end = { outcome: 'answered', answer: value };
    if (req.at + 1 === req.steps.length) return finish(req, { behavior: 'allow', updatedInput: { ...req.input, answers: Object.fromEntries(req.answers) } }, end);
    closeStep(req, end);
    req.at++;
    ask(req);
    return true;
  }

  // The process is gone (finished, stopped, killed): nobody is left to answer to.
  function close() {
    ended = true;
    for (const req of [...requests.values()]) finish(req, null, { outcome: 'ended' });
  }
  return { feed, answer, close, pending: () => open.size };
}
