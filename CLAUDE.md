# CLAUDE.md

Guidance for any agent working in this repo. **Keep this file current** (see
"Maintaining this file" at the bottom).

## What this is

`nb` (working name): a local-first notebook. Notebooks are `.nb.py` files
(valid Python with `# %%` cell markers). A Bun server owns sessions, Python
kernels, uv-managed project environments and a SQLite store. A web UI and a CLI
are both clients of it. It's a design exercise: favor small, clear,
well-reasoned code over feature count.

## Layout

```
packages/protocol   shared message types: the contract between all parts
packages/format     .nb.py parse/serialize + cell matching (pure, heavily tested)
packages/server     Bun HTTP + WS server: sessions, kernels, SQLite, blobs, pins
packages/cli        `nb` command (bun build --compile)
packages/web        Vite + Preact + CodeMirror 6 frontend
kernel/kernel.py    stdlib-only Python kernel, NDJSON over fd 3
tools/loop.sh       the unattended loop that builds BACKLOG.md (docs/LOOP.md)
tools/project.sh    what the loop has to know about nb: checks, setup, sandbox, prompts
docs/brief.md       the full product spec that backlog items refer to
docs/wireframes/    approved v2 wireframes (reference for UI work)
examples/iris/      sample project and notebook
BACKLOG.md          the task list; the loop works from it
IDEAS.md            what the loop noticed that is not a bug; nothing builds from it
DESIGN.md           design system: Modus tokens, primitives, layout rules
```

## Commands

- Install: `bun install`
- Dev (server + web): `bun run dev` (server 127.0.0.1:7878, web :5173; open the link it prints)
- Tests: `bun test` and `python -m unittest discover kernel`
- Typecheck: `bun run typecheck`
- Screenshots: `bun run shots` (every scene in both themes, into `shots/`; runs a real server on a
  copy of `examples/iris` and needs `python3`)
- Test the loop: `tools/test_loop.sh`
- Build CLI: `bun run build:cli`

## Core rules

1. **The file is the source of truth.** Only `packages/format` knows the
   `.nb.py` syntax. Outputs, run counts, cell IDs and UI state are never
   written to the notebook file.
2. **The protocol is the contract.** Message changes go in
   `packages/protocol` first, then kernel, server and clients in the same
   change, with tests.
3. **The server owns state.** Clients send operations and render what the
   server broadcasts. The web app and CLI never touch kernels, venvs, SQLite or
   blobs directly.
4. **No JSON on disk for anything a person reads or anything stored long-term.**
   JSON is only for messages between processes. Binary data never goes inside
   a JSON message: blobs are files in `.nb/blobs/<sha256>`, and messages carry
   the hash. Config lives in `pyproject.toml [tool.nb]`. Internal state lives
   in SQLite.
5. **Every GUI action writes code.** If a UI feature changes data or plots,
   it does so by inserting a code cell, never through hidden state.
6. **Nothing is auto-run except changed cells after an external save.** Cells
   below a change, and cells whose input files changed, are marked stale only.
7. **Security is not optional.** Bind 127.0.0.1, require the token on every
   request, check Origin on WebSocket upgrades and non-GET `/api` requests, and
   render HTML outputs in a sandboxed iframe with no access to the app's page.
8. **Keep the kernel stdlib-only and out of the venv.**
9. **Change the database schema only through a new numbered migration.** Never
   edit an applied migration.

## Dependency policy

Add a dependency only when writing it ourselves would be clearly worse. Record
it below with a one-line reason **before** adding it. Prefer Bun, Web and Python
built-ins. Never add a UI kit, CSS framework, state library, router, icon
pack, utility belt, date library or ORM.

