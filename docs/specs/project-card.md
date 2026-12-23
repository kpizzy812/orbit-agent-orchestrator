# Project card and owner decision log (track A)

Status: implemented on branch `orbit/track-a-project-card` (local commits only, not merged, not deployed).
Code: `src/orchestra/project-card.mjs` (store, capture, render, tools), `src/orchestra/owner-rulings.mjs`
(rule-based detection), `src/locales/ru/project-card.mjs` (Russian strings and detection patterns).
Tests: `test/project-card.test.mjs`, `test/ru/project-card-ru.test.mjs`.

## 1. Problem

Observed in production use of the orchestrator:

1. **State is lost on context compaction.** The leader runs as one long CLI session. When the CLI compacts or the
   session is recreated (restart, stale resume, a call lane forked beside a busy leader), what the leader "knew"
   about each project is gone. Only a 24-line dialog tail (`s.dialog`) and BM25-recalled memory survive.
2. **The owner is asked again about things already decided.** Example: the owner said "don't touch it" about one
   module and was asked about the same module three more times. Owner decisions are not stored anywhere
   structured. `memory` has a `decision` type, but it is shown only on a lexical match and is used by the metrics
   journal for feature launches, so it is the wrong place for "do not ask again" decisions.
3. **Every agent re-discovers the same facts.** Each brief starts from zero: what is live for users and which
   version, which branches are open and unmerged, which sessions are running and what they returned, which
   approval buttons wait for the owner. Agents spend tokens and minutes on `git log` and `git branch` and on
   reading deploy notes, and sometimes they get it wrong.

## 2. Goals and non-goals

Goals:

- One **project card** per project that fits one Telegram screen. It shows what is live and which version, the main
  branch and unmerged branches, sessions with their latest result, approvals waiting for the owner, owner
  decisions, key numbers and next goals.
- The card updates itself from facts the bot already sees: owner messages, agent results (`finish`), approvals,
  git and memory goals. No agent has to maintain it.
- An **owner decision log**. Short owner replies such as "do it this way", "don't touch it", "nonsense" or
  "decided" become decision records automatically. This uses rules, with no extra model call. Every leader turn
  and every agent brief carries the relevant decisions with the instruction not to ask again. The owner can list,
  undo, restore and confirm them.
- **"What changed since last time"**: the card marks lines that changed since the viewer last saw them. The viewer
  is the owner in Telegram or one leader session.
- **Ask-time guard**: when the leader delegates or requests an approval on something an owner decision covers, the
  tool result carries that decision back, so the model sees it at the moment it would ask.
- `/card` in Telegram shows the board (all projects, one line each) or one project's card, with undo buttons.

Non-goals (this track):

- Decisions are **never permissions**. "Do it this way" never approves a push, merge, deploy, release or
  publication. A choice whose text or subject looks like one of those (the existing `needsApproval` filter) is not
  stored as a decision at all. Approvals are unchanged; track D owns approval friction.
- No LLM classifier call. Detection is rule-based and locale-driven. The leader can propose what the rules missed,
  and the owner confirms it.
- No voice-call capture (see 11) and no Mini App screen yet.
- No change to how context is routed between projects; track B owns the context router. See 7 for the hooks.

## 3. User-visible behaviour

### 3.1 Owner decisions

- The owner replies "don't touch it" to a question from the orchestrator or an agent. Russian works too, and
  more phrases live in the locale catalog. The reply can be a Telegram reply (quote), a plain message or a steer
  (`>> …`, `/steer …`).
- The bot records `#12 [project] keep as is: «don't touch it» — re: «<the question it answered>»` and posts one quiet
  message in the same topic: `📌 Decision #12 recorded. Agents get it in their briefs and will not ask about it
  again.`, with the buttons `❌ Revoke` (`❌ Reject` for a proposal) and `📋 Card` and the text `/card revoke 12`. If it replaced an older
  decision on the same subject, the message says `Replaces: #9`.
