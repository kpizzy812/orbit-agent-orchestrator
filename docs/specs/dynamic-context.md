# Dynamic context for the orchestrator and its briefs (track B)

Status: v2, implemented behind flags (§7); the independent review is recorded in §12.
Code: `src/orchestra/context/*`, integration in `src/orchestra/orchestra.mjs`, `src/bot/bot.mjs`, `src/agents/agents.mjs`.

## 1. Problem

Every leader turn is built by `context()` in `src/orchestra/orchestra.mjs` and is **prepended to the user
message** (`src/bot/bot.mjs`, `prompt = context + prompt`). The leader session is resumed, so each turn's block
stays in the conversation history until the CLI compacts it.

Measured on the production leader transcript: a turn is 10.8–17.6k characters, which is **4.6k–7.3k tokens**. The
ratio is 2.3 characters per token for this mixed Russian/English text, calibrated against the API
`cache_creation_input_tokens` of turns whose previous answer was `[QUIET]`. The owner's own words are usually
150–600 characters of a turn. Breakdown of one real turn (characters):

| Block | chars | Varies per turn? |
| --- | ---: | --- |
| Session roster (20 sessions, half idle for days) | ~4 500 | slowly |
| Standing rules: posts, approvals, routing, parallelism, heavy tasks, persona, tool list | ~3 700 | never |
| SOUL style | ~1 700 | never (mode line: on a switch) |
| Leader memory: mandatory-recall rules (~600) + 3–9 cards | ~1 500 | cards yes |
| Autonomy summary (backlog, waiting approvals, journal) | ~1 100 (cap 6 200) | yes |
| Project memory of every *running* project | ~900 | yes |
| Usage window, metrics | ~300 | yes |
| Bot prefix ("you can delegate to the built-in Agent…") | ~350 | never |
| **Owner text** | **~200** | — |

Consequences:
* The leader's context fills about 6k tokens faster per turn, and compaction comes earlier.
* Off-topic data competes with the actual question: lessons from an unrelated running project, and a session roster
  that is mostly dead.
* Worker briefs get memory recall only. They get no project card, no owner decisions and no report shape.

## 2. Goals and non-goals

Goals
1. Per-turn tokens of the leader drop by at least 60% on real traffic. Safety rules, pending approvals, running work
   and the memory that matches the request are never lost.
2. The standing rules become a **stable system prefix**. The provider caches it with the history, and it survives
   compaction.
3. A cheap, deterministic intent classifier exists and is measured. Content it would drop is dropped only behind a
   flag. A wrong guess degrades to "more context", never to "missing rules".
4. Worker briefs get a **context pack** (project card, owner decisions) and a **report contract** (owner summary
   first, technical tail after). Long contract-shaped reports can reach the leader compressed.
5. Background leader turns (heartbeat, worker signals) stop growing the leader history.
6. Every leader turn logs its tokens before and after to `<data>/context-metrics.jsonl`. A script summarizes the log
   and replays real logs.

Non-goals:
* Embeddings or a vector store.
* An LLM call in the hot path.
* Changes to the approval or privacy model.
* The project card itself (track A).

## 3. Design

```
task.prompt (owner words) + task.orchestra (structure)
        │
        ▼
 classifyIntent()  ──►  { kind, projects, wants, confidence }        context/intent.mjs
        │
        ▼
 contextParts(): every piece is a named block {id, legacy, next, intent}, data collected ONCE
        │
        ├─ off    → legacy join (byte-identical with the previous context(), checked on 7 turn types, en+ru)
        ├─ shadow → legacy text is used; dynamic + intent variants are measured and logged
        └─ on     → assemble(next | intent) → prompt;  stableContext() → --append-system-prompt (Claude leader)
                                                     context-metrics.jsonl (sizes, kind, dropped ids; never text)
```

### 3.1 Layers

| Layer | Blocks | Where it goes (`on`) |
| --- | --- | --- |
| stable | mandatory-recall rules, SOUL (without the mode line), turn-override line, posts, voice-code, approval, routing, parallelism, heavy tasks, "give the result here", persona and tool list, autonomy tool help, bot "built-in Agent" prefix | system prompt for a Claude-framework leader; otherwise the prompt |
| live | missed dialog lines, SOUL mode line, usage, metrics, filtered roster, autonomy data, **waiting approvals (own block, never trimmed)** | prompt |
| knowledge | leader memory (project-filtered), project memory of the turn's projects, project card | prompt |
| turn | worker-signal, meeting, voice, unsaid fragment, origin, evidence, fallback CLI | prompt (meta-dependent, never in the system prompt) |

