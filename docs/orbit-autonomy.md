# ORBIT autonomy

Autonomy is off by default. From the owner DM or the orchestrator topic, run `/orchestrator autonomy on`. Use `/orchestrator autonomy status` for recent objectives and `/orchestrator autonomy off` to stop new background runs. Work already in progress is not interrupted.

## Quick start: night mode

```
/orchestrator autonomy goal * velocity            # installation default goal
/orchestrator autonomy goal shop revenue 500 3    # a project goal: type, target, weight
/orchestrator autonomy night 23:00-08:00 Europe/Berlin
```

At night ORBIT takes the highest-value runnable backlog items itself (at most `maxRuns` per night, default 6, none in the last hour of the window, within the subscription forecast). Review cards and background alerts wait until morning. After the window ends you get **one** message: what ORBIT did, which branches are ready (with "✅ Accept all ready", per-row ✅/❌ and "⏸ Pause nights"), what needs your decision and how many new proposals arrived. If there is nothing to accept or decide, nothing is sent. Accepting records a review only: nothing is merged, pushed or deployed.

Other commands: `/orchestrator autonomy log [project]` (what ORBIT did on its own and why), `goals`, `proposals`, `accept <id>`, `dismiss <id>`, `always` (run whenever idle, the previous behaviour), `manual` (only on `backlog_next`), `reload` (re-read the installation config).

## Goals and ranking

Every project has a goal: `type` (growth, revenue, deposits, stability, velocity, content, custom), `metric`, `unit`, `direction` (up/down), `target`, `horizonDays` and `weight` (0-10, relative project priority; 0 = never auto-run). A type gives sensible defaults. Backlog items carry `impact` (expected improvement of the goal metric in goal units), `confidence` (0.1-1) and `effort` (S/M/L). ORBIT ranks by `weight x log1p(impact / target) x confidence / effort`, so projects with different metrics compete only through the owner's weights and an inflated estimate buys little. Items without a goal keep the legacy `depositImpact` order.

Goals come from the owner (`/orchestrator autonomy goal`, or the `orchestra_goal` tool in a direct turn) or from an optional installation file `<DATA_DIR>/autonomy.json`; nothing about any particular owner's projects is built in:

```json
{
  "goals": { "default": { "type": "velocity" }, "projects": { "my-project": { "type": "revenue", "metric": "MRR", "unit": "USD", "target": 500, "weight": 3 } } },
  "night": { "from": "23:00", "to": "08:00", "tz": "Europe/Berlin", "maxRuns": 6, "minScore": 0 },
  "intake": { "reports": true, "checks": true },
  "schedule": "night"
}
```

Invalid fields are dropped one by one and listed in `/orchestrator autonomy goals`. `ORBIT_AUTONOMY_CONFIG` may point to another file only inside the same data dir.

## Automatic intake and safety

- Reports: a delegated or backlog result's "Not done", "Needs decision", "Next steps", "Blocked" sections and explicit `ORBIT_FOLLOWUP {"title","brief","kind"}` lines become **proposals** (at most two per report, de-duplicated, five per project per day, expire after seven days). A proposal never runs until the owner accepts it (`/orchestrator autonomy accept <id>` or a direct turn); the heartbeat planner cannot accept it.
- Failed checks: when the critic rejects a backlog result's evidence (`mismatch`/`unverified`), the same item is retried once with the critic's notes. Lost or unconfirmed runs are never retried automatically.
- Guard: items that would move money, delete data, change credentials, message other people, or deploy/publish are never run by ORBIT. A leader add is rejected; an intake signal or a claim-time hit becomes an owner item listed under "needs your decision".

## Backlog and decisions

Ask ORBIT to add an objective in ordinary language, e.g. “Add a local test for the first-deposit signup flow in the demo project; estimate five additional deposits over seven days.” The leader tools are:

- `orchestra_backlog_add`: `project`, `title`, `brief`, `impact` (expected improvement of the project goal metric; `depositImpact` is the legacy alias), optional `confidence`, `effort`, `dependsOn` (same-project IDs), `agent`, or `session` (an idle session in its own registered worktree).
- `orchestra_goal`: read goals, or set one in a direct owner turn.
- `orchestra_backlog_list`, `orchestra_backlog_update`: inspect or edit objectives. Use `status: "todo"` to explicitly retry a blocked item after checking what happened to its previous run. `orchestra_backlog_next` starts the next eligible item when autonomy is on.
- `orchestra_decision`: record `project`, `decision`, `why`, `metric` (include the baseline and period), `expected` and `checkAt` (Unix milliseconds); optionally link `itemId`. To record a comparison, pass `id`, `actual`, `evidence` and `lesson`. `orchestra_journal` with `due: true` lists forecasts awaiting evidence. The journal stores the difference between observed and expected values. ORBIT does not assume a metrics integration or invent unknown actuals.

The heartbeat runs on the bot's existing timer, at most once every two minutes. It respects project visibility, executor quota, dependencies and pending folder approvals. It starts at most one objective per tick, with one active backlog item per project and two overall. Isolated Git worktrees are required; a missing or unconfirmed run is not retried blindly. Idle planning passes (up to one per six hours) recall project goals, prior results and due forecasts. The planner can suggest a missing local step by adding one item, but cannot delegate directly or request an approval. Routine ticks and raw background replies stay quiet; missing runs, evidence mismatches and possibly stalled sessions are surfaced in a rate-limited summary.

## Evidence and reviews

Delegated workers can append one `ORBIT_EVIDENCE` line with JSON: `files` (workspace-relative paths), `commit` (full local HEAD object ID), and `sent` (basenames acknowledged by the bot's Telegram file-send route). `{}` means there is no artifact to check. The deterministic critic distinguishes local presence, a local commit and a Telegram API receipt from unsupported claims. It does not certify tests, remote state, authorship, or that someone read a message. The ordinary result outbox carries the verdict to the leader; backlog outcomes are persisted before they appear in status or on a card.

Verified local branches are collected for at least five minutes and offered in one Telegram/Mini App card with up to five exact branch/commit pairs. A click records acceptance for review only. If any branch changes before the click, none are accepted. It does not merge, push, publish or deploy anything; these actions still require separate explicit approval. The backlog's local-work rules and bot routing are not a replacement for the executor's own sandbox.
