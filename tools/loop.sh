#!/usr/bin/env bash
# Builds the open items in BACKLOG.md one at a time, unattended. See docs/LOOP.md.
#
# Each item goes to sde, then checks, then reviewer, then CI, then main. Items marked (spec) go to
# planner first. Every role is a fresh `claude -p` that can only edit files. This script runs the
# checks, reads the verdict, commits, pushes, and merges, so no agent needs GitHub access.
# An item that fails MAX_FAILS rounds is blocked, and items that need it wait.
# Labels and comments on the pull request show all this on GitHub. They are never read back.
#
# Work happens in a clone next to this checkout, and the backlog is read from main on GitHub, so
# this checkout is never touched. State lives in .loop/. Stop with ctrl-c and run again to resume.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd -P)
CLONE=${LOOP_CLONE:-$ROOT-loop}
STATE=$ROOT/.loop
RETRY_WAIT=${LOOP_RETRY_WAIT:-1800}
CI_POLL=${LOOP_CI_POLL:-15}
CI_POLLS=80
MAX_FAILS=4
MAX_RETRIES=24
SESSION_LIMIT=7200
NET_WAIT=${LOOP_NET_WAIT:-60}
# Agents may not change what judges or runs them.
PROTECTED=(tools scripts .claude .github docs/LOOP.md)
# Where a pull request stands. Exactly one of these is set.
LABELS=(loop:needs-review loop:changes-requested loop:approved loop:needs-human)
# These run outside the sandbox too: git hooks, PATH, and the autoformat hook's prettier.
# Keep in step with tools/boxed.sh.
UNWRITABLE=("${PROTECTED[@]}" .git .venv node_modules/.bin/prettier)

# For the agents and the checks alike.
export PATH="$CLONE/.venv/bin:$PATH"
export MPLCONFIGDIR=$CLONE/.nb/mpl                                # a font cache outside it is rebuilt on every import
export BUN_INSTALL_CACHE_DIR=$CLONE/node_modules/.cache/bun-install # the default is outside the sandbox
export NB_SHOTS_CHROME_ARGS=--no-sandbox                          # Chrome cannot nest its sandbox in ours
export GIT_OPTIONAL_LOCKS=0                                       # agents cannot write to .git

die() {
	echo "loop: $*" >&2
	exit 1
}

log() {
	echo "$(date '+%m-%d %H:%M') $*" | tee -a "$STATE/log"
}

# Hooks stay off because the clone holds files that agents wrote.
in_clone() {
	git -C "$CLONE" -c core.hooksPath=/dev/null "$@"
}

# Tells the owner, who gets nothing from GitHub because the loop acts as them.
notify() {
	osascript -e 'on run argv' -e 'display notification (item 1 of argv) with title "nb loop" sound name "Glass"' -e 'end run' "$1" >/dev/null 2>&1 || true
}

online() {
	curl -sf -m 10 -o /dev/null https://github.com
}

# Succeeds after waiting out an outage. Fails at once when there is none.
outage() {
	online && return 1
	log "the network is down, waiting for it" >&2
	until online; do sleep "$NET_WAIT"; done
	log "the network is back" >&2
}

# Repeats a GitHub step until it works, over about five hours. Outages do not count. Passes on a
# return of 2.
patiently() {
	local try code
	for ((try = 1; try <= MAX_RETRIES; try++)); do
		code=0
		"$@" || code=$?
		((code == 0 || code == 2)) && return "$code"
		if outage; then
			try=$((try - 1))
			continue
		fi
		log "'$*' failed (try $try), waiting $((NET_WAIT * try))s" >&2
		sleep $((NET_WAIT * try))
	done
	return 1
}

# gh finds the repository from the folder it runs in.
hub() {
	(cd "$CLONE" && gh "$@")
}

# --- backlog ---------------------------------------------------------------------------------