- From then on, the leader sees the decision every turn that concerns that project. Every agent working on that
  project sees it in its brief, marked as binding: do not ask again, and stop and report a conflict instead of
  acting against it. It is never a permission.
- The leader cannot write decisions in the owner's name. In a turn the owner started, it can **propose** a
  decision the rules missed (`orchestra_ruling {op:"add"}`). The proposal is not binding until the owner presses
  `✅ Confirm`. It can also add a labelled **reading** to an auto-captured decision (`op:"refine"`, shown as
  "orchestrator's reading: …"). The owner's words are never replaced. The owner gets a quiet notice for both.
- A newer decision on the same subject in the same project supersedes the older one. The older one stays in history.

### 3.2 Project card (`/card`)

```
📋 demo · card
Live: checkout v2 for all users · 2.1.0 (agent report, unverified, 2d)
Last approved operation: deploy demo main to production ✓ 12-21
main @ 9472d5b · 12-22 «Fix checkout» · 1.3.0
🆕 Unmerged branches: feat/onboarding +3 (5h) · fix/cart +1 (2d)
🆕 Sessions: codex running «migrate cart» · claude ✓ feat/onboarding@ab12cd3 (verified) 1h
Waiting for the owner: 1 — «merge feat/onboarding into main»
Decisions: #12 keep as is: don't touch it — Rewrite the payment module? · #9 rejected: nonsense — Dark theme?
Numbers (agent reports): deposits/day=14 (1d)
Next: goal #31 onboarding conversion to 40%
🆕 changed since you last looked
[📌 Decisions (2)] [🔄 Refresh] [‹ All projects]
```

`/card` without arguments in the orchestrator topic or the private chat shows the **board**. The board has one
line per project with activity (live value or main@head, running, waiting for you, unmerged, decisions). Changed
projects carry 🆕, and there is a button per project. In a project topic, `/card` shows that project's card.
Other forms:

- `/card <project>`
- `/card decisions [project]` lists the active and proposed decisions. A button there only opens the decision (📌 active,
  📝 proposed); its page shows the full text and the explicit actions: confirm or reject, revoke, restore.
- `/card revoke|restore|confirm <id>`
- `/card rule <project|*> <text>` records a decision by hand (`*` = all projects).
- `/card set <project> live|next <text>` sets the owner's value for the live line or the next goal (`-` clears it).
- `/card set <project> title|aliases <text>` sets the product name and the other names the owner uses for a project
  (aliases: up to 8, comma-separated; `-` clears). Without them the card still knows the README title before its
  tagline (`# Skyfin — …` in a repo called `ledger`) and the package name, unless two projects share that name.
  These names feed `match()` of the dynamic-context provider (docs/specs/dynamic-context.md §4), decision capture
  and the leader's card focus.
  An owner value is never overwritten by an agent report.

## 4. Data

A single JSON document, `<orchestrator data dir>/project-cards.json`. It has mode 0600 and is written atomically
through a temporary file and a rename. It sits in the same per-tenant `dir` as `memory.sqlite`, so tenants are
isolated physically. It is deliberately **not** in `state.json` (`state.orchestra`): tracks B, C and D change that
subtree, so a separate file means no merge conflicts and no risk to the main state if a write fails.

