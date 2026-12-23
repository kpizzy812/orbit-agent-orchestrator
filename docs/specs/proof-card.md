# Proof card

Status: modules, Russian catalog and tests are on branch `orbit/killer-3`; `src/bot/bot.mjs` is not wired yet, because one
integrator connects the features in order ([next-features.md](next-features.md), section 3). The diff at the end is the wiring.

## What the owner sees

A coding task ends in one message instead of a long reply:

1. a verdict in one line;
2. what changed, quoted from the reply and marked as the agent's words;
3. **Facts**: checks with their exit codes, changed files, the commit and whether it left this machine, delivered screenshots;
4. **Not checked**: what nobody proved;
5. **From you**: the agent's question and the open decisions;
6. two folded blocks: details (files, commands, commits) and the full reply.

A reply that does not fit into the message is sent first, as today, and the card follows. A conversation without file changes and
without checks has no card.

| Verdict | Condition |
|---|---|
| 🟢 tests passed | a test command returned its own exit code 0, nothing was edited after it, no other check is failed or unclear, git is readable |
| 🟡 partly checked | something passed, but one of the conditions above is missing |
| ⚪ not checked | no visible result of any check |
| 🔴 does not add up | a check failed and was not repeated successfully, the run failed, or a claim in `ORBIT_EVIDENCE` is false |

Buttons: *Fix it* or *Run the checks* (a prompt into the same session), *Accept* (bookkeeping only: it never pushes, merges or
deploys), *What changed* (the patch of exactly the files on the card, without files that may hold secrets), *Commit* (GitHub, only
after a push).

## Where the facts come from

- Commands: the event stream of the CLI (`src/agents/run-evidence.mjs`), never the reply.
- Files: git and file times, compared with a snapshot taken before the run, so the owner's earlier edits are not counted.
- Commit, files and deliveries named in `ORBIT_EVIDENCE`: the existing `critique()`.
- Screenshots: Telegram message IDs.

## Known limits

- Agents like `npm test | tail`: the exit code then belongs to `tail`, and the card says so. The runner's own summary is shown, but
  it gives 🟡 at most. One line in the agents' workspace rules would fix most of it: "Run tests, builds and linters as the last command
  of a call, without a pipe, or start it with `set -o pipefail`."
- Gemini CLI does not report an exit code of zero, so its checks never turn green.
- The event shapes of Claude Code and Antigravity were recorded from real runs. Codex and Gemini CLI fixtures were written by hand:
  check one real run of each before the release.
- An edit made by the same shell command after its test (`npm test && npm run format`) is not noticed.
- Two sessions in one folder: the card cannot tell whose edits it shows, and says so.
- A custom CLI with plain text output has no command facts.
- Helpers inside Codex and Antigravity are not visible in the stream.

## Wiring

Apply to `src/bot/bot.mjs`, then `test/proof-card-wiring.test.mjs` stops being skipped and drives the real bot process. Also needed:
a line in `CHANGELOG.md` and a paragraph in `docs/advanced.md` and its translation. The new catalog file is loaded by itself, but
`test/ru/core-catalog.test.mjs` reads only `core.mjs` until branch `orbit/tests-green` is merged.