# One line per item that has a slug: "open|done <slug> spec|- <slugs it needs>".
items() {
	in_clone show origin/main:BACKLOG.md | awk '
		function flush() {
			if (text == "") return
			needs = ""
			if (match(text, /deps: [a-z0-9, -]+/)) {
				needs = substr(text, RSTART + 6, RLENGTH - 6)
				gsub(/,/, " ", needs)
				if (needs ~ /^none *$/) needs = ""
			}
			split(text, part, "`")
			print (text ~ /^- \[x\]/ ? "done" : "open"), part[2], (text ~ /^- \[.\] `[a-z0-9-]+` \(spec\)/ ? "spec" : "-"), needs
			text = ""
		}
		/^- \[[ x]\] `[a-z0-9-]+`/ { flush(); text = $0; next }
		/^  / && text != "" { sub(/^ +/, " "); text = text $0; next }
		{ flush() }
		END { flush() }'
}

check_backlog() {
	local all known state slug kind needs need
	all=$(items)
	known=$(awk '{ print $2 }' <<<"$all")
	[[ -z $(sort <<<"$known" | uniq -d) ]] || die "BACKLOG.md uses a slug twice: $(sort <<<"$known" | uniq -d)"
	while read -r state slug kind needs; do
		for need in $needs; do
			grep -qxF -- "$need" <<<"$known" || die "BACKLOG.md: $slug needs '$need', which is not an item"
		done
	done <<<"$all"
}

# Prints "<slug> <spec|->" for the item to work on: the one in progress, else the first ready one.
next_item() {
	local all open state slug kind needs need ready
	all=$(items)
	open=$(awk '$1 == "open" { print $2 }' <<<"$all")
	while read -r state slug kind needs; do
		[[ $state == open ]] || continue
		case $(stage "$slug") in todo | blocked) ;; *) echo "$slug $kind" && return ;; esac
	done <<<"$all"
	while read -r state slug kind needs; do
		[[ $state == open && $(stage "$slug") == todo ]] || continue
		ready=1
		for need in $needs; do
			if grep -qxF -- "$need" <<<"$open"; then ready=; fi
		done
		[[ -z $ready ]] || { echo "$slug $kind" && return; }
	done <<<"$all"
}

# One word per item: todo, planned, built, approved, blocked. A merged item is ticked on main.
stage() {
	cat "$STATE/$1.stage" 2>/dev/null || echo todo
}

set_stage() {
	echo "$2" >"$STATE/$1.stage"
}

# --- agents ----------------------------------------------------------------------------------

write_settings() {
	jq -n --arg clone "$CLONE" --arg siblings "$(dirname "$CLONE")" '$ARGS.positional as $locked | {
		# Git refuses to run when ~/.gitconfig links into a folder the sandbox blocks.
		env: { GIT_CONFIG_GLOBAL: "/dev/null" },
		permissions: {
			allow: ["Bash(tools/boxed.sh bun run shots)"],
			deny: (["WebFetch", "WebSearch", "Read(~/.ssh/**)", "Read(~/.aws/**)", "Read(~/.config/gh/**)"]
				+ ($locked | map("Edit(/\($clone)/\(.))", "Edit(/\($clone)/\(.)/**)")))
		},
		sandbox: {
			enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false,
			# Chrome cannot start in this sandbox. boxed.sh brings its own.
			excludedCommands: ["tools/boxed.sh bun run shots"],
			filesystem: {
				denyRead: [$siblings, "~/.ssh", "~/.aws", "~/.config/gh"], allowRead: [$clone],
				denyWrite: ($locked | map("\($clone)/\(.)"))
			},
			network: { allowedDomains: ["registry.npmjs.org"], allowLocalBinding: true, allowMachLookup: ["com.apple.FSEvents"] }
		}
	}' --args "${UNWRITABLE[@]}" >"$STATE/settings.json"
}

