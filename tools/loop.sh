#!/usr/bin/env bash
# Builds the open items in BACKLOG.md, two at a time, unattended. See docs/LOOP.md.
#
# Each item goes to sde, then checks, then three reviewers at once, then CI, then main. Items marked
# (spec) go to planner first, and those marked (owner) wait for `accept` before they merge. Every role
# is a fresh `claude -p` that can only edit files. This script runs the checks, reads the verdicts,
# commits, pushes, merges, and keeps BACKLOG.md, so no agent needs GitHub access.
# An item that fails MAX_FAILS rounds is blocked, and items that need it wait.
# Labels and comments on the pull request show all this on GitHub. They are never read back.
#
# A worker is a background copy of this script that takes one item to the end. Each item has its own
# git worktree, and each reviewer a throwaway one, all of one clone next to this checkout. Only one
# worker at a time can merge. The backlog is read from main on GitHub, so this checkout is never touched.
#
# What is special about this project is in project.sh. State lives in .loop/. Stop with ctrl-c and run
# again to resume.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd -P)
CLONE=${LOOP_CLONE:-$ROOT-loop}
TREES=$CLONE-trees
STATE=$ROOT/.loop
WORKERS=${LOOP_WORKERS:-2}
TICK=${LOOP_TICK:-60}
RETRY_WAIT=${LOOP_RETRY_WAIT:-1800}
CI_POLL=${LOOP_CI_POLL:-15}
CI_POLLS=80
MAX_FAILS=4
MAX_RETRIES=24
SESSION_LIMIT=7200
NET_WAIT=${LOOP_NET_WAIT:-60}
# Where a pull request stands. Exactly one of these is set.
LABELS=(loop:needs-review loop:changes-requested loop:approved loop:needs-human)
# What each of the first three reviewers looks for. Later rounds have one, who checks the fixes.
LENSES=(break contract use)

export GIT_OPTIONAL_LOCKS=0 # agents cannot write to .git
SYSTEM_PATH=$PATH
source "$ROOT/tools/project.sh"

# Makes a folder the one that agents and checks work in.
enter() {
	TREE=$1
	SETTINGS=$STATE/settings/$(basename "$TREE").json
	project_env "$TREE"
}

die() {
	echo "loop: $*" >&2
	exit 1
}

log() {
	echo "$(date '+%m-%d %H:%M') $*" | tee -a "$STATE/log"
}

# Hooks stay off because these folders hold files that agents wrote.
in_clone() {
	git -C "$CLONE" -c core.hooksPath=/dev/null "$@"
}

in_tree() {
	git -C "$TREE" -c core.hooksPath=/dev/null "$@"
}

# Runs a function in the background, in a process group of its own so that `reap` gets all of it.
JOBS=()
spawn() {
	set -m
	"$@" </dev/null &
	set +m
	JOBS+=("$!")
}

# Returns once they are gone, so that nothing still holds a lock or writes a file.
reap() {
	local job
	for job in "${JOBS[@]}"; do
		kill -TERM -- "-$job" 2>/dev/null || true
	done
	wait "${JOBS[@]}" 2>/dev/null || true
}

# hold <lock> <command...> runs it while no other worker holds the same lock.
hold() {
	local lock=$STATE/lock.$1 code=0
	shift
	until mkdir "$lock" 2>/dev/null; do sleep 1; done
	"$@" || code=$?
	rmdir "$lock"
	return "$code"
}

# Git fails instead of waiting when two commands update the same refs or the list of worktrees.
fetch() {
	hold git in_clone fetch -q --prune origin
}

# What is published names no folder on this Mac.
relative() {
	LC_ALL=C sed -E "s#$CLONE(-trees/[^/]*)?/##g; s#$STATE/##g; s#$HOME#~#g"
}

# Tells the owner, who gets nothing from GitHub because the loop acts as them.
notify() {
	osascript -e 'on run argv' -e 'display notification (item 1 of argv) with title (item 2 of argv) sound name "Glass"' -e 'end run' "$1" "$(basename "$ROOT") loop" >/dev/null 2>&1 || true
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

# One line per item that has a slug: "open|done <slug> <marks> <section> <slugs it needs>". Marks are the
# words in parentheses after the slug, such as "spec,owner", or "-". Sections are numbered.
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
			marks = "-"
			if (match(part[3], /^( \([a-z]+\))+/)) {
				marks = substr(part[3], 3, RLENGTH - 3)
				gsub(/\) \(/, ",", marks)
			}
			print (text ~ /^- \[x\]/ ? "done" : "open"), part[2], marks, section + 0, needs
			text = ""
		}
		/^- \[[ x]\] `[a-z0-9-]+`/ { flush(); text = $0; next }
		/^  / && text != "" { sub(/^ +/, " "); text = text $0; next }
		{ flush() }
		/^## / { section++ }
		END { flush() }'
}

