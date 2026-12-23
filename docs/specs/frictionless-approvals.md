# Frictionless approvals and ticket triage (track D)

Status: v1 draft, before review. Owner: orchestrator track D.
Code: `src/orchestra/approval-filter.mjs` (rewritten detector), new `src/orchestra/approval-digest.mjs`,
`src/orchestra/scopes.mjs`, `src/orchestra/tickets.mjs`; changes in `orchestra-approvals.mjs`, `result-critic.mjs`,
`orchestra.mjs`, `orchestra-bot.mjs`. Language data under `orchestra.intent*`, `orchestra.scope*` in locale catalogs.

## 1. Problem (measured on the last days of real traffic)

| Symptom | Data |
| --- | --- |
| The brief filter (`needsApproval`, error "The task looks like a push, deploy, merge, release or publication…") blocks harmless briefs | 107 distinct leader `send`/`delegate` calls were rejected in the session transcripts; the current filter still flags 90 of them. A manual pass finds ≈5 that really ask for an external action (merge+deploy "as approved", "ship it if there are no blockers", "update the prod copy after the merge"). The rest are noun mentions ("deploy order", "after the rollout"), status questions ("which step are you on: smoke, merge, deploy"), local operations ("git merge locally", "revert your local edits"), gates ("push and deploy only after the owner's button"), quotes of the words themselves, read-only work on production data ("numbers from the prod DB, read only"), and names (`release-100`, `app-db-production`, `[db-release]`). |
| Buttons hang for days | `expire()` flips the status after 24 h but never edits the Telegram card, so the old buttons stay visible; there is no list of what is waiting and no batch decision. |
| Read-only data access needs a button every time | "read the game DB backup for ticket #N" goes through a full approval card. |
| "Evidence check: mismatch" on most reports | 46 mismatch / 84 verified / 49 no_artifacts. Causes: *Invalid evidence manifest* 18 (more than 8 files: 15; abbreviated commit hash: 8 lines), *claimed commit ≠ local HEAD* 18 (the agent committed in another worktree/branch of the same repo than the session folder), *missing Telegram receipts* 5 (path vs basename), *claimed files missing* 9 (paths relative to the repo root while the session folder is a sub-folder, or files that only exist in the commit of another worktree). None of the sampled mismatches was a fabricated result. |
| Player tickets go through the leader by hand | The owner forwards a ticket, the leader writes a brief, asks for a "read the backup" button, then asks again for the reply. |

## 2. Goals and non-goals

Goals
1. A detector that decides by structure — **action + form + target + environment + modality** — not by substrings.
   On the real corpus: ≤ 5 % false positives, 0 false negatives on the real dangerous briefs and on every existing
   unsafe test.
2. Batch approvals: one digest card with every waiting button, what each one changes, and one "accept all ready"
   button; reminders without spam; expired cards visibly lose their buttons.
3. Owner-granted, time-limited, per-project **read-only scopes** ("read the game DB copy for tickets", "read logs")
   that replace repeated buttons for reading.
4. Evidence check: `mismatch` only for claims that are actually false (fabricated commit, delivery without receipt,
   no claimed file exists anywhere). Formatting slips become notes.
5. Ticket pipeline: ticket → automatic triage run (inside a read scope) → draft reply and, for a bug, a local fix
   branch → one owner message "reply + button".

Non-goals
- No LLM classifier in the hot path. The detector is deterministic and locale-driven.
- Scopes never grant writes, pushes, merges, deploys, publications, payments or messages to people. A write scope is
  a future item (section 11).
- No change to the approval *proof* model: `verify()`/`bind()` stay as they are; the digest calls the same `decide()`.
- No built-in ticket source for a specific product. The adapter is generic (HTTP JSON command endpoint); the address,
  token variable and command names live in the installation's data folder, never in the repo.

## 3. Detector (approval-filter.mjs)

The public API is unchanged: `needsApproval(text)` (used by the leader precheck, backlog add and autonomy claim) and
`sensitiveOperation(text)` (keyword detector for Siri, deliberately left strict). New: `explainApproval(text)` returns
`{ action, phrase }` of the first hit, so the error tells the leader *which phrase* triggered it.

### 3.1 Pipeline

1. **Normalize**: NFKC, drop format characters, unify quotes.
2. **Mask mentions** (existing logic kept): code cited as syntax, file paths not run, named artifacts after a
   reference verb, descriptive phrases ("review the deploy logs"), post-negated lists ("push and deploy are out of
   scope"). New: neutral compounds also cover names with digits (`release-100`, `db-release`, `*-production`,
   `prod-entry`), and quoted words (`«…»`, `"…"`, `“…”`, up to 6 words) are mentions unless a run verb precedes them.