# agent <slug> <role> <prompt> prints the final message. A crash, a usage limit, or a hang waits and
# retries, because none of them says anything about the work. Limits and outages end by themselves,
# so those are waited out however long they take.
agent() {
	local slug=$1 role=$2 prompt=$3 out try flags said
	case $role in
	writer) flags=(--model sonnet) ;;
	reviewer) flags=(--agent reviewer --model opus) ;;
	*) flags=(--agent "$role") ;;
	esac
	out=$STATE/$slug.$(date +%s).$role.json
	for ((try = 1; try <= MAX_RETRIES; try++)); do
		# perl's alarm survives exec, and macOS has no timeout command.
		if (cd "$CLONE" && perl -e 'alarm shift; exec @ARGV' "$SESSION_LIMIT" \
			claude -p "$prompt" "${flags[@]}" --permission-mode acceptEdits --settings "$STATE/settings.json" \
			--strict-mcp-config --output-format json </dev/null >"$out" 2>"$out.err") &&
			jq -e '.is_error == false' "$out" >/dev/null 2>&1; then
			jq -r '.result' "$out"
			return
		fi
		if outage; then
			try=$((try - 1))
			continue
		fi
		said=$(jq -r '.result // empty' "$out" 2>/dev/null | head -c 120) || said=
		log "$slug: $role did not finish (try $try), waiting ${RETRY_WAIT}s. $said See $out" >&2
		[[ $said != *"hit your"*limit* ]] || try=$((try - 1))
		sleep "$RETRY_WAIT"
	done
	log "$slug: $role failed $MAX_RETRIES times, stopping" >&2
	return 1
}

sde() {
	local slug=$1 task=$2
	agent "$slug" sde "$task

Nobody can answer questions during this run. Where the item is ambiguous, take the narrower reading and log it in CLAUDE.md's decisions log.
Create and change files with Write and Edit, not with shell heredocs, which are often refused here.
Before you finish, 'bun run typecheck', 'bun test' and 'python -m unittest discover kernel' must pass.
For a change to packages/web, add or update the scenes it affects in packages/web/test/scenes.ts and run 'tools/boxed.sh bun run shots' as a command of its own, with no pipe or redirect. Any other form fails here. Then open the PNGs in shots/ and compare them with docs/wireframes/ and DESIGN.md.
Leave git alone and leave the item's checkbox alone. The loop ticks, commits and merges." >/dev/null
}

# --- pull request ----------------------------------------------------------------------------

# Anyone can open a pull request from a fork whose branch has the same name.
pr_of() {
	hub pr list --head "loop/$1" --state open --json number,isCrossRepository --jq 'map(select(.isCrossRepository | not))[0].number // empty'
}

# publish <slug> <commit> pushes the commit, opens the pull request if there is none, and prints its number.
publish() {
	local slug=$1 number text title
	in_clone push -qf origin "$2:refs/heads/loop/$slug" || return 1
	number=$(pr_of "$slug") || return 1
	if [[ -z $number ]]; then
		text=$(in_clone show origin/main:BACKLOG.md | awk -v start="- [ ] \`$slug\`" 'index($0, start) == 1 { on = 1; print; next } on && /^  / { print; next } { on = 0 }')
		title=$(head -n1 <<<"$text" | sed -n 's/.*\*\*\(.*\)\*\*.*/\1/p' | tr -d '`' | sed 's/\.$//')
		comment "$slug" "Built by the local loop (docs/LOOP.md). Each review is a comment below. The backlog item:" <<<"$text"
		number=$(hub pr create --head "loop/$slug" --base main --title "${title:-$slug}" --body-file "$STATE/$slug.comment" | grep -oE '[0-9]+$') || return 1
		log "$slug: opened #$number" >&2
	fi
	echo "$number"
}

# comment <slug> <text> writes the text, then stdin in a fence, to a file that is fit to publish.
# The fence keeps package names such as @preact/signals from notifying anyone.
comment() {
	local details
	# LC_ALL=C because tail can cut a character in half, which sed refuses otherwise.
	details=$(tail -c 30000 | LC_ALL=C sed $'s/\x1b\\[[0-9;]*m//g' | LC_ALL=C sed "s|$CLONE/||g; s|$STATE/||g; s|$HOME|~|g")
	{
		echo "$2"
		[[ -z $details ]] || printf '\n````\n%s\n````\n' "$details"
	} >"$STATE/$1.comment"
}

