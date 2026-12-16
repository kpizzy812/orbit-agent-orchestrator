# Releasing a version

Orbit installs notify their admin when the upstream repository has a newer **GitHub Release** than the local `package.json` version. The notice only works if the release is published the way described here.

## How it works

- The single source of truth is `version` in `package.json`; the git tag is `vX.Y.Z` (same number).
- Every install asks `GET https://api.github.com/repos/<repo>/releases/latest` at start and once a day (anonymous, nothing about the install is sent). `<repo>` is `ORBIT_UPDATE_REPO`, default `kpizzy812/orbit-agent-orchestrator`.
- `releases/latest` ignores drafts and pre-releases, so tagging alone does nothing: **a published (non-draft, non-prerelease) release is what triggers the notice.**
- The release body becomes the changelog in the Telegram message (first ~900 chars), so write it for users.
- One Telegram message per version; the Mini App shows a banner until the install is updated.

## Steps

1. Make sure `main` is green (`npm run check && npm test`).
2. Edit `CHANGELOG.md`: rename `## [Unreleased]` to `## [X.Y.Z] - YYYY-MM-DD` and add a fresh empty `## [Unreleased]` above it.
3. Bump the version, commit and tag in one go (SemVer: patch = fixes, minor = features, major = breaking config/state changes):

   ```bash
   npm version minor -m "Release %s"   # updates package.json + package-lock.json, commits, tags vX.Y.Z
   ```

   Commit the changelog edit first (or `git add CHANGELOG.md` before `npm version`, which commits only the version files).
4. Push the commit and the tag: `git push origin main --follow-tags`.
5. Publish the release with the changelog section as the body:

   ```bash
   V=$(node -p "require('./package.json').version")
   awk -v v="$V" '$0 ~ "^## \\["v"\\]" {p=1; next} /^## \\[/ {p=0} p' CHANGELOG.md > /tmp/notes.md
   gh release create "v$V" --title "Orbit $V" --notes-file /tmp/notes.md
   ```

   Pre-release candidates: add `--prerelease`; they will not notify anyone.
6. Check: `curl -s https://api.github.com/repos/kpizzy812/orbit-agent-orchestrator/releases/latest | grep tag_name`.

Never delete or rewrite a published tag: installs that already saw the version would not be notified about the replacement.

## For fork owners

Point `ORBIT_UPDATE_REPO=you/your-fork` at your own repository to notify your users instead, or set `ORBIT_UPDATE_CHECK=off`.
