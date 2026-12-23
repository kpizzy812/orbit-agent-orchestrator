# Next features: comparison, ranking and task split

Status: research of 2026-12-23. Feature 1 is implemented on branch `orbit/killer-1`; the rest are proposals.
Links to vendor pages are left out: the privacy lint allows only a fixed list of hosts.
"Not found" means the public pages read for this note do not mention it, not that it does not exist.

## 1. Where ORBIT stands

| Pain | ORBIT today | Others | Verdict |
|---|---|---|---|
| Several vendors in one place | Claude Code, Codex, Gemini CLI, Antigravity, custom CLIs | [ccgram](https://github.com/OmidS/ccgram) and [takopi](https://github.com/banteg/takopi) also run several CLIs; vendor clouds run their own agent | on par with Telegram bots, ahead of vendor clouds |
| Subscription limits | paused sessions resume in waves, several Claude accounts, usage forecast | [fleet](https://github.com/sand0vvv/fleet) shows limits; automatic failover not found on the pages read | ahead |
| Memory and goals | goals, lessons, owner decisions, project card | not found in ccgram, takopi, fleet; OpenClaw keeps memory in Markdown files | ahead |
| Approvals of outward actions | separate single-use approvals, batch digest, evidence check | ccgram and Remote Control forward the CLI's own permission prompts and questions as buttons | ahead on push/deploy, **behind** on the CLI's own prompts |
| Status across sessions | per-topic status, `/status` is about the server | Remote Control and Claude Code cloud sessions have a session list; ccgram has `/sessions` | was behind, closed by `/inbox` |
| Bringing parallel work together | worktrees, review card for ready branches | cloud sessions end in a PR; no merge step found in ccgram, takopi, fleet | open gap for everyone in Telegram |
| Proof that it works | evidence check of files and commits for delegated work | Cursor agents run the software and attach demos; Codex cloud keeps environments between devices | **behind** |
| Response speed | tap to screen about 60 ms with 8 sessions (`docs/responsiveness.md`) | no comparable figures published | good, keep measuring |
| Voice | voice in and out, live call | ccgram, takopi, fleet: voice input | ahead |
| First run | `setup`, `doctor`, sign-in through the bot; the owner still needs a bot token, an ID and a CLI login | takopi has a setup wizard; cloud products need only an account | behind cloud products by nature, can be shorter |

## 2. Ranking

Value: new user / owner of many sessions, 1-5. Effort: S up to a day, M a few days, L a week or more of human work.

| # | Feature | Value | Effort | Main risk | How to check |
|---|---|---|---|---|---|
| 1 | **Inbox** `/inbox`: one screen of what needs you (done) | 4 / 5 | M | a wrong "question" guess | share of rows closed by a reply; time from a question to the answer |
| 2 | **Proof card**: after a coding task the bot itself reports the diff, which test commands really ran and their exit codes, with *Diff*, *Fix it*, *Accept* | 5 / 5 | M | each CLI reports commands differently; a green card must never overclaim | recorded event streams of every CLI; a run without tests must say "not checked" |
| 3 | **Merge desk** `/merge`: ready branches, predicted conflicts between them and with main, one tap to assemble a local integration branch | 2 / 5 | M | a clean text merge can still break behaviour | fixture repositories with known conflicts; main and remotes must stay byte-identical |
| 4 | **Prompts as buttons**: the CLI's own questions and permission prompts become Telegram buttons | 5 / 3 | M | a prompt that expires while the owner sleeps; must fail closed | fake CLI that asks, times out, gets a late tap |
| 5 | **Undo a turn**: a snapshot before each turn and one button to return the files | 4 / 4 | M | losing the owner's own edits made meanwhile | property tests: undo only when nothing changed since |
| 6 | **Continue on another agent** at a limit, with a short handover of the session | 3 / 5 | M | context leak from a private project; quality drop | handover contains the goal, state and next step; the privacy policy refuses sealed projects |
| 7 | **First result in five minutes**: installer plus `/demo` that fixes a bug in a sample repository | 5 / 1 | S-M | keeping the installer safe on many systems | clean containers; time from install to the first reply |
| 8 | **Duel**: one task to two agents in two worktrees, side-by-side proof cards, pick one | 3 / 3 | M | doubles the subscription use | needs 2 and 3 first; the usage forecast is shown before the start |

Order: 2 next, then 4 (a new user meets both in the first hour), 3 for many parallel sessions.

## 3. Independent tasks

Each task owns its files. `src/bot/bot.mjs` and the locale catalogs are shared, so a task delivers its module, its own
catalog file `src/locales/ru/<feature>.mjs` and a short "wiring" list; one integrator connects them in order.
The Mini App, `orchestra.mjs` and the gateway are out of scope of all three.

### A. Proof card
- A1 collector: `src/agents/run-evidence.mjs`, `test/run-evidence.test.mjs`, `test/fixtures/run-evidence/`. Turns the event
  stream of each CLI into `{commands: [{kind: test|build|lint, command, exitCode}]}`. Unknown stays unknown.
- A2 card: `src/bot/proof-card.mjs`, `test/proof-card.test.mjs`. Input: the A1 shape and a git diff summary; output: text and buttons.
- Contract between A1 and A2 is the shape above, so they can run in parallel.

### B. Prompts as buttons
- B1 bridge: `src/agents/cli-prompts.mjs`, `test/cli-prompts.test.mjs`. Parses a CLI's question or permission request and writes the
  answer back; deny on timeout, restart or a second answer.
- B2 cards: `src/bot/prompt-card.mjs`, `test/prompt-card.test.mjs`. Renders `{id, kind, text, options}`, validates the tap (owner,
  chat, single use). An open prompt is one more source of the inbox "needs you" list.

### C. Merge desk
- C1 engine: `src/agents/merge-desk.mjs`, `test/merge-desk.test.mjs`. `git merge-tree` over ready branches: conflicts with main and
  between pairs, a suggested order, an integration branch built without touching any checkout. Never pushes, never moves main.
- C2 screen: `src/bot/merge-view.mjs`, `test/merge-view.test.mjs`. Rows, conflict details, *Assemble*, *Give conflicts to an agent*.

## 4. Known limits of the inbox

- "Read" is inferred from the owner's reaction; Telegram gives bots no read receipts.
- A question is recognised by the closing question mark, so "tell me which one you prefer." is listed as a result.
- Voice calls and shortcut answers are not listed; delegated work reports to the orchestrator.
- The Mini App does not show the inbox yet.
