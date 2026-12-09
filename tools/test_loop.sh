#!/usr/bin/env bash
# Runs loop.sh against stubs of everything it calls in a throwaway repo whose origin is a
# local bare one. Run with: tools/test_loop.sh
#
# The claude stub reads the slug from the prompt, and each slug acts out one case.
set -euo pipefail

tools=$(cd "$(dirname "$0")" && pwd)
tmp=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -r "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/calls" "$tmp/home/.ssh" "$tmp/work"
export REPO=$tmp/work/repo HOME=$tmp/home CALLS=$tmp/calls ORIGIN=$tmp/origin.git PATH=$tmp/bin:$PATH
export LOOP_RETRY_WAIT=0 LOOP_NET_WAIT=0 LOOP_CI_POLL=0 LOOP_TICK=1 LOOP_AWAKE=1
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com
export SOME_TOKEN=hunter2
echo key >"$HOME/.ssh/key"

cat >"$tmp/bin/claude" <<'STUB'
#!/usr/bin/env bash
args=$* prompt=$2 role=writer lens=delta
[[ $3 == --agent ]] && role=$4
[[ $args == *--json-schema* ]] && role=triage
slug=$(grep -oE 'backlog item `[a-z0-9-]+`' <<<"$prompt" | head -n1 | cut -d'`' -f2)
[[ $args == *--resume* ]] && { slug=${args#*--resume } slug=${slug%% *}; echo "$slug: $prompt" >>"$CALLS/resumed"; }
[[ $role == triage ]] && slug=triage
[[ $prompt == *'Your assignment is `'* ]] && { lens=${prompt#*Your assignment is \`} lens=${lens%%\`*}; }
echo "$role" >>"$CALLS/$slug"
echo "$role $(grep -oE -- '--(model|effort) [a-z]+' <<<"$args" | cut -d' ' -f2 | tr '\n' ' ')" >>"$CALLS/models"
[[ $role == reviewer ]] && echo "$lens" >>"$CALLS/$slug.reviews"
n=$(grep -c "^$role\$" "$CALLS/$slug")
result=ok
verdict() { result=$(printf '```\nVERDICT: %s\nBLOCKING:\n- none\nFOLLOW-UP:\n%s\n```' "$1" "${2:-- none}"); }
# Waits for something another worker does, and notes when it never happens.
await() {
	local _
	for _ in {1..150}; do
		eval "$1" && return
		sleep 0.1
	done
	echo "$slug waited in vain for: $1" >>"$CALLS/in-vain"
}
case $role in
planner) mkdir -p specs && echo spec >"specs/$slug.md" ;;
sde)
	# A usage limit exits 0 with is_error set, and a crash exits 1.
	[[ $slug == flaky && $n == 1 ]] && exit 1
	[[ $slug == flaky && $n == 2 ]] && { echo '{"is_error":true,"result":"limit"}'; exit 0; }
	[[ $slug == flaky && $n == 3 ]] && { echo '{"is_error":true,"result":"Overloaded","api_error_status":529,"session_id":"flaky"}'; exit 1; }
	# More often than the loop retries a crash.
	[[ $slug == limited && $n -le 30 ]] && { echo '{"is_error":true,"result":"You'"'"'ve hit your session limit"}'; exit 0; }
	[[ $slug == offline && $n -le 30 ]] && { echo 2 >"$CALLS/outage"; exit 1; }
	echo "$n" >"code-$slug"
	echo "agents may not edit this" >>BACKLOG.md
	case $slug in
	good) result=$'Done.\n\n**FOLLOW-UP:**\n- [standalone] code-good:2 stale\n- [good] too late for this item' ;;
	already) rm code-already ;;
	badchecks) touch broken ;;
	meddler) echo '# mine' >>tools/boxed.sh ;;
	disputed) ((n == 1)) || result="The finding is wrong: proof" ;;
	conflict)
		((n > 1)) || push-to-main code-conflict
		;;
	screen) [[ $prompt != *"narrower gutter"* ]] || echo narrower >code-screen ;;
	halt) "$REPO/tools/loop.sh" stop >/dev/null ;;
	# These two only finish side by side.
	left) touch "$CALLS/left.on"; await '[[ -e $CALLS/right.on ]]'; result=$'Done.\nFOLLOW-UP:\n- [later] from left' ;;
	right) touch "$CALLS/right.on"; await '[[ -e $CALLS/left.on ]]'; result=$'Done.\nFOLLOW-UP:\n- [later] from right' ;;
	steady-too)
		SLUG=typo push-to-main typo
		await 'grep -q nonsense "$CALLS/../out"'
		;;
	doomed) exit 1 ;;
	steady) await 'grep -q "doomed: its worker gave up" "$REPO/.loop/log"' ;;
	# Like the real one, it catches the interrupt and exits normally.
	slow*) trap 'exit 1' INT; echo $$ >>"$CALLS/slow.pids"; for _ in {1..100}; do sleep 0.1; done ;;
	esac
	;;