check_backlog() {
	local all known state slug marks section needs need
	all=$(items)
	known=$(awk '{ print $2 }' <<<"$all")
	[[ -z $(sort <<<"$known" | uniq -d) ]] || die "BACKLOG.md uses a slug twice: $(sort <<<"$known" | uniq -d)"
	while read -r state slug marks section needs; do
		for need in $needs; do
			grep -qxF -- "$need" <<<"$known" || die "BACKLOG.md: $slug needs '$need', which is not an item"
		done
	done <<<"$all"
}

# next_item <slugs being built> prints "<slug> <marks>" for another one: one that an earlier run left,
# else the first ready one. A ready one from a section that nobody works in goes first, because items
# of one section tend to change the same files.
next_item() {
	local busy=" $* " busy_sections=" " all open state slug marks section needs need ready second=
	all=$(items)
	open=$(awk '$1 == "open" { print $2 }' <<<"$all")
	while read -r state slug marks section needs; do
		[[ $state == open ]] || continue
		if [[ $busy == *" $slug "* ]]; then
			busy_sections+="$section "
			continue
		fi
		case $(stage "$slug") in todo | blocked | waiting) ;; *) echo "$slug $marks" && return ;; esac
	done <<<"$all"
	while read -r state slug marks section needs; do
		[[ $state == open && $busy != *" $slug "* && $(stage "$slug") == todo ]] || continue
		ready=1
		for need in $needs; do
			if grep -qxF -- "$need" <<<"$open"; then ready=; fi
		done
		[[ -n $ready ]] || continue
		[[ $busy_sections == *" $section "* ]] || { echo "$slug $marks" && return; }
		second=${second:-$slug $marks}
	done <<<"$all"
	echo "$second"
}

# One word per item: todo, planned, built, approved, or revise when the owner asked for a change.
# blocked and waiting need the owner. A merged item is ticked on main.
stage() {
	cat "$STATE/$1.stage" 2>/dev/null || echo todo
}

set_stage() {
	echo "$2" >"$STATE/$1.stage"
}

# --- agents ----------------------------------------------------------------------------------

# For the folder that `enter` chose. A worktree needs the clone's .git to read history.
write_settings() {
	mkdir -p "$STATE/settings"
	jq -n --arg tree "$TREE" --arg git "$CLONE/.git" --arg siblings "$(dirname "$CLONE")" \
		--argjson shared "$(jq -nc '$ARGS.positional' --args "${SHARED[@]/#/$CLONE/}")" \
		--argjson outside "$(jq -nc '$ARGS.positional' --args "${OUTSIDE[@]}")" \
		--argjson hosts "$(jq -nc '$ARGS.positional' --args "${HOSTS[@]}")" '$ARGS.positional as $locked | {
		# Git refuses to run when ~/.gitconfig links into a folder the sandbox blocks.
		env: { GIT_CONFIG_GLOBAL: "/dev/null" },
		permissions: {
			allow: ($outside | map("Bash(\(.))")),
			deny: (["WebFetch", "WebSearch", "Read(~/.ssh/**)", "Read(~/.aws/**)", "Read(~/.config/gh/**)"]
				+ ($locked | map("Edit(/\($tree)/\(.))", "Edit(/\($tree)/\(.)/**)")))
		},
		sandbox: {
			enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false,
			excludedCommands: $outside,
			filesystem: {
				denyRead: [$siblings, "~/.ssh", "~/.aws", "~/.config/gh"], allowRead: ([$tree, $git] + $shared),
				denyWrite: ($locked | map("\($tree)/\(.)") + [$git] + $shared)
			},
			network: { allowedDomains: $hosts, allowLocalBinding: true, allowMachLookup: ["com.apple.FSEvents"] }
		}
	}' --args "${UNWRITABLE[@]}" >"$SETTINGS"
}

# agent <slug> <role> <prompt> prints the final message. A crash, a usage limit, or a hang waits and
# retries, because none of them says anything about the work. Limits and outages end by themselves,
# so those are waited out however long they take. A session that the API cut off is resumed.
agent() {
	local slug=$1 role=$2 prompt=$3 out try flags role_flags said wait id
	# An interrupted agent exits like a crashed one, so without this ctrl-c would lead to a retry. It
	# is set here because a pipe or $(...) starts a subshell, which drops the traps of its parent.
	trap 'exit 130' INT TERM HUP
	case $role in
	writer) flags=(--model sonnet) ;;
	triage) flags=(--model opus --effort high --json-schema "$TRIAGE_SCHEMA") ;;
	reviewer*) flags=(--agent reviewer --model opus --effort high) ;;
	*) flags=(--agent "$role" --model opus --effort xhigh) ;;
	esac
	role_flags=("${flags[@]}")
	out=$STATE/$slug.$(date +%s).$role.json
	for ((try = 1; try <= MAX_RETRIES; try++)); do
		# perl's alarm survives exec, and macOS has no timeout command.
		if (cd "$TREE" && perl -e 'alarm shift; exec @ARGV' "$SESSION_LIMIT" \
			claude -p "$prompt" "${flags[@]}" \
			--permission-mode acceptEdits --settings "$SETTINGS" --strict-mcp-config --output-format json </dev/null >"$out" 2>"$out.err") &&
			jq -e '.is_error == false' "$out" >/dev/null 2>&1; then
			jq -r '.result' "$out"
			return
		fi
		id=$(jq -r 'select(.api_error_status) | .session_id // empty' "$out" 2>/dev/null) || id=
		flags=("${role_flags[@]}")
		prompt=$3
		if [[ -n $id ]]; then
			flags+=(--resume "$id")
			prompt="The last request failed. Continue where you stopped."
		fi
		if outage; then
			try=$((try - 1))
			continue
		fi
		said=$(jq -r '.result // empty' "$out" 2>/dev/null | head -c 120) || said=
		wait=$RETRY_WAIT
		# An overloaded server is usually back within minutes.
		if jq -e '.api_error_status >= 500' "$out" >/dev/null 2>&1 && ((try < 6 && 60 * 2 ** (try - 1) < wait)); then
			wait=$((60 * 2 ** (try - 1)))
		fi
		log "$slug: $role did not finish (try $try), waiting ${wait}s. $said See $out" >&2
		[[ $said != *"hit your"*limit* ]] || try=$((try - 1))
		sleep "$wait"
	done
	log "$slug: $role failed $MAX_RETRIES times, stopping" >&2
	return 1
}

