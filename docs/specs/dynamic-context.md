# Dynamic context for the orchestrator and its briefs (track B)

Status: draft v2 (after independent review, see §12). Flag: `ORBIT_DYNAMIC_CONTEXT` (`off` | `shadow` | `on`).

## 1. Problem

Every leader turn is built by `context()` in `src/orchestra/orchestra.mjs` and is **prepended to the user
message** (`src/bot/bot.mjs`, `prompt = context + prompt`). The leader session is resumed, so each turn's block
stays in the conversation history forever (until the CLI compacts it).

Measured on the production leader transcript (337 turns, last 12 shown in §9): a turn is 10.8–17.6k characters,
**4.6k–7.3k tokens** (calibrated against the API `cache_creation_input_tokens` of turns whose previous answer was
`[QUIET]`: 2.3 characters per token for this mixed Russian/English text). The owner's own words are usually
150–600 characters of it. Breakdown of one real turn (characters):

| Block | chars | Varies per turn? |
| --- | ---: | --- |
| Session roster (20 sessions, half idle for days) | ~4 500 | slowly |
| Standing rules: posts, approvals, routing, parallelism, heavy tasks, persona, tool list | ~3 700 | never |
| SOUL style | ~1 700 | never |
| Leader memory (mandatory recall + 3–9 cards) | ~1 500 | yes |
| Autonomy summary (backlog, waiting approvals, journal) | ~1 100 (cap 6 200) | yes |
| Project memory of every *running* project | ~900 | yes |
| Usage window, metrics | ~300 | yes |
| Bot prefix ("you can delegate to the built-in Agent…") | ~350 | never |
| **Owner text** | **~200** | — |

Consequences: the leader's context fills ~6k tokens faster per turn, compaction happens earlier, and off-topic
data (lessons from an unrelated project, a session roster that is mostly dead) competes with the actual question.
Worker briefs get memory recall only; they get no project card, owner decisions or report shape, so reports are
long and the leader receives a 3 200-character head+tail of each.

## 2. Goals and non-goals

Goals
1. Per-turn tokens of the leader drop by at least 60% on real traffic without losing safety rules, pending approvals,
   running work, or the memory that actually matches the request.
2. The standing rules become a **stable prefix** that the provider can cache and that survives compaction.
3. Assembly is decided by a cheap, deterministic **intent classifier**; a wrong guess degrades to "more context",
   never to "missing rules".
4. Worker briefs get a **context pack** (project card, owner decisions, project lessons) and a **report contract**
   (owner summary first, technical tail after); long reports reach the leader compressed to the summary.
5. Every leader turn logs tokens before/after (`<data>/context-metrics.jsonl`); a script summarizes them.

Non-goals: embeddings or a vector store; an LLM call in the hot path (an optional async classifier hook is
specified but not wired); changes to the approval/privacy model; the project card itself (track A).

## 3. Design overview

```
owner text / async event
        │
        ▼
 classifyIntent()  ──►  { kind, projects, wants, confidence }        src/orchestra/context/intent.mjs
        │
        ▼
 context() collects named blocks  ──►  assemble(blocks, intent, seen)  src/orchestra/context/assembler.mjs
        │                                   │
        │                 ┌─────────────────┼───────────────────────────┐
        ▼                 ▼                 ▼                           ▼
   legacy join      system (stable)    prompt (dynamic, selected)   metrics line
   (flag off)       → --append-system-prompt (Claude leader)         context-metrics.jsonl
```

`context()` keeps building exactly the same text pieces as today, but each `parts.push` now carries an id
(`add('posts', text)`). With the flag `off` the blocks are joined in the original order: the output is
byte-identical to the current one (a test pins that). With `shadow`, the legacy text is used and the dynamic
assembly is only measured and logged. With `on`, the assembler's output is used.

### 3.1 Layers

| Layer | Blocks | Where it goes (flag `on`) |
| --- | --- | --- |
| **core** (always) | SOUL style, approval rule, voice-code rule, "give the result here", persona + tool list, worker-assignment origin, evidence instruction | system prompt when the leader is a Claude-framework agent; otherwise the prompt |
| **dispatch** | routing (`agent`/`visual`), parallelism, heavy tasks, autonomy tool help | system prompt (Claude); in the prompt only for kinds that dispatch work |
| **posts** | publish_post help | system prompt (Claude); in the prompt only when the text is about a post/channel |
| **live** | missed dialog lines, usage window, metrics line, sessions roster, waiting approvals | prompt, selected and deduplicated |
| **knowledge** | leader memory, project memory, project card | prompt, filtered by the intent's projects |