| Package | Where | Why |
|---|---|---|
| preact, @preact/signals | web | small rendering and state |
| @codemirror/* | web | code editing |
| marked | web | markdown cells |
| vite | web (dev) | dev server and bundling |
| typescript | root (dev) | `bun run typecheck` |
| @types/bun | root (dev) | Bun API types for typecheck |

## UI rules

- `DESIGN.md` is the source of truth. Use only its tokens and the primitives
  in `packages/web/src/ui/`. No ad-hoc colors, sizes or one-off components.
- Both themes (Modus Operandi and Modus Vivendi) must work for every change.
  Keep text contrast at 7:1 or better, matching Modus.
- Minimal chrome: if a control isn't needed on screen, it goes in the ⌘K
  minibuffer. Every action is reachable by keyboard and from the minibuffer.
- Match the layout in `docs/wireframes/` (v2). If a change departs from them,
  log the reason in the decisions log.

## Conventions

- TypeScript strict mode. Avoid `any`, and use explicit types at module boundaries.
- Small modules, named exports, no default exports.
- User-facing errors say what happened and what to do next.
- Tests are required for: format (round-trip and matching), protocol,
  freshness rules, migrations, pins. Visible web changes need a scene in
  `packages/web/test/scenes.ts`.
- One logical change per commit, with a message that explains why.

## Working from the backlog

- `docs/LOOP.md` explains how the loop picks, reviews and merges items. Working by
  hand, follow the same order and tick the item in the same change.
- Read the `## Inbox` notes tagged with the item's slug first. They are part of it.
- Found a bug or follow-up outside the current task? Don't widen the current change.
- In the loop, leave BACKLOG.md and IDEAS.md alone and report follow-ups in the final
  message. By hand, add them to the Inbox and delete the notes you handled.
- A task is done only when its acceptance criterion is met and verified.

## Decisions log

One line per decision the code can't show, with its reason. Extend the matching entry
before adding one. Entries are from 2026-12-06 unless dated.

- **Stack:** Bun + TS server and CLI, Preact web, stdlib Python kernel: small, one
  language for app code. One root `tsconfig.json`. Vite 8 needs no Preact preset.
- **Environments:** uv, else `python -m venv` + pip. Opening a project creates a missing
  `.venv` with its `[project] dependencies`, so a fresh clone runs. If that fails, the `.venv`
  is removed and the next open retries. Not `uv sync`, which writes a `uv.lock`. An existing
  `.venv` is never touched: a missing module gets only an offer (`Output.install`) for `nb add`.
  One that holds `nb-unfinished.txt` is nb's own, cut short by a crash: it is made again.
  `nb add` and the `install` op only install into `.venv` (2026-12-08): pip can't write
  `pyproject.toml`, and `uv add` needs a `[project]` table and writes a `uv.lock`. Their message
  says to list the package there. A `uv.lock` is not followed either, as pip can't read it: run
  `uv sync` to use it, and nb keeps that `.venv`. Installs into one `.venv` go one at a time, as
  pip has no lock. uv installs, else the `.venv`'s pip, after `ensurepip` if `uv venv` made it.
  Ctrl-c in `nb add` ends the install, not the `.venv`'s creation, which a notebook may wait for.
- A `ModuleNotFoundError` offers no package for a module of any Python's standard library, and
  names outside the alias map are worded as a guess (2026-12-08): anyone can publish a package
  under a free name. A `<name>.py` or `<name>/` in the project folder or next to the notebook
  gets `Output.hint` instead, which says why cells don't find it.
- **Format:** `.nb.py` is valid Python with metadata only on the marker line: readable,
  diffable, works in any editor. A marker is `# %%` at column 0 followed by whitespace
  or end of line. `pin`/`name` need a value, `hide`/`skip` take none. A bad marker still
  opens a cell, keeps its line in `invalidMarker` and is reported with a column.
- `# %% [markdown]` is an alias for `[md]`, and each cell keeps its spelling
  (`Cell.mdTag`). Jupytext titles and `tags=[...]` aren't parsed (#10, #19).
- **Protocol:** tagged unions on `type`; snake_case for kernel messages, camelCase for
  clients. Clients anchor positions to cell ids, so concurrent edits don't shift them.
  `snapshot.protocol` is `PROTOCOL_VERSION` (2026-12-08). The CLI stops at another one with `OTHER_VERSION`:
  a server outlives upgrades, and one older than `joined` would leave `nb export` waiting.
  The web app checks neither, and `edit.version` didn't raise it: the server serves the page it talks to.
  Offsets into code are UTF-16 code units, as in JavaScript, and the kernel converts them (2026-12-10).
- Every kernel request gets an answer: `execute` ends with `done`, a failed
  `complete`/`inspect` sends an empty reply, an unreadable line gets a `ProtocolError`
  with `exec_id: null` (#15). So does every cell a client asks to run: a `runStarted` marked
  `yours`, or a `rejected` if it was dropped, so `nb run` can't wait forever.
- A new kernel process gets no code before its `ready`, as SIGINT would kill it until then
  (2026-12-07). The session ends a run interrupted earlier, so its code never runs. Once it has the
  code, the kernel ignores SIGINT until the run's `started`, so the session holds an interrupt until
  then. One that comes in this short gap races the code: a cell's first statements can still run.
- Changed cells re-run after an outside save only while a client that isn't `headless` is
  connected (2026-12-07). With none, nobody sees or can stop the re-run, and `nb run` would
  wait for it and run the cell twice. On ctrl-c, SIGTERM, SIGHUP or a closed pipe, `nb run` sends
  `cancel`, not `interrupt`: it ends its own runs and such re-runs, never another client's. Under
  `nohup` it leaves SIGHUP ignored, which it can only see through `bun:ffi`. The server doesn't
  end the runs of a client that leaves, as reloading a tab would then kill its long run.
- **Storage:** SQLite (`.nb/nb.db`) for runs, outputs, lineage, file history and pins;
  blobs are files named by content hash. Tables are STRICT and output data is relational,
  never JSON (#37). Migrations are TS modules, so they bundle into the CLI. Each runs in
  one transaction with its `user_version` bump and ends with `foreign_key_check`.
  A new `.nb` gets mode 0700, as it holds the outputs of private notebooks (2026-12-07). One
  that exists keeps its mode, as its owner may have opened it on purpose.
  If `nb.db` is deleted or replaced, open notebooks refuse runs until the server restarts
  (2026-12-07). Reopening it in a live session would start run numbers over, so earlier runs could
  show the outputs of others. A client can still join to edit if there are no outputs to read. The
  file is checked by device and inode before each run, when a write fails, and at each run's end, as
  SQLite can go on writing to a deleted file. A run during which it goes ends as usual, with a notice
  that it was not recorded. If the run already had another notice, this one replaces it at the end only.
  SQLite would apply a leftover `nb.db-wal` to a file put in its place, so the message says when to
  delete it and `nb.db-shm`. nb never does: they may belong to a session on the new file, and on
  macOS they also stay after a normal close. For the same reason, no other notebook of the project
  opens while an open one's `nb.db` is gone and its `nb.db-wal` or `nb.db-shm`, also known by inode, is
  still there. Through an old `nb.db-shm`, the index of the WAL, SQLite can miss runs in a new WAL.
  If both are gone or replaced too, neither can do harm, so the open is allowed.
  If only `nb.db-wal` or `nb.db-shm` is lost, the session refuses runs in the same way, as its
  connection can't get the file back. Its writes may still reach `nb.db`, so the notice only says that
  the run may not have been recorded. Until that connection closes, no other notebook of the project
  opens, as SQLite would make it new files. After a close, SQLite may delete both itself. Apple's SQLite also gives up a file that was moved away and back
  or got a hard link, which no inode shows. Its `SQLITE_IOERR_VNODE` does, so that error gets this advice
  too, and no other.
  SQLite keeps the WAL of a linked `nb.db` where the link leads. Links are followed anew at each check,
  as an old WAL can't be applied once `nb.db` leads elsewhere, and the message names the files there.
  Where nb can't look, nothing counts as lost, as the open connection still works.
  `lineage` gets one link for a client's edits of a cell between two runs, not one per `edit` (2026-12-10):
  typing sends one per keystroke, and each text it passes through could be another cell's, whose history it would join.
  Blank cells share a hash, so no link starts or ends at one. A cell that runs while blank, or that the file empties or
  fills, starts a new history. Edits never wait for a link or fail: one that can't be stored is logged and tried again later.
  Once a file of the database is lost, edits store no links, as a write could then destroy it.
- **Kernel:** forces Agg. Text over 256 KiB goes to a blob, as binary data does. A failed
  restart drops the runs requested during it, as a crash does (#81, #82). A database
  error never stops a restart, so a cell that filled the disk can still be killed. Nor does it
  end a run that has started (2026-12-07): clients are told once per run, in the `kernel` message.
  The `idle` or `dead` that the run ends in repeats it; a later run, restart, stop or crash replaces
  it. Between queued runs, a second `busy` does that (2026-12-10). `runFinished.unrecorded` has it too, for `nb run`, which stops reading there. A replay has
  it too, as a later run's `kernel` message replaces the notice.
  After one failed write, a run's later ones don't wait 5 s for a lock: that blocks all notebooks.
  `inspect` shows a default as `...` unless it is a built-in scalar, or a list or tuple of them, as any other
  repr could run user code (2026-12-10). Annotations keep their repr: the item named only defaults.
- Cells import from the project folder. The kernel sets that once its own modules are loaded,
  not through PYTHONPATH, so a project's `queue.py` can't break it (2026-12-07). Under
  PYTHONSAFEPATH `sys.path` stays as it is, as that asks Python not to add such a folder.
- `[tool.nb] idle-timeout-minutes` is read when a notebook opens. Unset, kernels never stop,
  as a stop loses work. Only runs count as use, not edits or open tabs. An outside save
  doesn't wake a stopped kernel: its cells would fail without the variables above them.
- Stream text is batched for 50 ms, so long cells show progress. Runs don't reset stdin (#31).
- `done.reads` skips reads made during imports and under sys.prefix, /proc, /sys, /dev:
  config and fonts aren't data and must not mark cells stale.
- **Freshness:** fresh/stale/order markers replace execution counts. Time is measured in
  run seqs; cells as loaded carry no stamp. A cell's hash covers kind, source and `pin`.
- **Saving:** client edits are saved at once. An outside edit found first is merged by cell,
  so neither side is lost. Only a cell changed on both sides is a `conflict`: the file's
  version stays and the client's goes in a new cell below, so no resolve step is needed
  (#89, #95). If both sides moved cells, the file's order wins. A folder sync that fails
  after the rename only warns, as the text is in the file; mounts without it don't warn.
  A notebook deleted before a save gets the default group and mode. One deleted during the save
  keeps its own, so a private one isn't opened to others (2026-12-07). If a save can't keep the
  group, the new group loses what others don't have too, and setgid. Others' bits stay as they are.
  Snapshots count outside edits in `version`, and edits echo it (2026-12-08). An edit made before the
  snapshot in which the file changed its cell's text goes into a new cell below, as in a merge. More
  such edits of that cell go there too, and into the cell a merge made. A change to the marker alone,
  or one that gives the text the clients already had, doesn't count.
- Only `.py` files in UTF-8 open, as saving would damage others. The file is also polled
  every second: macOS drops events made just after a watch starts.
- **Sessions:** one per notebook real path, kept until the server stops. A notebook whose
  real path is outside `?project=`, or open in another project, is refused: its outputs
  live in one `.nb` (#79). `/ws` upgrades first, so `openFailed` can tell a browser why.
- The replay to a joining client (#12) covers this session's runs, not an earlier server's:
  #83 asked for no more. Edited code keeps its output, marked `stale`; markdown has none (#93).
  `joined` ends what a joining client is sent at once (2026-12-08), so `nb export` knows it has every output.
  Sends have no backpressure limit; the idle timeout closes a client that stops reading.
- **Security:** `?token=` works only on a page load: it becomes an HttpOnly SameSite
  cookie and is redirected away. `/ws` and non-GET `/api` refuse foreign Origins, as every
  127.0.0.1 port shares the cookie. GETs aren't checked, so they must never change state
  (#108). server.json (0600) is a process handoff, so JSON is allowed there (core rule 4).
  `/api/blobs/<hash>?project=` always answers octet-stream, so an HTML blob can't run as a
  page of the app (#57). In dev, Vite binds 127.0.0.1, not `localhost` (::1 on macOS), and
  proxies `/ws`, `/api/` and page loads with `?token=`, keeping the Origin, so the page has one
  origin; `bun run dev` prints that link, for examples/iris (#110).
- **CLI** (2026-12-07)**:** a server runs only if its pid is alive and `/api/health` takes its
  token and answers with that pid; no other pid is signalled (#109). The check uses `node:http`,
  as Bun's `fetch` sends the token to `HTTP_PROXY`. `status` exits 1 when none runs, for scripts.
  One server per user, `bun run dev` included: a second refuses to run, even on another
  `NB_PORT`. Only `bun run dev` allows Vite's origin. The compiled CLI copies `kernel.py` to the state folder
  (#67) and ignores `.env` and `bunfig.toml`, as the server is shared by all projects.
- `nb run` uses the live kernel, as a fresh one is `nb check`'s job, and stops at the first
  cell that fails. If one succeeded but was not fully recorded, it prints a notice on stderr, goes on
  and exits 0 (2026-12-07): the cell's outputs were printed and the kernel holds its variables.
  Its own `nb: ` lines start with a newline if a cell left a line open on stdout or stderr, as both
  can go to one terminal. So stderr alone can show a blank line there.
  `--cell N` runs only that cell, counting code cells from 1 as the wireframes do.
  The project is the nearest folder up with a `pyproject.toml` or `.nb/nb.db`, else the
  notebook's. `nb add` looks up from the current folder in the same way, and installs through
  `POST /api/packages` (2026-12-08). It writes no pins itself: the session will, for every client (`pins`).
  Its installer runs in the current folder, as uv and pip read `./x`, `x.whl`, `pkg @ ./x` and `file:x` from there.
- `nb new [name]` makes `~/nb-scratch/<name>/` with a `pyproject.toml` that lists numpy, pandas and matplotlib,
  and `<name>.nb.py` with one cell that imports them (2026-12-09). Without a name it takes today's date, then `-2`
  and on. A taken name is refused, as the folder may be someone's work. Names follow PEP 508, so they are valid
  project names and stay in `~/nb-scratch`. The project is named `scratch-<name>`, as uv leaves out a dependency
  named like the project, so `nb new pandas` would lack pandas. The server creates the `.venv` through
  `POST /api/env`, which opens no notebook, so no kernel is left running. It doesn't open the web UI, which is `nb-open`'s job.
- `nb export` writes to stdout (2026-12-08). `--to py` is `exportPy` of the file and needs no server. It keeps
  markdown as comments unless `--no-markdown`, as the brief leans that way (#53). html and md join the session,
  so they show what a joining tab does: each code cell's latest output in this server, stale or still running,
  with no marks. Code cells with no run in this server, `skip` aside, are counted on stderr, as after a restart
  the report lacks their outputs. `hide` drops a cell's code or prose from them and keeps its outputs, as the brief's iris
  example hides only the code of its plot. A script keeps the code, as later cells may need it. `skip` only
  changes runs, so reports keep it.
  md shows images or text/plain: raw HTML breaks at a blank line and renderers strip it. Images are data URLs,
  so a report is one file. HTML outputs are inline, as an iframe can't size itself to a table without a script.
  The report has no app page or token to protect, and its CSP runs no script.
  Stream text keeps each line's text after its last `\r` and loses ANSI CSI codes, as a terminal shows it. Other
  outputs and other escapes stay as they are: the item asked for no more. A run of stream text left only
  whitespace shows no block, so a bare `print()` is dropped too.
- `nb ls` prints the real paths of known projects, last opened first, and nothing else, for scripts (2026-12-08).
  The server keeps them in `index.db` in the state folder and adds one each time a notebook in it opens. Nothing else
  adds one, nor removes a deleted folder: the item asked for no more. A failed open or write there is only logged, as it
  must not stop a notebook from opening. After a failed open, the list is kept in memory. `nb ls` asks the server for
  the list (`GET /api/projects`), as core rule 3 says.
- **Fonts** (2026-12-08)**:** `web/src/fonts` has only the upright `wght` faces, all subsets, as no wireframe
  uses italics. They take the family names the tokens use, so an installed copy can't stand in.
- **Mode line** (2026-12-10)**:** `env` comes from `.venv/pyvenv.cfg`, read when the notebook opens. The line departs from
  `v2Notebook`: `idle` has no time, as no message carries a run's duration. `following editor` names no program, as the
  server can't tell which one wrote the file. There is no `terms` before `nb attach`, and the hints below belong to the minibuffer.
  The web store cuts from a `kernel` message what a run's `unrecorded` repeats, so that it goes when that cell is deleted:
  the server sends no new `kernel` message then. Not from a `busy` one, which is about the running cell. Under 760px,
  `⌁ following editor` shows only its `⌁`, as at 420px its words leave no room for the path and the freshness.
- **Loop:** it runs on the owner's Mac and merges its own PRs, gated by fresh reviewers
  and CI. The script owns git and GitHub and agents only edit files, so nothing written
  on a public repo can steer or approve a change. Follow-ups live in BACKLOG.md.

## Open questions

- Final product name.

## Maintaining this file

Any agent working here must update this file **in the same change** when it:
adds or removes a dependency, changes a command, moves or adds a package,
changes the protocol, schema or a core rule, or makes a decision worth
remembering (log it). Resolve or remove open questions when they are settled.
Keep it under ~170 lines: prune stale detail instead of letting it grow. If this
file and the code disagree, fix whichever is wrong before finishing the task.
