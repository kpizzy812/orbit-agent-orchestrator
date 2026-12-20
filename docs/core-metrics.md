# Read-only Investment Core metrics

This opt-in connector is available to the orchestrator of a dedicated bot or the shared gateway's admin worker. It is not available in shared client workers. It reads aggregate metrics only; it does not hold a Core admin session, access the Core database, or issue actions against Core.

## Configure both services

1. In Investment Core, enable `GET /api/metrics/orbit` with its dedicated read-only bearer and an explicit `ORBIT_METRICS_PROJECTS` allowlist. Use `ORBIT_METRICS_TOKEN_FILE` to supply the Core credential from a secret mount or systemd `LoadCredential=`. Keep the route on an authenticated private service hop. Do not reuse the app's auth or admin credentials.
2. In the bot's operator configuration, set `ORBIT_CORE_METRICS_URL` to the Core **origin** (HTTPS or HTTP on literal loopback/localhost). Set `ORBIT_CORE_METRICS_TOKEN_FILE` to an absolute path where the bot service can read the matching mounted credential. Mount it outside project workspaces, keep its file permissions restricted, and do not place the bearer value in `.env`, a URL, a prompt, or a command line. The agent environment does not receive it; a fully trusted shell running as the same service user is not an OS security boundary. To rotate it, update both service credentials and reload the Core process following the normal approval process. Operators must also disable header logging on any proxies in this hop.
3. Enable the orchestrator. Each leader turn sees an abbreviated, timestamped summary of visible projects; `orchestra_metrics` with a `project` slug gives the exact numbers, both comparison windows and anomaly details. Without a project it returns a portfolio summary. CLIs without MCP can call `{"action":"metrics","project":"demo-game"}` over the existing authenticated tool bridge. Tool errors contain no upstream body, connection details, or credential. Core aggregates enter the configured leader's model context; use private mode for projects whose data must not go to a cloud model. The connector uses the Core slug as the privacy-policy key: match project folder names to Core slugs and do not give the bearer access to another owner's projects.

`day`/`week` are trailing 24h/7d UTC half-open intervals, compared with the immediately preceding intervals of equal duration. Amounts are exact decimal strings in the explicit project currency, including deltas. Cash-flow events use credited deposits and completed payouts, not initiated payments or unclaimed balances. The signup-to-first-deposit denominator is a full signup cohort with 24h follow-up: its dates are shifted one day earlier than the cash-flow interval and are included in `funnel`. D1/D7 use qualifying gameplay on UTC calendar day 1/7 after signup. `matureRetention` gives equal-length signup cohorts shifted back by 2/8 days so both intervals have fully elapsed, with their actual cohort dates; `retention` shows only the already eligible players in the unshifted interval. `null`, an empty cohort, a stale snapshot and zero are different states. Untracked sources (such as visits or whether a balance-funded purchase came from previously earned income) are not inferred. No player or payment IDs are returned.

ORBIT requires the Core audience marker `real-players-v1` for current and historical reports. Older unfiltered responses are unavailable, never a fallback for real-player totals. Project-specific exclusions are maintained in Core, not in the bot.

The bot refreshes at most once a minute, serves recent cached data as stale after a failed refresh, and stops showing it after ten minutes. It does not derive new alerts from stale or missing data. No anomaly is emitted before the first private owner `/feature_launch` confirmation for the exact project. Subsequent feature releases do not reset this clock. For conversion and outflow both comparison windows must start at or after launch (including the one-day conversion lag). Latest signals also appear separately in the leader context, and new episodes are sent privately to the Telegram owner (not to a forum and not as a request to execute anything):

- No credited deposits for `ORBIT_CORE_INACTIVITY_HOURS` (default 12, 1–168) since launch or the last real-player credit, whichever is later.
- Mature signup-to-first-deposit conversion drops by at least 40% relative and 5 percentage points absolute, with at least 20 eligible signups in both daily cohorts.
- Net 24h outflow is positive and its increase over prior nonnegative outflow is at least half the previous 24h's deposit volume (which must be nonzero).

These are triage signals, not proof of a regression or justification to change anything automatically.

## Measure a feature rollout

Create a `/memory decision …` card in the exact project scope. After the feature has actually reached users, confirm the rollout in the bot's **private owner chat**:

```text
/feature_launch <core-slug> <decision-id> <launch-reference> [UTC timestamp]
```

Use a stable non-secret launch reference (for example `release-42:checkout-v2`). An omitted timestamp uses the confirmation time; pass the actual effective timestamp if different. A successful build, task or service restart alone does not confirm rollout, and launches outside this workflow are not auto-discovered. Repeating the same reference for a decision is idempotent and does not change the anchor.

ORBIT links comparisons to the decision and checks both equal-length windows, `[launch−window, launch)` and `[launch, launch+window)`, once complete. Financial and signup counts do not wait for the rest: the signup-to-deposit funnel and D1/D7 are read independently after an additional 1/2/8 days respectively, with their signup cohorts aligned to the original windows. A seven-day post-launch D7 comparison therefore matures 15 days after launch. Unavailable data is retried and eventually marked unavailable rather than converted to zero. Historical as-of aggregates can reflect corrections to Core data. Read the status with `/memory show ID` in that project's private scope, or ask the orchestrator to call `orchestra_metrics_journal` with the project and decision ID. These are observational comparisons, not causal estimates; concurrent rollouts, seasonality and incomplete adoption can move the same metrics.