# mark <number> <label> [comment file]
mark() {
	local others
	others=$(printf '%s\n' "${LABELS[@]}" | grep -vxF "loop:$2" | paste -sd, -)
	hub pr edit "$1" --add-label "loop,loop:$2" --remove-label "$others" >/dev/null || return 1
	[[ -z ${3:-} ]] || hub pr comment "$1" --body-file "$3" >/dev/null
}

# Puts a blocked item in front of the owner on GitHub. Its comment is already written.
flag() {
	local slug=$1 number
	number=$(pr_of "$slug") || return 1
	# Pushing a changed workflow would run it, so a protected change is never pushed.
	if in_clone diff --quiet origin/main...HEAD -- "${PROTECTED[@]}"; then
		number=$(publish "$slug" "$(in_clone rev-parse HEAD)") || return 1
	elif [[ -z $number ]]; then
		hub issue create --title "The loop needs you: $slug" --label loop:needs-human --body-file "$STATE/$slug.blocked" >/dev/null
		return
	fi
	mark "$number" needs-human "$STATE/$slug.blocked"
}

# --- one item --------------------------------------------------------------------------------

# Ticks the item and commits whatever the agent left.
commit_work() {
	local slug=$1 message=$2
	sed -i '' "s/^- \[ \] \`$slug\`/- [x] \`$slug\`/" "$CLONE/BACKLOG.md"
	in_clone add -A
	in_clone diff --cached --quiet || in_clone commit -qm "$message"
}

# block <slug> <why> [file with the details]
block() {
	local slug=$1 why=$2 details=${3:-}
	echo "$why${details:+, see $details}" >"$STATE/$slug.reason"
	set_stage "$slug" blocked
	log "$slug: blocked, $(cat "$STATE/$slug.reason"). The work is on loop/$slug in $CLONE"
	notify "$slug is blocked: $why"
	comment "$slug" "**The loop gave up on this item: $why.** Items that need it wait. Either finish and merge this, or improve the item in BACKLOG.md and run \`tools/loop.sh retry $slug\`." <"${details:-/dev/null}"
	mv "$STATE/$slug.comment" "$STATE/$slug.blocked"
	patiently flag "$slug" || log "$slug: could not be flagged on GitHub"
}

# failed_round <slug> <why> <file with the details> counts it. Returns 1 when the item is out of rounds.
failed_round() {
	local slug=$1 why=$2 details=$3 count
	count=$(($(cat "$STATE/$slug.fails" 2>/dev/null || echo 0) + 1))
	echo "$count" >"$STATE/$slug.fails"
	log "$slug: round $count of $MAX_FAILS failed, $why, see $details"
	((count < MAX_FAILS)) && return
	block "$slug" "$why" "$details"
	return 1
}

checks() {
	local command commands=("bun install --frozen-lockfile" "bun run typecheck" "bun test" "python -m unittest discover kernel")
	in_clone diff --quiet origin/main...HEAD -- packages/web || commands+=("bun run shots")
	for command in "${commands[@]}"; do
		echo "== $command"
		# Unquoted on purpose: each one is a command and its arguments.
		# shellcheck disable=SC2086
		"$CLONE/tools/boxed.sh" $command </dev/null 2>&1 || return 1
	done
}