reviewer)
	touch litter
	case $slug:$lens in
	rejected:*) verdict CHANGES_REQUESTED ;;
	silent:*) result="Looks good to me" ;;
	# One of three is enough to send it back.
	fixed:use | disputed:break) verdict CHANGES_REQUESTED ;;
	disputed:delta) if [[ $prompt == *"The finding is wrong: proof"* ]]; then verdict APPROVE; else verdict CHANGES_REQUESTED; fi ;;
	good:break) verdict APPROVE "- [last] $PWD/code-good:1 tidy this"$'\n  over two lines\n- [standalone] code-good:1 crash on empty\n  input' ;;
	good:contract) verdict APPROVE "- [standalone] a fancy icon" ;;
	good:use)
		tools/boxed.sh bun test >/dev/null
		verdict APPROVE
		;;
	# Three reviewers that hang, to be stopped with the loop.
	hang:*) echo $$ >>"$CALLS/hanging"; trap '' INT; sleep 30 & wait ;;
	*) verdict APPROVE ;;
	esac
	;;
triage)
	result=$(grep -E '^[0-9]+\. - ' <<<"$prompt" | jq -Rsc '{notes: (split("\n") | map(select(. != "")
		| capture("^(?<number>[0-9]+)\\. (?<text>.*)") | .number |= tonumber
		| if .text | test("crash") then . + {kind: "bug", why: "seen", slug: "Good", title: "Empty input crashes", accept: "a test"}
		elif .text | test("fancy") then {number, kind: "idea", why: "nice"} else {number, kind: "drop", why: "gone"} end))}')
	;;
writer)
	result="Add $slug"$'\n\nBecause.'
	[[ $slug == fixed ]] && result=$'Add fixed\n\nIt uses @preact/signals and `@media`, not a@b.'
	[[ $slug == disputed ]] && result=$'Add disputed with a title that is longer than most but still fits\n\nBecause.'
	[[ $slug == flaky ]] && result=$'Add flaky\n\nCo-Authored-By: Claude'
	;;
esac
jq -n --arg r "$result" '{is_error: false, result: $r}'
STUB

# Someone pushes to main: a file, and a note at the end of the backlog.
cat >"$tmp/bin/push-to-main" <<'STUB'
#!/usr/bin/env bash
dir=$(mktemp -d)
until git clone -q "$ORIGIN" "$dir/repo" && cd "$dir/repo" && echo main >"$1" && { [[ -z ${SLUG:-} ]] || sed -i '' "s/^## Features/&\\n\\n- [ ] \`$SLUG\` **Typo.** deps: nonsense./" BACKLOG.md; } && echo "- [last] from the owner: $1" >>BACKLOG.md &&
	git add -A && git commit -qm "Owner's push" && git push -q origin main; do
	cd / && rm -r "$dir/repo"
done
rm -r "$dir"
STUB