```js
{
  schema: 1, nextId: 13,
  rulings: [{
    id: 12, project: 'demo' | '*', kind: 'keep' | 'reject' | 'approve' | 'rule' | 'note',
    text: "don't touch it",                  // the owner's words, sanitized, ≤ 240 chars; never rewritten
    gloss?: 'Do not rewrite the payment module', // the orchestrator's labelled reading (refine)
    subject: 'Rewrite the payment module?',   // what it answers, ≤ 240 chars
    source: 'auto' | 'owner' | 'leader' | 'backfill',
    state: 'active' | 'proposed' | 'revoked' | 'superseded', supersededBy?: 14,
    private?: true,                           // made under a private leader or about a sealed project
    at, updatedAt, history: [{ at, op: 'create'|'supersede'|'revoke'|'restore'|'confirm'|'refine', by }],
  }],
  messages: ['<chatId>:<messageId>', ...],   // idempotency of auto capture, ≤ 128
  projects: { demo: {
    live?: { text, version?, at, source: 'owner' | 'agent:<id>' }, next?: { … },
    metrics: { 'deposits/day': { value: '14', at, source } },           // ≤ 6
    results: [{ session, agent, ok, outcome?, summary, branch?, commit?, critic?, at }], // ≤ 6, one per session
    shipped: [{ summary, ok, at, approval }],                            // ≤ 4
    updatedAt } },
  replies: { 'conv:<sessionId>': { text, at }, 'ch:<chatId>:<threadId>': { text, at } }, // ≤ 96
  ownerViews: { '<project>': { '<line key>': '<hash>' } },               // "changed since you last looked"
  backfilled: { at, found, seen? },
}
```

Recomputed, not persisted:

- the git snapshot per project: current branch and head, last commit subject and date, version from
  `package.json` or the latest tag, and up to 8 local branches with commits ahead of `main`/`master`
  (`for-each-ref … %(ahead-behind:main)`, with a `rev-list --count` fallback for older git). It is refreshed
  asynchronously from `tick()`: at most 4 projects per tick, each at most every 10 minutes, and right after a task
  in that project finishes.
- the leader-session views (what each leader session last saw, and when it got the full card). They are kept in
  memory: after a restart each session gets the full card once, which is what a compacted session needs.
- the live roster (`sessions()`), pending approvals (`s.approvals`), and active goals and tasks (`memory.active`).

Limits: 300 rulings in the file. Revoked and superseded rulings are dropped first; active and proposed ones are
never dropped automatically. A project holds at most 40 active rulings, and adding the 41st supersedes the oldest.
The file holds at most 200 projects.

## 5. Sources (how the card updates itself)

| Card line | Source | Hook |
|---|---|---|
| Decisions | owner text message (rules) · `/card rule` · leader proposal confirmed by the owner | `enqueueTask` → `ownerMessage()`, `/card`, tool |
| Live | `/card set`, or an agent `CARD {"live":..,"version":..}` line in its final answer (not over an owner value, hidden after 14 days) | `finish()` |
| Last approved operation | a finished task that ran under an owner approval (`meta.ownerApproval`) whose summary passes `needsApproval` (push/merge/deploy/release) | `finish()` |
| main / version / branches | git in the project folder | `tick()` (async) and after `finish()` |
| Sessions | live roster, plus the last result per session (agent, ok/stopped/failed, branch, commit, critic status when the critic ran, first line) | `finish()` and `critique()` |
| Waiting for the owner | `s.approvals` with `status === 'pending'` for the project (review batches by their items) | on render |
| Numbers | an agent `CARD {"metric":"name=value"}` (numeric value, hidden after 14 days); Core metrics stay in `metricsContext` | `finish()` |
| Next | `/card set next`, else the newest active pinned or newest `goal`/`task` from memory | on render |

The `CARD` line is optional for agents. It is stripped from the report text together with `MEMORY` lines.
`version` must look like a version or a short commit, `live` and `next` are capped at 120 characters, and a
metric value must be numeric. Agent values are always labelled as agent reports and never shown as verified.

## 6. Owner decision detection (rules)

`owner-rulings.mjs` exports `classifyRuling(text)`, which returns `{ kind }` or `null`.

**Which messages.** `bot.mjs` `enqueueTask` calls `orchestra.ownerMessage(ctx, taskData)` right after
`orchestra.prepare()`. This covers plain, queued and steered owner messages (`>>`, `/steer`) in both the leader
topic and project topics. It only applies to owner Telegram text: `userMsgId` is set, `prompt === displayTitle`
(raw text, no media or batch wrapper), and the message is not voice, audio, a quota continuation or a loop. It
never sees the final prompt with its system-note prefixes, and retries and restarts do not reach it.