# Prints the verdict, with paths relative to the repository because it is published.
review() {
	local slug=$1 last=$STATE/$1.verdict kind
	if [[ -f $last ]]; then
		kind="DELTA review of the backlog item \`$slug\` in BACKLOG.md. Changes since the last verdict: $(cat "$last.sha")..HEAD. The last verdict was:

$(cat "$last")
"
	else
		kind="FULL review of the backlog item \`$slug\` in BACKLOG.md."
	fi
	agent "$slug" reviewer "$kind
The whole change is origin/main...HEAD. If specs/$slug.md exists, it is part of the acceptance criterion, and so are the notes tagged [$slug] under '## Inbox' on origin/main.
The checks pass. If packages/web changed, shots/ holds fresh screenshots: open every PNG the change affects.
Reply in the verdict format from your instructions." | sed "s|$CLONE/||g; /^\`\`\`/d"
}

# Adds the verdict's follow-ups to the inbox, which is the last section of BACKLOG.md.
file_follow_ups() {
	awk '/^FOLLOW-UP:/ { on = 1; next } on && /^- \[/ { keep = 1; print; next } on && keep && /^  / { print; next } { keep = 0 }' "$1" >>"$CLONE/BACKLOG.md"
}

commit_message() {
	local slug=$1 text rules
	rules=$(sed -n '/^## The message/,/^## When/p' ~/.claude/skills/commit/SKILL.md 2>/dev/null | sed '$d')
	text=$(agent "$slug" writer "Write the commit message for 'git diff origin/main...HEAD', which builds the backlog item \`$slug\` in BACKLOG.md. Change no files. Reply with the message alone: no code fence and no commentary.

$rules") || return 1
	if [[ -z $text || $(head -n1 <<<"$text" | wc -c) -gt 80 ]] ||
		grep -qiE 'co-authored-by|anthropic|claude code|generated with|—|^```' <<<"$text"; then
		log "$slug: unusable commit message, using a plain one" >&2
		text="Build $slug"
	fi
	# Outside backticks, @media or @preact/signals notifies whoever has that name.
	fold -sw 72 <<<"$text" | sed -E 's/ *$//; s#(^|[^`[:alnum:]])(@[[:alnum:]][[:alnum:]/*_-]*)#\1`\2`#g'
}

# Prints pass, fail, or pending for a commit.
ci_state() {
	hub api "repos/{owner}/{repo}/commits/$1/check-runs" --jq '
		if (.check_runs | length) == 0 or any(.check_runs[]; .status != "completed") then "pending"
		elif all(.check_runs[]; .conclusion == "success") then "pass" else "fail" end' 2>/dev/null || echo pending
}

finish() {
	rm -f "$STATE/$1".{stage,fails,reason,verdict,verdict.sha,approved,message,body,checks,ci,comment,blocked}
}

# Publishes the approved commit and merges it once CI passes. Returns 2 when CI fails. Safe to repeat.
ship() {
	local slug=$1 sha message number state poll subject
	in_clone fetch -q origin || return 1
	if items | grep -q "^done $slug "; then
		# The merge went through, but an earlier try never heard back.
		finish "$slug"
		log "$slug: already on main"
		return
	fi
	sha=$(cat "$STATE/$slug.approved")
	message=$STATE/$slug.message
	[[ -s $message ]] || { commit_message "$slug" >"$message.new" && mv "$message.new" "$message"; } || return 1
	subject=$(head -n1 "$message")
	tail -n +3 "$message" >"$STATE/$slug.body"

	number=$(publish "$slug" "$sha") || return 1
	hub pr edit "$number" --title "$subject" --body-file "$STATE/$slug.body" >/dev/null || return 1
	log "$slug: #$number is approved, waiting for CI"

	for ((poll = 0; poll < CI_POLLS; poll++)); do
		state=$(ci_state "$sha")
		[[ $state == pending ]] || break
		sleep "$CI_POLL"
	done
	if [[ $state == fail ]]; then
		hub run view "$(hub run list --commit "$sha" --json databaseId --jq '.[0].databaseId')" --log-failed >"$STATE/$slug.ci" 2>&1 || true
		return 2
	fi
	if [[ $(hub pr view "$number" --json mergeable --jq .mergeable) == CONFLICTING ]]; then
		block "$slug" "#$number conflicts with main"
		return
	fi
	[[ $state == pass ]] || { log "$slug: CI on #$number did not finish"; return 1; }
	hub pr merge "$number" --squash --match-head-commit "$sha" --subject "$subject (#$number)" --body-file "$STATE/$slug.body" >/dev/null ||
		{ log "$slug: GitHub did not merge #$number"; return 1; }
	in_clone push -q origin --delete "loop/$slug" || true
	finish "$slug"
	log "$slug: merged #$number $subject"
}

