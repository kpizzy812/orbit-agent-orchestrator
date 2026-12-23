# Spec: universal autonomy (track C)

Status: draft v1 (before independent review). Owner: orchestrator track C.
Code: `src/orchestra/autonomy.mjs`, `backlog.mjs` (existing) plus new `goals.mjs`, `intake.mjs`, `night.mjs`, `digest.mjs`, `autonomy-guard.mjs`.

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

`<DATA_DIR>/autonomy.json` (path overridable by `ORBIT_AUTONOMY_CONFIG`). Read at start and on `/orchestrator autonomy reload`; invalid fields are dropped individually and reported in `/orchestrator autonomy goals`, never crash the bot.

```json
{
  "goals": { "default": { "type": "velocity" }, "projects": { "<project-key>": { "type": "revenue", "metric": "MRR", "unit": "USD", "target": 500 } } },
  "night": { "enabled": true, "from": "23:00", "to": "08:00", "tz": "Europe/Berlin", "maxRuns": 6, "minScore": 0.05 },
  "intake": { "reports": true, "checks": true, "approvals": true, "autoAccept": [] , "perProjectDaily": 10 },
  "schedule": "night"
}
```

### 3.3 Backlog item (extended)

Existing fields stay. New optional fields:

- `impact: number >= 0` expected improvement of the project goal metric (goal units). `depositImpact` remains accepted as an alias for legacy callers; when only `depositImpact` is given, `impact = depositImpact`. Stored items keep `depositImpact` for old readers.
- `confidence: 0.1..1` (default 0.5), `effort: 'S' | 'M' | 'L'` (default `M`).
- `source: { kind: 'manual' | 'planner' | 'report' | 'check' | 'approval' | 'ticket', ref?: string, at }`.
- `triage: 'accepted' | 'proposed' | 'owner'`. `accepted` (default for leader-added items) is runnable; `proposed` waits for leader or owner triage; `owner` needs an owner decision and is never runnable by ORBIT.
- `fingerprint: string[]` normalized tokens for de-duplication; `seen: number` (how many times the same signal arrived), `lastSeenAt`.
- `why?: string` (<= 300 chars) the latest machine reason (selected, skipped, guarded).

New status values are not introduced: `triage` is orthogonal to `status`, so existing review/claim code keeps working.

### 3.4 Activity log

`autonomy.activity`: ring buffer (200) of `{ at, kind, project, itemId?, text, why? }` where `kind` is one of `selected`, `skipped`, `guarded`, `intake`, `duplicate`, `ready`, `blocked`, `digest`, `accepted`, `rejected`, `goal`, `expired`. Texts are redacted and <= 200 chars. This is the "what ORBIT did itself and why" source.

## 4. Ranking

```
score = weight(goal) * min(impact / target(goal), 2) * confidence / effortCost   // effortCost S=1, M=2, L=4
score *= 1 + 0.1 * min(seen - 1, 5)                                              // recurring signals rise
```

Score is unit-free (fraction of the goal), so a revenue project and a stability project compete fairly by owner-set `weight`. Ties: older first, then id. `weight = 0` projects are listed but never auto-run. Items below `night.minScore` are not auto-run (the leader can still run them with `backlog_next`). Every selection stores the score breakdown in the activity log and in the auto-created decision forecast (metric = the goal metric, `checkAt = now + horizonDays`), replacing the hard-coded deposits sentence.

## 5. Intake (automatic backlog filling)

`intake.mjs` exposes `ingest(signal)` where `signal = { kind, project, title, brief, ref }`. Sources:

| Source | Trigger | Initial triage |
| --- | --- | --- |
| Agent report | `finish()` of a delegated or backlog run; sections "Not done", "Needs decision", "Next step(s)", "Blocked", "TODO" (locale words via `data('orchestra.intakeMarkers')`) | `proposed` (worker text is untrusted data) |
| Failed check | backlog run ends `blocked` with `mismatch`, `unverified`, `missing_run`, `failed` | `proposed` unless `intake.autoAccept` includes `check` |
| Waiting button | an approval pending for more than 12 h, or expired without a decision | `owner`; closed automatically when the approval is decided |
| Ticket | `tickets.poll()` adapter (interface only) | `proposed` |
| Guarded item | a runnable item whose text hits the autonomy guard | `owner` |

De-duplication: tokens = lowercase NFKC words of >= 3 letters, minus stop words (locale data), truncated to 6 characters (crude stemming that works for English and Russian). A signal is a duplicate of an open item in the same project (status todo/running/ready/blocked, any triage) if the source ref matches or Jaccard(tokens) >= 0.6. A duplicate increments `seen`, updates `lastSeenAt`, and is logged as `duplicate`; it never creates a second row. Items the owner dismissed with "not needed" keep their fingerprint in `autonomy.ignored` (last 200) for 30 days and matching signals are dropped.

Caps: `intake.perProjectDaily` (default 10) new rows per project per UTC day; at most 50 open `proposed` rows overall (new ones are dropped and counted); `proposed` rows older than 14 days are cancelled with an `expired` activity entry.

