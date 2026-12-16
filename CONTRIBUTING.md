# Contributing

Thanks for helping! Pull requests from anyone are welcome, and your commits, reviews and authorship stay in the history.

## Getting started

```bash
git clone https://github.com/kpizzy812/orbit-agent-orchestrator orbit-agent-orchestrator && cd orbit-agent-orchestrator
npm ci
npm run check     # syntax check of every shipped script
npm test          # node:test, no network or Telegram needed
npm run privacy   # blocks tokens, chat IDs, personal hosts and paths
```

Node.js ≥ 22.13. There are no runtime npm dependencies; Python is only needed for the optional voice tests.

## Flow

1. For anything bigger than a small fix, open an issue first so we agree on the direction.
2. Fork, branch from `main`, keep the change focused (one topic per PR).
3. Add or update a test next to the code you change (`test/<module>.test.mjs`).
4. Make sure `npm run check`, `npm test` and `npm run privacy` pass; CI runs the same on your PR.
5. Describe the user-visible effect in the PR. A maintainer reviews and merges (merge or squash); your authorship is kept.

## Code layout

See the layout in the [README](README.md#repository-layout). Code lives in `src/<module>/`; runtime state (`.env`, `data/`, `tmp/`) stays at the repository root and is git-ignored. Import shared paths from `src/paths.mjs` instead of computing them from `import.meta.url`.

## Translations

The code base is English: code, comments, docs, tests and every user-facing string in code. Russian ships as a regular locale (`ORBIT_LANG=ru`). Wrap text that people read in `t('English text {name}', { name })` (`src/i18n.mjs`); the English text is the key, so nothing else is needed for English. Language-specific word lists and regexes go through `data('area.name', englishValue)`. To add a language, create `src/locales/<lang>/<area>.mjs` with `export default { 'English text': 'translation' }` and run with `ORBIT_LANG=<lang>` (add the code to `LOCALES` in `src/i18n.mjs`). `npm run privacy` rejects non-English text outside `src/locales/<lang>/`, `test/<lang>/` and `docs/<lang>/`.

## Rules

- No new runtime dependencies without discussion; `runner/orbit-runner.mjs` must stay dependency-free.
- Never start processes through a shell with user-controlled text; pass argument arrays.
- Never commit secrets, chat IDs, personal domains or paths. `npm run privacy` enforces it.
- Keep user-facing defaults safe: deny by default, loopback bindings, explicit approvals for outward actions.
- Security issues: do not open a public issue, see [SECURITY.md](SECURITY.md).
- By contributing you agree that your work is released under the [MIT license](LICENSE) and you follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## For maintainers: how upstream stays in sync

This repository is built from a private working tree with `scripts/export-public.mjs`. The first publication was one clean commit; after that it is an ordinary repository. Merged PRs are ported back to the private tree by the maintainers. Updates flow the other way as ordinary commits via `export-public.mjs --sync <clone>`: files changed here are never overwritten, and if the same file changed on both sides the sync stops and reports it instead of guessing.