build_item() {
	local slug=$1 kind=$2 verdict=$STATE/$1.verdict item spec code number round doing="Work on $1"
	item="the backlog item \`$slug\` in BACKLOG.md, and the notes tagged [$slug] under '## Inbox' there"
	log "$slug: starting at $(stage "$slug")"

	if [[ $(stage "$slug") == todo ]]; then
		in_clone reset -q --hard
		in_clone clean -fdq
		in_clone switch -qC "loop/$slug" origin/main
		(cd "$CLONE" && bun install --frozen-lockfile --ignore-scripts >/dev/null 2>&1) || die "bun install failed in $CLONE"
		if [[ $kind == spec ]]; then
			agent "$slug" planner "Write specs/$slug.md for $item. There is no explorer map. docs/brief.md is the product spec. For web work, DESIGN.md and docs/wireframes/ decide the look, and the test plan names the scenes to add to packages/web/test/scenes.ts." >/dev/null || return 1
		fi
		set_stage "$slug" planned
	fi

	if [[ $(stage "$slug") == planned ]]; then
		spec="There is no spec file. The item, its acceptance criterion and docs/brief.md are the spec."
		[[ $kind == spec ]] && spec="Its spec is specs/$slug.md."
		sde "$slug" "Build $item. $spec There are no tests yet. Write them first and see them fail. Delete each tagged note once it is handled." || return 1
		set_stage "$slug" built
	fi

	while true; do
		if [[ $(stage "$slug") == built ]]; then
			commit_work "$slug" "$doing"
			if ! in_clone diff --quiet origin/main...HEAD -- "${PROTECTED[@]}"; then
				block "$slug" "it changes a protected file"
				return
			fi
			if ! checks >"$STATE/$slug.checks"; then
				failed_round "$slug" "checks did not pass" "$STATE/$slug.checks" || return 0
				doing="Fix the checks"
				sde "$slug" "The checks for $item fail. Find the cause and fix it. Output: $(tail -c 12000 "$STATE/$slug.checks")" || return 1
				continue
			fi
			number=$(patiently publish "$slug" "$(in_clone rev-parse HEAD)") || return 1
			patiently mark "$number" needs-review || return 1
			review "$slug" >"$verdict.new" || return 1
			mv "$verdict.new" "$verdict"
			in_clone rev-parse HEAD >"$verdict.sha"
			# What was reviewed is the commit, so anything the reviewer left behind goes.
			in_clone reset -q --hard
			in_clone clean -fdq
			file_follow_ups "$verdict"
			commit_work "$slug" "File the follow-ups from review"
			round=$(($(cat "$STATE/$slug.fails" 2>/dev/null || echo 0) + 1))
			comment "$slug" "Round $round of $MAX_FAILS, review of $(cat "$verdict.sha")" <"$verdict"
			if [[ $(grep -m1 'VERDICT:' "$verdict" | tr -d '*` ') != "VERDICT:APPROVE" ]]; then
				patiently mark "$number" changes-requested "$STATE/$slug.comment" || return 1
				failed_round "$slug" "review did not pass" "$verdict" || return 0
				doing="Address review round $round"
				sde "$slug" "Fix every BLOCKING and SHOULD-FIX finding in this review of $item. Leave the FOLLOW-UP findings. The review: $(cat "$verdict")" || return 1
				continue
			fi
			in_clone rev-parse HEAD >"$STATE/$slug.approved"
			set_stage "$slug" approved
			patiently mark "$number" approved "$STATE/$slug.comment" || return 1
		fi

		code=0
		patiently ship "$slug" || code=$?
		((code == 2)) || return "$code"
		set_stage "$slug" built
		comment "$slug" "CI failed on the approved commit, so this goes back for a fix." <"$STATE/$slug.ci"
		number=$(patiently pr_of "$slug") || return 1
		patiently mark "$number" changes-requested "$STATE/$slug.comment" || return 1
		failed_round "$slug" "CI did not pass" "$STATE/$slug.ci" || return 0
		doing="Fix CI"
		sde "$slug" "CI fails on Linux for $item, although the checks pass on this Mac. Find the cause and fix it. Output: $(tail -c 12000 "$STATE/$slug.ci")" || return 1
	done
}

