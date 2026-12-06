#!/bin/bash
# Installs JS dependencies in Claude Code cloud sessions only. Does nothing locally.
# Skips the install while package.json files, the lockfile and this script are unchanged.

if [ "$CLAUDE_CODE_REMOTE" != "true" ]; then
  exit 0
fi

cd "$CLAUDE_PROJECT_DIR" || exit 1
hashes=node_modules/.cloud-install.sha256
inputs=$(ls scripts/cloud-install.sh package.json bun.lock bun.lockb packages/*/package.json 2>/dev/null)

if ! sha256sum --check --status "$hashes" 2>/dev/null; then
  rm -f "$hashes"
  # Bun can have trouble fetching packages through the cloud proxy; fall back to npm.
  if bun install || npm install; then
    mkdir -p node_modules
    sha256sum $inputs > "$hashes" || rm -f "$hashes"
  else
    echo "cloud-install: dependency install failed" >&2
  fi
fi

exit 0
