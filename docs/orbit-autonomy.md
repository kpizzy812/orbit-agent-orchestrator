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

## Night shift: "work all night"

Night mode above runs a few tasks. A **shift** keeps the machine busy: until the time you name, at least the chosen number of sessions work through the accepted backlog, and a finished task is followed by the next one at once. The number counts the work of the shift only (its backlog tasks and what the orchestrator hands out during it), not your other sessions; close to the ceiling of a subscription window every session counts.

Three ways to start it, all of them yours only:

- tell the orchestrator: "work through the night, five sessions, until 8". It splits the agreed work into backlog items and starts the shift (`orchestra_shift`);
- the menu: `🌙 Night shift`, then the end time, the number of sessions, the projects, `▶️ Start the shift`;
- `/orchestrator shift 08:00 5 shop,site` (time, sessions, projects; the last two are optional), `/orchestrator shift` for the state, `/orchestrator shift off` to end it. What is running then finishes.

**What stays the same.** Only accepted local work runs, in a worktree of its own, with the same instructions as any background task. Pushes, merges, deployments, proposals and items that need you still wait for you. A project with weight 0 does not run. A shift works also when autonomy is off otherwise; `/orchestrator autonomy off` ends it without a summary.

**Pace.** Before every start both windows of each Claude account are looked at, 5 hours and the week. While there is room the chosen number is kept. In the last tenth before the 90 % ceiling (for the week: the last 5 % before 97 %) the number goes down step by step, so sessions finish one after another instead of all stopping together. More sessions, up to twice the number and never more than 12, start only when the 5-hour window would otherwise reset unspent, one every five minutes at most. After a reset the paused sessions continue first. When Claude has no room, tasks without a fixed agent go to another installed agent. An unknown or old reading allows the chosen number.

**The reserve account.** `CLAUDE_SUB_RESERVE` stays closed to a shift. You may open it for a time: "use both until 10:00", the button `🔑 Use both accounts until …` or `/orchestrator shift both 10:00` (`both off` takes it back). Only then, and only for tasks of the shift, the reserve takes over when the ordinary accounts are at their limit or have no room left in their pace. It never gets the extra sessions. At the named time, at the end by hand, or when you take it back, its runs stop and continue on the ordinary account in the same folder. No task is started there in the last 15 minutes. The permission is given only by your own message to the orchestrator, your button or your command; a worker, a timer, a wake-up, a report, a call, Siri or a turn with a forwarded message in it cannot give it. Text you paste yourself counts as yours. `shift off` and `autonomy off` always close it, also when no shift is running, and it ends early if the clock of the server is turned back.

**The server.** Nothing new starts below the free memory limit (the larger of 2 GB and a tenth, `ORBIT_SHIFT_MIN_FREE_MEM_GB`), below the disk limit (`ORBIT_DISK_MIN_FREE_GB`), or while heavy tasks are already waiting for a slot. Heavy backlog tasks take the same slots as delegated ones. Working copies are made one at a time. The status screen says what a start is waiting for.

**Stuck tasks.** A session of the shift without output and without CPU use for 30 minutes (60 on another machine) is stopped and started afresh once, with a note where the unfinished work is. The second time it goes to the summary. The same holds for a session that was lost, and a task that could not start is tried twice. A session you stop, or take over with a message of your own, is not started again. After three failed tasks in a row nothing new starts for 30 minutes, then one hour, two and four, until a task succeeds: a broken login does not use up the backlog.

**The summary.** Nothing new starts in the last 10 % of the shift (at most 30 minutes). At the end you get one message: per project what is done, the ready branches, what did not work and what is still running; accept buttons for up to five branches (the rest follow on the next cards), decisions that wait for you, limits spent per account and the number of runs. Up to ten pictures that the tasks listed in their evidence follow. If Telegram does not answer, it is tried again.

## Goals and ranking

Every project has a goal: `type` (growth, revenue, deposits, stability, velocity, content, custom), `metric`, `unit`, `direction` (up/down), `target`, `horizonDays` and `weight` (0-10, relative project priority; 0 = never auto-run). A type gives sensible defaults. Backlog items carry `impact` (expected improvement of the goal metric in goal units), `confidence` (0.1-1) and `effort` (S/M/L). ORBIT ranks by `weight x log1p(impact / target) x confidence / effort`, so projects with different metrics compete only through the owner's weights and an inflated estimate buys little. Items without a goal keep the legacy `depositImpact` order.

Goals come from the owner (`/orchestrator autonomy goal`, or the `orchestra_goal` tool in a direct turn) or from an optional installation file `<DATA_DIR>/autonomy.json`; nothing about any particular owner's projects is built in:

```json
{
  "goals": { "default": { "type": "velocity" }, "projects": { "my-project": { "type": "revenue", "metric": "MRR", "unit": "USD", "target": 500, "weight": 3 } } },
  "night": { "from": "23:00", "to": "08:00", "tz": "Europe/Berlin", "maxRuns": 6, "minScore": 0 },
  "intake": { "reports": false, "checks": true },
  "summary": { "at": "21:00", "tz": "Europe/Berlin" },
  "schedule": "night"
}
```

Invalid fields are dropped one by one and listed in `/orchestrator autonomy goals`. `ORBIT_AUTONOMY_CONFIG` may point to another file only inside the same data dir.

## Daily summary

Once a day, at 21:00 in your time zone (`QUOTA_DISPLAY_TZ` or `OWNER_TZ`, UTC+3 without them), one message of up to 500 characters: what is ready, what broke, what waits for your choice. It leaves out results the orchestrator already told you about and backlog results an earlier digest covered. A day without news sends nothing; during a night shift its own summary comes instead. `/orchestrator autonomy summary HH:MM|on|off` changes it.

## What became of a work

A delegated report ends with a ready `orchestra_usage` call for the orchestrator. Two cases are marked without it: the reported commit reached the default branch (accepted), and your short verdict, such as "good" or "redo it", written in the session's own topic or as a Telegram reply to the orchestrator's message about that report. When two sessions reported the same commit, when a message quotes no single report, or when the session is working again, nothing is marked.

## Automatic intake and safety

- By default the backlog holds only what you or the orchestrator added, and real questions for you: a "Needs decision" line that asks something, or `ORBIT_FOLLOWUP` of the kind `decision`. Risks, remarks and next steps stay in the report; merging and releasing go through approvals. An unanswered question leaves the list after seven days. `/orchestrator autonomy cleanup` cancels the open proposals collected before, after saving the full list under `<DATA_DIR>/backlog-cleanup/`; `cleanup undo` brings them back. Questions for you are not touched.
- With `"intake": { "reports": true }`: a delegated or backlog result's "Not done", "Needs decision", "Next steps", "Blocked" sections and explicit `ORBIT_FOLLOWUP {"title","brief","kind"}` lines become **proposals** (at most two per report, de-duplicated, five per project per day, expire after seven days). A proposal never runs until the owner accepts it (`/orchestrator autonomy accept <id>` or a direct turn); the heartbeat planner cannot accept it. A turn started by one of the orchestrator's own timers may read the backlog and add proposals, nothing more.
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