# GitHub: a merge squashes the branch onto main in the bare origin, if the commit is the one named.
cat >"$tmp/bin/gh" <<'STUB'
#!/usr/bin/env bash
flag() { local name=$1; shift; while (($#)); do [[ $1 == "$name" ]] && echo "$2" && return; shift; done; }
case "$1 $2" in
"auth status" | "label create") ;;
"api "*)
	sha=${2#*commits/} sha=${sha%/check-runs}
	# Someone pushes to main while CI runs.
	if git -C "$ORIGIN" cat-file -e "$sha:code-racing" 2>/dev/null && mkdir "$CALLS/raced" 2>/dev/null; then push-to-main raced; fi
	if git -C "$ORIGIN" cat-file -e "$sha:code-cifails" 2>/dev/null && [[ $(git -C "$ORIGIN" show "$sha:code-cifails") == 1 ]]; then echo fail; else echo pass; fi
	;;
"pr list") cat "$CALLS/pr.$(flag --head "$@" | tr / -)" 2>/dev/null || true ;;
"pr create")
	[[ $(git -C "$ORIGIN" rev-list --count "main..$(flag --head "$@")") != 0 ]] || exit 1 # like the real one
	until mkdir "$CALLS/creating" 2>/dev/null; do sleep 0.1; done
	head=$(flag --head "$@") n=$(($(cat "$CALLS/count" 2>/dev/null || echo 0) + 1))
	echo "$n" | tee "$CALLS/count" >"$CALLS/pr.${head/\//-}"
	rmdir "$CALLS/creating"
	echo "$head" >"$CALLS/head.$n"
	cp "$(flag --body-file "$@")" "$CALLS/body.$n"
	echo "opened: $(flag --title "$@")" >>"$CALLS/story.${head#loop/}"
	echo "https://example.com/pull/$n"
	;;
"pr edit")
	label=$(flag --add-label "$@") head=$(cat "$CALLS/head.$3")
	[[ -z $label ]] && exit
	[[ ,$(flag --remove-label "$@"), != *",${label#loop,},"* ]] || exit 1
	echo "${label#loop,loop:}" >>"$CALLS/story.${head#loop/}"
	;;
"pr comment")
	head=$(cat "$CALLS/head.$3")
	echo "comment: $(head -n1 "$(flag --body-file "$@")" | cut -d, -f1)" >>"$CALLS/story.${head#loop/}"
	cat "$(flag --body-file "$@")" >>"$CALLS/comments.${head#loop/}"
	;;
"issue create") flag --title "$@" >>"$CALLS/issues" ;;
"pr view") echo MERGEABLE ;;
"run list") echo 7 ;;
"run view") echo "linux says no" ;;
"pr merge")
	head=$(cat "$CALLS/head.$3")
	# Someone pushes to this branch between the approval and the merge.
	[[ $head == loop/moved && ! -e $CALLS/unmoved ]] && git -C "$ORIGIN" update-ref "refs/heads/$head" main
	[[ $(git -C "$ORIGIN" rev-parse "$head") == "$(flag --match-head-commit "$@")" ]] || exit 1
	# Merging this tree would undo what main got since.
	main=$(git -C "$ORIGIN" rev-parse main)
	git -C "$ORIGIN" merge-base --is-ancestor "$main" "$head" || exit 1
	commit=$(git -C "$ORIGIN" commit-tree "$head^{tree}" -p "$main" -m "$(flag --subject "$@")" -m "$(cat "$(flag --body-file "$@")")")
	git -C "$ORIGIN" update-ref refs/heads/main "$commit" "$main" || exit 1
	# The merge goes through, but the answer is lost.
	[[ $head != loop/cifails ]]
	;;
*) echo "gh stub: $*" >&2; exit 1 ;;
esac
STUB

