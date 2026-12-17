#!/bin/sh
# Run inside the staged static root. Keep relative module imports inside one
# content-addressed directory, even when only a deeply nested import changed.
set -eu
export LC_ALL=C
set -- index.html call.html keys.html *.css *.js
# Optional language overlays (locales/*.js) are hashed and versioned with everything else.
for file in locales/*.js; do [ -e "$file" ] && set -- "$@" "$file"; done
manifest=$(sha256sum "$@")
digest=$(printf '%s\n' "$manifest" | sha256sum)
assets="assets/${digest%% *}"
mkdir -p "$assets"
for file in "$@"; do mkdir -p "$assets/$(dirname "$file")"; cp "$file" "$assets/$file"; done
for entry in index.html call.html keys.html; do
  sed -E "s@(src|href)=\"/([a-zA-Z0-9._-]+\.(js|css))\"@\1=\"/$assets/\2\"@g" "$assets/$entry" > "$entry"
  cp "$entry" "$assets/$entry"
done
