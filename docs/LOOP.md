# Implementation loop

`tools/loop.sh` builds the open items in `BACKLOG.md` two at a time, on the owner's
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
tools/loop.sh stop       # finish the items in progress, then stop
tools/loop.sh status     # every open item, its stage, and why it is blocked
tools/test_loop.sh       # test the loop itself, after any change to it

tools/loop.sh accept pins                # merge an item that waits for you
tools/loop.sh revise pins "smaller icon" # have a waiting or blocked item changed
tools/loop.sh retry pins                 # start a blocked item over
```

`LOOP_WORKERS=1 tools/loop.sh run` builds one item at a time, for when usage is tight.

Run it in tmux. Ctrl-c is safe at any point, and the next run resumes where it stopped.
It keeps the Mac awake, but closing the lid still puts it to sleep.

It needs macOS, bash 5.1 or later, `gh` logged in, `bun`, `uv`, `jq`, Chrome, and the
`planner` and `sde` agents in `~/.claude/agents`. The reviewer is
`.claude/agents/reviewer.md`.

## Rules

- **Order:** the first open item whose `deps` are all ticked on `main`. Items without a
  slug are skipped. While one item is built, the next comes from another section if it
  can, because items of one section tend to change the same files.
- **Specs:** `(spec)` items get `specs/<slug>.md` from the planner first.
- **Checkpoints:** an `(owner)` item waits after its approval until `accept`. Put the mark
  on what later items will copy, such as the first screen.
- **Checks:** frozen install, typecheck, `bun test`, the kernel tests with pandas and
  matplotlib present, and `bun run shots` when `packages/web` changed.
- **Reviews:** in round 1, three reviewers see the whole change at the same time. One
  tries to break it, one holds it to what was asked, and one uses it. All three must
  approve. Later rounds have one reviewer, who checks the fixes and the lines changed
  since, so reviews converge. The sde can dispute a finding, and that reviewer decides.
- **Merge gate:** every reviewer approves the commit. Then, for one item at a time, the
  script merges `main` into it, runs the checks again if that brought anything in, and adds
  its own changes to `BACKLOG.md` and `IDEAS.md`. CI passes, and GitHub merges exactly that
  commit.
- **Conflicts with `main`** go back to the sde, and the result is reviewed.
- **Giving up:** an item is blocked after 4 failed rounds, or when it changes a protected
  file. Its worktree stays, and items that need it wait. If a worker can't go on at all,
  the other finishes its item and the loop stops.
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
checks those against the code. A confirmed bug that people would run into in ordinary use
becomes an item under `## Bugs`, which comes first in the backlog. At most 10 can be open,
and more wait in the Inbox. Everything else, rare faults included, goes to `IDEAS.md` or, if
it is no longer true, is dropped. The pull request lists what was decided and why.

## Isolation

Each item has a git worktree in `../nb-loop-trees`, and each reviewer a throwaway one, so
this checkout is free to use. They share the clone in `../nb-loop`, whose git data agents
can read and not write. A worktree is deleted once its item merges. Agents can't read
credentials or other repositories, can't write outside their worktree, and reach only the
npm registry. The checks run code that agents wrote, so they run in `tools/boxed.sh`, which
has the same limits and no network but loopback. `UNWRITABLE` in `tools/project.sh` locks
anything that would later run outside the sandbox: git hooks, settings and `PATH`.

State and logs are in `.loop/`: `log`, each agent's full result, and the last checks,
verdict and CI output of the current item.

## Another project

`loop.sh`, `boxed.sh` and `backlog.jq` know nothing about nb. What they need from it is in
`project.sh`: the checks, the setup, the environment, the locked paths, and its lines in the
prompts. Another project brings its own `project.sh`, `BACKLOG.md`, `IDEAS.md`,
`.claude/agents/reviewer.md` and CI workflow. `test_loop.sh` fakes the tools that nb's
`project.sh` calls, so those fakes change with it.

## The owner's part

- Skim merged PRs. Anything wrong becomes a backlog item or a tagged Inbox note.
- Read `IDEAS.md` now and then. Move what you want to `BACKLOG.md`, and delete the rest.
- Look at what is labeled `loop:needs-human`. For a waiting item, `accept` or
  `revise`. For a blocked one, `revise` with what to do, or fix the item's text on `main`
  and `retry`. Both reuse the pull request. Close the issue, if there is one.
