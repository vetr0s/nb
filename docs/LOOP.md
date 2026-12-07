# Implementation loop

`tools/loop.sh` builds the open items in `BACKLOG.md` one at a time, on the owner's
Mac, and merges them to `main`. The owner audits merged work afterwards.

```
fetch main ─▶ next item ─▶ (planner) ─▶ sde ─▶ checks ─▶ PR ─▶ reviewer ─▶ CI ─▶ merge
                                         ▲        │               │         │
                                         └────────┴───── fix ◀────┴─────────┘
```

Every role is a fresh `claude -p` session that can only edit files. The script runs the
checks, reads the verdict, commits, pushes and merges. No agent has GitHub access, and
nothing on GitHub is read back as an instruction or a verdict.

## Running it

```sh
tools/loop.sh run        # build until nothing is ready
tools/loop.sh run 1      # build one item, then stop
tools/loop.sh status     # every open item, its stage, and why it is blocked
tools/loop.sh retry pins # start a blocked item over
tools/test_loop.sh       # test the loop itself, after any change to it
```

Run it in tmux. Ctrl-c is safe at any point, and the next run resumes where it stopped.
It keeps the Mac awake, but closing the lid still puts it to sleep.

It needs macOS, `gh` logged in, `bun`, `uv`, `jq`, Chrome, and the `planner` and `sde`
agents in `~/.claude/agents`. The reviewer is `.claude/agents/reviewer.md`.

## Rules

- **Order:** the first open item whose `deps` are all ticked on `main`. Items without a
  slug are skipped. `(spec)` items get `specs/<slug>.md` from the planner first.
- **Checks:** frozen install, typecheck, `bun test`, the kernel tests with pandas and
  matplotlib present, and `bun run shots` when `packages/web` changed.
- **Merge gate:** checks pass, a fresh reviewer approves the commit, CI passes, and
  GitHub merges exactly that commit. The only thing added after the approval is the
  review's follow-ups, in `BACKLOG.md`.
- **Reviews:** round 1 covers the whole change. Later rounds check the fixes and the
  lines changed since, so reviews converge.
- **Giving up:** an item is blocked after 4 failed rounds, on a conflict with `main`, or
  when it changes a protected file. Its work stays on `loop/<slug>` in the clone, and
  items that need it wait.
- **Usage limits and network outages** are waited out, however long they take. A crash is
  retried every 30 minutes, 24 times. None of these uses up a round.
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
| `loop:needs-human` | blocked, and the last comment says why |

A blocked item is always on GitHub. If it changes a protected file, that work is not
pushed, and an issue stands in when there is no pull request yet.

This is a record. The loop reads no comment or label, so replying there changes nothing.
To steer an item, add a note tagged `[<slug>]` to the Inbox on `main` before it starts.

GitHub notifies nobody, because the loop acts as the owner. A Mac notification appears
when an item is blocked and when the loop stops or finishes.

## Follow-ups

The reviewer's FOLLOW-UP findings go to `## Inbox` in `BACKLOG.md`, each tagged with the
item it belongs to. That item's sde handles the note and deletes it. `[standalone]` notes
wait for the owner, so the loop never adds to its own work.

## Isolation

Agents work in a clone at `../nb-loop`, so this checkout is free to use. They can't read
credentials or other repositories, can't write outside the clone, and reach only the npm
registry. The checks run code that agents wrote, so they run in `tools/boxed.sh`, which
has the same limits and no network but loopback. Both lists of locked paths cover
anything that would later run outside the sandbox: git hooks, settings and `PATH`.

State and logs are in `.loop/`: `log`, each agent's full result, and the last checks,
verdict and CI output of the current item.

## The owner's part

- Skim merged PRs. Anything wrong becomes a backlog item or a tagged Inbox note.
- Turn `[standalone]` notes into items, or delete them.
- Look at what is labeled `loop:needs-human`. Either finish that pull request and merge
  it, or fix the item's text on `main` and `retry`, which reuses the pull request. Close
  the issue, if there is one.
