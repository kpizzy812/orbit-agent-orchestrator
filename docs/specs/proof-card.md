# Proof card

Status: shipped; `src/bot/bot.mjs` is wired and `test/proof-card-wiring.test.mjs` drives the real bot process.

## What the owner sees

A coding task ends in one message instead of a long reply:

1. a verdict in one line;
2. what changed, quoted from the reply and marked as the agent's words;
3. **Facts**: checks with their exit codes, changed files, the commit and whether it left this machine, delivered screenshots;
4. **Not checked**: what nobody proved;
5. **From you**: the agent's question and the open decisions;
6. two folded blocks: details (files, commands, commits) and the full reply.

A reply that does not fit into the message is sent first, as today, and the card follows. A conversation without file changes and
without checks has no card.

| Verdict | Condition |
|---|---|
| 🟢 tests passed | a test command returned its own exit code 0, nothing was edited after it, no other check is failed or unclear, git is readable |
| 🟡 partly checked | something passed, but one of the conditions above is missing |
| ⚪ not checked | no visible result of any check |
| 🔴 does not add up | a check failed and was not repeated successfully, the run failed, or a claim in `ORBIT_EVIDENCE` is false |

Buttons: *Fix it* or *Run the checks* (a prompt into the same session), *Accept* (bookkeeping only: it never pushes, merges or
deploys), *What changed* (the patch of exactly the files on the card, without files that may hold secrets), *Commit* (GitHub, only
after a push).

## Where the facts come from

- Commands: the event stream of the CLI (`src/agents/run-evidence.mjs`), never the reply.
- Files: git and file times, compared with a snapshot taken before the run, so the owner's earlier edits are not counted.
- Commit, files and deliveries named in `ORBIT_EVIDENCE`: the existing `critique()`.
- Screenshots: Telegram message IDs.

## Known limits

- Agents like `npm test | tail`: the exit code then belongs to `tail`, and the card says so. The runner's own summary is shown, but
  it gives 🟡 at most. The rules the bot adds to every agent run ask for checks without a pipe.
- Gemini CLI does not report an exit code of zero, so its checks never turn green.
- The event shapes of Claude Code and Antigravity were recorded from real runs. Codex and Gemini CLI fixtures were written by hand:
  check one real run of each before the release.
- An edit made by the same shell command after its test (`npm test && npm run format`) is not noticed.
- Two sessions in one folder: the card cannot tell whose edits it shows, and says so.
- A custom CLI with plain text output has no command facts.
- Helpers inside Codex and Antigravity are not visible in the stream.
