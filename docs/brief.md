# Scaffold brief: nb, a local-first notebook

Working name: `nb` (placeholder). A learning and design project, not a Jupyter
replacement. Before starting, put `CLAUDE.md` and `DESIGN.md` in the repo root
and the wireframe files in `docs/wireframes/`. Follow all three alongside this
brief.

## Product principles (they decide every tie)

1. **The file is the source of truth.** The browser is a live view and runner,
   not a required editor. Editing in Vim or VS Code is a first-class workflow.
2. **Every GUI action writes code.** No hidden UI state. Clicking "plot this
   column" inserts a real code cell.
3. **Nothing is lost.** Output history, local file history and the run log are
   kept automatically.
4. **Minimal chrome.** No top bar and no cell gutter. A bottom mode line plus a
   ⌘K minibuffer give access to everything.
5. **JSON only for messages between processes,** never for anything a person
   reads or anything stored on disk.

## Architecture

```
            ┌──────────── nb server (Bun) ─────────────┐
 browser ◄──┤ REST + WS · sessions · watcher · SQLite  ├──► python kernel per notebook
 nb CLI  ◄──┤ 127.0.0.1 + token · uv projects · pins   │     (project .venv, stdlib only)
            └──────────────────────────────────────────┘
```

- Monorepo with Bun workspaces. TypeScript everywhere except the kernel.
- `packages/protocol`: shared message types for all parts.
- `packages/format`: the `.nb.py` parser/serializer and cell matching. Pure
  functions, heavily tested.
- `packages/server`: Bun HTTP + WebSocket server. Zero runtime dependencies.
- `packages/cli`: the `nb` binary (`bun build --compile`), using `util.parseArgs`.
- `packages/web`: Vite + Preact + @preact/signals + CodeMirror 6 + marked.
- `kernel/kernel.py`: one file, Python standard library only.

## Notebook file format: `.nb.py` (decided)

A `.nb.py` file is valid Python, with cells split by `# %%` markers:

```python
# %% [md]
# # Iris quick look
# Load the sample data and plot petal sizes.

# %%
import pandas as pd
df = pd.read_csv("data/iris.csv")

# %% pin="figures/petal.svg" hide
fig = df.plot.scatter(x="petal_length", y="petal_width", logy=True)
```

- Marker grammar: `# %%` [`[md]`] then zero or more `key=value` pairs or bare
  flags. Known keys: `pin`, `name`, `hide` (hide in report exports), `skip`
  (excluded from run-all). Unknown keys are preserved untouched.