# Keeps the final message for the next reviewer.
sde() {
	local slug=$1 task=$2
	agent "$slug" sde "$task

Nobody can answer questions during this run. Where the item is ambiguous, take the narrower reading and log it in CLAUDE.md's decisions log.
Create and change files with Write and Edit, not with shell heredocs, which are often refused here.
To see whether a test notices a broken line, break a copy outside this folder. A session can end at any moment and leave the break behind.
$SDE_RULES
Leave git, BACKLOG.md and IDEAS.md alone. The loop commits, merges, ticks the item, and deletes its notes.
If you found something that belongs outside this item, end your final message with a line 'FOLLOW-UP:' and one line for each: '- [<slug of an open item, or standalone>] <file:line> <problem> → <what to do>'." | relative >"$STATE/$slug.reply" || return 1
	collect_notes "$slug" <"$STATE/$slug.reply"
}

# --- pull request ----------------------------------------------------------------------------

# Anyone can open a pull request from a fork whose branch has the same name.
pr_of() {
	hub pr list --head "loop/$1" --state open --json number,isCrossRepository --jq 'map(select(.isCrossRepository | not))[0].number // empty'
}

# publish <slug> <commit> pushes the commit, opens the pull request if there is none, and prints its number.
publish() {
	local slug=$1 number text title
	in_tree push -qf origin "$2:refs/heads/loop/$slug" || return 1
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
	details=$(tail -c 30000 | LC_ALL=C sed $'s/\x1b\\[[0-9;]*m//g' | relative)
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
	if in_tree diff --quiet origin/main...HEAD -- "${PROTECTED[@]}"; then
		number=$(publish "$slug" "$(in_tree rev-parse HEAD)") || return 1
	elif [[ -z $number ]]; then
		hub issue create --title "The loop needs you: $slug" --label loop:needs-human --body-file "$STATE/$slug.blocked" >/dev/null
		return
	fi
	mark "$number" needs-human "$STATE/$slug.blocked"
}

# --- one item --------------------------------------------------------------------------------

# Commits whatever the agent left, except in the two files that only this script changes.
commit_work() {
	local slug=$1 message=$2 base file
	base=$(in_tree merge-base HEAD origin/main)
	# During a merge, the side that comes in is the base.
	base=$(in_tree rev-parse -q --verify MERGE_HEAD || echo "$base")
	for file in BACKLOG.md IDEAS.md; do
		in_tree checkout -q "$base" -- "$file"
	done
	in_tree add -A
	if [[ $(in_tree rev-list --count origin/main..HEAD) == 0 ]]; then
		# Maybe main already does this. GitHub opens no pull request without a commit, not even to tick it.
		in_tree commit -qm "$message" --allow-empty
		return
	fi
	in_tree diff --cached --quiet && ! in_tree rev-parse -q --verify MERGE_HEAD >/dev/null && return
	in_tree commit -qm "$message"
}

# block <slug> <why> [file with the details]
block() {
	local slug=$1 why=$2 details=${3:-}
	echo "$why${details:+, see $details}" >"$STATE/$slug.reason"
	set_stage "$slug" blocked
	log "$slug: blocked, $(cat "$STATE/$slug.reason"). The work is in $TREES/$slug"
	notify "$slug is blocked: $why"
	comment "$slug" "**The loop gave up on this item: $why.** Items that need it wait. To say what to change, run \`tools/loop.sh revise $slug \"...\"\`. To start over, improve the item in BACKLOG.md and run \`tools/loop.sh retry $slug\`." <"${details:-/dev/null}"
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
	local command commands visible=yes
	if in_tree grep -nE '^(<<<<<<<|>>>>>>>) '; then
		echo "These lines are left over from a merge conflict."
		return 1
	fi
	if in_tree diff --quiet origin/main...HEAD -- "${VISIBLE[@]}"; then visible=no; fi
	mapfile -t commands < <(project_checks "$visible")
	for command in "${commands[@]}"; do
		echo "== $command"
		# Unquoted on purpose: each one is a command and its arguments.
		# shellcheck disable=SC2086
		"$TREE/tools/boxed.sh" $command </dev/null 2>&1 || return 1
	done
}

