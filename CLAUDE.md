# CLAUDE.md

Guidance for any agent working in this repo. **Keep this file current** (see "Maintaining this file").

## What this is

`nb` (working name): a local-first notebook. Notebooks are `.nb.py` files (valid Python with `# %%` cell
markers). A Bun server owns sessions, Python kernels, uv-managed project environments and a SQLite store.
A web UI and a CLI are both clients of it. It's a design exercise: favor small, clear, well-reasoned code
over feature count.

## Layout

```
packages/protocol   shared message types: the contract between all parts. Also the rules for showing outputs as text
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
- Build CLI: `bun run build:cli` (runs `bun run build:web` first, which the server serves from `packages/web/dist`)

## Core rules

1. **The file is the source of truth.** Only `packages/format` knows the `.nb.py` syntax. Outputs, run
   counts, cell IDs and UI state are never written to the notebook file.
2. **The protocol is the contract.** Message changes go in `packages/protocol` first, then kernel, server
   and clients in the same change, with tests.
3. **The server owns state.** Clients send operations and render what the server broadcasts. The web app
   and CLI never touch kernels, venvs, SQLite or blobs directly.
4. **No JSON on disk for anything a person reads or anything stored long-term.** JSON is only for messages
   between processes. Binary data never goes inside a JSON message: blobs are files in `.nb/blobs/<sha256>`,
   and messages carry the hash. Config lives in `pyproject.toml [tool.nb]`. Internal state lives in SQLite.
5. **Every GUI action writes code.** If a UI feature changes data or plots, it does so by inserting a code
   cell, never through hidden state.
6. **Nothing is auto-run except changed cells after an external save.** Cells below a change, and cells
   whose input files changed, are marked stale only.
7. **Security is not optional.** Bind 127.0.0.1, require the token on every request, check Origin on
   WebSocket upgrades and non-GET `/api` requests, and render HTML outputs in a sandboxed iframe with no
   access to the app's page.
8. **Keep the kernel stdlib-only and out of the venv.**
9. **Change the database schema only through a new numbered migration.** Never edit an applied migration.

## Dependency policy

Add a dependency only when writing it ourselves would be clearly worse. Record it below with a one-line
reason **before** adding it. Prefer Bun, Web and Python built-ins. Never add a UI kit, CSS framework, state
library, router, icon pack, utility belt, date library or ORM.

| Package | Where | Why |
|---|---|---|
| preact, @preact/signals | web | small rendering and state |
| @codemirror/*, @lezer/highlight | web | code editing, and the tags that its colors are set by |
| marked | web | markdown cells |
| vite | web (dev) | dev server and bundling |
| typescript | root (dev) | `bun run typecheck` |
| @types/bun | root (dev) | Bun API types for typecheck |

## UI rules

- `DESIGN.md` is the source of truth. Use only its tokens and the primitives in `packages/web/src/ui/`.
  No ad-hoc colors, sizes or one-off components.
- Both themes (Modus Operandi and Modus Vivendi) must work for every change. Keep text contrast at 7:1 or
  better, matching Modus.
- Minimal chrome: if a control isn't needed on screen, it goes in the ⌘K minibuffer. Every action is
  reachable by keyboard and from the minibuffer.
- Match the layout in `docs/wireframes/` (v2). If a change departs from them, log the reason below.

## Conventions

- TypeScript strict mode. Avoid `any`, and use explicit types at module boundaries.
- Small modules, named exports, no default exports.
- User-facing errors say what happened and what to do next.
- Tests are required for: format (round-trip and matching), protocol, freshness rules, migrations, pins.
  Visible web changes need a scene in `packages/web/test/scenes.ts`.
- One logical change per commit, with a message that explains why.

## Working from the backlog

- `docs/LOOP.md` explains how the loop picks, reviews and merges items. Working by hand, follow the same
  order and tick the item in the same change.
- Read the `## Inbox` notes tagged with the item's slug first. They are part of it.
- Don't widen a change with bugs or follow-ups from outside its task. In the loop, leave BACKLOG.md and IDEAS.md
  alone and report them in the final message. By hand, add them to the Inbox and delete the notes you handled.
- A task is done only when its acceptance criterion is met and verified.

## Decisions log

One line per decision the code and its comments can't show, with its reason. Extend the matching entry before
adding one. Entries are from 2026-12-06 unless dated.

- **Stack:** Bun + TS server and CLI, Preact web, stdlib Python kernel: small, one language for app code.
- **Environments:** uv, else `venv` + pip. Opening a project creates a missing `.venv`, so a fresh clone runs.
  An existing one is the user's, so nb only offers a missing module. `nb add` installs into it and says to list
  the package: pip can't write `pyproject.toml`, and `uv add` writes a `uv.lock`, which pip can't read (2026-12-08).