- `[markdown]` (Jupytext's spelling) is accepted as an alias for `[md]`, so
  Jupytext percent-format `.py` files open as-is. A cell keeps the spelling its
  file used when serialized, so those files round-trip unchanged. New cells are
  written with `[md]`.
- Markdown cells are `# `-prefixed comment lines. The serializer adds and
  removes the prefix.
- Never stored in the file: outputs, run counts, cell IDs or UI state.
- Round-trip guarantee: `serialize(parse(text)) === text` for any file nb
  wrote, and as close as possible for hand-written files. Test it heavily.
- Opening any plain `.py` file works: it loads as one cell, and nb offers to
  save it as `.nb.py`.
- Export to a plain runnable script (`nb export x.nb.py --to py`): drop the
  markers, optionally keep markdown as comments, and drop `skip` cells.

## Cell identity and external edits

- Cells have temporary IDs in memory only. After a reparse, match new cells to
  old ones in two passes: (1) exact content-hash matches, (2) the rest paired by
  position and similarity. A matched cell with a new hash is an edit. Record the
  edit as an `old_hash → new_hash` link in SQLite, so output history follows a
  cell across source changes.
- Follow mode: the server watches the file. When it changes on disk from
  another program, reparse, match, push changes to clients, and **re-run only
  the changed cells**. Cells below a changed cell are marked, never auto-run.
- The server writes the file atomically (write a temp file, then rename). The
  watcher ignores writes whose content hash matches the server's own last write.

## Freshness (replaces execution counts)

- Every run gets an increasing sequence number.
- **stale**: the cell's current hash ≠ the hash its displayed output came from.
- **order**: a cell above it was changed or re-run after this cell last ran.
- **fresh**: neither. Show nothing.
- Later: the kernel uses `ast` to work out which names each cell defines and
  uses, for precise downstream marking.

## Storage

- Project config: the `[tool.nb]` table in `pyproject.toml`. Bun parses TOML
  natively, and uv owns writing the dependency sections.
- `.nb/nb.db` (SQLite: `bun:sqlite` in the server, `sqlite3` in Python if ever
  needed). WAL mode, versioned migrations in `packages/server/src/db/migrations/`.
  Tables, roughly: `runs` (seq, cell_hash, started, duration, status),
  `outputs` (run, index, mime, blob_hash or inline text), `lineage`
  (old_hash, new_hash, at), `file_history` (path, at, content), `pins`
  (path, cell_hash, last_written, status), `search` (FTS5, added later).
- `.nb/blobs/<sha256>`: binary outputs named by the hash of their contents
  (stored once even if repeated). The kernel writes them directly; messages
  only carry the hash.
- Garbage collection: `nb gc` plus automatic pruning that keeps the last N
  versions per cell lineage (N in `[tool.nb]`, default 20).
- `.nb/` is gitignored.
- `~/.local/state/nb/`: `server.json` (port, token, pid) and a global
  `index.db` of known projects.

## Kernel protocol

- Newline-delimited JSON over fd 3 (never stdout). The kernel redirects
  sys.stdout/stderr into `stream` messages.
- Server → kernel: `execute {exec_id, code, pins?}`, `complete`, `inspect`,
  `shutdown`. Interrupt with SIGINT, restart by respawning.
- Kernel → server: `stream`, `display`, `result`, `error`, `done`, and
  `vars {name, type, summary}` for globals that are new or changed after each
  run (powers the inline hints; keep summaries short: shape, len, dtype).
- Rich output: capture matplotlib figures at the end of each cell (Agg
  backend), plus `_repr_html_`, `_repr_png_` and `_repr_svg_`, and DataFrames as
  HTML plus CSV. Pinned cells render at the pin's format, size and dpi.
- File-read tracking: record the paths a cell opens (by wrapping `open` and the
  pandas `read_*` functions) and report them in `done`. The server watches
  those paths and marks the cell and the cells below it **stale only** when a
  file changes. It never auto-runs them.

## Server and sessions

- One server per user, started by the CLI when needed. Bind 127.0.0.1,
  require the token on every request, and check `Origin` on WebSocket upgrades.
- A session per open notebook owns: the document, the file watcher, the
  kernel, and the connected clients (browser tabs and `nb attach`).
- Clients send operations (edit, insert, move, delete, run). The server has
  the final say and broadcasts changes back. If two edits hit the same cell,
  the last one wins. No CRDT.
- Kernels outlive browser tabs. Idle kernels shut down after a timeout (set in
  `[tool.nb]`). Their outputs stay, and the UI warns that in-memory state was
  lost. Long runs trigger a notification (browser Notification API, or a bell
  from the CLI).
- **HTML outputs render in a sandboxed iframe** with no access to the app's
  page, so output scripts can never read the token.

## Projects and environments

- A project is a folder with `pyproject.toml` and `.nb/`. Environments are
  managed with `uv` when it's installed, and `python -m venv` + pip otherwise.
- The kernel runs as `<project>/.venv/bin/python <nb>/kernel.py` and is never
  installed into the venv.
- A `ModuleNotFoundError` offers an inline install, using an alias map
  (sklearn → scikit-learn, cv2 → opencv-python, PIL → pillow, yaml → pyyaml).
- `nb new` creates a scratch project in `~/nb-scratch/` with numpy, pandas and
  matplotlib, so a quick experiment needs no setup.

## Batteries included

v1:
- **Pins (live exports):** `pin="path"` on a cell marker rewrites that file
  after every run. They also work with headless `nb run`.
- **Output history:** step through and compare past outputs of a cell, and
  restore the code that produced one.
- **Local file history:** every autosave is kept in SQLite. Restore from the
  palette or with `nb history`.
- **`nb check`:** run everything top to bottom in a second, fresh kernel and
  compare output hashes with the live session.
- **Scratch:** code run from `nb attach` lands in a "Scratch" section at the
  end of the notebook, each entry labeled with its time. One key promotes it
  to a real cell.

Later:
- Full-text search across all projects (SQLite FTS5).
- `nb cp <cell>` (to the clipboard).
- Previews of data files in the Files tab, with "load in new cell".
- Precise downstream marking using `ast`.

## CLI

```
nb                         open web UI for the current folder
nb new [name]              scratch project + notebook
nb run <file> [--cell N|name] [--json]   headless run; prints text outputs, updates cache and pins
nb status <file> [--json]  each code cell's freshness, status and first output line
nb out <file> <cell> [--to <path>]   a cell's latest outputs, or one written to a file
nb attach <file>           REPL on the live kernel; entries land in Scratch
nb vars <file> [--json]    the live kernel's globals, their types and shapes
nb restart <file> | nb interrupt <file>   fresh kernel, or stop the running cell
nb add <pkg...>            install into the project env
nb export <file> --to html|py|md|typst|pdf [--hide-code]
nb check <file>            clean-room reproducibility check
nb history <file>          list or restore saved versions of the file
nb ls | nb gc | nb server start|stop|status
nb help agents             how an agent reads, edits, runs and inspects a notebook
```

## UI

- Follow `DESIGN.md` (Modus Operandi light, Modus Vivendi dark, following the
  system setting and toggled with ⌘⇧T) and the v2 wireframes in
  `docs/wireframes/`.
- Layout: one centered document column, a bottom mode line plus a minibuffer,
  and a sidebar hidden until ⌘B (tabs: Files, Packages).
- The output toolbar is always visible but low weight: no borders, small text,
  full-contrast colors.
- During scaffolding, build structure and design tokens properly, but keep the
  visual polish minimal. The wireframes define the layout.

## Dependency budget

| Where | Allowed |
|---|---|
| server, cli, format, protocol | Bun built-ins only (incl. `bun:sqlite`, `Bun.TOML`) |
| web | preact, @preact/signals, @codemirror/*, marked, vite (dev) |
| kernel | Python standard library only |
| tests | `bun test`, Python `unittest` |

## Phases

1. **Format:** `packages/format` with parser, serializer, cell matching and
   round-trip tests.
2. **Core:** protocol, kernel.py, server sessions, SQLite schema and migrations,
   blobs, freshness, token auth.
3. **CLI:** `server`, `run`, `attach`, `add`, `export`, `ls`.
4. **Web:** document column, mode line, minibuffer, outputs with toolbars,
   themes, follow mode.
5. **Batteries v1:** pins, output history UI, file history, `nb check`, scratch.

Also create `BACKLOG.md`: every task from the phases above, each with a short
acceptance criterion and a checkbox, grouped by phase. Future implementation
loops work from it. Include a README with setup and run instructions, plus an
example `iris.nb.py`.