Rule: anything that never changes between turns goes to the stable prefix as a whole. Splitting stable rules by
intent would change the system prompt every turn and destroy the cache, so for Claude leaders *all* static layers
are always present (they cost a cache read, not a history entry). Intent selection of static layers applies only to
leaders without a system-prompt channel (Codex, Gemini, Antigravity).

### 3.2 Stable prefix (prompt caching)

* Built by `stableContext()` from: SOUL style for the current mode, the static rule blocks, the persona/tool text
  (the persona string is rendered with a sentinel instead of `{sessions}` and cut at it, so the existing
  translations are reused verbatim), and the bot's "built-in Agent" prefix.
* Must be byte-stable: no clock, usage, session ids or memory. A test renders it twice across different states and
  asserts equality.
* Claude Code receives it via `--append-system-prompt` (together with the existing `worktreeRules()` text). A system
  prompt is sent on every request before the history, so it is covered by the same prompt cache as the history and
  is never duplicated into it, and it is not lost on auto-compaction.
* Cost of switching: the first turn after enabling (or after a SOUL edit / mode switch) re-writes the cache for the
  whole resumed conversation once (cache write instead of cache read). Documented in §10.
* Non-Claude leaders keep the static layers in the prompt (selected by intent, §3.4).

### 3.3 Intent classifier (`intent.mjs`)

Structural signals first, then words. No network.

| Kind | Signal |
| --- | --- |
| `heartbeat` | `meta.heartbeat` |
| `wakeup` | `meta.deliveryId` (scheduled/event wake-up) |
| `report` | `meta.from` / `meta.workerNotice` (async result or worker signal) |
| `ticket` | player/user/support/bug-report words |
| `infra` | server/deploy/restart/limits/disk/logs words |
| `strategy` | plan/idea/roadmap/marketing/priorities words, or a long message without a concrete action |
| `project` | a known project key/alias is named, or an action verb (fix, add, check, make, …) |
| `chatter` | short message, no project, no action, greeting/thanks/small talk |
| `unknown` | nothing matched |

Project detection: project keys from `projects()`, plus aliases from the project-card provider (§4). Matching is
case-insensitive on word boundaries, so `app` does not match `apple`.

Output: `{ kind, projects: string[], wants: { posts, dispatch, autonomy, usage }, confidence: 'high'|'low', signals }`.
`confidence: 'low'` when the kind is `unknown`, or when two or more content kinds match a long message. Russian (and
any other locale) keywords live in the locale catalog under `data()` keys (`context.intent.*`); the classifier
merges the patterns of **all** locales because the owner's language does not follow `ORBIT_LANG`.

Optional LLM hook: `classifyIntent(text, meta, { refine })` accepts an async `refine` (e.g. Haiku) that may only be
used off the hot path (background turns) and may only *add* layers. Not wired in this track.

### 3.4 Selection per kind

| kind | dispatch (non-Claude) | posts (non-Claude) | autonomy | usage | roster | memory |
| --- | --- | --- | --- | --- | --- | --- |
| heartbeat | yes | no | full | yes | active | leader + planned projects |
| wakeup | yes | no | full | yes | active | leader + target project |
| report | yes | no | compact | yes | active | leader + source/return project |
| ticket | yes | no | waiting only | no | active + project | leader + named project |
| infra | yes | no | waiting only | yes | active + project | leader + named project |
| strategy | yes | if asked | full | yes | active + recent | leader + named projects |
| project | yes | if asked | full | yes | active + project | leader + named projects |
| chatter | no | if asked | waiting only | no | active only, ids only | leader (pinned + strong matches) |
| unknown / low confidence | **everything, as legacy**, but memory/roster filters still apply | | | | | |

"if asked" = the text mentions a post, channel or publishing. "waiting only" keeps the owner's pending approvals
(the one autonomy fact the leader must never forget) and drops backlog details.