# fill_tree <from> <to> copies what git ignores but work needs.
fill_tree() {
	local path
	# Unquoted on purpose, because some of these are patterns.
	# shellcheck disable=SC2068
	(cd "$1" && ls -d ${COPIED[@]} 2>/dev/null || true) | while read -r path; do
		mkdir -p "$2/$(dirname "$path")"
		# -c shares the blocks on disk, so this takes a second and no space.
		cp -cR "$1/$path" "$2/$path"
	done
}

# add_tree <folder> <git worktree arguments>. -f in case the folder was deleted by hand.
add_tree() {
	local tree=$1
	shift
	remove_tree "$tree" || return 1
	hold git in_clone worktree add -fq "$@"
}

remove_tree() {
	[[ ! -e $1 ]] || hold git in_clone worktree remove --force "$1"
}

# review_as <slug> <lens> <prompt> writes one verdict, from a worktree that is thrown away afterwards.
review_as() {
	local slug=$1 lens=$2 prompt=$3
	enter "$TREES/$slug.$lens"
	write_settings
	agent "$slug" "reviewer-$lens" "$prompt" >"$STATE/$slug.verdict.$lens.new" || return 1
	relative <"$STATE/$slug.verdict.$lens.new" | sed '/^```/d' >"$STATE/$slug.verdict.$lens"
	rm "$STATE/$slug.verdict.$lens.new"
}

# Writes the verdict on HEAD. The first is by three reviewers at once, and later ones are by one.
review() {
	local slug=$1 last=$STATE/$1.verdict lens lenses prompt about job failed=
	about="The whole change is origin/main...HEAD. If specs/$slug.md exists, it is part of the acceptance criterion, and so are the notes tagged [$slug] under '## Inbox' on origin/main.
If that is empty, the engineer found the item already done on main. Approve only if you confirm that.
All checks pass on this commit, so do not repeat them. Run what you need to prove a finding.
This folder is a throwaway copy. Change anything in it that helps you find out, with Write and Edit. Nothing here is kept but your reply.
$REVIEW_RULES"
	[[ ! -f $STATE/$slug.wish ]] || about+="
The owner asked for this change, and it wins over the item and the spec: $(cat "$STATE/$slug.wish")"
	about+="
Reply in the verdict format from your instructions."

	lenses=(delta)
	[[ -f $last ]] || lenses=("${LENSES[@]}")
	for lens in "${lenses[@]}"; do
		rm -f "$last.$lens"
		add_tree "$TREES/$slug.$lens" --detach "$TREES/$slug.$lens" "$(in_tree rev-parse HEAD)" || return 1
		fill_tree "$TREE" "$TREES/$slug.$lens"
	done
	for lens in "${lenses[@]}"; do
		prompt="FULL review of the backlog item \`$slug\` in BACKLOG.md. Your assignment is \`$lens\`."
		[[ $lens != delta ]] || prompt="DELTA review of the backlog item \`$slug\` in BACKLOG.md. Changes since the last verdict: $(cat "$last.sha")..HEAD. Where that range brings in origin/main, judge only how this change fits it. The last verdict was:

$(cat "$last")

The engineer replied as follows. Where the reply disputes a finding, decide for yourself who is right.

$(cat "$STATE/$slug.reply")
"
		spawn review_as "$slug" "$lens" "$prompt
$about"
	done
	for job in "${JOBS[@]}"; do
		wait "$job" || failed=1
	done
	JOBS=()
	[[ -z $failed ]] || return 1
	for lens in "${lenses[@]}"; do
		[[ $lens == delta ]] || printf '== %s ==\n' "$lens"
		cat "$last.$lens"
		echo
		collect_notes "$slug" <"$last.$lens"
		remove_tree "$TREES/$slug.$lens"
	done >"$last.new"
	approved "${lenses[@]/#/$last.}" && touch "$last.ok" || rm -f "$last.ok"
	in_tree rev-parse HEAD >"$last.sha"
	mv "$last.new" "$last"
}

# Every one of these files has to approve.
approved() {
	local file
	for file; do
		[[ $(grep -m1 'VERDICT:' "$file" | tr -d '*` ') == "VERDICT:APPROVE" ]] || return 1
	done
}

# Keeps the follow-ups in a message until the item merges.
collect_notes() {
	awk '/FOLLOW-UP:/ { on = 1; next } on && /^- \[[a-z0-9-]+\] / { keep = 1; print; next } on && keep && /^  / { print; next } { keep = 0 }' >>"$STATE/$1.notes"
}

# --- backlog notes ---------------------------------------------------------------------------