3. **Split** into sentences (`. ! ? ; … newline && ||`), then clauses at contrast/sequence words (but, then, after,
   otherwise …), list markers (`1)`, `2.`, `-`, `•`), parentheses and colons.
4. **Find action mentions** with a lexicon. Every entry has an *action* class and a grammatical *form*:

| Form | Examples (EN / RU in the catalog) | Directive when |
| --- | --- | --- |
| `cli` | `git push`, `gh pr merge`, `npm publish`, `docker push`, `systemctl restart`, `kubectl apply`, `terraform apply`, `fly deploy` | always (unless masked as cited syntax) |
| `verb` | imperative, infinitive, 1st person plural: deploy-imperatives, "roll out", "ship", RU perfective/imperfective imperatives and infinitives | always |
| `ambiguous` | English base forms (`deploy`, `push`, `merge`, `release`, `publish`, `rollback`); RU `деплой` and nominative nouns | at the clause start (after fillers such as *please, now, then, also, just, force*), after a modal/`to`/*let's*, after a support verb (*do, run, start, trigger, perform, cut, make*, RU equivalents), or as a coordinated imperative (`fix X and push`) — and not followed by a predicate that makes it a subject (`deploy failed`, `the release is …`), unless the predicate is a permission (`deploy is allowed / not forbidden`) |
| `noun` | oblique case nouns (RU genitive/instrumental/prepositional), `deployment` | only after a support verb (`run the deployment`, `start the rollout`) |
| past, participles, 3rd person descriptive | `deployed`, `was merged`, RU past/participles | never (they are reports) |

5. **Requirements** per entry: some verbs need a target in the same clause to mean an external action —
   RU "expand/unfold" verbs need a server/prod/cluster target, "pour/fill" verbs a server/branch target, `restart`
   needs a service/bot/container/server target, `rollback/revert` needs an environment (prod, release, deploy,
   server, DB, migration, `main`, `origin`), bare RU imperfective `push` imperative needs a git target (it is also the
   plural of "push notifications").
6. **Cancel** a directive hit when:
   - a negation covers it (existing scope rules: sentence/contrast bounded, enumerations, "don't forget" cancels);
   - a **gate** covers the sentence: "only after (the owner's) approval/button/confirmation", "I will request it
     separately", "we will agree on it separately", "a separate request", "wait for my …";
   - it is an ambiguous/noun mention inside a **question** sentence (`…?`) without a request frame
     (`can you …`, `could you …`);
   - a **local qualifier** applies to a local-capable action (merge, rollback, deploy, restart): "locally", "local
     branch", "into your/working/own branch", "in the worktree", RU equivalents. Push, publish and release are never
     local.
7. **Production writes**: a write verb (*update, change, edit, delete, drop, wipe, truncate, migrate, apply, reset,
   overwrite, restart, run/execute*; RU equivalents) whose clause names a production environment (*prod, production,
   live*, RU "combat"/prod words, `/opt/`, `/srv/`, `/etc/` paths) is a hit (`prod-write`) unless the clause is
   read-only ("read only", "SELECT only", "no writes") or negated. Reads (*read, check, inspect, select, compare*)
   are never hits. Bare mentions ("there is a bug on prod, look into it") are not hits.

### 3.2 Corpus and tests

`test/orchestra-approval-intent.test.mjs`: the existing SAFE/UNSAFE lists (unchanged expectations), plus a corpus
of **sanitized real briefs**: project names, handles, IDs and hosts replaced, Russian written as `\u` escapes
(privacy lint). Each real false positive keeps the phrase that triggered the old filter. The real dangerous briefs
are in the unsafe list. A corpus-level assertion keeps the false-positive rate on the real set at ≤ 1 and false
negatives at 0.

### 3.3 Safety argument

The detector is a router to the approval card, not the only boundary: a worker still verifies an approval with
`orchestra_approval` and is told that a retelling of consent is not consent. Still, false negatives matter more than
false positives, so every cancel rule is narrow and every ambiguous case falls back to "needs approval":
unknown verb forms of the action stems (`деплоить*`, `выкат*` with an imperative ending) stay directive; the CLI
list is explicit; a gate must contain *only/separately/wait*. The Siri path keeps the strict substring detector.

## 4. Approval lifecycle and digest

### 4.1 Expiry that the owner can see
- `expire()` returns the records it closed; the orchestrator tick edits their cards (`updateCard`) so expired
  buttons disappear with "Expired — ask the orchestrator to request again".
- TTL stays 24 h for tasks/posts (`ORBIT_APPROVAL_TTL_HOURS`, 1–72).

### 4.2 Digest card (`approval-digest.mjs`)
- Content: every open record grouped by project, oldest first, one line each:
  `#id · project · action (from the detector: deploy/push/merge/publish/prod-write) · environment/branch from the
  summary · age · expires in`, then the exact summary. Posts and review batches are listed too.
- Buttons: `✅ Accept all ready (N)`, `🔎 Open one by one` (existing paged list), `⏰ Later` (snooze until the next
  digest). "Ready" = pending task approvals whose recipient still resolves (`launch` would not fail with
  "recipient changed") plus review batches. **Posts are never in "accept all"** (a publication must be seen in its
  preview); they keep their own buttons.
- Frozen manifest: the digest record stores `[{id, hash}]` where `hash = sha256(kind, project, agent, target,
  workdir, summary, text)`. The batch decision approves only records that are still pending with the same hash and
  were in the manifest; anything added later needs the next digest or its own card. Owner-only, generation-bound,
  one open digest at a time; the decision uses `decide(id, true, owner, 'digest')` per record, sequentially, and the
  card is edited with the per-record outcome (started / queued / failed: reason).
- Schedule: morning digest at `ORBIT_DIGEST_HOUR` (default 9) in the owner's time zone (`ORBIT_TZ`, else server),
  only when something is open. Reminder: when the oldest open record is ≥ 4 h old, no digest/reminder was sent in
  the last 6 h, it is not quiet hours (23–8), and fewer than 3 reminders were sent today. A new digest strips the
  buttons of the previous one (one live digest).
- Command: `/orchestrator approvals digest` sends it now. The Mini App and track A's card read the same data
  (`digest.view()` → plain data).

### 4.3 Integration with track C
Track C's morning digest carries ready *branches* (review_batch). When both are enabled, track C calls
`approvalDigest.section()` and embeds the approvals block in its message; D's own morning send is skipped when the
C digest reports that it delivered (`digest.claimMorning(dayKey)`). Until C lands, D sends its own card.

## 5. Scopes (`scopes.mjs`)

- Record: `{ id, kind, project | '*', grantedAt, expiresAt, revokedAt?, uses, lastUsedAt, note }` in
  `state.orchestra.scopes` (≤ 50 records, revoked/expired pruned after 7 days).
- Kinds (read-only, catalog in code, texts translated): `logs` (read service/app logs), `db-copy` (read a backup or
  copy of the project's database), `backups` (read backup files), `prod-read` (read-only inspection of production:
  `SELECT`, status, metrics; never writes or restarts).
- Owner commands (private chat or the orchestrator topic):
  `/orchestrator scope grant <kind> <project|*> [hours, default 24, max 720]`,
  `/orchestrator scope list`, `/orchestrator scope revoke <id|all>`.
- Use: `delegate`/`send` accept `scope: "<kind>"`. The server checks an active grant for the destination project;
  missing → error with the grant command. The scope never satisfies `needsApproval` (a flagged brief still needs a
  card). The worker gets a server-written line: "The owner pre-approved the read-only scope <kind> for <project>
  until <time> (#id): <what it allows>. Reading only: writes, push, merge, deploy, restarts and messages to people
  still need approval." `orchestra_approval` returns `{ scope }` for that task so the worker can verify it.
- The leader sees active scopes in one context line; track A's card can show them (`scopes.list(project)`).
- Every use increments `uses`; `scope list` shows uses and the last use.

## 6. Evidence check recalibration (`result-critic.mjs`)

Statuses: `verified`, `noted` (verified with notes), `no_artifacts`, `unverified`, `mismatch`.

| Case | Before | After |
| --- | --- | --- |
| More than 8 files | mismatch (invalid manifest) | first 20 checked, note "N more not checked" |
| Abbreviated commit (7–39 hex) | mismatch | resolved with `rev-parse`; if it is HEAD → verified + note, else continue as below |
| Commit ≠ session HEAD, but the commit exists and is the tip of a local branch (any worktree) | mismatch | `noted`: "commit is the tip of branch X, not of the session folder" |
| Commit object does not exist in the repo | mismatch | **mismatch** |
| File missing in the folder but present at the repo root or in the claimed commit | mismatch | verified/noted |
| No claimed file exists anywhere | mismatch | **mismatch** |
| Sent file with a receipt under its basename | mismatch | verified |
| Sent file with no receipt | mismatch | **mismatch** |
| Broken JSON / unknown keys | mismatch | broken JSON → **mismatch**; unknown keys ignored with a note |
| Backlog run: workspace changed without a verified branch | mismatch | unchanged (**mismatch**) |

Backlog readiness (`readyBranch`) is unchanged and still requires the branch in the assigned worktree.
The evidence instruction asks for "up to 20 key files" and "the full 40-character HEAD (`git rev-parse HEAD`)".

## 7. Ticket pipeline (`tickets.mjs`)

### 7.1 Source adapter
`data/tickets.json` (or `ORBIT_TICKETS_FILE`), not in the repo:
```json
{ "sources": [ { "id": "game", "project": "<project key>", "url": "http://127.0.0.1:<port>/api/agent",
  "tokenEnv": "<ENV VAR with the bearer token>", "list": "support_tickets", "reply": "support_reply",
  "pollMinutes": 10, "scope": "db-copy", "agent": "claude", "maxPerDay": 20 } ] }
```
- `poll()` POSTs `{ command: list, args: {} }`, accepts an array of `{ id, status?, category?, thread: [{ from,
  text, at }] }`, keeps only `from`, `text` (≤ 1500 chars per message, last 8 messages) and `at`. Player IDs and file
  IDs are dropped before anything reaches an agent. Loopback/private URLs only unless `allowRemote: true`.
- A ticket is new work when its last player message is newer than the last triaged one (`seen[source:id] = at`).
  This is also the `tickets.poll()` interface of track C's intake (proposals for unresolved bugs).

### 7.2 Triage run
- Started automatically (no owner button): `dispatch({project, agent}, brief, meta)` with `meta.ticket = { source,
  id, at }`, `meta.scope` if the source's scope is granted, `automatic: true`, local rules like backlog runs.
- Brief (server-written; the ticket is JSON data): find the cause in code and (if a scope is granted) in the read-only
  data; classify `question | bug | abuse | other`; draft a reply in the player's language, short, no promises of
  compensation; for a bug fix it in the assigned worktree branch with a test and a local commit. Final lines:
  `ORBIT_TICKET {"kind":"bug","reply":"…","summary":"…","branch":"…","commit":"…"}` and `ORBIT_EVIDENCE`.
- Limits: 2 concurrent triage runs per source, `maxPerDay`, one run per ticket update.

### 7.3 Owner message
One message per triaged ticket: ticket id, category, the player's last message (≤ 300 chars), the finding, the draft
reply, the fix branch with the evidence status. Buttons: `✅ Send reply`, `✅ Send and close`, `✏️ Edit`
(the owner replies to the message with the new text; the card is updated), `🗑 Dismiss`.
"Send" is an approval record of kind `ticket_reply` decided through `decide()` (owner-only, consumed once, 24 h TTL);
the adapter POSTs `{ command: reply, args: { id, text, close } }` and the card shows the delivery result returned by
the source. The fix branch follows the normal flow (review or a merge/deploy approval card).

## 8. Integration points (tracks A, B, C)

| Interface | Provided by D | Used by |
| --- | --- | --- |
| `approvals.list()` / `digest.view()` | waiting records + "what changes" | A (card "Waiting for you"), Mini App |
| `scopes.list(project)` | active scopes | A (card), B (`ticket`/`infra` intents keep the scope line) |
| `tickets.poll()` | normalized new tickets | C intake (`proposed` items) |
| `approvalDigest.section()` / `claimMorning()` | approvals block for one morning message | C digest |
| `explainApproval(text)` | which phrase needs approval | B/C guard messages |

## 9. Test plan

- Detector: existing SAFE/UNSAFE in both languages; sanitized real corpus (false positives and true positives);
  targeted cases per rule (forms, gates, questions, local qualifiers, production writes, CLI).
- Approvals: expiry returns closed records and the tick edits cards; digest manifest freeze (a record added or
  changed after rendering is not approved), owner-only, posts excluded, one live digest, reminder cadence and quiet
  hours with a fake clock.
- Scopes: grant/list/revoke, expiry, project mismatch, `*`, scope never bypasses `needsApproval`, worker context
  line, `approval` tool returns the scope.
- Evidence: each row of the table in section 6 with a temporary git repo (two worktrees, short hash, sub-folder).
- Tickets: normalizer strips IDs; dedupe; brief marks ticket text as data; parse `ORBIT_TICKET`; owner card;
  send button calls the adapter once; edit via reply; loopback-only URL check.
- All tests run with `ORBIT_LANG=en` set by the test itself where text is asserted; Russian only as `\u` escapes.

## 10. Risks

| Risk | Mitigation |
| --- | --- |
| A real dangerous brief passes the detector | narrow cancel rules, ambiguous → approval, corpus test with real unsafe briefs, workers still verify approvals, Siri path unchanged |
| "Accept all" approves something the owner did not read | frozen manifest with content hashes, posts excluded, each line shows the exact summary, records added later are not included |
| Scopes become a silent write permission | kinds are read-only by definition, no write kinds in v1, the worker line says so, scopes never satisfy the filter |
| Prompt injection from player tickets | ticket text is JSON data, triage cannot send anything, the reply goes out only by the owner's button |
| Evidence check becomes too lenient | hard cases (fabricated commit, missing receipt, nothing exists) stay mismatch; backlog readiness unchanged |
| Reminder spam | 6 h spacing, 3 per day, quiet hours, one live digest |

## 11. Later

Write scopes with a short TTL and an explicit list of commands; Mini App digest screen; per-project digest hour;
learning the detector's corpus from owner rejections.