### 3.2 Stable prefix (prompt caching)

* `stableContext()` builds the prefix from shared constants (`RULES`, `PERSONA`, `AUTONOMY_HELP`). `context()` uses the
  same constants, so both carry the same text and the same shipped translations. The persona and autonomy strings
  are rendered with a sentinel in place of `{sessions}`/`{data}` and cut there (`stableHead`).
* The prefix does not depend on the turn. Every Claude-framework leader turn gets it: text, voice, Siri, call lanes.
  This keeps the cached prefix identical across turn kinds. Voice and Siri turns keep their own compact prompt and
  get the prefix on top. An explicit line says that in-turn directives (voice, Siri, meeting, worker signal,
  heartbeat) take precedence for that turn.
* The SOUL mode line is left out of the prefix and sent per turn, so a mode switch does not rewrite the cache.
* A fingerprint of the prefix is stored (`s.contextPrefix`). A change is logged as `context-prefix-changed`.
  Expected causes are a SOUL.md edit or a locale change. Each change rewrites the cache of the whole resumed leader
  conversation once (a cache write instead of a cache read).
* Codex via the Claude proxy is also a Claude-framework agent. It gets the same prefix, but its caching is not
  Anthropic's, so no cache-read saving is claimed for it.
* Leaders without a system-prompt channel (Codex/Gemini/Antigravity native) keep the stable layers in the prompt.

### 3.3 Intent classifier (`intent.mjs`)

Input: `task.prompt`, the owner's words. The bot-wrapped prompt is not used: restart and worktree notes would read
as infra. Structural signals win over words.

| Kind | Signal | confidence |
| --- | --- | --- |
| heartbeat / wakeup / report | `meta.heartbeat` / `meta.deliveryId` / `meta.from` or `meta.workerNotice` | high |
| chatter | explicit greeting/thanks only (+ ≤3 short words), ≤80 chars, no other signal | high |
| ticket | player/support words, "a user writes/complains" | keyword |
| infra | server/deploy/restart/limits/logs | keyword |
| strategy | plan/idea/roadmap/marketing/priorities | keyword |
| project | a project key/alias, or an action or status verb ("fix", "where is", "what about") | keyword |
| unknown | nothing matched | low |

"ok", "go" and "yes, start it" are continuations, never chatter. A long message (over 400 characters) that hits two
content kinds is `low`. Project detection uses Unicode word boundaries (`app` does not match `apple`), keys from
`projects()` and aliases from the card provider (§4). Non-English words live in `src/locales/ru/context.mjs` as
RegExp values under `context.intent.*`. They use `(?<![\p{L}\p{N}_])`: JS `\b` is ASCII-only and never matches
Cyrillic. Patterns of all locales are merged, because the owner's language does not follow `ORBIT_LANG`.

Replay of 166 real owner messages: 61 project, 52 unknown/low, 24 infra, 21 ticket, 7 strategy, 2 infra/low.
The `unknown` share is high because owner messages are conversational. That is the reason intent selection stays in
`shadow` (§11): low confidence already falls back to everything.

### 3.4 What intent selection would change (`ORBIT_CONTEXT_INTENT=on`)

| kind | dispatch + posts rules (non-system leaders only) | autonomy data | usage line |
| --- | --- | --- | --- |
| heartbeat, wakeup, strategy, project, unknown/low | kept (posts only if asked) | full | kept |
| report | kept | compact (titles/status, due) | kept |
| ticket | kept | none (waiting approvals stay) | dropped |
| infra | kept | none (waiting approvals stay) | kept |
| chatter | dropped | none (waiting approvals stay) | dropped |

`chatter` also narrows leader memory to pinned cards and cards that share at least two terms with the message.
`low` confidence applies none of this. For a Claude leader all rules are in the system prefix anyway, so intent only
touches live data.

### 3.5 Session roster (always on with `on`)

* Always listed: running and queued sessions (never capped), sessions of the turn's projects, sessions updated in the
  last 6 h, and sessions of unknown age (fail-open). Idle entries are capped at 12, named projects first, then the
  most recently updated.
* The rest becomes one line: "N more idle sessions are not listed; orchestra_sessions shows all of them".
* Fields: `id, project, agent, title (≤60), running, queued, action (≤80)`. `model`/`effort` only when they are not
  default.
* Roster deduplication across turns was **cut** after the review (§12). It saves little while work is running and is
  unsound after compaction.

### 3.6 Memory