# The [standalone] notes on main and from this item, as a JSON array.
standalone() {
	{
		in_clone show origin/main:BACKLOG.md | sed -n '/^## Inbox/,$p'
		cat "$STATE/$1.notes"
	} | jq -Rs 'reduce split("\n")[] as $line ([];
		if $line | startswith("- ") then . + [$line]
		elif ($line | startswith("  ")) and length > 0 then .[-1] += "\n" + $line
		else . end) | map(select(startswith("- [standalone] "))) | unique'
}

TRIAGE_SCHEMA='{"type":"object","required":["notes"],"properties":{"notes":{"type":"array","items":{"type":"object",
	"required":["number","kind","why"],"properties":{
		"number":{"type":"integer"},"kind":{"enum":["bug","idea","drop"]},"why":{"type":"string"},
		"slug":{"type":"string"},"title":{"type":"string"},"text":{"type":"string"},"accept":{"type":"string"}}}}}}'

# Decides what becomes of notes that fit no item, and says so on the pull request.
triage() {
	local slug=$1 number=$2 notes result
	[[ ! -f $STATE/$slug.triage ]] || return 0
	notes=$(standalone "$slug") || return 1
	if [[ $notes == "[]" ]]; then
		echo "[]" >"$STATE/$slug.triage"
		return
	fi
	result=$(agent "$slug" triage "These notes came out of reviews and fit no open item in BACKLOG.md. Sort every one, by its number. Read the code each one names and change no files.
- bug: you confirmed in the code that the product does something wrong today that a person would run into in ordinary use: wrong output, a crash, a hang, lost data, or a security hole. It becomes a backlog item that an engineer builds without asking anyone. Give a short kebab-case slug, a title, the text (the cause, where it is, and what should happen), and an acceptance criterion that a test can prove. If several notes are one bug, make one of them the bug and drop the others.
- idea: anything else worth keeping, such as a feature, a cleanup, a speedup, or a question only the owner can settle. Also a real fault that takes something unusual, such as deleting the product's own files while it runs, a signal at one exact moment, a full disk, or several faults at once. Each bug you file is built before the features, and its review finds rarer ones.
- drop: no longer true, or already covered by an open item, another note, or IDEAS.md.
In doubt between bug and idea, choose idea. Give the reason for each in one sentence.

$(jq -r 'to_entries[] | "\(.key + 1). \(.value)"' <<<"$notes")") || return 1
	jq --argjson notes "$notes" '.notes | map(select(.number >= 1 and .number <= ($notes | length)) | .note = $notes[.number - 1]
		| select(.kind != "bug" or (.slug and .title and .text and .accept)))' <<<"$result" >"$STATE/$slug.triage.new" || return 1
	comment "$slug" "Notes that fit no item. Bugs become backlog items, and ideas go to IDEAS.md." < <(jq -r '.[] | "\(.kind): \(.note | ltrimstr("- [standalone] "))\n  \(.why)"' "$STATE/$slug.triage.new")
	patiently hub pr comment "$number" --body-file "$STATE/$slug.comment" >/dev/null || return 1
	mv "$STATE/$slug.triage.new" "$STATE/$slug.triage"
}

# Commits this item's changes to BACKLOG.md and IDEAS.md, on top of what main has now.
keep_books() {
	local slug=$1 books
	books=$(jq -n --rawfile backlog "$TREE/BACKLOG.md" --rawfile ideas "$TREE/IDEAS.md" --rawfile new "$STATE/$slug.notes" \
		--argjson sorted "$(cat "$STATE/$slug.triage")" --arg slug "$slug" -f "$ROOT/tools/backlog.jq") || return 1
	jq -j .backlog <<<"$books" >"$TREE/BACKLOG.md"
	jq -j .ideas <<<"$books" >"$TREE/IDEAS.md"
	in_tree commit -qam "Update the backlog"
}

# --- merge -----------------------------------------------------------------------------------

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
	{
		head -n1 <<<"$text"
		tail -n +2 <<<"$text" | fold -sw 72
	} | sed -E 's/ *$//; s#(^|[^`[:alnum:]])(@[[:alnum:]][[:alnum:]/*_-]*)#\1`\2`#g'
}

# Prints pass, fail, or pending for a commit.
ci_state() {
	hub api "repos/{owner}/{repo}/commits/$1/check-runs" --jq '
		if (.check_runs | length) == 0 or any(.check_runs[]; .status != "completed") then "pending"
		elif all(.check_runs[]; .conclusion == "success") then "pass" else "fail" end' 2>/dev/null || echo pending
}

finish() {
	rm -f "$STATE/$1".{stage,fails,reason,reply,notes,triage,wish,accepted,approved,ready,message,body,install,checks,ci,comment,blocked} "$STATE/$1".verdict*
}

# After a merge, nothing of the item is left on this Mac but its logs.
clean_up() {
	finish "$1"
	remove_tree "$TREES/$1"
	in_clone branch -qD "loop/$1"
}

