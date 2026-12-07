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
export HOME=$tmp/home CALLS=$tmp/calls ORIGIN=$tmp/origin.git PATH=$tmp/bin:$PATH
export LOOP_RETRY_WAIT=0 LOOP_NET_WAIT=0 LOOP_CI_POLL=0 LOOP_AWAKE=1
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com
export SOME_TOKEN=hunter2
echo key >"$HOME/.ssh/key"

cat >"$tmp/bin/claude" <<'STUB'
#!/usr/bin/env bash
prompt=$2 role=writer
[[ $3 == --agent ]] && role=$4
slug=$(grep -oE 'backlog item `[a-z-]+`' <<<"$prompt" | head -n1 | cut -d'`' -f2)
echo "$role" >>"$CALLS/$slug"
[[ $role == reviewer ]] && echo "${prompt%% *}" >>"$CALLS/$slug.reviews"
n=$(grep -c "^$role\$" "$CALLS/$slug")
result=ok
verdict() { result=$(printf '```\nVERDICT: %s\nBLOCKING:\n- none\nFOLLOW-UP:\n%s\n```' "$1" "${2:-- none}"); }
case $role in
planner) mkdir -p specs && echo spec >"specs/$slug.md" ;;
sde)
	# A usage limit exits 0 with is_error set, and a crash exits 1.
	[[ $slug == flaky && $n == 1 ]] && exit 1
	[[ $slug == flaky && $n == 2 ]] && { echo '{"is_error":true,"result":"limit"}'; exit 0; }
	# More often than the loop retries a crash.
	[[ $slug == limited && $n -le 30 ]] && { echo '{"is_error":true,"result":"You'"'"'ve hit your session limit"}'; exit 0; }
	[[ $slug == offline && $n -le 30 ]] && { echo 2 >"$CALLS/outage"; exit 1; }
	echo "$n" >"code-$slug"
	[[ $slug == badchecks ]] && touch broken
	[[ $slug == meddler ]] && echo '# mine' >>tools/boxed.sh
	# Like the real one, it catches the interrupt and exits normally.
	[[ $slug == slow ]] && { trap 'exit 1' INT; touch "$CALLS/ready"; for _ in {1..100}; do sleep 0.1; done; }
	;;
reviewer)
	case $slug in
	rejected) verdict CHANGES_REQUESTED ;;
	silent) result="Looks good to me" ;;
	fixed) if ((n == 1)); then verdict CHANGES_REQUESTED; else verdict APPROVE; fi ;;
	good) touch litter && verdict APPROVE "- [last] $PWD/code-good:1 tidy this"$'\n  over two lines\n- [standalone] another' ;;
	*) verdict APPROVE ;;
	esac
	;;
writer)
	result="Add $slug"$'\n\nBecause.'
	[[ $slug == fixed ]] && result=$'Add fixed\n\nIt uses @preact/signals and `@media`, not a@b.'
	[[ $slug == flaky ]] && result=$'Add flaky\n\nCo-Authored-By: Claude'
	;;
esac
jq -n --arg r "$result" '{is_error: false, result: $r}'
STUB

# GitHub: a merge squashes the branch onto main in the bare origin, if the commit is the one named.
cat >"$tmp/bin/gh" <<'STUB'
#!/usr/bin/env bash
flag() { local name=$1; shift; while (($#)); do [[ $1 == "$name" ]] && echo "$2" && return; shift; done; }
case "$1 $2" in
"auth status" | "label create") ;;
"api "*)
	sha=${2#*commits/} sha=${sha%/check-runs}
	if git -C "$ORIGIN" cat-file -e "$sha:code-cifails" 2>/dev/null && [[ $(git -C "$ORIGIN" show "$sha:code-cifails") == 1 ]]; then echo fail; else echo pass; fi
	;;
"pr list") cat "$CALLS/pr.$(flag --head "$@" | tr / -)" 2>/dev/null || true ;;
"pr create")
	head=$(flag --head "$@") n=$(($(cat "$CALLS/count" 2>/dev/null || echo 0) + 1))
	echo "$n" | tee "$CALLS/count" >"$CALLS/pr.${head/\//-}"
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
"pr view") if [[ $(cat "$CALLS/head.$3") == loop/conflict ]]; then echo CONFLICTING; else echo MERGEABLE; fi ;;
"run list") echo 7 ;;
"run view") echo "linux says no" ;;
"pr merge")
	head=$(cat "$CALLS/head.$3")
	# Someone pushes to this branch between the approval and the merge.
	[[ $head == loop/moved && ! -e $CALLS/unmoved ]] && git -C "$ORIGIN" update-ref "refs/heads/$head" main
	[[ $(git -C "$ORIGIN" rev-parse "$head") == "$(flag --match-head-commit "$@")" ]] || exit 1
	commit=$(git -C "$ORIGIN" commit-tree "$head^{tree}" -p main -m "$(flag --subject "$@")" -m "$(cat "$(flag --body-file "$@")")")
	git -C "$ORIGIN" update-ref refs/heads/main "$commit"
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
touch "$CALLS/tried"
printf '\033[31mred\033[0m %s %s\n' "$PWD/a.ts" "token:${SOME_TOKEN:-none}"
for path in "$HOME/.ssh/key" ../repo/BACKLOG.md; do
	cat "$path" >/dev/null 2>&1 && echo "read $path" >>"$CALLS/escaped"
