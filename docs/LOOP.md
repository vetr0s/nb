# Implementation loop

One scheduled task, the **driver**, works through `BACKLOG.md` continuously:
it implements a task, has it reviewed by a fresh reviewer subagent, waits for
CI, merges, and moves on to the next task, until the backlog runs dry, a run
hits its time budget, or the account's usage limit ends the session. It fires
every hour; a lock makes extra firings exit at once while a run is active, so
the next run starts soon after the previous one ends.

```
 hourly fire ─▶ take lock ─▶ finish open loop PRs ─▶ next task ─▶ implement
                                   ▲                                │
                                   │      merge ◀─ CI green ◀─ fresh reviewer
                                   └──────────────────────────────── approves
```

You audit merged work afterwards instead of merging each PR yourself. The
merge gate is: reviewer APPROVE for the exact head commit, CI success, and no
`loop:needs-human` label.

## Labels

| Label | Meaning |
|---|---|
| `loop` | PR made by the loop |
| `loop:needs-review` | open PR with no verdict for its current head commit |
| `loop:changes-requested` | last verdict was CHANGES_REQUESTED; the driver fixes it |
| `loop:approved` | approved for its head commit; merges once CI is green |
| `loop:needs-human` | the loop gave up on it (3 review rounds, CI it can't fix, protected files); it stays open for you |
| `loop:follow-up` | an issue holding a review note for a later backlog item |
| `loop:lock` | an issue that marks a driver run in progress |

Labels and comments are used instead of GitHub reviews because GitHub doesn't
let an account review its own PR, and the loop acts as you.

## Review notes: nothing lives only in a PR comment

The reviewer sorts every finding into one bucket (format in
`.claude/agents/reviewer.md`):

| Bucket | What happens |
|---|---|
| BLOCKING | PR goes back; driver fixes it before merge |
| SHOULD-FIX | small, in-scope improvement; PR goes back, driver fixes it before merge |
| FOLLOW-UP | belongs to a later backlog item or is out of scope; filed as a GitHub issue |

Follow-up issue format: title `Follow-up: <short summary>`, label
`loop:follow-up`, body starting with `Target: <exact BACKLOG.md item title>`
(or `Target: standalone`), then the note, the `file:line` it refers to, and the
PR link. Before filing, check the open follow-up issues and skip duplicates.

The driver reads the open follow-up issues targeting a backlog item before
starting it, handles each one, and closes them through `Closes #<n>` lines in
its PR body. It turns `standalone` issues into new unchecked BACKLOG.md items
under "Review follow-ups" in its next PR, also with `Closes #<n>`.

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
# follow-up issues: list open / file one / comment
gh api "$R/issues?state=open&labels=loop:follow-up&per_page=100" --jq '.[] | select(.pull_request == null) | {number, title, body}'
gh api $R/issues -f title='Follow-up: <summary>' -F body=@issue.md -f 'labels[]=loop:follow-up' --jq .number
gh api $R/issues/<n>/comments -F body=@comment.md
# merge (squash) once approved and CI is green, then delete the branch
gh api -X PUT $R/pulls/<n>/merge -f merge_method=squash -f sha=<head sha>
gh api -X DELETE $R/git/refs/heads/<branch>
# CI status of a commit (all check runs must be completed + success)
gh api "$R/commits/<sha>/check-runs" --jq '.check_runs[] | {name, status, conclusion}'
# lock: find / take / release
gh api "$R/issues?state=open&labels=loop:lock" --jq '.[] | {number, created_at}'
gh api $R/issues -f title='Loop run in progress' -f body='<session summary>' -f 'labels[]=loop:lock' --jq .number
gh api -X PATCH $R/issues/<n> -f state=closed
# create a missing label
gh api $R/labels -f name='<name>'
```

Write long bodies to a file and pass them with `-F body=@file.md`.
Push branches with `git push -u origin <branch>`. Check out a PR branch with
`git fetch --depth=50 origin <branch> && git checkout -B <branch> FETCH_HEAD`.

## Limits

- **Time budget:** don't start a new task after 90 minutes of run time; finish
  the current one and stop. A lock older than 2 hours is treated as stale.
- **Review rounds:** round 1 is a full review; rounds 2–4 are delta reviews
  that check the fixes and only the lines changed since the last verdict (see
  REVIEW). Still not approved after round 4: `loop:needs-human`.
- **SHOULD-FIX cap:** at most 3 per verdict, and only inside the backlog item's
  acceptance criterion. Anything else is a FOLLOW-UP.
- **Give-ups:** after 3 PRs are labeled `loop:needs-human` in one run, stop.
- **Protected files:** a change touching `docs/LOOP.md`, `.claude/agents/` or
  `.github/workflows/` is never merged by the loop: label it `loop:needs-human`.

---

## Task 1: driver (schedule: hourly)

```
You are the driver for the nb repo. Work continuously through the steps below
until a stop condition is reached. Read CLAUDE.md and BACKLOG.md first and
follow them. Use only the REST commands in "GitHub access" above.

0. LOCK. List open issues labeled `loop:lock`. If one exists and is less than
   2 hours old, stop at once ("another run is active"). If it is older, close
   it (stale). Create a new lock issue and remember its number. Release it
   (close it) when you stop for ANY reason, including errors.

1. FINISH OPEN LOOP PRs, oldest first. Skip any labeled `loop:needs-human`.
   - If it touches a protected file: label `loop:needs-human`, comment why, next.
   - Check out its branch (fetch it). If the last "VERDICT:" comment says
     APPROVE and names the current head commit (or, for older comments without
     a HEAD line, was posted after the head commit), go to MERGE.
   - Otherwise run REVIEW (fixing CHANGES_REQUESTED items first if the last
     verdict asked for them), then MERGE if approved.

2. NEXT TASK. Fetch main. Take the first unchecked BACKLOG.md item whose
   dependencies are merged into main and that no open PR already covers. If
   none, stop ("backlog has nothing ready"). If 90 minutes have passed, stop.
   - Create branch `claude/<short-slug>` from main (if it exists without a PR,
     reuse it). List open `loop:follow-up` issues; those targeting this item
     are part of the task. Add `standalone` ones as unchecked items under
     "Review follow-ups" in BACKLOG.md.
   - Implement the item with tests. Run `bun run typecheck`, `bun test` and
     `python -m unittest discover kernel` until they pass. Tick the item;
     update CLAUDE.md if its rules require it.
   - Push and open a PR to main (title: the backlog item; body: acceptance
     criterion, how it was verified, `Closes #<n>` per follow-up handled).
     Label it `loop` and `loop:needs-review`.
   - Run REVIEW, then MERGE if approved. Then repeat step 2.

REVIEW (up to 4 rounds per PR, counting earlier "VERDICT:" comments):
   a. Start a NEW `reviewer` subagent each round (never reuse one; it must not
      see your reasoning). Give it only: the backlog item, its acceptance
      criterion, the follow-up issues the PR should handle, and the diff range
      `origin/main...HEAD`.
      Round 1 is a FULL review. From round 2 on, ask for a DELTA review and
      also give it the previous verdict comment and the range
      `<previous HEAD sha>..HEAD`. In a delta review the reviewer confirms each
      earlier BLOCKING and SHOULD-FIX item is fixed and reviews only the lines
      changed since then. A new BLOCKING bug anywhere still counts; a new
      SHOULD-FIX must be on a changed line; everything else it notices is a
      FOLLOW-UP. This makes reviews converge instead of finding new nits on
      untouched code every round.
   b. File its FOLLOW-UP items as issues (format above; skip duplicates).
   c. Post its reply as ONE PR comment, verbatim, with a first line
      `HEAD: <full head sha>` followed by its VERDICT block, and each FOLLOW-UP
      line ending in its issue number.
   d. APPROVE: label `loop:approved` (remove the other review labels).
      CHANGES_REQUESTED: fix every BLOCKING and SHOULD-FIX item, rerun the
      checks, push, and start the next round. After round 4 without APPROVE:
      label `loop:needs-human`, comment a short summary, and move on.

MERGE:
   - Poll the head commit's check runs every 60 seconds for up to 20 minutes.
   - All completed and successful, last verdict APPROVE for this exact head,
     no `loop:needs-human`, no protected files: squash-merge with the head sha,
     delete the branch, fetch main.
   - CI failed: read the failure, fix it, push, and go back to REVIEW (it
     counts as a round). CI still pending after 20 minutes: leave the PR
     labeled `loop:approved` (the next run merges it) and continue.

STOP when: nothing is ready, the 90-minute budget is used, 3 PRs were given
up on in this run, or something outside the repo is broken (setup, GitHub
access). Before stopping: release the lock, then end with a summary: PRs
merged, PRs left open and why, follow-up issues filed, and anything that needs
the owner.

Never push directly to main. Never edit docs/LOOP.md, .claude/agents/ or
.github/workflows/. Never merge a PR without a fresh APPROVE for its head
commit and green CI.
```

## Task 2: reviewer (retired)

Reviews now happen inside the driver run, so re-reviews no longer depend on a
GitHub event. Pause the "nb: reviewer" scheduled task. If it fires anyway:
stop immediately and report "reviewer task is retired; see docs/LOOP.md".

## Your part

- Skim merged PRs once or twice a day. Anything wrong becomes an issue labeled
  `loop:follow-up` with `Target: standalone`; the driver picks it up.
- Handle `loop:needs-human` PRs: fix, merge, or close them, then remove the label.
- Close follow-up issues you disagree with, or edit their Target.
- If a run's summary says the lock was stale or setup failed, look at that
  run's session first.