# Puts the approved commit on top of main. Returns 2 with `trouble` set when that needs an engineer.
prepare() {
	local slug=$1 main
	main=$(in_clone rev-parse origin/main)
	# A repeat for the same main keeps the commit, so CI does not start over.
	[[ $(cat "$STATE/$slug.ready" 2>/dev/null) != "$main "* ]] || return 0
	in_tree merge --abort 2>/dev/null || true
	in_tree reset -q --hard "$(cat "$STATE/$slug.approved")" || return 1
	in_tree clean -fdq
	if ! in_tree merge-base --is-ancestor "$main" HEAD; then
		if ! in_tree merge -q -m "Merge main" "$main" >"$STATE/$slug.checks" 2>&1; then
			trouble=conflict
			return 2
		fi
		if ! checks >"$STATE/$slug.checks"; then
			trouble=checks
			return 2
		fi
	fi
	keep_books "$slug" || return 1
	echo "$main $(in_tree rev-parse HEAD)" >"$STATE/$slug.ready"
}

# Publishes the approved work and merges it once CI passes. Returns 2 with `trouble` set when it needs
# an engineer. Safe to repeat.
ship() {
	local slug=$1 sha message number state poll subject
	fetch || return 1
	if items | grep -q "^done $slug "; then
		# The merge went through, but an earlier try never heard back.
		clean_up "$slug"
		log "$slug: already on main"
		return
	fi
	message=$STATE/$slug.message
	[[ -s $message ]] || { commit_message "$slug" >"$message.new" && mv "$message.new" "$message"; } || return 1
	subject=$(head -n1 "$message")
	tail -n +3 "$message" >"$STATE/$slug.body"
	# Under the merge lock, so that two workers never sort the same note.
	number=$(pr_of "$slug") || return 1
	triage "$slug" "$number" || return 1
	prepare "$slug" || return
	sha=$(cut -d' ' -f2 "$STATE/$slug.ready")

	number=$(publish "$slug" "$sha") || return 1
	hub pr edit "$number" --title "$subject" --body-file "$STATE/$slug.body" >/dev/null || return 1
	log "$slug: #$number is approved, waiting for CI"

	for ((poll = 0; poll < CI_POLLS; poll++)); do
		state=$(ci_state "$sha")
		[[ $state == pending ]] || break
		# CI never starts on a pull request that conflicts, and the next try brings main in.
		[[ $(hub pr view "$number" --json mergeable --jq .mergeable) != CONFLICTING ]] || return 1
		sleep "$CI_POLL"
	done
	if [[ $state == fail ]]; then
		hub run view "$(hub run list --commit "$sha" --json databaseId --jq '.[0].databaseId')" --log-failed >"$STATE/$slug.ci" 2>&1 || true
		trouble=ci
		return 2
	fi
	[[ $state == pass ]] || { log "$slug: CI on #$number did not finish"; return 1; }
	hub pr merge "$number" --squash --match-head-commit "$sha" --subject "$subject (#$number)" --body-file "$STATE/$slug.body" >/dev/null ||
		{ log "$slug: GitHub did not merge #$number"; return 1; }
	in_clone push -q origin --delete "loop/$slug" || true
	clean_up "$slug"
	log "$slug: merged #$number $subject"
}

# Leaves an approved item to the owner.
hand_over() {
	local slug=$1 number=$2
	set_stage "$slug" waiting
	echo "approved, see #$number. Run accept or revise" >"$STATE/$slug.reason"
	log "$slug: #$number is approved and waits for you"
	notify "$slug waits for your OK: #$number"
	comment "$slug" "**This one waits for the owner.** To merge it, run \`tools/loop.sh accept $slug\`. To change it, run \`tools/loop.sh revise $slug \"...\"\`." </dev/null
	patiently mark "$number" needs-human "$STATE/$slug.comment" || log "$slug: could not be flagged on GitHub"
}

# Enters the item's worktree. An item that starts gets a new one from main.
open_tree() {
	local slug=$1 tree=$TREES/$1
	if [[ $(stage "$slug") == todo ]]; then
		add_tree "$tree" -B "loop/$slug" "$tree" origin/main
	elif [[ ! -e $tree ]]; then
		add_tree "$tree" "$tree" "loop/$slug"
	else
		enter "$tree"
		write_settings
		return
	fi
	fill_tree "$CLONE" "$tree"
	enter "$tree"
	write_settings
	project_install "$tree" >"$STATE/$slug.install" 2>&1 || die "could not install what $slug needs, see $STATE/$slug.install"
}

