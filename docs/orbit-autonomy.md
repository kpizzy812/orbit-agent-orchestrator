# ORBIT autonomy

Autonomy is off by default. From the owner DM or the orchestrator topic, run `/orchestrator autonomy on`. Use `/orchestrator autonomy status` for recent objectives and `/orchestrator autonomy off` to stop new background runs. Work already in progress is not interrupted.

## Backlog and decisions

Ask ORBIT to add an objective in ordinary language, e.g. “Add a local test for the first-deposit signup flow in the demo project; estimate five additional deposits over seven days.” The leader tools are:

- `orchestra_backlog_add`: `project`, `title`, `brief`, `depositImpact` (estimated additional deposits in the next seven days); optional `dependsOn` (same-project IDs), `agent`, or `session` (an idle session in its own registered worktree).
- `orchestra_backlog_list`, `orchestra_backlog_update`: inspect or edit objectives. Use `status: "todo"` to explicitly retry a blocked item after checking what happened to its previous run. `orchestra_backlog_next` starts the next eligible item when autonomy is on.
- `orchestra_decision`: record `project`, `decision`, `why`, `metric` (include the baseline and period), `expected` and `checkAt` (Unix milliseconds); optionally link `itemId`. To record a comparison, pass `id`, `actual`, `evidence` and `lesson`. `orchestra_journal` with `due: true` lists forecasts awaiting evidence. The journal stores the difference between observed and expected values. ORBIT does not assume a metrics integration or invent unknown actuals.

The heartbeat runs on the bot's existing timer, at most once every two minutes. It respects project visibility, executor quota, dependencies and pending folder approvals. It starts at most one objective per tick, with one active backlog item per project and two overall. Isolated Git worktrees are required; a missing or unconfirmed run is not retried blindly. Idle planning passes (up to one per six hours) recall project goals, prior results and due forecasts. The planner can suggest a missing local step by adding one item, but cannot delegate directly or request an approval. Routine ticks and raw background replies stay quiet; missing runs, evidence mismatches and possibly stalled sessions are surfaced in a rate-limited summary.

## Evidence and reviews

Delegated workers can append one `ORBIT_EVIDENCE` line with JSON: `files` (workspace-relative paths), `commit` (full local HEAD object ID), and `sent` (basenames acknowledged by the bot's Telegram file-send route). `{}` means there is no artifact to check. The deterministic critic distinguishes local presence, a local commit and a Telegram API receipt from unsupported claims. It does not certify tests, remote state, authorship, or that someone read a message. The ordinary result outbox carries the verdict to the leader; backlog outcomes are persisted before they appear in status or on a card.

Verified local branches are collected for at least five minutes and offered in one Telegram/Mini App card with up to five exact branch/commit pairs. A click records acceptance for review only. If any branch changes before the click, none are accepted. It does not merge, push, publish or deploy anything; these actions still require separate explicit approval. The backlog's local-work rules and bot routing are not a replacement for the executor's own sandbox.