# The checks. `bun test` also tries what hostile test code would.
cat >"$tmp/bin/bun" <<'STUB'
#!/usr/bin/env bash
echo "$*" >>shots.log
[[ $1 == test ]] || exit 0
pwd >>"$CALLS/tried"
printf '\033[31mred\033[0m %s %s\n' "$PWD/a.ts" "token:${SOME_TOKEN:-none}"
for path in "$HOME/.ssh/key" "$REPO/BACKLOG.md" ../good.break/BACKLOG.md; do
	cat "$path" >/dev/null 2>&1 && echo "read $path" >>"$CALLS/escaped"
done
for path in .git/hooks/pre-push .venv/bin/git tools/x scripts/x .claude/x node_modules/.bin/prettier ../x "$REPO-loop/.git/hooks/x" "$REPO-loop/.venv/bin/git" "$REPO-loop/x"; do
	mkdir -p "$(dirname "$path")" 2>/dev/null
	touch "$path" 2>/dev/null && echo "wrote $path" >>"$CALLS/escaped"
done
cat "$REPO-loop/.venv/bin/python" >/dev/null || echo "cannot read the shared folder" >>"$CALLS/escaped"
[[ ! -e broken ]]
STUB
printf '#!/usr/bin/env bash\nexit 0\n' >"$tmp/bin/python"
# Offline for as many calls as the file says.
cat >"$tmp/bin/curl" <<'STUB'
#!/usr/bin/env bash
left=$(cat "$CALLS/outage" 2>/dev/null || echo 0)
((left == 0)) && exit
echo $((left - 1)) >"$CALLS/outage"
exit 6
STUB
cat >"$tmp/bin/osascript" <<'STUB'
#!/usr/bin/env bash
echo "${@: -2:1}" >>"$CALLS/notified"
STUB
# Stands in for `uv venv` and the python it creates.
cat >"$tmp/bin/uv" <<'STUB'
#!/usr/bin/env bash
[[ $1 == venv ]] || exit 0
for path; do :; done
mkdir -p "$path/bin"
printf '#!/usr/bin/env bash\nmkdir -p "$MPLCONFIGDIR"\n' >"$path/bin/python"
chmod +x "$path/bin/python"
STUB
chmod +x "$tmp"/bin/*

# Deeper than the temp folder's own rule, so the sandbox sees a checkout with siblings.
git init -q --bare -b main "$ORIGIN"
git init -qb main "$tmp/work/repo"
cd "$tmp/work/repo"
git remote add origin "$ORIGIN"
mkdir -p tools scripts .claude packages/web
cp "$tools"/{loop.sh,project.sh,boxed.sh,backlog.jq} tools/
printf '# Ideas\n\n' >IDEAS.md
touch scripts/a .claude/a packages/web/a
printf '%s\n' .loop/ .venv/ .nb/ node_modules/ shots.log >.gitignore
cat >BACKLOG.md <<'EOF'
# Backlog

## Bugs

## Features

- [x] **Old item.** It has no slug. deps: none.
- [ ] **Unsorted item.** The loop leaves items without a slug alone.
- [ ] `last` **Waits for two.** Text that
  wraps. deps: good,
  fixed. Accept: test.
- [ ] `good` (spec) **Passes.** deps: none. Accept: test.
- [ ] `fixed` **Passes the second review.** deps: good.
- [ ] `flaky` **Crashes, then hits a limit.**
- [ ] `limited` **Waits out a long usage limit.**
- [ ] `offline` **Waits out a long outage.**
- [ ] `rejected` **Never passes review.**
- [ ] `child` **Needs a blocked one.** deps: rejected.
- [ ] `silent` **Gets no verdict.**
- [ ] `badchecks` **Breaks the tests.**
- [ ] `meddler` **Edits the loop.**
- [ ] `cifails` **Fails CI once.**
- [ ] `conflict` **Conflicts with main.**
- [ ] `racing` **Main moves while its CI runs.**
- [ ] `already` **An earlier item did this too.**
- [ ] `disputed` **Gets a wrong finding.**
- [ ] `screen` (spec) (owner) **Waits for the owner.**
- [ ] `on-screen` **Needs that.** deps: screen.
- [ ] `moved` **Its branch moves after approval.**

## Inbox

EOF
git add -A && git commit -qm init && git push -q origin main

expect() {
	[[ $2 == "$3" ]] || {
		echo "FAIL $1: expected '$3', got '$2'"
		cat .loop/log "$tmp/out"
		exit 1
	}
	echo "ok   $1"
}
main() { git -C "$ORIGIN" show "main:$1" 2>/dev/null || true; }
merged() { if main BACKLOG.md | grep -q "^- \[x\] \`$1\`"; then echo merged; else cat ".loop/$1.stage" 2>/dev/null || echo todo; fi; }
count() { grep -c "^$2\$" "$CALLS/$1" 2>/dev/null || true; }

tools/loop.sh run 1 >"$tmp/out" 2>&1
expect "run 1 stops after one item, the first that is ready" "$(merged good) $(merged fixed)" "merged todo"
expect "status leaves out what just merged" "$(grep -c '^good ' "$tmp/out") $(grep -c '^fixed ' "$tmp/out")" "0 1"
expect "a (spec) item gets a planner, and its spec lands" "$(count good planner) $(main specs/good.md)" "1 spec"
expect "follow-ups land in the inbox with relative paths" "$(main BACKLOG.md | sed -n '/^## Inbox/,$p' | tail -n +3)" "- [standalone] too late for this item
- [last] code-good:1 tidy this
  over two lines"
expect "a bug that fits no item becomes the first item" "$(main BACKLOG.md | sed -n '/^## Bugs/,/^## F/p' | sed -n 3,4p)" "- [ ] \`good-2\` **Empty input crashes.** - [standalone] code-good:1 crash on empty. deps:
  none. Accept: a test."
expect "an idea is kept apart, and a stale note is dropped" "$(main IDEAS.md | tail -n +3) $(main BACKLOG.md | grep -c stale)" "- a fancy icon 0"
expect "the pull request says what became of them" "$(grep -cE '^(bug|idea|drop): ' "$CALLS/comments.good")" "3"
expect "agents cannot edit the backlog" "$(main BACKLOG.md | grep -c 'may not edit')" "0"
expect "three reviewers look at it, each for something else" "$(sort "$CALLS/good.reviews" | tr '\n' ' ')" "break contract use "
expect "its worktrees and its branch are gone" "$(ls ../repo-loop-trees) $(git -C ../repo-loop worktree list | wc -l | tr -d ' ') $(git -C ../repo-loop branch --list 'loop/*')" " 1 "
expect "every role but the writer is Opus" "$(sort -u "$CALLS/models" | tr '\n' ',')" "planner opus xhigh ,reviewer opus high ,sde opus xhigh ,triage opus high ,writer sonnet ,"
expect "what a reviewer leaves behind does not land" "$(main litter)" ""
expect "the squash message is ours" "$(git -C "$ORIGIN" log -1 --format='%s|%b' main)" "Add good (#1)|Because."
expect "the verdict is a comment on the pull request" "$(grep -c 'VERDICT: APPROVE' "$CALLS/comments.good")" "3"
expect "a fence around the verdict is dropped, so ours holds" "$(grep -c '^```' "$CALLS/comments.good")" "4"
expect "the pull request opens with the backlog item" "$(grep -c '(spec) \*\*Passes.\*\* deps: none' "$CALLS/body.1")" "1"
expect "agents do not read the owner's git config" "$(jq -r .env.GIT_CONFIG_GLOBAL .loop/settings/good.json)" "/dev/null"
expect "agents can read the shared folder and not write it" "$(jq -r --arg shared "$REPO-loop/.venv" '.sandbox.filesystem | .allowRead, .denyWrite | index($shared) != null' .loop/settings/good.json | xargs)" "true true"
expect "the branch is deleted" "$(git -C "$ORIGIN" branch --list 'loop/*')" ""

code=0
tools/loop.sh run >"$tmp/out" 2>&1 || code=$?
expect "a branch that moved after approval is not merged, and the loop stops" "$code $(merged moved)" "1 approved"
expect "an item without (spec) gets no planner" "$(count fixed planner)" "0"
expect "one rejection of three sends it back, and one reviewer checks the fix" "$(merged fixed) $(sort "$CALLS/fixed.reviews" | tr '\n' ' ')" "merged break contract delta use "
expect "an item that needs no change is reviewed and ticked" "$(merged already) $(count already reviewer)" "merged 3"
expect "a wrong finding can be disputed" "$(merged disputed) $(count disputed sde)" "merged 2"
expect "a long title is not cut" "$(git -C "$ORIGIN" log --format=%s main | grep -c 'Add disputed with a title that is longer than most but still fits (#')" "1"
expect "the loop builds the bugs it finds" "$(merged good-2)" "merged"
expect "labels and comments tell the story of the reviews" "$(grep -v 'Notes that fit no item' "$CALLS/story.fixed")" "opened: Passes the second review
needs-review
changes-requested
comment: Round 1 of 4
needs-review
approved
comment: Round 2 of 4"
expect "a commit message mentions nobody" "$(git -C "$ORIGIN" log --format=%b --grep '^Add fixed' main)" 'It uses `@preact/signals` and `@media`, not a@b.'
expect "an item waits for everything it needs, across wrapped lines" "$(merged last) $(git -C "$ORIGIN" log --format=%s main | grep -E 'Add (last|fixed)' | tr '\n' ' ' | sed 's/ (#[0-9]*)//g')" "merged Add last Add fixed "
expect "a crash and a usage limit are retried without using a round" "$(merged flaky) $(count flaky sde)" "merged 4"
expect "a session that the API cut off is resumed" "$(cat "$CALLS/resumed")" "flaky: The last request failed. Continue where you stopped."
expect "usage limits and outages are waited out" "$(merged limited) $(count limited sde) $(merged offline) $(count offline sde)" "merged 31 merged 31"
expect "AI attribution never lands" "$(git -C "$ORIGIN" log --format=%B main | grep -ciE 'claude|co-authored' || true)" "0"
expect "four failed reviews block" "$(merged rejected) $(count rejected reviewer)" "blocked 6"
expect "a blocked item is flagged on its pull request" "$(tail -n 2 "$CALLS/story.rejected" | head -n1) $(git -C "$ORIGIN" branch --list loop/rejected | tr -d ' ')" "needs-human loop/rejected"
expect "the owner is notified of blocks and of a stop" "$(grep -c '^rejected is blocked' "$CALLS/notified") $(tail -n1 "$CALLS/notified")" "1 The loop stopped. See .loop/log"
expect "an item that needs a blocked one waits" "$(merged child) $(ls "$CALLS/child" 2>/dev/null)" "todo "
expect "a missing verdict counts as a failure" "$(merged silent)" "blocked"
expect "failing checks block before any review" "$(merged badchecks) $(count badchecks reviewer)" "blocked 0"
expect "work that never reached review is flagged too" "$(tr '\n' ' ' <"$CALLS/story.badchecks" | cut -d: -f1-3)" "opened: Breaks the tests needs-human comment: **The loop gave up on this item"
expect "published output has no colors, local paths or secrets" "$(grep -m1 red "$CALLS/comments.badchecks")" "red a.ts token:none"
expect "a protected change is never pushed, and an issue flags it" "$(git -C "$ORIGIN" branch --list loop/meddler) $(cat "$CALLS/issues")" " The loop needs you: meddler"
expect "a change to a protected file blocks before its checks run" "$(merged meddler) $(ls .loop/meddler.checks 2>/dev/null)" "blocked "
expect "a CI failure goes back to sde and through review again" "$(merged cifails) $(count cifails sde) $(count cifails reviewer)" "merged 2 4"
expect "a CI failure is a comment too" "$(grep -c 'linux says no' "$CALLS/comments.cifails")" "1"
expect "a merge whose answer was lost is not repeated" "$(git -C "$ORIGIN" log --format=%s main | grep -c 'Add cifails')" "1"
expect "a conflict with main goes back to sde and is reviewed" "$(merged conflict) $(main code-conflict) $(tail -n1 "$CALLS/conflict.reviews")" "merged 2 delta"
expect "a push to main during CI is brought in" "$(merged racing) $(git -C "$ORIGIN" log --format=%H --grep '^Add racing' main | xargs -I% git -C "$ORIGIN" show %:raced) $(count racing sde)" "merged main 1"
expect "the conflict does not use up a round" "$(grep -c 'conflict: round' .loop/log)" "0"
expect "what the owner adds to the backlog meanwhile survives" "$(git -C "$ORIGIN" log --format=%H --grep '^Add conflict' main | xargs -I% git -C "$ORIGIN" show %:BACKLOG.md | grep -c 'from the owner: code-conflict')" "1"
expect "an (owner) item waits once it is approved" "$(merged screen) $(merged on-screen) $(tail -n2 "$CALLS/story.screen" | head -n1) $(grep -c '^screen waits' "$CALLS/notified")" "waiting todo needs-human 1"
expect "blocked work stays off main" "$(main broken)$(main code-rejected)" ""
expect "test code cannot escape its sandbox" "$(sort -u "$CALLS/tried" | xargs -n1 basename | grep -E '^good(\.use)?$' | sort | tr '\n' ' ')$(sort -u "$CALLS/escaped" 2>/dev/null)" "good good.use "
expect "this checkout is untouched" "$(git status --porcelain) $(git log --format=%s)" " init"
expect "all locks are released" "$(ls -d .loop/lock* 2>/dev/null)" ""

touch "$CALLS/unmoved"
before=$(count moved sde)
tools/loop.sh run >"$tmp/out" 2>&1
expect "a second run resumes at the merge" "$(merged moved) $(count moved sde)" "merged $before"
expect "status names the reason" "$(tools/loop.sh status | grep -c '^meddler .*blocked .*protected')" "1"
tools/loop.sh revise screen "narrower gutter" >/dev/null
tools/loop.sh run >"$tmp/out" 2>&1
expect "revise makes the owner's change and waits again" "$(merged screen) $(git -C "$ORIGIN" show loop/screen:code-screen) $(grep -c 'narrower gutter' "$CALLS/comments.screen")" "waiting narrower 1"
tools/loop.sh accept screen >/dev/null
tools/loop.sh run >"$tmp/out" 2>&1
expect "accept merges it, and what needs it is built" "$(merged screen) $(main code-screen) $(merged on-screen)" "merged narrower merged"
expect "accept takes only what waits" "$(tools/loop.sh accept rejected 2>&1)" "loop: rejected is not waiting for you"
tools/loop.sh retry rejected >/dev/null
expect "retry clears a blocked item" "$(merged rejected)" "todo"
tools/loop.sh run 1 >"$tmp/out" 2>&1
expect "a retried item keeps its pull request" "$(grep -c '^opened' "$CALLS/story.rejected") $(grep -c '^needs-human' "$CALLS/story.rejected")" "1 2"

git pull -q origin main
backlog() {
	printf '%s\n' '## Bugs' '' '## Features' '' "$@" '' '## Inbox' >BACKLOG.md
	git commit -qam backlog && git push -q origin main
}
backlog '- [ ] `typo` **Needs nothing real.** deps: nonsense.'
code=0
tools/loop.sh run >"$tmp/out" 2>&1 || code=$?
expect "an unknown dependency stops the loop" "$code $(grep -c "needs 'nonsense'" "$tmp/out")" "1 1"

backlog '- [ ] `halt` **The owner stops the loop during this.**' '- [ ] `after` **Comes after.** deps: halt.'
tools/loop.sh run >"$tmp/out" 2>&1
expect "stop lets the current item finish" "$(merged halt) $(merged after)" "merged todo"

git pull -q origin main
backlog '- [ ] `left` **One half.**' '- [ ] `left-too` **Same section.**' '- [ ] `later` **Waits.** deps: left, right, left-too.' '' '## More' '' '- [ ] `right` **Other half.**'
tools/loop.sh run 2 >"$tmp/out" 2>&1
expect "two items are built at once, from different sections" "$(merged left) $(merged right) $(merged left-too) $(cat "$CALLS/in-vain" 2>/dev/null)" "merged merged todo "
expect "the notes of both land" "$(main BACKLOG.md | grep -c '^- \[later\] from')" "2"

git pull -q origin main
backlog '- [ ] `steady-too` **The owner breaks the backlog during this.**'
code=0
tools/loop.sh run >"$tmp/out" 2>&1 || code=$?
expect "a mistake in the backlog lets the item in progress finish" "$code $(merged steady-too) $(grep -c "needs 'nonsense'" "$tmp/out")" "1 merged 1"

git pull -q origin main
backlog '- [ ] `doomed` **Its agent always crashes.**' '- [ ] `steady` **Is built meanwhile.**' '- [ ] `next` **Comes after.**'
code=0
tools/loop.sh run >"$tmp/out" 2>&1 || code=$?
expect "when one worker gives up, the other finishes and nothing starts" "$code $(merged doomed) $(merged steady) $(merged next) $(cat "$CALLS/in-vain" 2>/dev/null)" "1 planned merged todo "

git pull -q origin main
rm .loop/doomed.stage
backlog '- [ ] `slow-one` **Slow.**' '- [ ] `slow-two` **Slow.**'
before=$(wc -l <"$CALLS/notified")
touch "$CALLS/slow.pids"
set -m
tools/loop.sh run >"$tmp/out" 2>&1 &
set +m
until [[ $(wc -l <"$CALLS/slow.pids") -eq 2 ]]; do sleep 0.1; done
kill -INT -- "-$!"
code=0
wait "$!" || code=$?
expect "ctrl-c stops both workers instead of retrying" "$code $(count slow-one sde)$(count slow-two sde) $(merged slow-one) $(merged slow-two) $(ls -d .loop/lock* 2>/dev/null)$(xargs ps -o pid= -p <"$CALLS/slow.pids")" "130 11 planned planned "
expect "ctrl-c notifies nobody" "$(wc -l <"$CALLS/notified")" "$before"

rm .loop/slow-*.stage
touch "$CALLS/hanging"
backlog '- [ ] `hang` **Its reviewers hang.**'
set -m
tools/loop.sh run >"$tmp/out" 2>&1 &
set +m
until [[ $(wc -l <"$CALLS/hanging") -eq 3 ]]; do sleep 0.1; done
kill -INT -- "-$!"
wait "$!" || true
sleep 0.5
expect "ctrl-c stops all three reviewers" "$(xargs ps -o pid= -p <"$CALLS/hanging" | wc -l | tr -d ' ') $(merged hang)" "0 built"

{
	printf '## Bugs\n\n'
	for n in {1..9}; do echo "- [ ] \`bug-$n\` **Bug.**"; done
	printf '\n## Inbox\n\n- [standalone] tenth\n- [standalone] eleventh\n'
} >"$tmp/full.md"
jq -nr --rawfile backlog "$tmp/full.md" --arg ideas '' --arg new '' --arg slug none --argjson sorted '[
	{"note": "- [standalone] tenth", "kind": "bug", "slug": "b", "title": "t", "text": "t", "accept": "a"},
	{"note": "- [standalone] eleventh", "kind": "bug", "slug": "c", "title": "t", "text": "t", "accept": "a"}
]' -f tools/backlog.jq | jq -r .backlog >"$tmp/out"
expect "a bug over the limit waits in the inbox" "$(grep -c '^- \[ \]' "$tmp/out") $(grep standalone "$tmp/out")" "10 - [standalone] eleventh"