build_item() {
	local slug=$1 marks=$2 verdict=$STATE/$1.verdict item spec code number round trouble doing="Work on $1"
	item="the backlog item \`$slug\` in BACKLOG.md, and the notes tagged [$slug] under '## Inbox' there"
	log "$slug: starting at $(stage "$slug")"
	touch "$STATE/$slug.notes"
	open_tree "$slug"

	if [[ $(stage "$slug") == todo ]]; then
		if [[ $marks == *spec* ]]; then
			agent "$slug" planner "Write specs/$slug.md for $item. There is no explorer map. $PRODUCT_SPEC is the product spec. $PLANNER_RULES" >/dev/null || return 1
		fi
		set_stage "$slug" planned
	fi

	if [[ $(stage "$slug") == planned ]]; then
		spec="There is no spec file. The item, its acceptance criterion and $PRODUCT_SPEC are the spec."
		[[ $marks == *spec* ]] && spec="Its spec is specs/$slug.md."
		sde "$slug" "Build $item. $spec There are no tests yet. Write them first and see them fail." || return 1
		set_stage "$slug" built
	fi

	if [[ $(stage "$slug") == revise ]]; then
		number=$(patiently pr_of "$slug") || return 1
		if [[ -n $number ]]; then
			comment "$slug" "The owner asked for a change:" <"$STATE/$slug.wish"
			patiently mark "$number" changes-requested "$STATE/$slug.comment" || return 1
		fi
		sde "$slug" "The owner looked at $item, which is built on this branch, and asks for a change. It wins over the item and the spec. Make it, and update the tests and specs/$slug.md where they say otherwise: $(cat "$STATE/$slug.wish")" || return 1
		doing="Make the change the owner asked for"
		set_stage "$slug" built
	fi

	while true; do
		if [[ $(stage "$slug") == built ]]; then
			commit_work "$slug" "$doing"
			if ! in_tree diff --quiet origin/main...HEAD -- "${PROTECTED[@]}"; then
				block "$slug" "it changes a protected file"
				return
			fi
			if ! checks >"$STATE/$slug.checks"; then
				failed_round "$slug" "checks did not pass" "$STATE/$slug.checks" || return 0
				sde "$slug" "The checks for $item fail. Find the cause and fix it. Output: $(tail -c 12000 "$STATE/$slug.checks")" || return 1
				doing="Fix the checks"
				continue
			fi
			number=$(patiently publish "$slug" "$(in_tree rev-parse HEAD)") || return 1
			patiently mark "$number" needs-review || return 1
			review "$slug" || return 1
			round=$(($(cat "$STATE/$slug.fails" 2>/dev/null || echo 0) + 1))
			comment "$slug" "Round $round of $MAX_FAILS, review of $(cat "$verdict.sha")" <"$verdict"
			if [[ ! -f $verdict.ok ]]; then
				patiently mark "$number" changes-requested "$STATE/$slug.comment" || return 1
				failed_round "$slug" "review did not pass" "$verdict" || return 0
				sde "$slug" "Fix every BLOCKING and SHOULD-FIX finding in this review of $item. Leave the FOLLOW-UP findings. If a finding is wrong, leave the code as it is and prove it in your final message, which the next reviewer reads. The review: $(cat "$verdict")" || return 1
				doing="Address review round $round"
				continue
			fi
			cp "$verdict.sha" "$STATE/$slug.approved"
			rm -f "$STATE/$slug".{ready,message}
			set_stage "$slug" approved
			patiently mark "$number" approved "$STATE/$slug.comment" || return 1
		fi

		number=$(patiently pr_of "$slug") || return 1
		[[ -n $number ]] || number=$(patiently publish "$slug" "$(cat "$STATE/$slug.approved")") || return 1
		if [[ $marks == *owner* ]]; then
			if [[ ! -f $STATE/$slug.accepted ]]; then
				hand_over "$slug" "$number"
				return
			fi
			patiently mark "$number" approved || return 1
		fi
		code=0
		patiently hold merge ship "$slug" || code=$?
		((code == 2)) || return "$code"
		set_stage "$slug" built
		case $trouble in
		conflict)
			log "$slug: conflicts with main, so it goes back for a fix"
			comment "$slug" "This conflicts with main, so it goes back for a fix." <"$STATE/$slug.checks"
			;;
		checks) comment "$slug" "The checks fail once main is merged in, so this goes back for a fix." <"$STATE/$slug.checks" ;;
		ci) comment "$slug" "CI failed on the approved commit, so this goes back for a fix." <"$STATE/$slug.ci" ;;
		esac
		patiently mark "$number" changes-requested "$STATE/$slug.comment" || return 1
		case $trouble in
		conflict)
			sde "$slug" "Main has moved, and merging it into the branch of $item left conflict markers in: $(in_tree diff --name-only --diff-filter=U | tr '\n' ' '). Resolve them so that both changes keep working. Do not commit." || return 1
			doing="Merge main"
			;;
		checks)
			failed_round "$slug" "checks did not pass with main merged in" "$STATE/$slug.checks" || return 0
			sde "$slug" "The checks for $item fail since main was merged into its branch. Find the cause and fix it. Output: $(tail -c 12000 "$STATE/$slug.checks")" || return 1
			doing="Fix the checks with main merged in"
			;;
		ci)
			failed_round "$slug" "CI did not pass" "$STATE/$slug.ci" || return 0
			sde "$slug" "CI fails on Linux for $item, although the checks pass on this Mac. Find the cause and fix it. Output: $(tail -c 12000 "$STATE/$slug.ci")" || return 1
			doing="Fix CI"
			;;
		esac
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
	# Work happens in the worktrees, which need every branch to be free.
	in_clone switch -q --detach
	mkdir -p "$STATE/settings" "$TREES"
	enter "$CLONE"
	project_setup "$CLONE"
	for label in loop "${LABELS[@]}"; do
		hub label create "$label" >/dev/null 2>&1 || true # it exists
	done
}