**Shape.** At most 280 characters, 3 lines and 16 words. It is not a question (no trailing `?`) and not a command.
The decision words must lead the message (match offset ≤ 12 characters): "don't touch it, it works" is a decision,
"add a button and don't touch the header" is a task brief. Hedges cancel a match ("maybe", "not decided", "what
if" and their Russian equivalents).

**Kinds.** These are checked in order:

- `keep`: don't touch, leave it as is.
- `rule`: stop asking, never …, always …, from now on.
- `reject`: nonsense, drop it, forget it, not doing it.
- `approve`: decided, settled, we do it this way, go with option B. It is labelled "chosen".

English patterns live in the code. Other languages live in the locale catalog under `data()` keys
`rulings.keep|rule|reject|approve|block`. Patterns of **all** shipped locales are checked.

**Subject.** The subject is taken from the first source that has one, in this order:

1. The text of the bot message the owner replied to or quoted (`reply_to_message`/`quote`, bot messages only, never
   the topic root).
2. The last reply of the session the message is routed to (`explicitConvId`, kept for up to 24 hours).
3. The last bot reply in the same topic, only if it is at most 30 minutes old.

Within that text, the subject is the last question, or else the last 240 characters. `keep`, `reject` and
`approve` **require** a subject. Without one, nothing is recorded, and a missed decision costs one repeated
question. A standing `rule` carries its own subject.

**Project.** In a project topic, the decision belongs to the topic's project. In the leader topic, it belongs to the
single project named in the owner text or the subject. If several are named or none is, it belongs to `*` (all
projects).

**Privacy and safety.** Text that matches the `memory.sensitive` pattern of any locale is never stored. A choice
(`approve`) about a push, merge, deploy or release is not stored. A decision made under a private leader or about
a sealed project is marked `private`.

**Idempotency and supersede.** Each `chatId:messageId` is recorded once. A new decision supersedes an older active
one in the same project with the same privacy when their subjects are paraphrases. "Paraphrase" means at least two
shared stems, and either a Jaccard index of at least 0.5 or two thirds of the shorter subject.

**Backfill.** On the first start, the persisted leader dialog tail is scanned with the same rules: an owner line
together with the reply right before it. This runs once, the subject is required, and the board then says "N
decisions were recovered from the recent dialog".

Precision is favoured over recall. A false decision silently steers agents, so every auto record is announced with
an undo button, and the leader is told in the same turn that a decision was recorded, so it can add a reading or
revoke it.

## 7. Integration points (kept small for parallel tracks)

All logic lives in the new modules. Existing files get only these hooks:

1. `orchestra.mjs` `createOrchestra`: `cards = createProjectCards({...})`, plus the new optional parameter
   `notifyRuling`.
2. `orchestra.mjs` `context()`: one block before the CLI fallback hint:
   `parts.push(cards.context(task, query, { resumeId, relevant, viewerAgent, allowed }))`.
3. `orchestra.mjs` `finish()`: `cards.observe(...)` right after `memory.finish` (before the enabled and privacy early
   returns, so the subject store sees every reply), `cards.evidence(...)` after the critic, and
   `cards.bindLeaderSession(...)`. `CARD` lines are stripped together with `MEMORY` lines.
4. `orchestra.mjs` `tick()`: `void cards.refresh()` (async git, never awaited).
5. `orchestra.mjs` `tool()`: actions `card` and `ruling` go to `cards.tool(...)`. `delegate` and `send` results gain
   `ownerDecisions` when related decisions exist. Heartbeat planners may read `card`.
6. `orchestra.mjs`: the exported `ownerMessage(ctx, taskData)` and `cards`.
7. `orchestra-bot.mjs`: the `/card` command, the `card*` callback actions and `notifyRuling` (a quiet notice with
   buttons).
8. `bot.mjs`: the `ownerMessage` call in `enqueueTask`, `ownerQuote` on the three owner text enqueue calls,
   `/card` routing and `setMyCommands`.
9. `scripts/agent-bridge.mjs`: MCP tools `orchestra_card` and `orchestra_ruling` (the CLI fallback passes
   `action: "card" | "ruling"`).
10. `memory-core.mjs`: an additive read `active(project, types, limit)`.

**For track B (context router).** `cards.context()` returns one string. `cards.leaderBlock()` and
`cards.workerBlock()` are exported too, if the router wants to place or budget them itself. The decisions part is
first and is never dropped in favour of cards.

**For track C (autonomy).** Backlog runs get decisions only (≤ 700 chars). The card does not duplicate the
backlog.

**For track D (approvals).** The card only reads `s.approvals`. Decisions are explicitly not approvals, and
deploy-like choices are refused by the log.

## 8. Prompt placement and token budget

**Leader.** This applies to every leader turn except Siri shortcuts, worker notices and the fast voice brain.

- Decisions: global decisions plus those of the projects relevant to the turn. A project is relevant when it is the
  project of the turn, the `returnProject`/`sourceProject`, a `planProjects` entry, or named in the query. Without
  any of these, the projects with running sessions or pending approvals count. Newest first, up to 12 entries of
  ≤ 200 characters, **cap 1 100 characters**. They are sent every turn: they are what must survive compaction,
  and they are small.
- Proposed decisions: up to 3, marked "not binding yet".
- Cards: the lines that are not already elsewhere in the leader prompt: live, last approved operation, git,
  unmerged branches, waiting approvals and numbers. Sessions, backlog and goals are already in the leader prompt.
  Cards cover up to 3 relevant projects, plus one board line for up to 8 other active projects. A leader session
  gets the **full** card when it is new to the bot, every 2 hours (the bot cannot see when the CLI compacted), and
  otherwise **only changed lines**, marked 🆕. An unchanged card costs nothing.
- One line telling the leader how to propose a decision (≈ 60 tokens).
- **Hard cap 2 400 characters** for the whole block. Typical steady state is well under 1 000.
- Heartbeats and voice turns get decisions only (voice latency matters more than the card). A worker notice gets only the decisions related to the signal (term overlap), so
  the leader can answer it without bothering the owner.

**Worker.** This applies to any task in a real project (not `_root`) when memory recall is allowed for that agent
and project.

- The project card in structured form: live, last approved operation, git, branches, other sessions (agent, state,
  ok, branch, commit, critic status) and approvals waiting. It never contains another agent's free text.
- The decisions for this project and global decisions, marked binding.
- The `CARD` line instruction.
- **Hard cap 1 400 characters.** Backlog runs and meetings get decisions only (≤ 700).

## 9. Security and privacy

- **Sealed projects and the private leader.** Rulings and cards of a sealed project never reach a cloud agent: the
  leader block filters with `privacy.visibleTo`, and worker blocks are only built when `privacy.recallAllowed`. A
  ruling marked `private` (made under a private leader, or about a sealed project) is shown only to private
  agents, including global `*` rulings. `/card` in Telegram is available only in the owner's private chat or the
  connected forum, like `/memory`.
- **Who can create a binding decision.** Only the owner. The auto path takes every field from the Telegram update
  inside the bot (`userMsgId`, chat and thread, raw text, quoted bot message). The leader can only *propose*, only
  in a direct owner turn (`!automatic && !from && !workerNotice && !deliveryId && !meeting && !voice &&
  !shortcutId && !heartbeat`), and a proposal binds only after the owner presses ✅. Text injected into the leader
  (a worker report, a web page) therefore cannot become an "owner decision". The owner's words are immutable; the
  leader's reading is a separate, labelled field.
- **Workers.** Workers can read their own project's card and decisions and nothing else, and they cannot write.
- **Sanitizing.** Control and format characters are removed. A match of any locale's `memory.sensitive` pattern means
  the text is not stored. Lengths are capped.
- **The `CARD` channel.** Agent values are bounded (a version regex, a numeric metric, 120-character text), labelled
  "agent report, unverified", expire from prompts after 14 days, never override an owner value, and never reach
  another worker's brief except as the live line of the same project.
- **Not permissions.** The prompt text states that decisions are not permissions, and approvals are unchanged.

## 10. Migration and rollback

- No schema change to `state.json` or `memory.sqlite`. A missing file starts empty. An unreadable file is renamed
  to `project-cards.json.bad-<time>`, logged and never overwritten.
- The one-time backfill from the dialog tail is described in 6.
- Rollback: revert the hooks. The JSON file is then unused.

## 11. Follow-ups (not in this track)

- Voice: spoken decisions in live calls go through `voiceBrain` (`automatic`) and are not captured. The voice
  transcript could be passed to `ownerMessage` once the transcript is final.
- A Mini App card screen (reuse `cards.view()` and `cards.boardView()`).
- A watched deployment (`watch_deployment`) completing could update "Last approved operation" with its conclusion.
- Recall metrics: count leader `ruling add` proposals as missed rule detections, then decide whether a cheap-model
  second opinion is worth it.

## 12. Test plan (implemented)

- `test/project-card.test.mjs` (ORBIT_LANG=en):
  - the classifier for each kind, and the rejection of questions, hedges, briefs, commands, long text and sensitive
    text;
  - subject extraction and the paraphrase rule;
  - capture with the subject taken from the quote, the addressed session, and a fresh or old topic reply;
    idempotency per message; the deploy choice refused; project attribution in the leader topic;
  - supersede, revoke, restore and persistence across instances; a corrupt file moved aside;
  - observe: the `CARD` line, the owner override, the approved deploy and the critic evidence;
  - the owner's "changed since you last looked" view;
  - the leader block: decisions every turn; the full card for a new session, changed lines only for a resumed one,
    and the full card again after 2 hours; the cap with many decisions;
  - the worker block: no foreign prose or injected text; backlog runs get decisions only;
  - privacy: sealed projects and private-leader decisions are not shown to a cloud viewer;
  - tools: a worker reads only its own card; only a direct leader turn proposes; a proposal binds after
    confirmation; refine keeps the owner's words;
  - the ask-time guard, backfill, the git snapshot through a fake git, and refresh into the card;
  - wiring through `createOrchestra`: `ownerMessage` → leader and worker prompts; `finish` → card and stripped
    `CARD` line; tool permissions; `ownerDecisions` on a delegate result.
- `test/ru/project-card-ru.test.mjs`: Russian phrases by kind; Russian questions, hedges and briefs rejected; Russian
  stemmed subjects. These pass under any `ORBIT_LANG`.
- `test/orchestra-bridge.test.mjs` also lists the two new MCP tools.
- `npm run check`, `npm run privacy`, and the full `npm test` with `ORBIT_LANG=en`, a private `TMPDIR` and two test
  processes all pass.

## 13. Risks

| Risk | Mitigation |
|---|---|
| A false positive steers agents wrongly | short leading phrases only, hedge list, subject required, quiet notice with undo, `/card decisions` |
| Wrong subject (the owner answered an older message) | quote first, then the addressed session, then the topic reply only if ≤ 30 minutes old; subject shown with every decision; leader reading |
| Prompt growth and earlier compaction | decisions ≤ 1 100 chars every turn; cards only on change or every 2 hours; worker block ≤ 1 400 |
| Stale facts (git snapshot, agent claims) | age on every line, git refreshed after each finish, agent values labelled and expiring |
| A decision read as permission | prompt text; deploy-like choices refused; approval filter and flow untouched |
| Injection through the leader or agents | leader proposals need the owner's ✅; `CARD` fields bounded and labelled; no agent prose in worker briefs |
| Concurrency | one orchestrator process per data dir; synchronous writes with an atomic rename; a restart overlap can lose at most the last observation, never a decision (decisions are written immediately) |
| Merge conflicts with tracks B, C and D | logic in new modules; the hooks are listed in 7 |

## 14. Independent review and responses

An independent reviewer (a different model with a fresh context, given only the first draft of this spec and the
code) raised the points below. Each line gives the finding, then the response.

1. **Blocker: capture ran on the final prompt in `context()`.** That prompt is wrapped by system notes, and the path
   misses steer and inject messages, voice, and retries with new task ids. **Accepted.** Capture moved to
   `enqueueTask` on the raw owner text (`prompt === displayTitle`, `userMsgId`), which also covers steered
   messages. It is keyed by `chatId:messageId`. Voice is documented as a follow-up.
2. **Blocker: the leader could write decisions "in the owner's name"**, laundering injected text. **Accepted.**
   Leader additions are `proposed` and bind only after the owner's ✅. `refine` stores a separate `gloss`, and the
   owner's text is immutable. The direct-turn check also excludes `voice`, `shortcutId` and `heartbeat`.
3. **Major: `approve` is a permission vector.** **Partly accepted.** "Do it this way" is a core owner phrase, so
   the kind stays, labelled "chosen", with a required subject. Any choice whose text or subject passes
   `needsApproval` (push, merge, deploy, release) is refused, so the approval flow keeps sole ownership of those.
4. **Major: the subject heuristic was topic-global.** **Accepted.** The subject now comes from the quoted bot message
   first, then the session the message is routed to (`explicitConvId`, 24 hours), then the topic's last reply only
   if it is at most 30 minutes old. Only `ok`, non-`[QUIET]` replies are used. Without a subject, `keep`, `reject`
   and `approve` are not recorded.
5. **Major: sending the full card every turn grows the session history.** **Accepted.** Decisions are sent every
   turn because they are small and are what must survive compaction. Cards go out in full only for a new session
   or every 2 hours, otherwise only as changed lines. Lines already in the leader prompt (sessions, goals) were
   removed from the leader card. Worker notices get related decisions only, and heartbeats get decisions only.
   Ages are excluded from change hashes.
6. **Major: private-leader and `*` leakage.** **Accepted.** A `private` flag is set for decisions made under a
   private leader or about a sealed project, and private decisions are shown to private agents only. The project is
   resolved from the topic, and in the leader topic only from explicit project names.
7. **Major: `CARD` is a persistent injection channel.** **Partly accepted.** Fields are bounded: a version regex, a
   numeric metric and 120-character text. They are labelled "agent report, unverified", expire after 14 days, never
   override the owner, and are never shown as prose to other workers. We did not restrict them to critic-checked
   runs: most deploys happen in plain topic tasks, and the label conveys that the value is unverified.
8. **Major: `observe()` placement missed early returns.** **Accepted.** `observe` runs right after `memory.finish`,
   before the enabled and privacy returns, and the critic evidence is attached separately when it exists.
9. **Minor: the spec and the code drifted on the supersede rule.** **Fixed.** Section 6 states the exact rule. A
   newer decision on the same subject supersedes regardless of kind (the owner's latest word wins), and the notice
   names the replaced id.
10. **Minor: false-positive surface in the regexes.** **Accepted.** The decision words must lead the message
    (offset ≤ 12) and the message is at most 16 words. The over-broad `if` hedge was removed.
11. **Minor: storage (whole-file JSON writes, views written every turn).** **Accepted in part.** Leader views moved
    to memory, so there is no write per leader turn. JSON stays, for zero conflicts with the memory module that
    track B may touch. Writes happen on decisions, finished tasks and owner views only.
12. **Cut for scope.** Views and 🆕, `/card set`, `*` rules, backfill, metrics and "last shipped" were suggested for
    cutting. **Kept, but made cheap.** 🆕 is the "what changed" feature the owner asked about. Backfill now
    requires a subject. "Last shipped" uses only operations that really ran under an owner approval. The suggested
    **ask-time guard** was adopted: `delegate`/`send` results carry `ownerDecisions`, and worker notices carry
    related decisions.
