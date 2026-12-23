# Spec: universal autonomy (track C)

Status: v2 (after independent review, see section 13). Owner: orchestrator track C.
Code: `src/orchestra/autonomy.mjs`, `backlog.mjs` (existing) plus new `goals.mjs`, `intake.mjs`, `night.mjs`, `autonomy-guard.mjs` (the digest lives in `autonomy.mjs` and reuses the review card).

## 1. Problem

Autonomy exists (backlog, heartbeat planner, review cards, decision journal) but in practice:

- the backlog and journal stay empty: only the leader can add items, and only by hand;
- ranking is hard-wired to "additional deposits" (`depositImpact`), which is meaningless for dev tooling, games, infrastructure, content or client work;
- the owner never sees what ORBIT did on its own and why;
- every ORBIT installation (friends run their own copies) would inherit the same deposit-centric wording; nothing is configurable per installation.

## 2. Goals and non-goals

Goals:

1. Project goals with an arbitrary metric and a type, configurable per project and per installation; backlog ranking by expected impact on the project's goal.
2. Automatic backlog intake from agent reports, failed checks, waiting owner buttons and ticket adapters, with de-duplication.
3. Night mode: ORBIT takes the next backlog items itself within the subscription budget and approval rules; one morning digest "what was done / which buttons to press", with one "accept all ready" button and per-item buttons. No message if there is nothing to accept or decide.
4. Visibility: a command (and a data API for the Mini App / project card) listing what ORBIT did itself and why.
5. Multi-user flexibility: goals and policies live in the installation's state and an optional installation config file. No owner project names in code.

Non-goals (this track):

- Merging, pushing, deploying, publishing, paying or deleting. Acceptance in the digest is a review record only (unchanged semantics of the existing review card). Track D owns the approval flows that may follow an acceptance.
- A metrics integration that reads actual values automatically. Actuals are still recorded with evidence through `orchestra_decision`; Core metrics remain an optional read-only source for the leader.
- Built-in network ticket fetchers. A ticket adapter interface is defined; no adapter ships enabled.

## 3. Data model

All state stays in the worker's persistent state under `state.orchestra.autonomy` (one per installation / tenant worker). Older states load unchanged; new fields are optional.

### 3.1 Goal

```js
Goal = {
  type: 'growth' | 'revenue' | 'deposits' | 'stability' | 'velocity' | 'content' | 'custom',
  metric: string,        // <= 80 chars, e.g. "weekly active players", "p95 build minutes"
  unit?: string,         // <= 20 chars, display only
  direction: 'up' | 'down',  // which way is better; impact is always the expected improvement (>= 0)
  target: number > 0,    // improvement that would count as "goal met" over the horizon
  horizonDays: 1..90,
  weight: 0..10,         // relative project priority inside this installation; 0 = never auto-run
  baseline?: number,     // optional last known value, display only
  note?: string,         // <= 200 chars
  source: 'install' | 'owner' | 'preset', updatedAt
}
```

Presets (`goalPresets`) give a type sensible defaults so a new user can configure a project in one line: e.g. `stability` -> metric "failed runs or incidents per week", direction down, target 1, horizon 7; `velocity` -> "merged changes per week", up, 3, 7; `deposits` -> "additional deposits", up, 5, 7 (the legacy behaviour).

Resolution order for project `p`: state goal for `p` -> installation file goal for `p` -> state default (`*`) -> file default -> built-in fallback `{ type: 'custom', metric: 'expected value (relative)', target: 1, weight: 1, horizonDays: 7, direction: 'up' }`.

### 3.2 Installation config (optional)