* Leader memory keeps BM25 recall plus a project filter that runs **inside** `retrieve()`, before impressions and hits
  are counted (`memory.context({ keep })`). When the turn names projects, a card that names only other known projects
  is dropped. Pinned cards always stay, and strategy turns keep every card.
* Project memory is recalled only for the turn's projects: planned, own, source, return or named, at most 3. It is no
  longer recalled for every running project. This is what removes the off-topic "lesson from an unrelated project".
* In shadow mode the legacy recall is used and measured for both variants, so cards are never recalled twice.
* `memory.cards({ project, types, limit })` is a read-only list for the card stub.

### 3.7 Worker context pack and report contract

A worker turn started by the orchestrator (`meta.from === 'orchestrator'`) gets the following after its memory
recall:
* "Project context pack <key>": the card summary (≤600), goals, and up to 5 owner decisions. Only when non-empty.
* When it reports back to the leader (`replyTo === 'orchestrator'`), the report contract: a short summary for the
  owner (≤5 lines, including any text the owner must forward), a line `---`, then the technical details.

Compression (`compressReport`) applies only to the copy queued for the leader. Events, the scheduler and meetings
keep the head+tail. It applies only when all of these hold:
* the report is longer than `REPORT_LIMIT` (3 200);
* `pickAnswer` did not glue in streamed text;
* the summary before the first standalone `---` is 40–1 500 characters, does not start with front matter, and has at
  least one line that is not a heading;
* the details are at least 500 characters.

The leader then gets `summary` + `---` + `…[N characters of technical details omitted; full report <id>]…` + the
last 500 characters. The report id is always passed. The evidence critic still reads the full answer.

### 3.8 Background turns in a fork (killer feature from the review)

Heartbeat and worker-signal turns of a Claude-framework leader run as `--resume <leader> --fork-session`
(`orchestra.forkTurn()` → `buildArgs({ forkSession })`):
* They read the whole leader history (cache hit), but write a new session, so the leader history does not grow.
* The fork id is never adopted: `initLeader()` only adds it to `leaderIds`, and `finish()` keeps `s.convId`.
* Most of these turns answer `[QUIET]` and leave nothing behind. A non-quiet answer is recorded in the dialog lines,
  and the next leader turn receives it through the existing missed-dialog mechanism.

## 4. Interface with track A (project card)

Track A owns the card. Track B consumes it through `createOrchestra({ projectCards })`:

```js
// Synchronous, never throws (B wraps it in safeCards anyway), returns only data the leader may see.
projectCards = {
  get(projectKey) -> null | {
    key: string,               // project key (folder name)
    title?: string,            // human name ("Acme")
    aliases?: string[],        // names the owner uses (≤8, ≥3 chars each); used by match()
    summary?: string,          // what it is and its current state, ≤600 chars, owner-reviewed
    goals?: string[],          // ≤5 short lines
    decisions?: string[],      // owner decisions briefs must respect, ≤5 short lines
    updatedAt?: number,
  },
  match(text) -> string[],     // project keys whose key/title/alias is named in the text, best first
}
```

Until A lands, `createStubCards({ projects, memory })` provides the key as the only alias, a summary from active
`mission`/`goal` cards and decisions from `decision`/`preference` cards. To connect A, pass its provider in
`connectOrchestra` → `createOrchestra({ projectCards })` (one line in `src/orchestra/orchestra-bot.mjs`). Aliases
matter: the owner often names the product, not the folder.

**Connected (integration).** `createProjectCards().provider({ viewerAgent })` in `src/orchestra/project-card.mjs`
implements this contract and `createOrchestra` uses it (the stub is no longer wired; an explicit `projectCards` still
wins). Names: the key, the owner's `/card set <project> title|aliases`, the README title before its tagline and the
package name (a name two projects share is dropped). The owner decision log reaches prompts once, through the
project-card block (`projectCard`, present in the legacy and the dynamic assembly): the orchestrator asks the provider
with `rulings:false`, and the memory-derived card (former stub: mission/goal summary, decision/preference cards) fills
the summary and decisions of `card:<key>` and `pack`.

## 5. Integration points (small on purpose: tracks A/C/D touch the same files)

