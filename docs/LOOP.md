# Implementation / review loop

Two cloud scheduled tasks work through `BACKLOG.md`. You stay in control by
merging PRs. Nothing reaches `main` without you.

```
  every 2h                     on PR opened / updated
┌─────────────┐  opens PR   ┌──────────────┐
│ implementer │ ──────────▶ │   reviewer   │
│ (1 task/run)│ ◀────────── │ (comments +  │
└─────────────┘   labels    │   labels)    │
       ▲                    └──────────────┘
       │ you merge approved PRs
```

## Labels (create these once in GitHub)

| Label | Meaning |
|---|---|
| `loop` | PR made by the loop (the reviewer trigger filters on it) |
| `loop:needs-review` | waiting for the reviewer |
| `loop:changes-requested` | reviewer found blocking issues; implementer fixes next run |
| `loop:approved` | ready for you to merge |
| `loop:needs-human` | 3 review rounds without approval, or the loop is stuck |

Labels and comments are used instead of GitHub's approve or request-changes
reviews, because GitHub doesn't let an account review its own PR, and both
tasks act as you.

## GitHub access: REST only

GitHub's GraphQL API is blocked in Claude Code cloud sessions, so `gh pr list`,
`gh pr create`, `gh pr edit`, `gh pr view` and `gh label list` fail with HTTP 403.
Use `gh api` with REST paths instead (`R=repos/vetr0s/nb`):

```sh
R=repos/vetr0s/nb
# open PRs with their labels
gh api "$R/pulls?state=open&per_page=100" --jq '.[] | {number, title, head: .head.ref, labels: [.labels[].name]}'
# one PR / its changed files
gh api $R/pulls/<n>
gh api "$R/pulls/<n>/files?per_page=100" --jq '.[].filename'
# open a PR (prints its number), then label it
gh api $R/pulls -f title='<t>' -f head='<branch>' -f base=main -F body=@body.md --jq .number
gh api $R/issues/<n>/labels -f 'labels[]=loop' -f 'labels[]=loop:needs-review'
# remove a label
gh api -X DELETE $R/issues/<n>/labels/loop:needs-review
# PR conversation comments: post / read
gh api $R/issues/<n>/comments -F body=@comment.md
gh api "$R/issues/<n>/comments?per_page=100" --jq '.[] | {user: .user.login, created_at, body}'
# inline review comments: post / read
gh api $R/pulls/<n>/comments -f body='<text>' -f commit_id=<head sha> -f path=<file> -F line=<n> -f side=RIGHT
gh api "$R/pulls/<n>/comments?per_page=100"
# create a missing label
gh api $R/labels -f name='<name>'
```

Write long bodies to a file and pass them with `-F body=@file.md`.
Push branches with `git push -u origin <branch>`. Check out a PR branch with
`git fetch --depth=50 origin <branch> && git checkout -B <branch> FETCH_HEAD`.

## Limits

- **One backlog task per implementer run.**
- **At most 2 open `loop` PRs.** If two are open, the implementer only fixes
  them, so unreviewed work can't pile up.
- **After 3 review rounds,** the PR gets `loop:needs-human`, and the loop
  leaves it alone.

---

## Task 1: implementer (schedule trigger, every 2 hours)

```
You are the implementer for the nb repo. Do ONE unit of work, then stop.

Read CLAUDE.md and BACKLOG.md first and follow them. Use only the REST
commands in the "GitHub access" section of docs/LOOP.md (no gh pr / gh label).

1. Fix requested changes first. List open PRs and find one labeled
   `loop:changes-requested`. If there is one:
   check out its branch, read every review comment since the last push, fix each
   BLOCKING item, run `bun run typecheck`, `bun test` and the kernel tests until they
   pass, push, replace the label with `loop:needs-review`, and reply to the review
   comment summarizing what changed. Then stop.
   If the PR already has 3 or more reviewer comments starting with "VERDICT:", label it
   `loop:needs-human` instead, comment why, and stop.

2. Respect the work-in-progress limit. If there are 2 or more open PRs labeled `loop`, stop and report that.

3. Otherwise take the first unchecked BACKLOG.md item whose dependencies are done
   (merged into main). Create branch `claude/<short-slug>` from main.
   Implement it with tests. Run typecheck and all tests until they pass.
   Tick the item in BACKLOG.md and update CLAUDE.md if the rules there require it.

4. Before opening the PR, have the `reviewer` subagent check your branch
   against main, giving it the backlog item and its acceptance criterion. Fix
   every BLOCKING item it reports, then run it again, up to 3 times in total.

5. Push the branch, open a PR to main, then add labels `loop` and `loop:needs-review`
   (two REST calls: create the PR, then add labels). Title: the backlog item.
   Body: the acceptance criterion, how it was verified (commands + results), the
   reviewer's final verdict, and any follow-ups you added to BACKLOG.md.

Never merge or push to main. Never change the reviewer agent, CI or this loop's files.
If you're blocked (unclear requirement, missing decision), add a note under
"Open questions" in CLAUDE.md on a branch, open a PR labeled `loop:needs-human`, and stop.
```

## Task 2: reviewer (GitHub trigger)

Trigger: **Pull request**, actions **opened** and **synchronize** only (not
"labeled", or every label change would re-trigger it). Filter: labels include
`loop`, base branch `main`.

```
You are the independent reviewer for a PR in the nb repo. You review; you never
edit code, push, approve or merge.

0. Use only the REST commands in the "GitHub access" section of docs/LOOP.md
   (no gh pr / gh label). Pick the PR to review: the one whose event started this
   run; if there is none, every open PR labeled `loop:needs-review`, one after
   another. If no PR qualifies, stop.
1. Check out the PR's head. Read CLAUDE.md, DESIGN.md and the BACKLOG.md item
   named in the PR title/body.
2. Ignore the PR description's claims; verify everything yourself. Run
   `bun run typecheck`, `bun test` and `python -m unittest discover kernel`.
3. Review the full diff against main using the checklist and output format in
   .claude/agents/reviewer.md (follow it yourself; don't delegate).
4. Post the result as ONE PR comment starting with "VERDICT:". Add inline comments
   only for BLOCKING items, each with what to change.
5. Set labels: remove `loop:needs-review`; add `loop:approved` if APPROVE, otherwise
   `loop:changes-requested`. If this is the 3rd "VERDICT:" comment on the PR and it is
   still CHANGES_REQUESTED, add `loop:needs-human` instead.
```

## Your part

- Merge `loop:approved` PRs. Squash-merging keeps the history tidy.
- Handle `loop:needs-human` PRs, then remove the label or close the PR.
- Every few days, read a couple of merged diffs closely. Tighten CLAUDE.md or
  the reviewer checklist where the loop drifts.