`<DATA_DIR>/autonomy.json` (`ORBIT_AUTONOMY_CONFIG` is honoured only when it resolves inside the same data dir, so a hosted tenant never inherits the admin's file). Read at start and on `/orchestrator autonomy reload`; invalid fields are dropped individually and reported in `/orchestrator autonomy goals`, never crash the bot.

```json
{
  "goals": { "default": { "type": "velocity" }, "projects": { "<project-key>": { "type": "revenue", "metric": "MRR", "unit": "USD", "target": 500 } } },
  "night": { "enabled": true, "from": "23:00", "to": "08:00", "tz": "Europe/Berlin", "maxRuns": 6, "minScore": 0.05 },
  "intake": { "reports": true, "checks": true },
  "schedule": "night"
}
```

### 3.3 Backlog item (extended)

Existing fields stay. New optional fields:

- `impact: number >= 0` expected improvement of the project goal metric (goal units). `depositImpact` remains accepted as an alias for legacy callers; when only `depositImpact` is given, `impact = depositImpact`. Stored items keep `depositImpact` for old readers.
- `confidence: 0.1..1` (default 0.5), `effort: 'S' | 'M' | 'L'` (default `M`).
- `source: { kind: 'manual' | 'planner' | 'report' | 'ticket', ref?: string, at }`; `retries` (same-item retry after a failed check).
- `triage: 'accepted' | 'proposed' | 'owner'`. `accepted` (default for leader-added items) is runnable; `proposed` waits for an explicit owner act; `owner` needs an owner decision and is never runnable by ORBIT.
- `fingerprint: string[]` normalized tokens for de-duplication; `seen: number` (how many times the same signal arrived), `lastSeenAt`.
- `why?: string` (<= 300 chars) the latest machine reason (selected, skipped, guarded).

New status values are not introduced: `triage` is orthogonal to `status`, so existing review/claim code keeps working.

### 3.4 Activity log

`autonomy.activity`: ring buffer (200) of `{ at, kind, project, itemId?, text, why? }` where `kind` is one of `added`, `selected`, `skipped`, `guarded`, `intake`, `duplicate`, `retry`, `ready`, `blocked`, `digest`, `accepted`, `rejected`, `goal`, `expired`. Entries are written only when a state changes (a skip reason is logged once per item and reason). Texts are redacted and <= 200 chars; reads are filtered by the current `visible()`. This is the "what ORBIT did itself and why" source.

## 4. Ranking

```
share  = log1p(impact / target(goal))          // diminishing returns: inflating an estimate buys little
value  = share * confidence / effortCost       // effortCost S=1, M=2, L=4
score  = weight(goal) * value * (1 + 0.1 * min(seen - 1, 5))
```

- Unit-free: `impact / target` is the fraction of the goal; the same formula applies to the fallback goal (target 1), so legacy `depositImpact` items keep their relative order and never dominate configured projects by raw size.
- `confidence` set by the heartbeat planner is capped at 0.7; only a direct owner turn may set up to 1.
- `minScore` applies to `value` (before weight); `weight` only orders projects; `weight: 0` never auto-runs.
- Ties: older first, then id.
- A selection writes the score breakdown to the activity log and the auto-created forecast (metric = the goal metric, `checkAt = now + horizonDays`). Unevaluated auto-forecasts expire 14 days after `checkAt` so they stop crowding planner turns.

## 5. Intake (automatic backlog filling)

Trust rule: text written by a worker, a ticket or any external source is data. It may become a **proposal**, never a runnable item, without an explicit owner act (direct owner turn, or `/orchestrator autonomy accept <id>` which shows the full brief first). The heartbeat planner cannot promote proposals.

| Source | Trigger | Result |
| --- | --- | --- |
| Agent report | `finish()` of a delegated or backlog run, **after** the privacy `mayNotify` gate; an explicit `ORBIT_FOLLOWUP {"title","brief","kind"}` line (backlog runs are asked to emit it) or report headings "Not done", "Needs decision", "Next step(s)", "Blocked" (locale words via `data('orchestra.intakeMarkers')`); at most 2 signals per report | `proposed` |
| Failed check | a backlog run blocked by the critic with `mismatch` or `unverified` | the **same item** is re-queued once (`retries <= 1`) with the critic issues attached to the next prompt; infrastructure states (`missing_run`, `dispatch_unconfirmed`) are never retried and go to the digest |
| Guarded text | a signal or item text that hits the autonomy guard | `owner` (listed under "needs your decision", never runnable, no "allow" button) |
| Waiting buttons | pending approvals | not copied into the backlog; counted and linked in the digest |
| Tickets | adapter interface only (`tickets.poll()`), not wired in v1 | `proposed` |

De-duplication: tokens = lowercase NFKC words of >= 3 letters, minus stop words, truncated to 6 characters (crude stemming for English and Russian). A signal duplicates an open item in the same project (todo/running/ready/blocked, any triage) if the source ref matches or Jaccard >= 0.6. A duplicate increments `seen` and `lastSeenAt` and never creates a row.

Caps: 5 new proposals per project per UTC day, at most 30 open proposals overall; proposals expire after 7 days. Finished (`done`/`cancelled`) items are pruned 30 days after their last update so the 500-row cap is not reached by intake.

## 6. Safety: what ORBIT never does on its own

`autonomy-guard.mjs` classifies item text into `money` (make a payment, transfer funds, withdraw funds, buy a domain/subscription/server, top up a balance, place an order), `deletion` (delete/drop/wipe/purge/truncate + database, table, branch, repo, bucket, users, backups, servers...; `rm -rf`; `reset --hard`; force push), `credentials` (rotate/revoke/reset/share keys, access tokens, passwords, secrets), `outreach` (send/email/notify customers, users, subscribers, investors...) and `deploy` (the existing `needsApproval`). Patterns are bound to an object noun so ordinary dev phrasing ("fix the delete button", "add payment form validation tests", "show a clearer error message to users") stays runnable; a negation shortly before the verb ("do not delete the database") cancels a hit. Locale catalogs add extra patterns under `orchestra.guard*`.

- Leader `backlog_add` / `backlog_update`: rejected with the category (existing "must stay local" behaviour, extended).
- Intake: stored as `owner`, never runnable.
- Claim time: re-checked; a hit moves the item to `owner` with an activity entry.

`owner` items are never made runnable by a button: the owner either does it, delegates it explicitly with an approval card (track D), or dismisses it. The worker prompt (`localRules`) also forbids payments, deletions outside the workspace, credential changes and messages to other people. The guard is a router, not a sandbox.

## 7. Night mode and budget

`night.mjs`:

- `nightWindow(at, { from, to, tz })` returns `{ inside, key }`: `key` is the local date on which the current (inside) or the last finished (outside) window started. Windows may cross midnight; an invalid zone falls back to UTC; a DST jump that skips `from` starts the window at the next valid local minute.
- Schedules: `always` (current behaviour, default for existing installs), `night` (automatic claims only inside the window), `manual` (no automatic claims; `backlog_next` only). `/orchestrator autonomy night [HH:MM-HH:MM] [Area/City]` turns autonomy on with the night schedule; `/orchestrator autonomy always|manual` switch back.
- Budget per night: `maxRuns` (default 6) claims per `key`; no new claims in the last 60 minutes of the window (results must be ready by morning). Existing limits unchanged (one start per tick, two in flight, one per project, 40 automatic launches per hour, provider quota holds).
- Subscription forecast (`usage.forecast`, verdicts `fits` / `tight` / `no` / `null`): `no` skips the item; `tight` allows at most one run per night; `null` (no profile or a provider the forecast cannot judge) allows at most two runs per night. The forecast is consulted per executor so another allowed executor can be chosen.
- During the window: review cards and critical alerts are held; both go into the digest.
- Heartbeat planner turns are not counted in `maxRuns` (they are bounded by the existing six-hour interval).

## 8. Morning digest

Only for the `night` schedule. On the first tick after the window ends, once per `key`:

1. Text: what ORBIT did overnight (finished items with a one-line result), what needs a decision (`owner` items with the guard category, blocked items with the reason, held alerts, pending approvals count), new proposals count, and the current subscription usage line.
2. Ready branches (up to 5, oldest first) are attached to the same message as a regular `review_batch` approval record: the digest **is** the review card. It keeps every existing guarantee (owner-only decision, frozen manifest, generation expiry, restart -> `failed`, Mini App buttons, one open review). Each row shows `git diff --shortstat`. Buttons: "✅ Accept all ready" (all remaining rows), per row "✅ k" / "❌ k", "❌ Reject all", and "⏸ Pause nights".
3. Per-row decisions (`decideRow`) call the same `reviewBatch()` with one row; the record stays pending until every row is decided. "Accept all" applies to the undecided rows only; a stale branch blocks only the rows in that call.
4. If there is nothing to accept and nothing to decide, no message is sent; the activity log still gets a silent `digest` entry.
5. Delivery state `{ key, attempts, messageId }`: a failed send is retried on the next tick, at most 3 attempts, so an outage cannot produce repeats. If a review card is already open, the digest is sent as text pointing to it.

Acceptance records a review only. It does not merge, push or deploy.

## 9. Visibility

- `/orchestrator autonomy` (status): mode, night window and tonight's budget used, goal per active project, top 5 runnable items with score, counts per triage.
- `/orchestrator autonomy log [project]`: last 15 activity entries with time, kind, project, text and why.
- `/orchestrator autonomy goals` and `/orchestrator autonomy goal <project|*> <type> [target] [weight]`: show / set goals (owner only, direct chat or orchestrator topic).
- `/orchestrator autonomy night [on|off|HH:MM-HH:MM]`.
- `autonomy.view(project?)`: JSON for the Mini App and track A.

Leader tools: `orchestra_goal` (get/set, direct owner turn only), `backlog_add` / `backlog_update` accept `impact`, `confidence`, `effort`, `triage`; `depositImpact` stays as an alias. The leader context line says "rank by expected impact on the project goal" and includes the resolved goals.

## 10. Interfaces with other tracks

- Track A (project card): `autonomy.projectCard(project) -> { goal, counts: { todo, proposed, owner, running, ready, done7d }, next: { id, title, score } | null, recent: Activity[3] }`. Pure read, filtered by `visible()`.
  Connected (integration): `createProjectCards({ backlog })` reads it lazily; the owner's `/card` shows a `Backlog:` line (goal unless it is the built-in preset, running/to do/ready/proposed counts, next item title), and the §4 provider of dynamic context puts the goal first in `goals`. The leader prompt does not repeat it (it already has the autonomy summary).
- Track D (approvals): the digest uses the `review_batch` record plus the additive `decideRow(id, index, approve, actor)`; `onAccepted(rows)` (createAutonomy option, default no-op) is called with accepted manifest rows so track D can offer a merge card. Guarded `owner` items are where track D's "do it with approval" button would attach.
  Connected (integration): `createAutonomy({ morningSection })` takes track D's approvals list as a section of the one morning message (review card or plain digest; `digest.section` carries its id and `waiting` drops to 0 because the section lists them); `morningPending()` tells track D to wait for it. See docs/specs/frictionless-approvals.md.
- Tickets: `tickets = { poll(): Promise<Array<{ id, project, title, body, url? }>> }`; not wired in v1.

## 11. Test plan

Unit (ORBIT_LANG=en, Russian strings only via `\u` escapes):

- goals: validation, presets, resolution order, file + state merge, invalid file fields dropped.
- ranking: unit-free comparison across goal types, weight 0 never auto-run, minScore, recurring boost, legacy `depositImpact` items rank as before.
- intake: marker parsing (English and escaped Russian), caps, duplicate merge by ref and by Jaccard, ignored fingerprints, expiry, approval-sourced items close on decision.
- guard: each category hits; benign dev phrasing ("fix the delete button", "add payment form validation tests") stays runnable.
- night: window across midnight, inside/outside, invalid tz, nightKey stable per night, run budget.
- digest: empty -> no send; one send per night; retry once; accept all; per item; stale branch -> nothing accepted; double click.
- integration through `createOrchestra`: night schedule only claims inside the window, review cards held at night, digest after the window, existing autonomy test file still green.
- bridge schema: new tool and fields present.

## 12. Risks

| Risk | Mitigation |
| --- | --- |
| Prompt injection through worker reports becoming tasks | report items start `proposed`; promotion is a leader/owner act; guard + localRules + sandbox at run time |
| Overnight subscription burn on low-value work | maxRuns, minScore, forecast gate, weight 0 |
| Guard false positives block real dev work | narrow noun-bound patterns, `owner` triage with an "allow" button instead of a silent drop |
| Guard false negatives | not a boundary: no credentials, push or deploy rights for background routes; executor sandbox |
| Notification spam | one digest per night, silent when empty, existing critical alerts stay rate-limited |
| Backlog bloat from intake | caps, dedup, expiry, ignored list |
| Time zone / DST errors | `Intl.DateTimeFormat` based local time, tests across midnight; nightKey is the local date of the window start |
| Restart mid-digest or mid-review | sentFor recorded before send; reviewBatch already re-checks branches; in-flight lock is in-memory and the record is idempotent |
| Multi-tenant leakage | all state is per worker; goals of sealed projects are filtered by the same `visible()` as the backlog |

## 13. Independent review (v1 -> v2)

An independent reviewer read v1 against the code. Decisions:

| Finding | Decision |
| --- | --- |
| B1 worker/ticket text -> planner promotion -> unattended night run (planner is the injected party) | Accepted. Proposals need an explicit owner act; the planner cannot promote. |
| B2 "allow" button on guarded/approval items escalates trust without the full-text card | Accepted. `owner` items are never made runnable; approval intake cut. |
| B3 check intake retries ambiguous runs, unbounded fix loops | Accepted. Only `mismatch`/`unverified`, same item, `retries <= 1`; infra states only reported. |
| M1 digest as a second review engine racing `review_batch` | Accepted. The digest is a `review_batch` record; per-row decisions added inside the same engine instead of dropped, because the owner asked for per-item buttons. |
| M2 night budget can drain the weekly limit; `null` verdict undefined | Accepted: `tight` <= 1, `null` <= 2 per night, no claims in the last hour. A weekly-utilisation ceiling is left for a follow-up (needs window data the hook does not expose). |
| M3 mixed units, inflation gaming, health work starving | Accepted: `log1p` share everywhere, planner confidence cap 0.7, minScore before weight. Health work is covered by the same-item retry rather than a score floor. |
| M4 report intake spam | Partly: structured `ORBIT_FOLLOWUP` preferred, headings still parsed (the owner asked for them) but max 2 per report, proposals are silent (only counted) with tight caps and expiry. |
| M5 privacy: sealed reports, read-time filtering, hosted config inheritance | Accepted: intake after `mayNotify`; activity filtered on read; config only from the tenant's data dir. |
| M6 state growth | Accepted: pruning, proposal expiry, auto-forecast expiry. |
| M7 night alerts | Accepted: held and folded into the digest. |
| M8 activity flood | Accepted: entries only on state change. |
| M9 heartbeat cannot update | Moot after B1 (the planner no longer triages). |
| Minor: optional `depositImpact`, config validation, tz argument, delivery state, digest only in night mode, outreach false positives | Accepted. |
| Cut for one night | Tickets adapter, approval intake, ignored list, Mini App view. `projectCard` and `onAccepted` kept (tiny, needed for tracks A/D). |
| Morning-value extras | `git diff --shortstat` per branch, usage line, "Pause nights" button adopted; evening preview left for later. |

## 14. Independent code review (after implementation)

| Finding | Fix |
| --- | --- |
| Planner could copy a proposal's text into a new, runnable item | Planner `backlog_add` rejected when it resembles a proposal/owner item; heartbeat context and `backlog_list` show accepted rows only |
| Accepted proposals (impact 0) never ran; legacy `depositImpact: 0` regressed | Value threshold applies only when `minScore > 0` |
| Empty night window (`from == to`) stopped cards and alerts forever | Rejected in command and config, normalized to defaults, `digested()` tolerates a null key |
| DST fall-back night produced two keys (double budget, skipped digest) | Previous day computed by calendar arithmetic |
| Setting one goal field reset the whole goal to `custom` | Partial updates merge over the current goal |
| Failed single row left an orphaned ready item | `reconcile()` blocks it, so it shows up under "needs your decision" |
| Restart between card creation and digest bookkeeping could send a second digest | A `review_batch` with the night's digest key counts as sent |
| `accept`/`dismiss` searched only the first page | Prefix search over all visible items (>= 4 characters) |
| Planner turns continued under `manual` and in daytime night mode | Planning gated by the schedule |
| "Reject all" after an accepted row read "Review approved" | Mixed cards say "Review recorded row by row" |
| Per-row buttons in the paged approvals list drop paging | Open (minor UI) |