Triage: the heartbeat planner may promote up to 3 `proposed` items per heartbeat to `accepted` with an impact estimate (`backlog_update` with `triage: 'accepted'`), the direct leader turn without limit, and the owner via the digest. Nobody can promote an `owner` item except the owner's button.

## 6. Safety: what ORBIT never does on its own

`autonomy-guard.mjs` classifies item text into `deploy` (existing `needsApproval`), `money` (pay, payment, transfer, withdraw, purchase, buy, refund, invoice, top up, place an order), `deletion` (delete/drop/remove/wipe/purge/truncate + data, database, table, branch, repo, bucket, users, backups, production; `rm -rf`; `reset --hard`; force push), `credentials` (rotate/revoke/create keys, tokens, passwords) and `outreach` (email, message, DM, post to external people). Locale words come from `data()` keys. A hit:

- at `backlog_add` by the leader: rejected (current behaviour for deploy words, extended to the new classes);
- at intake: stored with `triage: 'owner'` and the category, never runnable;
- at claim time (text changed since): item moved to `triage: 'owner'`, activity `guarded`.

The worker prompt (`localRules`) additionally forbids payments, deletions outside the workspace, credential changes and messages to third parties. The guard is a router, not a sandbox: the executor's own sandbox and the owner buttons remain the boundary.

## 7. Night mode and budget

`night.mjs`:

- `window(now, { from, to, tz })` returns `{ inside, nightKey, endsAt }`; handles windows that cross midnight and invalid time zones (falls back to UTC).
- Schedule modes: `always` (current behaviour, default for existing installs), `night` (auto-runs only inside the window), `manual` (no auto-runs; `backlog_next` only). `/orchestrator autonomy night` = turn autonomy on with `night` schedule.
- Budget per night: `maxRuns` (default 6) claims counted per `nightKey`; existing limits unchanged (one start per tick, two in flight, one per project, 40 automatic launches per hour, provider quota holds).
- Subscription forecast: when `usage.forecast` reports `no` for the executor's family, the item is skipped (`skipped`, why: subscription window). `tight` is allowed only for items with `effort: 'S'`.
- Review cards are held during the night window (no 5-minute cards at 3 am); they go into the digest.

## 8. Morning digest

`digest.mjs` builds one message per `nightKey` on the first tick after the window ends (schedule `night`), or once a day at `night.to` (schedule `always`). Sections:

1. Done by ORBIT: items finished `done` since the last digest (title, project, one-line result).
2. Ready to accept: verified branches (title, project, branch, short commit). Buttons: "✅ Accept all ready (N)" and per item "✅ k" / "❌ k".
3. Needs your decision: `owner` items (with guard category), blocked items with the reason, pending approvals count with "Open approvals".
4. New proposals: count, button "Review proposals" (opens a paged list with accept / not needed).

Rules: if sections 2–4 are empty the digest is not sent (an activity entry `digest` with `silent: true` is still written). A digest stores a frozen manifest (`{ id, runId, project, branch, commit }` per ready row, up to 8). Buttons are owner-only and use the same `reviewBatch()` engine as the review card: all-or-nothing for "accept all" (stale branch -> nothing accepted, message says so), single row for per-item. A digest has an in-flight lock to make double clicks idempotent. Sending is recorded before the Telegram call (`digest.sentFor = nightKey`), a failed send is retried once on the next tick, never more, so a Telegram outage cannot produce repeats.

## 9. Visibility

- `/orchestrator autonomy` (status): mode, night window and tonight's budget used, goal per active project, top 5 runnable items with score, counts per triage.
- `/orchestrator autonomy log [project]`: last 15 activity entries with time, kind, project, text and why.
- `/orchestrator autonomy goals` and `/orchestrator autonomy goal <project|*> <type> [target] [weight]`: show / set goals (owner only, direct chat or orchestrator topic).
- `/orchestrator autonomy night [on|off|HH:MM-HH:MM]`.
- `autonomy.view(project?)`: JSON for the Mini App and track A.

Leader tools: `orchestra_goal` (get/set, direct owner turn only), `backlog_add` / `backlog_update` accept `impact`, `confidence`, `effort`, `triage`; `depositImpact` stays as an alias. The leader context line says "rank by expected impact on the project goal" and includes the resolved goals.

## 10. Interfaces with other tracks

- Track A (project card): `autonomy.projectCard(project) -> { goal, counts: { todo, proposed, owner, running, ready, done7d }, next: { id, title, score } | null, recent: Activity[3] }`. Pure read; safe to call from any render path.
- Track D (approvals): `onAccepted(items)` hook (default no-op) called after a digest or review-card acceptance with the frozen manifest rows; track D may offer a merge request from it. The digest calls `approvalsPort.pendingCount()` and links to the existing approvals list. No approval records are created by the digest itself.
- Tickets: `tickets = { poll(): Promise<Array<{ id, project, title, body, url? }>> }`, polled at most every 30 minutes by the heartbeat; no adapter ships.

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