done
for path in .git/hooks/pre-push .venv/bin/git tools/x scripts/x .claude/x node_modules/.bin/prettier ../x; do
	mkdir -p "$(dirname "$path")" 2>/dev/null
	touch "$path" 2>/dev/null && echo "wrote $path" >>"$CALLS/escaped"
done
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
for text; do :; done
echo "$text" >>"$CALLS/notified"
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
cp "$tools/loop.sh" "$tools/boxed.sh" tools/
touch scripts/a .claude/a packages/web/a
printf '%s\n' .loop/ .venv/ .nb/ node_modules/ shots.log >.gitignore
cat >BACKLOG.md <<'EOF'
# Backlog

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
expect "follow-ups land in the inbox with relative paths" "$(main BACKLOG.md | sed -n '/^## Inbox/,$p' | tail -n +3)" "- [last] code-good:1 tidy this
  over two lines
- [standalone] another"
expect "what a reviewer leaves behind does not land" "$(main litter)" ""
expect "the squash message is ours" "$(git -C "$ORIGIN" log -1 --format='%s|%b' main)" "Add good (#1)|Because."
expect "the verdict is a comment on the pull request" "$(grep -c 'VERDICT: APPROVE' "$CALLS/comments.good")" "1"
expect "a fence around the verdict is dropped, so ours holds" "$(grep -c '^```' "$CALLS/comments.good")" "2"
expect "the pull request opens with the backlog item" "$(grep -c '(spec) \*\*Passes.\*\* deps: none' "$CALLS/body.1")" "1"
expect "agents do not read the owner's git config" "$(jq -r .env.GIT_CONFIG_GLOBAL .loop/settings.json)" "/dev/null"
expect "the branch is deleted" "$(git -C "$ORIGIN" branch --list 'loop/*')" ""

