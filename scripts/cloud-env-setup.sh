#!/bin/bash
# Paste this into the cloud environment's "Setup script" box (not run from the repo).
# Runs as root on Ubuntu 24.04 before Claude starts; keep it under ~5 minutes so it gets cached.
set -e

# Bun is preinstalled; make sure it's recent enough for bun:sqlite, Bun.TOML and --compile.
(bun upgrade || true) &

# uv and Python 3 are preinstalled; make sure uv is current and a Python 3.12 is available
# for kernel and project-environment tests.
(uv self update || pip install -U uv || true; uv python install 3.12 || true) &

# GitHub CLI for PR labels and comments (usually preinstalled; install if missing).
(command -v gh >/dev/null || (apt-get update -qq && apt-get install -y -qq gh)) &

wait