| File | Change |
| --- | --- |
| `src/orchestra/orchestra.mjs` | shared rule constants; `context()` → `contextParts()` with named blocks; `stableContext()`, `forkTurn()`; `finish()`: report compression for the leader copy, no adoption of a fork id; `createOrchestra({ projectCards })` |
| `src/orchestra/orchestra-bot.mjs` | `initLeader()` ignores fork ids |
| `src/bot/bot.mjs` | Claude-framework leader: `appendSystemPrompt = worktreeRules + stableContext + built-in Agent help`; `forkSession` |
| `src/agents/agents.mjs` | `--fork-session` when `forkSession && convId` (also through the Codex proxy wrapper) |
| `src/orchestra/memory-core.mjs` | `context({ keep })` filter before impressions; exported `PROMPT`; read-only `cards()` |
| `src/orchestra/soul.mjs` | `context({ withMode })`, `modeLine()` |
| `src/orchestra/context/*` | `intent`, `assembler`, `budget` (token estimate), `project-cards` (stub), `report-contract`, `context-log` |
| `src/locales/ru/context.mjs` | Russian keywords and translations of new strings |
| `scripts/context-report.mjs` | summary of `context-metrics.jsonl`; `--replay <bot log>` legacy vs new on copies of state/memory |

## 6. Budgets

Soft caps of the live part (characters; ~2.3 chars/token): roster 1 800, project memory 600 per project, autonomy
1 500, card 600, dynamic total 4 000. Trim order: project memory → autonomy → roster tail. The following are never
trimmed: core rules, waiting approvals, missed dialog lines and the owner text.

## 7. Flags (A/B)

| Variable | Default | Meaning |
| --- | --- | --- |
| `ORBIT_DYNAMIC_CONTEXT` | `on` | `off`: legacy, byte-identical; `shadow`: legacy is used, the new assembly is measured; `on`: new assembly |
| `ORBIT_CONTEXT_SYSTEM` | `on` | stable layers in the system prompt (Claude-framework leader) |
| `ORBIT_CONTEXT_INTENT` | `shadow` | per-kind selection (§3.4): `shadow` logs `byIntent` sizes and `wouldDrop` ids |
| `ORBIT_REPORT_CONTRACT` | `on` | report format line in briefs that report to the leader |
| `ORBIT_REPORT_COMPRESS` | `shadow` | `shadow` logs whether a report followed the contract and the would-be size |
| `ORBIT_CONTEXT_FORK` | `on` | heartbeat / worker-signal turns in a fork of the leader session |

The A/B comparison is `shadow` vs `on` on the same traffic: `scripts/context-report.mjs` prints tokens per kind from
the log.

## 8. Fallbacks: how a wrong decision cannot lose what matters

1. The core rules are stable blocks and are never selected away. With a system channel, all of them are always
   present.
2. Low confidence means no intent selection. Intent selection itself is in shadow by default.
3. Pending approvals are their own untrimmed block in every turn that had autonomy data.
4. Running and queued sessions are never capped. The rest is one `orchestra_sessions` call away, and the hint says
   so. Sessions of unknown age are shown.
5. Memory: pinned cards always stay, strategy turns keep all cards, and `orchestra_recall` is in the tool list.
6. Any exception in the assembly falls back to the legacy text and logs `{"event":"context","error":…}`. A faulty
   card provider degrades to "no card".
7. Forks never take over the leader id, and their non-quiet answers come back through the missed-dialog lines.
8. One env var (`ORBIT_DYNAMIC_CONTEXT=off`) restores the previous behaviour exactly.

## 9. Measurements

Run `node scripts/context-report.mjs --replay <data>/logs/<leader conv>.jsonl --data <data>`. It rebuilds every
logged turn against copies of state, memory and SOUL. It assumes the session roster as of now and a fixed usage line,
and it prints sizes only.

Production replay (321 leader turns: 166 owner, 155 async reports), tokens per turn:

| | legacy | `on` (default) | `on` + intent |
| --- | ---: | ---: | ---: |
| all turns | 6 031 | 1 906 (−68%) | 1 689 (−72%) |
| owner messages | 5 597 | 1 653 (−70%) | 1 501 (−73%) |
| async reports | 6 495 | 2 178 (−66%) | 1 890 (−71%) |

* The system prefix is about 3 200 tokens, sent as a cached prefix instead of in every turn.
* History growth over these turns drops from 2.12M to 0.80M tokens (−62%), before counting forked background turns
  (the log has no heartbeats).
* What remains per turn (characters): roster ~2 000, autonomy data ~1 600, memory ~1 200, waiting approvals ~250.

## 10. Risks