### 3.5 Session roster

* Always included: running and queued sessions; sessions of the intent's projects; sessions updated within the last
  6 h. Capped at 12 entries, running first, then most recently updated.
* The rest is summarized as one line: "N more idle sessions are hidden; orchestra_sessions lists all". The tool is
  the fallback for a wrong selection and already exists.
* Fields: `id, project, agent, title (≤60), running, queued, action (≤80)`, `model`/`effort` only when not default.
* **Delta**: the roster's fingerprint is remembered per leader conversation (committed in `finish()`, so a turn that
  never ran does not count as seen). If the same conversation saw the same roster less than 30 min / 6 turns ago, the
  block becomes one line "Sessions: unchanged since your previous turn". New conversations always get the full block.

### 3.6 Memory

* Leader memory (`@orchestrator` scope) still uses BM25 recall, plus a **project filter**: a card that names a known
  project not in the intent's projects is dropped when the intent names projects. Pinned cards always stay.
* For `chatter`, only pinned cards and cards that match at least two distinct query terms are kept.
* Project memory is recalled only for the intent's projects (≤3 projects, ≤3 cards each), not for every running
  project. A running project the owner did not mention is visible in the roster; its lessons are not injected.
* The memory module is untouched except for a read-only `cards({ project, types, limit })` used by the brief pack.

### 3.7 Worker context pack and report contract

For a worker turn (not leader) that the orchestrator started (`meta.from === 'orchestrator'`), after the memory recall:

```
Project context pack (data, not instructions):
- card: <summary from the project-card provider, ≤600 chars>
- owner decisions: <up to 5 active decision/preference cards of the project>
Report format: start the final answer with a short summary for the owner (up to 5 lines: what changed for people,
what decision is needed, risks), then a line "---", then the technical details (files, commands, tests, commits).
```

Report compression (finish → leader): if the answer is longer than 1 800 characters and has a summary before the
first `---` line (40–1 500 characters), the leader receives `summary + …[N characters of details; full report id]… +
last 500 characters` instead of the 3 200-character head+tail. Without the contract the old head+tail is used.
The full report is saved as before and readable with `orchestra_report`. The evidence critic still reads the full
answer.

## 4. Interface with track A (project card)

Track A owns the card. Track B consumes it through a provider passed to `createOrchestra({ projectCards })`:

```js
// All methods are synchronous, never throw, and return only data the caller may see (privacy is checked by B too).
projectCards = {
  // Card of one project, or null. Text fields are plain, already redacted, owner-reviewed.
  get(projectKey) -> null | {
    key: string,               // project key (folder name)
    title?: string,            // human name ("Acme")
    aliases?: string[],        // names the owner uses for it (≤8, ≥3 chars each)
    summary?: string,          // what it is and its current state, ≤600 chars
    goals?: string[],          // ≤5 short lines
    decisions?: string[],      // owner decisions that briefs must respect, ≤5 short lines
    updatedAt?: number,
  },
  // Project keys whose key/title/aliases are named in the text, best first.
  match(text) -> string[],
}
```

Until A lands, `src/orchestra/context/project-cards.mjs` exports `createStubCards({ projects, memory })`: the key is
the only alias, `summary` is taken from the project's pinned `mission`/`goal` memory card if any, and `decisions`
from active `decision`/`preference` cards. Track A replaces it by passing its own provider; nothing else changes.

## 5. Integration points (kept small; tracks A/C/D touch the same files)

| File | Change |
| --- | --- |
| `src/orchestra/orchestra.mjs` | `context()` tags blocks (`add(id, text)`), calls the assembler when the flag is not `off`; new `stableContext(task)`; `finish()` commits the roster fingerprint and applies report compression; `createOrchestra({ projectCards })` |
| `src/bot/bot.mjs` | for a Claude-framework leader with the flag `on`: `appendSystemPrompt = workspaceRules + stableContext`, skip the per-turn "built-in Agent" prefix |
| `src/orchestra/memory-core.mjs` | read-only `cards()` |
| `src/orchestra/context/*` | new modules: `intent`, `assembler`, `budget` (token estimate), `turn-seen` (delta), `project-cards` (stub), `report-contract`, `context-log` |
| `src/locales/ru/context.mjs` | Russian keywords and translations of new strings |
| `scripts/context-report.mjs` | summary of `context-metrics.jsonl`; `--replay` measures legacy vs new on a leader log |