code=0
tools/loop.sh run >"$tmp/out" 2>&1 || code=$?
expect "a branch that moved after approval is not merged, and the loop stops" "$code $(merged moved)" "1 approved"
expect "an item without (spec) gets no planner" "$(count fixed planner)" "0"
expect "the second review is a delta review" "$(merged fixed) $(tr '\n' ' ' <"$CALLS/fixed.reviews")" "merged FULL DELTA "
expect "labels and comments tell the story of the reviews" "$(cat "$CALLS/story.fixed")" "opened: Passes the second review
needs-review
changes-requested
comment: Round 1 of 4
needs-review
approved
comment: Round 2 of 4"
expect "a commit message mentions nobody" "$(git -C "$ORIGIN" log --format=%b --grep '^Add fixed' main)" 'It uses `@preact/signals` and `@media`, not a@b.'
expect "an item waits for everything it needs, across wrapped lines" "$(merged last) $(git -C "$ORIGIN" log --format=%s main | grep -E 'Add (last|fixed)' | tr '\n' ' ' | sed 's/ (#[0-9]*)//g')" "merged Add last Add fixed "
expect "a crash and a usage limit are retried without using a round" "$(merged flaky) $(count flaky sde)" "merged 3"
expect "usage limits and outages are waited out" "$(merged limited) $(count limited sde) $(merged offline) $(count offline sde)" "merged 31 merged 31"
expect "AI attribution never lands" "$(git -C "$ORIGIN" log --format=%B main | grep -ciE 'claude|co-authored' || true)" "0"
expect "four failed reviews block" "$(merged rejected) $(count rejected reviewer)" "blocked 4"
expect "a blocked item is flagged on its pull request" "$(tail -n 2 "$CALLS/story.rejected" | head -n1) $(git -C "$ORIGIN" branch --list loop/rejected | tr -d ' ')" "needs-human loop/rejected"
expect "the owner is notified of blocks and of a stop" "$(grep -c '^rejected is blocked' "$CALLS/notified") $(tail -n1 "$CALLS/notified")" "1 The loop stopped. See .loop/log"
expect "an item that needs a blocked one waits" "$(merged child) $(ls "$CALLS/child" 2>/dev/null)" "todo "
expect "a missing verdict counts as a failure" "$(merged silent)" "blocked"
expect "failing checks block before any review" "$(merged badchecks) $(count badchecks reviewer)" "blocked 0"
expect "work that never reached review is flagged too" "$(tr '\n' ' ' <"$CALLS/story.badchecks" | cut -d: -f1-3)" "opened: Breaks the tests needs-human comment: **The loop gave up on this item"
expect "published output has no colors, local paths or secrets" "$(grep -m1 red "$CALLS/comments.badchecks")" "red a.ts token:none"
expect "a protected change is never pushed, and an issue flags it" "$(git -C "$ORIGIN" branch --list loop/meddler) $(cat "$CALLS/issues")" " The loop needs you: meddler"
expect "a change to a protected file blocks before its checks run" "$(merged meddler) $(ls .loop/meddler.checks 2>/dev/null)" "blocked "
expect "a CI failure goes back to sde and through review again" "$(merged cifails) $(count cifails sde) $(count cifails reviewer)" "merged 2 2"
expect "a CI failure is a comment too" "$(grep -c 'linux says no' "$CALLS/comments.cifails")" "1"
expect "a merge whose answer was lost is not repeated" "$(git -C "$ORIGIN" log --format=%s main | grep -c 'Add cifails')" "1"
expect "a conflict with main blocks" "$(merged conflict) $(cat .loop/conflict.reason | cut -d' ' -f2-)" "blocked conflicts with main"
expect "blocked work stays off main" "$(main broken)$(main code-rejected)" ""
expect "test code cannot escape its sandbox" "$(ls "$CALLS/tried") $(sort -u "$CALLS/escaped" 2>/dev/null)" "$CALLS/tried "
expect "this checkout is untouched" "$(git status --porcelain) $(git log --format=%s)" " init"
expect "the lock is released" "$(ls -d .loop/lock 2>/dev/null)" ""

touch "$CALLS/unmoved"
before=$(count moved sde)
tools/loop.sh run >"$tmp/out" 2>&1
expect "a second run resumes at the merge" "$(merged moved) $(count moved sde)" "merged $before"
expect "status names the reason" "$(tools/loop.sh status | grep -c '^meddler .*blocked .*protected')" "1"
tools/loop.sh retry rejected >/dev/null
expect "retry clears a blocked item" "$(merged rejected)" "todo"
tools/loop.sh run 1 >"$tmp/out" 2>&1
expect "a retried item keeps its pull request" "$(grep -c '^opened' "$CALLS/story.rejected") $(grep -c '^needs-human' "$CALLS/story.rejected")" "1 2"

git pull -q origin main
printf '%s\n' '- [ ] `typo` **Needs nothing real.** deps: nonsense.' '- [ ] `slow` **Slow.**' >BACKLOG.md
git commit -qam slow && git push -q origin main
code=0
tools/loop.sh run >"$tmp/out" 2>&1 || code=$?
expect "an unknown dependency stops the loop" "$code $(grep -c "needs 'nonsense'" "$tmp/out")" "1 1"

echo '- [ ] `slow` **Slow.**' >BACKLOG.md
git commit -qam slow && git push -q origin main
before=$(wc -l <"$CALLS/notified")
set -m
tools/loop.sh run >"$tmp/out" 2>&1 &
set +m
until [[ -e $CALLS/ready ]]; do sleep 0.1; done
kill -INT -- "-$!"
code=0
wait "$!" || code=$?
expect "ctrl-c stops the loop instead of retrying" "$code $(count slow sde) $(merged slow) $(ls -d .loop/lock 2>/dev/null)" "130 1 planned "
expect "ctrl-c notifies nobody" "$(wc -l <"$CALLS/notified")" "$before"