| Risk | Mitigation |
| --- | --- |
| A system prefix change rewrites the cache of a long resumed conversation | prefix is turn-independent; mode line excluded; `context-prefix-changed` log |
| The leader needs an idle session that is not listed | hint + `orchestra_sessions`; named projects and unknown-age sessions always shown |
| The owner names a product, the folder differs, so project memory is not recalled | track A aliases; until then the stub matches keys only, and the leader can call `orchestra_recall` |
| An agent ignores the report contract | compression requires the exact shape and is in shadow; head+tail stays |
| Compression drops a detail the owner must forward | the contract asks to put it in the summary; the report id is passed; shadow first |
| A fork turn's important answer is not in the leader history | the missed-dialog lines carry it into the next turn; forks are only heartbeat / worker signal |
| Russian keywords in code fail the privacy lint | all non-English words are in `src/locales/ru/context.mjs` |

## 11. Tests and default decision

`test/dynamic-context.test.mjs` (20 tests) covers:
* the classifier (en, and ru through `\u` escapes);
* Unicode word matching, roster selection, the memory filter and autonomy splitting;
* the stable prefix: byte-stable across sessions, approvals and a SOUL mode switch;
* shadow uses the legacy text, `off` is the legacy assembly, and a broken assembly falls back to legacy;
* budget trimming, the report contract and compression, the worker pack and contract;
* compression only for the leader copy and only with `on`;
* forks: no adoption of the fork id, the answer comes back via the dialog lines, `--fork-session` only with
  `--resume`;
* `memory.cards` is read-only, and the flag defaults.

**Invariant test:** 9 turn kinds × {shadow, on} intent × {system, no system}. Prompt plus prefix must contain all of:
* the approval rule, the voice-code rule, the persona and tool list;
* SOUL, the mode line and the mandatory-recall rules;
* every running and queued session id, the waiting approval id and the missed dialog line.

A one-time check against the previous `orchestra.mjs` (commit 9472d5b) showed `off` output byte-identical on 7 turn
types (leader text, voice, worker signal, worker brief, Siri, call lane, meeting) in en and ru.

**Default:**
* On: the deterministic parts (system prefix, roster filter, project-scoped memory, waiting approvals block, fork of
  background turns, report contract).
* Shadow: the parts that depend on keyword guesses (intent selection) or on agents following the contract
  (compression).
* Switch the shadow parts on after a few days of `context-metrics.jsonl` with `scripts/context-report.mjs`.

## 12. Review log

Independent review (fresh-context agent), findings and what was done:

1. **Blocker, some "static" blocks vary per turn** (compact SOUL on voice/Siri, the origin and evidence lines are
   worker-only, the Siri persona). Done: the prefix always has the full SOUL and no turn data. Voice, Siri, meeting
   and worker-signal directives stay in the prompt, and an override line was added. The mandatory-recall rules
   (~600 chars) were also moved into the prefix.
2. **Blocker, any prefix variance rewrites the whole cached history.** Done: one prefix for every leader turn kind,
   the mode line was moved out, and prefix changes are fingerprinted and logged. Codex via the proxy makes no cache
   claim.
3. **Blocker, waiting approvals could be cut** (they came after the backlog in a sliced JSON). Done: they are their
   own untrimmed block, and the invariant test checks them.
4. **Major, shadow must not double-count memory impressions.** Done: data is collected once, the filter runs before
   impressions, and shadow uses the legacy recall.
5. **Major, compression scope and failure modes.** Done:
   * only the `queueResult` copy is compressed, and only when `picked === answer`;
   * the threshold is `REPORT_LIMIT`;
   * front matter, heading-only summaries and table rules are rejected;
   * the report id is always passed;
   * compression is in shadow by default.
6. **Major, roster dedup is unsound and saves little.** Cut.
7. **Major, classifier misfires.** Done: Unicode boundaries for Cyrillic, chatter limited to explicit greetings,
   classification of `task.prompt`, keyword hits as `keyword` confidence, intent selection in shadow.
8. **Major, the source project was missing from the report turn.** Done: `meta.sourceProject` is part of the turn's
   projects.
9. Minor: `cards()` was added deliberately (the old name was a different API). The "built-in Agent" prefix was moved
   only for the leader. Live-injected messages bypass `context()` but benefit from the system prefix.
10. **Over-engineering.** The LLM refine hook, roster dedup and the per-turn trim heuristics beyond a simple order
    were cut. The card stub and worker pack were kept: they are small, and track A plugs in without changes.
11. **Missing killer feature: run background turns in a fork.** Implemented (§3.8).
12. **Disagreement:** the reviewer suggested keeping the report contract off. It ships on. It is a formatting line the
    owner asked for, and with the existing head+tail the summary lands in the head even without compression. The
    contract does not change permissions or evidence checks.