```diff
diff --git a/src/bot/bot.mjs b/src/bot/bot.mjs
index 158d290..7166d5a 100755
--- a/src/bot/bot.mjs
+++ b/src/bot/bot.mjs
@@ -70,4 +70,6 @@ import { withRetry } from './tg-retry.mjs';
 import { createScheduler } from './tg-scheduler.mjs';
 import { createInbox } from './inbox.mjs';
+import { createRunEvidence } from '../agents/run-evidence.mjs';
+import { createProofCards, snapshot } from './proof-card.mjs';
 import { createLatencyMeter, metricSink, runInteraction, currentInteraction } from './ui-latency.mjs';
 import { gatewayCall, handleGatewayResponse } from '../gateway/worker-transport.mjs';
@@ -1524,4 +1526,15 @@ setInterval(() => {
 }, 5000).unref();
 
+// --- Proof card: a finished coding task is shown as facts from git and exit codes (proof-card.mjs) ---
+const proofs = createProofCards({ state, save: () => saveState(state) });
+const wantsProof = (task) => !(task.orchestra?.leader || task.orchestra?.voice || task.orchestra?.shortcutId || task.orchestra?.callId || state.loops[task.jobKey]);
+async function sendProofCard(chatId, threadId, card, replyToMsgId, copyText, rows = []) {
+  const extra = { disable_web_page_preview: true, reply_markup: copyStore.withCopy({ inline_keyboard: [...card.reply_markup.inline_keyboard, ...rows] }, copyText),
+    ...(replyToMsgId ? { reply_parameters: { message_id: replyToMsgId, allow_sending_without_reply: true } } : {}) };
+  const sent = await tgSend(chatId, threadId, card.text, { parse_mode: 'HTML', ...extra }).catch(() => tgSend(chatId, threadId, card.plain, extra));
+  proofs.sent(card.id, sent?.message_id);
+  return sent?.message_id ? [sent.message_id] : [];
+}
+
 // --- Parallel Jobs & Queues ---
 let jobSeq = Date.now();
@@ -3648,4 +3661,5 @@ async function runTaskBody(task) {
     return skipUnstartedTask(jobKey);
   }
+  const proof = wantsProof(task) && !quietAutonomy ? { before: snapshot(cwd), run: createRunEvidence() } : null; // not awaited: the agent needs seconds before its first edit
   const startedAt = Date.now();
   // Status delivery and transcription can yield while the folder is removed.
@@ -3911,4 +3925,5 @@ async function runTaskBody(task) {
       if (!line) continue;
       try {
+        proof?.run.line(line);
         const before = acc.streamed.length;
         agent.parseLine(line, acc);
@@ -4089,5 +4104,15 @@ async function runTaskBody(task) {
       ? footer
       : `${transcriptPrefix}${voiceTask && !transcriptPrefix ? quoteVoiceLead(body) : body}\n\n${footer}`;
-    const sentIds = task.orchestra?.automatic && body === '[QUIET]' ? [] : await sendFormatted(chatId, threadId, full, footerMarkup, alreadyDelivered ? null : replyToMsgId, alreadyDelivered ? '' : body);
+    const quietReply = task.orchestra?.automatic && body === '[QUIET]';
+    const card = proof && !staleRetry && !quietReply ? await proofs.finish({ before: proof.before, run: proof.run.result(), ok: statusIcon === '✅', reply: cleaned,
+      delivered: alreadyDelivered || Boolean(transcriptPrefix), receipts: fileReceipts, shared: Boolean(sibling || findOtherJobInSameCwd(jobKey, cwd)), label: getProjectLabel(projectKey), footer: footer.slice(statusIcon.length).trim(),
+      session: { chatId, threadId, convId: acc.convId || convId || null, projectKey, agentId: agent.id, jobKey, workdir: cwd } }) : null;
+    let sentIds = [];
+    if (card) {
+      // A reply that does not fit into the card goes first, as before; the card closes the task.
+      if (!card.folded && !alreadyDelivered) sentIds = await sendFormatted(chatId, threadId, full.slice(0, -footer.length).trim(), undefined, replyToMsgId);
+      sentIds.push(...await sendProofCard(chatId, threadId, card, sentIds.length || alreadyDelivered ? null : replyToMsgId, body,
+        footerMarkup.inline_keyboard.filter((row) => row.some((b) => b.callback_data === 'topic_close'))));
+    } else if (!quietReply) sentIds = await sendFormatted(chatId, threadId, full, footerMarkup, alreadyDelivered ? null : replyToMsgId, alreadyDelivered ? '' : body);
     if (acc.convId && sentIds.length) recordMsgRoutes(chatId, sentIds, acc.convId, projectKey, agent.id, cwd, jobKey);
     if (sentIds.length && !staleRetry) noteResult(task, { kind: exitCode !== 0 || (acc.status && acc.status !== 'SUCCESS') ? 'failed' : 'result',
@@ -4255,4 +4280,25 @@ async function handleCallback(cq) {
   if (data.startsWith('ch:') && channel) return channel.callback(cq, answer, threadId);
 
+  if (data.startsWith('pf:')) {
+    const hit = proofs.tap(data, chatId);
+    if (hit.kind === 'diff') {
+      await answer();
+      const shown = await proofs.diff(hit.item);
+      if (shown.file) return tgSendDocument(chatId, threadId, shown.file.name, shown.file.text, shown.html.replace(/<[^>]+>/g, '')).catch(() => {});
+      return tgSend(chatId, threadId, shown.html || shown.toast, { ...(shown.html ? { parse_mode: 'HTML' } : {}), reply_parameters: { message_id: msgId, allow_sending_without_reply: true } }).catch(() => {});
+    }
+    await answer(hit.toast);
+    if (!hit.kind) return;
+    const { item } = hit, others = (cq.message?.reply_markup?.inline_keyboard || []).filter((row) => !row.some((b) => b.callback_data?.startsWith('pf:')));
+    const redraw = (m) => tg('editMessageReplyMarkup', { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [...m.inline_keyboard, ...others] } }).catch(() => {});
+    await redraw(hit.reply_markup);
+    if (hit.kind === 'accepted') { inbox.handled({ jobKey: item.jobKey, convId: item.convId }); return; }
+    // Exactly what a reply to the card would do; if the session can no longer be found, nothing is sent to another one.
+    const route = resolveReplyTaskOpts({ message_id: msgId, reply_to_message: { message_id: msgId } }, ctx) || (ctx.convId === item.convId ? {} : null);
+    const queued = route ? await enqueueTask(ctx, { prompt: hit.prompt, displayTitle: hit.title, isForumChat, replyToMsgId: msgId, ...route }) : { rejected: true };
+    if (queued?.rejected) await redraw(proofs.release(item.id));
+    return;
+  }
+
   if (data.startsWith('cp:')) {
     const full = copyStore.get(data) || (cq.message?.text || cq.message?.caption || '').trim();
```