- **Format:** metadata is only on the marker line, so a notebook is valid Python that works in any editor. A bad
  marker still opens a cell. A title is Jupytext's (2026-12-11): the words before the tag or the first word with `=`,
  so `# %% draft` is one too. Without a tag, nb's flags at its end still count, as unpinning `# %% Load pin=a.svg hide`
  writes `# %% Load hide`. A bare `pin` or `name` there is a word, as it can't be an attribute. Keys alone stay
  attributes, so `# %% hide [md]` is an error, as Jupytext's title `hide` would drop the flag silently (2026-12-12).
  Words after the tag stay attributes, as `# %% [markdown] hide` is nb's flag. Jupytext's bare
  `{...}` metadata isn't read, as Jupytext writes `key=value`. Clients get the title only for the pin dialog's line.
- **Protocol:** snake_case for kernel messages, camelCase for clients. Positions are anchored to cell ids, so
  concurrent edits don't shift them. Only the CLI checks `PROTOCOL_VERSION`, as the server serves the web app.
  Offsets into code are UTF-16 code units, as in JavaScript, and the kernel converts them (2026-12-10).
- Every kernel request and every cell a client asks to run gets an answer, so nothing waits forever (#15).
- Changed cells re-run after an outside save only while a client that isn't `headless` is connected (2026-12-07):
  else nobody can stop them, and `nb run` would run them twice. A client that leaves doesn't end its runs, as
  reloading a tab would then kill a long one.
- **Storage:** tables are STRICT and output data is relational, never JSON (#37). Only the kernel writes blobs. A
  new `.nb` gets mode 0700, as outputs may be private. `lineage` gets one link for a client's edits of a cell
  between two runs (2026-12-10): the text of each keystroke could be another cell's.
- **Pruning** (2026-12-11)**:** a version is a run, as in `v2History`. `lineage` is never pruned: a session rewrites its
  rows by id, and a freed id could be reused. A run has no cell id and equal cells share a hash, so it goes only once each
  cell that may have made it has N newer ones. Opening a notebook prunes only its runs. Blobs go only on `nb gc`, as the
  owner of a lost `nb.db` may restore it, and not for 10 minutes, as they may not be recorded yet.
- A session that loses `nb.db` or its WAL refuses runs until the server restarts (2026-12-07): a new file would
  start run numbers over. nb never deletes a leftover WAL, as it may belong to a session on the new file.
- A database error never stops a restart or a started run (2026-12-07), so a cell that filled the disk can be killed.
- **Kernel:** forces Agg. Cells import from the project folder, but not through PYTHONPATH: a project's `queue.py`
  would break the kernel (2026-12-07). Unless `idle-timeout-minutes` is set it never stops, as that loses work.
  `inspect` hides defaults whose repr could run user code, not annotations: the item named only defaults (2026-12-10).
  Each run forgets which warnings were shown, else `nb check` finds a difference that no new run fixes (2026-12-10).
- **Freshness:** fresh/stale/order markers replace execution counts. Reads during imports or of system folders don't
  count, as config and fonts aren't data. Each run first checks the input files, as watches report late (2026-12-10).
  A cell's chip reads DESIGN.md's `◆ stale` or `◆ order`, not the wireframes' longer text. v2Editor's per-cell re-run
  lines are out, as no message says which runs an outside save started (2026-12-11). System folders are /usr, /etc,
  /var/cache, /var/lib, /proc, /sys, /dev, /System, /Library and ~'s .cache, .config, .local, .matplotlib and Library, also
  for a project in one, but not /opt or the rest of /var, where projects live. A file a run read changed during it if its
  mtime is past the run's start, as a first read has no watch, but not past its end, as that clock is wrong. A file the
  run opened for writing or renamed onto doesn't count, even if another program wrote it too, as else a cell that saves and
  reads back is never fresh. Of the `+` modes only `r+` reads, as cells that append to one log with `a+` would mark each
  other stale. Of pandas' writers only `to_parquet` and `to_hdf` are wrapped, as the rest use `open`. An import hides
  only its own thread's reads (2026-12-11). A replaced folder, or a folder link pointed elsewhere, is watched again when a run starts, as on macOS a
  watch of its parent gets every event below it. A new watch looks at its files once and isn't polled as `NotebookFile`
  is, as each run checks them (2026-12-11).
- **Saving:** edits are saved at once, and an outside edit is merged by cell. Where both changed a cell, or an edit
  was made before its client saw the outside one, the file's version stays and the client's goes in a new cell below:
  nothing is lost and no resolve step is needed (#89, #95). A save never opens a private notebook to others.
- **Sessions:** one per notebook real path. A notebook outside its project, or open in another, is refused: its
  outputs live in one `.nb` (#79). A joining client gets this session's runs, not an earlier server's (#83).
- **Security:** `?token=` works only on a page load and becomes a cookie, which every 127.0.0.1 port shares. So Origin
  is checked, except on GETs, which must never change state (#108). Blobs are octet-stream, so HTML can't run as a page
  of the app (#57). In dev, Vite proxies to the server and keeps the Origin, so the page has one origin (#110).
- **CLI:** one server per user, `bun run dev` included. It ignores `.env` and `bunfig.toml`, as all projects share it.
  `nb --help` lists only commands that exist (2026-12-10), so the item that builds one adds its line.
- `nb attach` (2026-12-11) is `headless`, as it shows no re-runs. It tells itself if code is complete: a busy kernel can't.
- `nb run` uses the live kernel, as a fresh one is `nb check`'s job. A cell that succeeded but was not recorded gets
  a notice and doesn't stop it (2026-12-07). A project is the nearest folder up with a `pyproject.toml` or `.nb/nb.db`.
- `nb check` fails if a cell has no finished live run (2026-12-10), else exit code 0 could mean that none was compared.
  Memory addresses and run numbers don't count, as each kernel has others. Its runs aren't kept in `nb.db`.
- `nb new` refuses a taken name, as it may be someone's work (2026-12-09). It prints `cd <project> && nb` and opens
  no browser, the narrower of the two ways its notes allowed (2026-12-11).
- `nb` (2026-12-11) opens the current folder's notebook that changed last, as the page shows one. A folder without one
  is an error, not a new notebook. The opener gets a 0600 file in the state folder that links on with the token, as
  other users can read a process's arguments. It prints the link too, as a snap browser can't read a hidden folder. A
  token load answers with a page that moves on, not a 303, after which a load that a file started would lack the
  SameSite=Strict cookie. It asks for the page first, so an old server is an error. The server serves `vite build`'s
  output from `fetch`, not Bun's HTML routes, which skip the token check. `build:cli` embeds it with `--asset`.
- `nb export` shows what a joining tab does (2026-12-08). Raw HTML is left out of md, as renderers strip it.
- `nb ls` lists each project a notebook was opened in (2026-12-08), until `nb gc` finds its folder gone. `nb gc` cleans
  up only the project it is run in (2026-12-11), as deleting outputs elsewhere would surprise.
- **Fonts** (2026-12-11)**:** only the `wght` faces, and italics only of Inter, as prose has emphasis and code doesn't.
- **Editing** (2026-12-10)**:** an editor shows the server's text only while none of its own edits are on their way, as a
  late echo would undo typing. Tab moves between cells, so nobody gets stuck. Completion is out, as no wireframe has it.
- **Hints** (2026-12-11)**:** a hint follows the first top-level `=` statement of its cell that binds the name, as a line that
  only changes a value didn't make it. Names in a tuple, list or parenthesized target count, as Python binds them all. A cell keeps what its own runs reported, also through a run that reports
  nothing, as the kernel sends only changes. It adds the names that the run's top-level `=` statements bound, unless a
  statement raised, as a line it never reached would show another cell's value. Another cell's change to the name doesn't touch it. A global that the kernel
  deleted or can't show is in `vars.removed` and leaves every cell. Hints are `--fg` at size 12, not the item's and v2Notebook's
  `--fg-dim`, which is 6.3:1 on `--bg-dim` in Operandi and 5.8:1 in Vivendi.
- **Prose** (2026-12-11)**:** raw HTML shows as text, and only web and mail links work: a script in the app's page could
  run code. The source is edited in the prose font, until focus leaves, so a click moves little of the text.
- **Mode line** (2026-12-10)**:** `env` comes from `.venv/pyvenv.cfg`. Unlike in `v2Notebook`, `idle` has no time and
  `following editor` no program, as no message has them. `terms` waits for its own item.
- **Outputs** (2026-12-11)**:** a table is drawn from the CSV, as HTML may only run in the sandboxed iframe. Images are
  `data:` URLs, as an SVG's object URL opened in a tab of its own would run its scripts as the app. HTML may run scripts
  and load from the network, as charts need, but not open tabs or download: the item asked for no more. Only `#` links
  work, though a script can still load a page. It follows the theme, though some is made for a white page. The app's
  shortcuts don't reach a focused HTML output, and none are forwarded, as its scripts could send them too. Tab leads out.
- **Columns** (2026-12-11)**:** a column's menu inserts code below its cell and runs nothing. The code starts with the last
  expression of the run's code, which `runStarted` carries, as an edit may give another frame. Only a frame whose index counts
  its rows gets menus, as the CSV doesn't say which columns are an index. A name goes by place unless it looks like one and
  isn't `True`, `False`, `None` or `inf`, as pandas writes other labels so. A histogram needs a column of numbers, as pandas
  can't draw text. `Sort · Filter…` is out, as no wireframe shows how its value is typed. The minibuffer lists a column's actions
  while its button has focus.
- **Pins** (2026-12-11)**:** the kernel writes the file, as only it has the figure. `pin-size` is in the figure's own pixels.
  Pinning runs nothing, as a run can take hours. Unchecking `Update on every run` unpins, as a pin is nothing else. A pin
  that nb can't write to, such as `a.txt`, counts as stale only once its cell is, as nb never tried to write it.
- **Scratch** (2026-12-11)**:** entries live in the session's memory, as the variables they made do. A promoted cell hasn't
  run, as only changed cells run by themselves. "One key" is Enter on `promote ↑`. The minibuffer promotes only the
  latest entry, so its labels hold no code.
- **Minibuffer** (2026-12-11)**:** it lists the ops a client sends, plus pin, promote, file history, sidebar and theme. Copy, save and install
  stay on their buttons, which Tab reaches. A command runs once the minibuffer has closed, so the focus it sets stays. Delete and
  Restart ask nothing, as only a typed choice reaches them. Unlike in v2Minibuffer, the acted-on cell has no outline, as
  focus is in the combobox and opening draws no cell.
- **History** (2026-12-11)**:** a run keeps its code, so a version can be restored, but not one from before migration 2.
  Stepping is only in the view, whose right pane is always the last version, so the toolbar has `compare` without
  `‹ v4/6 ›`. `Pin v3 to file…` is out, as a pin writes what the next run makes. Fills are out where `--fg-dim` or `--ok`
  on them would fall below 7:1. A late edit's cell gets the history of the cell it was made in, as a conflict copy does.
  It takes only the document column's place, so a shown sidebar stays on its left: v2History draws none.
- **File history** (2026-12-11)**:** a version is a minute of saves, as each keystroke is saved, and an outside edit ends one.
  A text nb didn't write is kept once a save or restore replaces it, so opening writes nothing. A restore that can't keep
  it is refused, but a save holds it in memory for the next save to keep, as a database error mustn't stop a save. A restore is a client's edit, so it runs nothing. Like outputs, the text is in `nb.db`, so an `.nb` that its owner opened to others
  shares it too. `nb history` opens the notebook, as `nb run` does, since a restore must reach the notebook's open tabs.
- **Theme** (2026-12-11)**:** a ⌘⇧T choice goes in `localStorage`, as it is per browser, and beats the system's for good. It
  is listed without a notebook, as it is the page's. Other open tabs get it on their next load: the item asked for no more.
  A held shortcut runs once, as a held ⌘⇧T flashed the page and a held ⇧↵ only queued the same run again.
- **Sidebar** (2026-12-11)**:** Packages lists [project] dependencies, as that is what a fresh clone installs. Files lists paths,
  not v2Pins' tree, without dot names or __pycache__, and stops at 1000, as a data folder can hold more than a page can draw.
  ⌘B moves focus in and back, as Tab moves by cell. A file that two cells pin is stale if either pin is. A file whose
  pins have no state gets no chip, as it may be an input that nb never touched. A pin that never wrote is stale once
  its cell is.
- **Long-run notice** (2026-12-11)**:** a run that this page asked for notifies once it ends after 30 s or more, unless the
  page has focus, as a notice to someone looking is noise. Each cell's run counts alone, as in the protocol. Permission is
  asked once, with the page's first run, as browsers ask only after a key or click. The brief's CLI bell isn't built: the item
  named only the browser.
- **Loop:** it runs on the owner's Mac and merges its own PRs, gated by fresh reviewers and CI. The script owns git
  and GitHub and agents only edit files, so nothing written on a public repo can steer or approve a change.

## Open questions

- Final product name.

## Maintaining this file

Any agent working here must update this file **in the same change** when it: adds or removes a dependency,
changes a command, moves or adds a package, changes the protocol, schema or a core rule, or makes a decision
worth remembering (log it). Resolve or remove open questions when they are settled. Keep it under ~170 lines:
prune stale detail instead of letting it grow. If this file and the code disagree, fix whichever is wrong
before finishing the task.
