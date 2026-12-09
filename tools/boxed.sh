#!/usr/bin/env bash
# Runs a command from this checkout in a macOS sandbox: tools/boxed.sh <command...>
#
# The loop runs code that agents wrote, such as tests, with nobody watching. In here that code
# reaches no network but loopback, no credentials and no other repository, and it writes only to
# this checkout and the temp folders.
# Chrome and file events do not work in Claude Code's own sandbox, so agents use this one for them.
set -euo pipefail

cd "$(dirname "$0")/.."
here=$(pwd -P)
home=$(cd ~ && pwd -P)
# A worktree's .git is a file that names the clone, and the other repositories are next to that.
clone=$here
if [[ -f .git ]]; then
	clone=$(sed -n 's|^gitdir: \(.*\)/\.git/worktrees/.*|\1|p' .git)
fi

# Things that run outside the sandbox: hooks, settings, scripts, and whatever is first on PATH.
source tools/project.sh
locked=
for path in "${UNWRITABLE[@]}"; do
	locked+="(subpath (string-append (param \"HERE\") \"/$path\"))"
done
shared=
for path in "${SHARED[@]}"; do
	shared+="(subpath (string-append (param \"CLONE\") \"/$path\"))"
done

# The loop publishes the output of failed checks.
for name in $(compgen -e | grep -iE 'token|key|secret|password|auth'); do
	unset "$name"
done

# Later rules win, but only among rules for the same operation.
profile='
(version 1)
(allow default)
(deny network-outbound)
(allow network-outbound (remote ip "localhost:*"))
(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc"))
(deny file-write*)
(allow file-write* (subpath "/private/tmp") (subpath "/private/var/folders") (subpath "/dev"))
(deny file-read-data file-write* (subpath (param "SIBLINGS")))
(allow file-read-data file-write* (subpath (param "HERE")))
(allow file-read-data '"$shared"')
(deny file-write* '"$locked"')
(deny file-read* file-write*
  (subpath (string-append (param "HOME") "/.ssh"))
  (subpath (string-append (param "HOME") "/.aws"))
  (subpath (string-append (param "HOME") "/.config/gh"))
  (subpath (string-append (param "HOME") "/.claude"))
  (subpath (string-append (param "HOME") "/Library/Keychains")))
'
# perl's alarm survives exec, and macOS has no timeout command.
exec perl -e 'alarm shift; exec @ARGV' "${BOXED_LIMIT:-900}" \
	sandbox-exec -D "HERE=$here" -D "CLONE=$clone" -D "SIBLINGS=$(dirname "$clone")" -D "HOME=$home" -p "$profile" "$@"
