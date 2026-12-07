# Implementation loop

`tools/loop.sh` builds the open items in `BACKLOG.md` one at a time, on the owner's
Mac, and merges them to `main`. The owner audits merged work afterwards.

```
next item ─▶ (planner) ─▶ sde ─▶ checks ─▶ PR ─▶ 3 reviewers ─▶ main merged in + CI ─▶ merge
                           ▲        │                 │                 │
                           └────────┴─────── fix ◀────┴─────────────────┘
```

Every role is a fresh `claude -p` session that can only edit files. The script runs the
checks, reads the verdicts, commits, pushes, merges and keeps `BACKLOG.md`. No agent has
GitHub access, and nothing on GitHub is read back as an instruction or a verdict.

## Running it

```sh
tools/loop.sh run        # build until nothing is ready
tools/loop.sh run 1      # build one item, then stop
tools/loop.sh stop       # finish the current item, then stop
tools/loop.sh status     # every open item, its stage, and why it is blocked
tools/test_loop.sh       # test the loop itself, after any change to it

tools/loop.sh accept pins                # merge an item that waits for you
tools/loop.sh revise pins "smaller icon" # have a waiting or blocked item changed
tools/loop.sh retry pins                 # start a blocked item over
```

Run it in tmux. Ctrl-c is safe at any point, and the next run resumes where it stopped.
It keeps the Mac awake, but closing the lid still puts it to sleep.

It needs macOS, `gh` logged in, `bun`, `uv`, `jq`, Chrome, and the `planner` and `sde`
agents in `~/.claude/agents`. The reviewer is `.claude/agents/reviewer.md`.

## Rules

- **Order:** the first open item whose `deps` are all ticked on `main`. Items without a
  slug are skipped. `(spec)` items get `specs/<slug>.md` from the planner first.
- **Checkpoints:** an `(owner)` item waits after its approval until `accept`. Put the mark
  on what later items will copy, such as the first screen.
- **Checks:** frozen install, typecheck, `bun test`, the kernel tests with pandas and
  matplotlib present, and `bun run shots` when `packages/web` changed.
- **Reviews:** in round 1, three reviewers see the whole change at the same time. One
  tries to break it, one holds it to what was asked, and one uses it. All three must
  approve. Later rounds have one reviewer, who checks the fixes and the lines changed
  since, so reviews converge. The sde can dispute a finding, and that reviewer decides.
- **Merge gate:** every reviewer approves the commit. The script then merges `main` into
  it, runs the checks again if that brought anything in, and adds its own changes to
  `BACKLOG.md` and `IDEAS.md`. CI passes, and GitHub merges exactly that commit.
- **Conflicts with `main`** go back to the sde, and the result is reviewed.
- **Giving up:** an item is blocked after 4 failed rounds, or when it changes a protected
  file. Its work stays on `loop/<slug>` in the clone, and items that need it wait.
- **Usage limits and network outages** are waited out, however long they take. A server
  error is retried after 1, 2, 4, 8 and 16 minutes, then every 30, and a crash every 30,
  up to 24 times. A session that the API cut off is resumed. None of these uses up a round.
- **Protected files:** `tools/`, `scripts/`, `.claude/`, `.github/` and this file. Only
  the owner changes what judges or runs the agents.

## On GitHub

The pull request opens once the checks pass, before the first review. Every review and CI
failure is a comment on it, and one label says where it stands:

| Label | Meaning |
|---|---|
| `loop:needs-review` | the reviewer has it |
| `loop:changes-requested` | the sde is fixing it |
| `loop:approved` | it merges when CI passes |
| `loop:needs-human` | blocked or waiting for `accept`, and the last comment says which |

A blocked item is always on GitHub. If it changes a protected file, that work is not
pushed, and an issue stands in when there is no pull request yet.

This is a record. The loop reads no comment or label, so replying there changes nothing.
To steer an item, add a note tagged `[<slug>]` to the Inbox on `main` before it starts.
Edits to `BACKLOG.md` on `main` are safe at any time.

GitHub notifies nobody, because the loop acts as the owner. A Mac notification appears
when an item is blocked or waits for you, and when the loop stops or finishes.

## Follow-ups

What the sde and the reviewers notice outside the item goes to `## Inbox` in `BACKLOG.md`
when it merges, each note tagged with the item it belongs to. That item's sde handles it.

A note that fits no item is tagged `[standalone]`. Before each merge, a triage session
checks those against the code. A confirmed bug becomes an item under `## Bugs`, which is
built before anything else. At most 10 can be open, and more wait in the Inbox. Everything
else goes to `IDEAS.md` or, if it is no longer true, is dropped. The pull request lists
what was decided and why.

## Isolation

Agents work in a clone at `../nb-loop`, so this checkout is free to use. Each reviewer gets
a worktree of it in `../nb-loop-trees`, which is deleted after the review. They can't read
credentials or other repositories, can't write outside the clone, and reach only the npm
registry. The checks run code that agents wrote, so they run in `tools/boxed.sh`, which
has the same limits and no network but loopback. Both lists of locked paths cover
anything that would later run outside the sandbox: git hooks, settings and `PATH`.

State and logs are in `.loop/`: `log`, each agent's full result, and the last checks,
verdict and CI output of the current item.

## The owner's part

- Skim merged PRs. Anything wrong becomes a backlog item or a tagged Inbox note.
- Read `IDEAS.md` now and then. Move what you want to `BACKLOG.md`, and delete the rest.
- Look at what is labeled `loop:needs-human`. For a waiting item, `accept` or
  `revise`. For a blocked one, `revise` with what to do, or fix the item's text on `main`
  and `retry`. Both reuse the pull request. Close the issue, if there is one.