stopped() {
	reap
	rmdir "$STATE"/lock*
	(($1 == 0)) && return
	log "stopped early. Run again to resume"
	(($1 == 130)) || notify "The loop stopped. See .loop/log"
}

# A worker. What it returns says whether the loop can go on.
work() {
	JOBS=()
	trap 'exit 130' INT TERM HUP
	trap reap EXIT
	build_item "$@"
}

cmd_run() {
	local left=${1:--1} item pid code failed= ticking
	local -A building=()
	[[ $left =~ ^-?[0-9]+$ ]] || die "usage: tools/loop.sh run [count]"
	((BASH_VERSINFO[0] * 100 + BASH_VERSINFO[1] >= 501)) || die "needs bash 5.1 or later, and this is $BASH_VERSION. Run 'brew install bash'"
	mkdir -p "$STATE"
	# A directory is an atomic lock. It stays behind only if the machine dies.
	mkdir "$STATE/lock" 2>/dev/null || die "already running. If it is not, remove $STATE/lock"
	trap 'exit 130' INT TERM HUP
	trap 'stopped $?' EXIT
	rm -f "$STATE/stop"
	rmdir "$STATE"/lock.* 2>/dev/null || true
	setup
	while true; do
		while ((left != 0 && ${#building[@]} < WORKERS)) && [[ -z $failed && ! -f $STATE/stop ]]; do
			# A mistake in the backlog must not end the work of the other worker.
			if ! patiently fetch || ! (check_backlog); then
				failed=1
				break
			fi
			item=$(next_item "${building[@]}")
			[[ -n $item ]] || break
			# Never call this in a condition. Bash would ignore every failure inside it.
			# shellcheck disable=SC2086
			spawn work $item
			building[$!]=${item% *}
			left=$((left - 1))
		done
		((${#building[@]} > 0)) || break
		# A free worker looks again now and then, because the owner can accept or add an item.
		sleep "$TICK" &
		ticking=$!
		code=0
		wait -n -p pid "$ticking" "${!building[@]}" || code=$?
		[[ $pid != "$ticking" ]] || continue
		kill "$ticking" 2>/dev/null || true
		if ((code != 0)); then
			failed=1
			log "${building[$pid]}: its worker gave up, so nothing new starts"
		fi
		unset "building[$pid]"
		JOBS=("${!building[@]}")
	done
	[[ -z $failed ]] || exit 1
	log "finished"
	[[ -f $STATE/stop ]] || notify "The loop finished. Nothing else is ready"
	cmd_status
}

cmd_status() {
	local state slug marks section needs
	[[ -d $CLONE ]] || die "nothing has run yet"
	# Without the lock, which ctrl-c would leave behind for the workers to wait on.
	in_clone fetch -q origin || echo "loop: could not fetch, so this may be out of date" >&2
	while read -r state slug marks section needs; do
		[[ $state == open ]] || continue
		printf '%-20s %-8s %s\n' "$slug" "$(stage "$slug")" "$(cat "$STATE/$slug.reason" 2>/dev/null || echo "${needs:+needs $needs}")"
	done <<<"$(items)"
}

cmd_retry() {
	[[ $(stage "$1") == blocked ]] || die "$1 is not blocked"
	finish "$1"
	echo "$1 starts over on the next run"
}

cmd_accept() {
	[[ $(stage "$1") == waiting ]] || die "$1 is not waiting for you"
	touch "$STATE/$1.accepted"
	rm -f "$STATE/$1.reason"
	set_stage "$1" approved
	echo "$1 merges next"
}

cmd_revise() {
	case $(stage "$1") in waiting | blocked) ;; *) die "$1 is not waiting or blocked" ;; esac
	echo "$2" >>"$STATE/$1.wish"
	rm -f "$STATE/$1".{reason,fails}
	set_stage "$1" revise
	echo "$1 is changed next"
}

cmd_stop() {
	[[ -d $STATE/lock ]] || die "it is not running"
	touch "$STATE/stop"
	echo "It stops once the items in progress are done. Ctrl-c stops it now, and that is safe too"
}

usage="usage: tools/loop.sh run [count] | stop | status | accept <slug> | revise <slug> <what to change> | retry <slug>"
case ${1:-} in
run)
	[[ -n ${LOOP_AWAKE:-} ]] || LOOP_AWAKE=1 exec caffeinate -is "$0" "$@"
	cmd_run "${2:-}"
	;;
stop) cmd_stop ;;
status) cmd_status ;;
accept) cmd_accept "${2:?$usage}" ;;
revise) cmd_revise "${2:?$usage}" "${3:?$usage}" ;;
retry) cmd_retry "${2:?$usage}" ;;
*) die "$usage" ;;
esac