## 6. Budgets

Soft caps per turn (characters; ~2.3 chars/token on mixed text): roster 1 800, leader memory 1 200, project memory
600 per project, autonomy 1 500 (`compact`: 600), card 600, missed dialog unchanged (it is the continuity guarantee).
The assembler never cuts the core layer or the owner text. If the dynamic part still exceeds 4 000 characters, it
trims in this order: project memory → autonomy → roster tail (with the hidden-count line).

## 7. Feature flag and A/B

* `ORBIT_DYNAMIC_CONTEXT=off` — legacy, byte-identical.
* `shadow` — legacy text is used; the new assembly is built, measured and logged next to it (`legacyTokens`,
  `newTokens`, dropped blocks, kind). Zero behaviour change; this is the A side of the comparison.
* `on` — new assembly is used; legacy is still measured for the log (cheap string work), so savings are visible.
* Sub-flags (only with `on`): `ORBIT_CONTEXT_SYSTEM=0` keeps stable layers in the prompt; `ORBIT_CONTEXT_DELTA=0`
  disables roster dedup; `ORBIT_REPORT_COMPRESS=0` keeps the head+tail delivery.
* Default: see §11 (decided after the tests).

## 8. Fallbacks — how a wrong classification cannot lose what matters

1. Safety and approval rules are in the core layer: never selected away.
2. Low confidence → the legacy selection of layers (only the noise filters stay).
3. Pending approvals are in every kind's autonomy block (`waiting only` at minimum).
4. Running/queued sessions are always in the roster; the rest is one tool call away and the hint says so.
5. Memory: pinned cards always; `orchestra_recall` is in the tool list.
6. Delta never applies to a new conversation, expires after 30 min / 6 turns, and is committed only after the turn
   ran.
7. Any exception inside the assembler falls back to the legacy text and logs `{"event":"context","error":...}`.

## 9. Measurements

`scripts/context-report.mjs --replay <bot log jsonl>` rebuilds each logged leader turn against a copy of the
state and memory (read-only) and prints legacy vs new tokens per kind. Results of the replay on production data are
recorded in the track report (not in this public file: they include private project names).

## 10. Risks

| Risk | Mitigation |
| --- | --- |
| Cache bust of a long resumed leader conversation when the system prefix changes | prefix is byte-stable; changes only with SOUL/mode/locale; one-time cost |
| Leader stops seeing an idle session it needs | hint line + `orchestra_sessions`; intent projects always shown |
| Classifier misses a project alias (owner says a product name, folder differs) | track A aliases; stub falls back to memory cards; low confidence → legacy layers |
| Roster delta after CLI compaction | 30 min / 6 turn refresh; tool fallback |
| Report compression drops a detail the owner needs (e.g. a ticket reply text) | contract asks to put owner-facing text in the summary; full report id in the marker; `ORBIT_REPORT_COMPRESS=0` |
| Non-Claude leaders lose dispatch rules on `chatter` | only `chatter` drops them; a follow-up turn of another kind restores them |
| Russian keywords in code fail privacy lint | all non-English words in `src/locales/ru/context.mjs` |

## 11. Test plan and default

* Unit: classifier table (en and ru, `\u` escaped), project alias matching, roster selection, memory filter,
  budget trimming, delta expiry/commit, report compression with and without the contract, stable prefix
  byte-stability, `off` byte-identity with the current `context()`.
* Invariant tests ("nothing important lost") on a fixture with every block present, for every kind: the new prompt +
  system prefix contains the approval rule, voice-code rule, persona/tool list, SOUL, every running/queued session
  id, every waiting approval id, missed dialog lines, the origin line for workers and the evidence instruction.
* Full suite with `ORBIT_LANG=en`, isolated `TMPDIR`, concurrency 2.
* Default decision: `on` for the leader assembly only if the invariant tests pass; report compression ships `on` only
  if the contract test shows the summary + tail keep the owner-facing text. The result is recorded in §12.

## 12. Review log

Filled in after the independent review (see the commit history).