# --- commands --------------------------------------------------------------------------------

setup() {
	local label
	until gh auth status >/dev/null 2>&1; do
		outage || die "gh is not logged in"
	done
	if [[ ! -d $CLONE ]]; then
		git clone -q "$(git -C "$ROOT" remote get-url origin)" "$CLONE"
	fi
	if [[ ! -d $MPLCONFIGDIR ]]; then
		# The kernel tests skip rich output without these.
		uv venv -q --clear --python 3.12 "$CLONE/.venv"
		uv pip install -q --python "$CLONE/.venv/bin/python" pandas matplotlib
		"$CLONE/.venv/bin/python" -c 'import matplotlib.pyplot' 2>/dev/null
	fi
	for label in loop "${LABELS[@]}"; do
		hub label create "$label" >/dev/null 2>&1 || true # it exists
	done
	write_settings
}

stopped() {
	rmdir "$STATE/lock"
	(($1 == 0)) && return
	log "stopped early. Run again to resume"
	(($1 == 130)) || notify "The loop stopped. See .loop/log"
}

cmd_run() {
	local left=${1:--1} item
	[[ $left =~ ^-?[0-9]+$ ]] || die "usage: tools/loop.sh run [count]"
	mkdir -p "$STATE"
	# A directory is an atomic lock. It stays behind only if the machine dies.
	mkdir "$STATE/lock" 2>/dev/null || die "already running. If it is not, remove $STATE/lock"
	# An interrupted agent exits like a crashed one, so without this ctrl-c would lead to a retry.
	trap 'exit 130' INT TERM HUP
	trap 'stopped $?' EXIT
	setup
	while ((left != 0)); do
		patiently in_clone fetch -q --prune origin
		check_backlog
		item=$(next_item)
		[[ -n $item ]] || break
		# Never call this in a condition. Bash would ignore every failure inside it.
		# shellcheck disable=SC2086
		build_item $item
		left=$((left - 1))
	done
	log "finished"
	notify "The loop finished. Nothing else is ready"
	cmd_status
}

cmd_status() {
	local state slug kind needs
	[[ -d $CLONE ]] || die "nothing has run yet"
	in_clone fetch -q origin || echo "loop: could not fetch, so this may be out of date" >&2
	while read -r state slug kind needs; do
		[[ $state == open ]] || continue
		printf '%-20s %-8s %s\n' "$slug" "$(stage "$slug")" "$(cat "$STATE/$slug.reason" 2>/dev/null || echo "${needs:+needs $needs}")"
	done <<<"$(items)"
}

cmd_retry() {
	[[ $(stage "$1") == blocked ]] || die "$1 is not blocked"
	finish "$1"
	echo "$1 starts over on the next run"
}

case ${1:-} in
run)
	[[ -n ${LOOP_AWAKE:-} ]] || LOOP_AWAKE=1 exec caffeinate -is "$0" "$@"
	cmd_run "${2:-}"
	;;
status) cmd_status ;;
retry) cmd_retry "${2:?usage: tools/loop.sh retry <slug>}" ;;
*) die "usage: tools/loop.sh run [count] | status | retry <slug>" ;;
esac
