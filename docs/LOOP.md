# Implementation loop

`tools/loop.sh` builds the open items in `BACKLOG.md` one at a time, on the owner's
Mac, and merges them to `main`. The owner audits merged work afterwards.

```
fetch main ─▶ next item ─▶ (planner) ─▶ sde ─▶ checks ─▶ reviewer ─▶ PR + CI ─▶ merge
                                         ▲        │          │           │
                                         └────────┴── fix ◀──┴───────────┘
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
- **Usage limits and crashes** wait 30 minutes and retry without using up a round.
- **Protected files:** `tools/`, `scripts/`, `.claude/`, `.github/` and this file. Only
  the owner changes what judges or runs the agents.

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
- Look at blocked items in `status`. Fix the item's text or its branch, then `retry`.
