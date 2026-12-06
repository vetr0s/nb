# Backlog

Work top to bottom. Take the first unchecked item whose deps are done. Each item
names its acceptance criterion. Spec details are in `docs/brief.md`.

## Phase 0: Scaffold

- [x] **Workspace skeleton.** Bun workspace, five packages, kernel, root tsconfig.
  Accept: `bun install`, `bun test`, `python -m unittest discover kernel`,
  `bun run typecheck`, `bun run build:cli` and `bun run dev` all succeed.
- [x] **Design tokens.** `packages/web/src/ui/tokens.css` holds every DESIGN.md token
  for both themes, and the theme follows `prefers-color-scheme`.
- [x] **Token-gated server.** Binds 127.0.0.1 and rejects requests without the bearer token.
  Accept: `packages/server/test/auth.test.ts` passes.
- [x] **Docs.** `docs/wireframes/`, `docs/brief.md`, README, this file, `examples/iris/`.

## Phase 1: Format (`packages/format`)

- [x] **Cell model.** `Cell` type: kind (code, md), source, marker attributes as an
  ordered list preserving unknown keys and original spelling. deps: none.
  Accept: types exported and used by the parser tests.
- [x] **Marker parse.** Parse `# %%` [`[md]`] then `key=value` pairs (quoted or bare) and
  bare flags. Known keys: `pin`, `name`, `hide`, `skip`. deps: cell model.
  Accept: table tests cover each form, quoting, unknown keys and malformed markers.
- [x] **Parse file.** Split text into cells; text before the first marker becomes a
  leading cell; markdown cells strip the `# ` prefix. deps: marker parse.
  Accept: tests for leading text, empty cells, trailing newline variants, CRLF.
- [x] **Serialize.** Inverse of parse. deps: parse file.
  Accept: `serialize(parse(t)) === t` for every fixture nb writes, and a property
  test over generated notebooks.
- [x] **Jupytext markdown alias.** Accept `# %% [markdown]` as an alias for `[md]`
  (docs/brief.md, file format). A cell keeps the spelling it was read with;
  new cells use `[md]`. deps: marker parse; serialize for the round-trip part.
  Accept: marker tests for `[markdown]` with and without attributes, and a
  Jupytext-style fixture that round-trips byte for byte. Closes #10.
- [x] **Plain .py.** A file with no markers loads as one code cell and round-trips.
  deps: parse file. Accept: test.
- [x] **Cell matching.** Match new cells to old ones: exact content-hash pass, then the
  rest by position and similarity. Report each as kept, edited (old hash to new hash),
  added or removed. deps: parse file.
  Accept: tests for reorder, edit in place, insert, delete, duplicate cells.
- [x] **Export to py.** Drop markers, optionally keep markdown as comments, drop `skip`
  cells. deps: serialize. Accept: tests, and the output of `examples/iris` runs with python.

## Phase 2: Core

- [x] **Protocol types.** Kernel messages (`execute`, `complete`, `inspect`, `shutdown`,
  `stream`, `display`, `result`, `error`, `done`, `vars`) and client operations
  (edit, insert, move, delete, run) plus server broadcasts. deps: none.
  Accept: types in `packages/protocol`, a test that sample messages type-check and round-trip JSON.
- [x] **Kernel execute.** `execute {exec_id, code}` runs in a persistent namespace;
  stdout and stderr become `stream`; the last expression becomes `result`; exceptions
  become `error`; every run ends with `done`. deps: protocol types.
  Accept: unittest drives the kernel over fd 3.
- [x] **Kernel rich output.** matplotlib figures (Agg) at cell end, `_repr_html_`,
  `_repr_png_`, `_repr_svg_`, DataFrames as HTML plus CSV. Binary output is written
  to `.nb/blobs/<sha256>` and the message carries the hash. deps: kernel execute.
  Accept: unittest with a fake object for each repr; matplotlib test skipped when absent.
- [x] **Kernel vars.** After each run send `vars {name, type, summary}` for new or changed
  globals, with short summaries (shape, len, dtype). deps: kernel execute. Accept: unittest.
- [x] **Kernel file reads.** Wrap `open` and pandas `read_*`, report paths read in `done`.
  deps: kernel execute. Accept: unittest.
- [x] **Interrupt and restart.** SIGINT raises KeyboardInterrupt in the running cell and
  the kernel keeps its state; restart respawns. deps: kernel execute. Accept: test.
- [x] **SQLite and migrations.** `.nb/nb.db` in WAL mode; numbered migrations in
  `packages/server/src/db/migrations/`; runner records the applied version.
  deps: none. Accept: test applies all migrations to a fresh db and is idempotent.
- [x] **Schema v1.** `runs`, `outputs`, `lineage`, `file_history`, `pins`. deps: migrations.
  Accept: migration test and a round-trip insert per table.
- [x] **Blob store.** Write and read `.nb/blobs/<sha256>`; same content stored once.
  deps: none. Accept: test.
- [x] **Sessions.** One session per open notebook owns the document, watcher, kernel and
  clients. Clients send operations; the server applies them, last edit wins, and
  broadcasts. deps: protocol types, parse file, kernel execute. Accept: test with two fake clients.
- [x] **Atomic save and watcher.** Write temp file then rename. The watcher ignores writes
  whose hash matches the server's last write. deps: sessions. Accept: test.
- [x] **Follow mode.** On external change: reparse, match, broadcast, re-run only changed
  cells, mark cells below. deps: watcher, cell matching. Accept: test.
- [x] **Freshness.** Run sequence numbers; `stale` when a cell's hash differs from its
  output's hash; `order` when a cell above changed or re-ran after it. deps: schema v1, sessions.
  Accept: table tests of the rules.
- [x] **Input-file staleness.** Watch paths reported in `done`; a change marks the cell and
  cells below stale and never runs them. deps: kernel file reads, freshness. Accept: test.
- [x] **Auth complete.** Token also accepted as a query parameter for the first page load,
  `Origin` checked on WebSocket upgrade, `~/.local/state/nb/server.json` holds port,
  token and pid. deps: none. Accept: tests for bad Origin and missing token on WS.
- [ ] **Environments.** Create `.venv` with uv when present, else `python -m venv` + pip;
  spawn the kernel as `.venv/bin/python kernel.py`. deps: kernel execute. Accept: test with uv mocked out.
- [ ] **Idle shutdown.** Kernels stop after the `[tool.nb]` idle timeout; outputs stay and
  clients are told in-memory state was lost. deps: sessions. Accept: test with a short timeout.
- [ ] **Missing module install.** `ModuleNotFoundError` offers an install using the alias
  map (sklearn, cv2, PIL, yaml). deps: environments. Accept: test of the alias map and message.

## Phase 3: CLI

- [ ] **`nb server start|stop|status`.** Uses `server.json`; `start` is idempotent.
  deps: auth complete. Accept: manual run plus test of status output.
- [ ] **`nb` (no args).** Starts the server if needed and opens the web UI for the
  current folder. deps: server start, web WS client.
- [ ] **`nb run <file> [--cell N]`.** Headless run that prints text outputs and updates the
  cache and pins. deps: sessions. Accept: runs `examples/iris` and exits 0.
- [ ] **`nb attach <file>`.** REPL on the live kernel; entries land in Scratch.
  deps: sessions, scratch. Accept: manual run.
- [ ] **`nb add <pkg...>`.** Installs into the project env. deps: environments.
- [ ] **`nb export <file> --to html|py|md [--hide-code]`.** deps: export to py, rich output.
  Accept: snapshot tests for each format.
- [ ] **`nb ls`.** Lists known projects from `~/.local/state/nb/index.db`. deps: server start.
- [ ] **`nb new [name]`.** Scratch project in `~/nb-scratch/` with numpy, pandas,
  matplotlib. deps: environments.

## Phase 4: Web

- [ ] **Self-hosted fonts.** Inter and JetBrains Mono served from the app, no CDN.
- [ ] **WS client.** Connects with the token, applies broadcasts to signals (add
  `@preact/signals`). deps: auth complete.
- [ ] **Document column.** Cells render in order, 28px apart, per DESIGN.md cell anatomy.
  deps: WS client.
- [ ] **Code editing.** CodeMirror 6 with Modus syntax colors (add `@codemirror/*`).
  deps: document column.
- [ ] **Markdown cells.** Render in place with `marked`, editable on click. deps: document column.
- [ ] **Outputs and toolbar.** Text, images, tables; quiet toolbar always visible.
  deps: document column, rich output.
- [ ] **Sandboxed HTML.** HTML outputs in an iframe with `sandbox` and no same-origin
  access. Accept: an output script cannot read the token.
- [ ] **UI primitives.** `Button`, `IconButton`, `Chip`, `Menu`, `Minibuffer`, `ModeLine`,
  `Dialog`, `Toast` in `src/ui/`, tokens only.
- [ ] **Mode line.** Segments: nb, path, freshness, editor, env, kernel, theme. deps: primitives.
- [ ] **Minibuffer.** ⌘K palette with every action and its shortcut. deps: primitives.
- [ ] **Theme toggle.** ⌘⇧T switches theme and remembers it per browser.
- [ ] **Sidebar.** Hidden until ⌘B; tabs Files and Packages.
- [ ] **Follow mode UI.** External edits appear live with stale and order chips. deps: follow mode.
- [ ] **Inline var hints.** `--fg-dim` hint after the first assignment line. deps: kernel vars.
- [ ] **Column actions.** Table column menu inserts a code cell (core rule 5). deps: outputs.
- [ ] **Long-run notification.** Browser Notification when a long run finishes.

## Phase 5: Batteries v1

- [ ] **Pins.** `pin="path"` rewrites the file after every run, including `nb run`;
  pin dialog shows the marker change. deps: rich output, schema v1.
- [ ] **Output history UI.** Step through and compare past outputs, restore the code that
  produced one. deps: lineage, outputs.
- [ ] **File history.** Every autosave kept in SQLite; restore from the palette or
  `nb history`. deps: schema v1.
- [ ] **`nb check`.** Run top to bottom in a fresh kernel and compare output hashes with
  the live session. deps: sessions.
- [ ] **Scratch.** Code from `nb attach` lands in a collapsed Scratch section; one key
  promotes an entry to a real cell. deps: sessions.
- [ ] **`nb gc` and pruning.** Keep the last N versions per lineage (`[tool.nb]`, default 20).
  deps: schema v1, blob store.

## Later

- [ ] Full-text search across projects (SQLite FTS5).
- [ ] `nb out <file> <cell> > fig.png` and `nb cp <cell>`.
- [ ] Data file previews in the Files tab with "load in new cell".
- [ ] Precise downstream marking from `ast` name analysis.

## Review follow-ups

- [ ] **Stdout rebinding.** A cell that rebinds `sys.stdout` and never restores it
  loses every later cell's prints. Reinstall the writers per run or warn.
  deps: kernel execute. Accept: test (#28).
- [ ] **Offset units.** State that `cursor`/`start`/`end` are UTF-16 code units
  (CodeMirror's) and convert in the kernel. deps: kernel execute.
  Accept: test with an astral character before the cursor (#30).
- [ ] **Buffered streams.** One `stream` message per `write()` floods the pipe;
  buffer per run and flush before `result`, `error` and `done`.
  deps: kernel execute. Accept: test that order is kept (#31).
- [ ] **Clamp empty completions.** Empty complete replies echo an out-of-range
  cursor; clamp `start`/`end` to the code. deps: kernel execute. Accept: test (#32).
- [ ] **No stdin.** `input()` in a cell blocks the kernel forever; give it an
  empty stdin so it raises EOFError. deps: kernel execute. Accept: test (#33).
- [ ] **Static signatures.** Inspect formats defaults with `repr()`, running user
  code; format them without user reprs. deps: kernel execute. Accept: test (#34).
- [x] **Trailing kernel frames.** Cell tracebacks still show `kernel.py` frames
  when kernel code raises; drop them. deps: kernel execute. Accept: test (#35).
  Done in the Kernel file reads change: `cell_traceback` drops every kernel frame.
- [ ] **UTF-8 BOM before the first marker.** A leading BOM hides the first marker
  inside a leading cell. Strip it before splitting, record it next to `eol` so
  serialize writes it back. deps: parse file, serialize. Accept: test (#25).
- [ ] **Parse error line numbers.** `ParseError.line` counts only `\n`; editors that
  treat a lone `\r` as a break show other numbers. Match the editor or document
  the convention when the error display is built. deps: parse file. Accept: test
  or a documented convention (#26).
- [ ] **WAL check.** `PRAGMA journal_mode = WAL` can fail silently (some network
  mounts). Read the returned mode for file databases and fail with a message
  saying what to do, or warn. deps: SQLite and migrations. Accept: test (#39).
- [ ] **Blank `#\r\n` markdown lines.** In a mixed-ending file a blank markdown
  line written `#\r\n` isn't seen as blank, so serialize writes `# #\r\n`.
  Treat it as blank, or pin it in a hand-written fixture. deps: serialize.
  Accept: test (#42).
- [ ] **Log the mixed-ending separator decision.** Record in CLAUDE.md that
  `dropSeparator` doesn't treat `\r\n\r\n` as a separator in LF-mode files
  (decided in #41). deps: none. Accept: decisions log line (#43).
- [ ] **Prune CLAUDE.md.** Bring it back under ~170 lines, e.g. by merging the
  format decision entries. deps: none. Accept: line count (#44).
- [ ] **Jupytext titles and options.** `# %% Intro [markdown]` and
  `# %% [markdown] tags=["a"]` make an invalid marker, so the cell opens as
  code. Decide whether to keep titles and `[...]`/`{...}` options as raw text so
  these cells stay markdown. deps: Jupytext markdown alias. Accept: test (#46).
- [ ] **Titles that look like flags.** `# %% skip setup` silently sets `skip`.
  Warn about unknown bare flags next to known ones, or read a run of unknown
  bare words as a title. deps: Jupytext markdown alias. Accept: test (#47).
- [ ] **Bound matching cost.** `matchCells` scores every unpaired old/new pair
  (O(n·m·len)); a whole-file reformat leaves most cells unpaired. Benchmark a
  300-cell all-edited notebook; if slow, limit pass 2 to a window or per gap.
  deps: cell matching. Accept: benchmark or test (#51).
- [ ] **Cap DataFrame CSV.** `to_csv()` renders the whole frame on every
  display. Cap it (rows or bytes) or produce it lazily on export/download.
  deps: kernel rich output. Accept: test (#55).
- [ ] **Wire `NB_BLOB_DIR`.** When the server spawns kernels, set it to the
  project's absolute `.nb/blobs` and test that a blob the kernel writes is
  served by hash. deps: environments, blob store. Accept: test (#57).
- [ ] **Per-thread import depth.** `ReadTracker.importing` is shared by all
  threads, so a background import hides the cell's reads. Keep it per thread
  and record only the running cell's thread. deps: kernel file reads.
  Accept: test (#62).
- [ ] **`a+`/`w+` reads.** Decide whether `+` modes on an existing file count
  as reads; document and test it. deps: kernel file reads. Accept: test (#63).
- [ ] **Interruptible bookkeeping?** `send_vars`, `complete` and `inspect` run
  outside `user_code()`, so SIGINT can't stop them if a user hook is ever
  reached. Decide and log it. deps: interrupt and restart. Accept: decision (#66).
- [ ] **Restart during shutdown.** A `restart()` that starts after `shutdown()`
  began spawns a process that leaks. Add a closed flag that makes `restart()`
  and `send()` no-ops. deps: interrupt and restart. Accept: test (#68).
- [ ] **Blame only new FK violations.** `foreign_key_check` checks the whole
  database, so an older violation fails a migration step and blames it.
  Compare with the violations before the step, or reword the error.
  deps: schema v1. Accept: test (#72).
- [ ] **Blob cleanup.** Remove stale `.tmp-*` files left in `.nb/blobs` by a
  crashed writer, and collect blobs no `output_data` row references.
  deps: blob store, schema v1. Accept: test (#75).
- [ ] **Skip the root-only test explicitly.** The blob permissions test returns
  early as root; use `test.skipIf` so the report shows the skip.
  deps: blob store. Accept: test (#76).
- [ ] **Session registry and WebSocket.** Map a notebook path to its one
  session and connect the WS endpoint to `join`/`apply`; a second `Session`
  for a path would close the first one's live runs. deps: sessions, auth
  complete. Accept: test that opening a notebook twice reuses the session (#79).
- [ ] **Failed restart.** `void this.restart()` has no catch, and a restart that
  can't find Python briefly reports `idle`. Catch it, report `dead` with what to
  do, and report `idle` only once the new process started. deps: sessions.
  Accept: test (#81, #82).
- [ ] **Replay from SQLite.** `Session.lastRun` keeps the latest outputs in
  memory and replays stale `vars` after a restart. Rebuild the replay from
  SQLite and drop old vars after a restart or crash. deps: sessions. Accept: test (#83).
- [ ] **Durable saves.** fsync the temp file and folder around the rename, and
  resolve a symlinked notebook with `realpath` so saving keeps the link.
  deps: atomic save and watcher. Accept: test (#85).
- [ ] **Event-driven watcher tests.** Replace the fixed 300 ms waits in
  `file.test.ts` with waits for the expected event plus a timeout.
  deps: atomic save and watcher. Accept: tests (#87).
- [ ] **One watcher check at a time.** Two `check()` calls can overlap and
  report older text after newer. Keep one in flight plus a dirty flag.
  deps: atomic save and watcher. Accept: test (#88).
- [ ] **Save conflicts.** An outside edit just before a server save is dropped
  and overwritten. Compare the disk hash with the known hash before writing
  and report a conflict. deps: atomic save and watcher. Accept: test (#89).
- [ ] **Lineage links.** Store an `old_hash → new_hash` row in `lineage` when
  `reload` matches an edited cell, and for client `edit`s, so output history
  follows a cell (docs/brief.md). deps: follow mode, schema v1. Accept: test (#94).
- [ ] **Cache cell hashes.** `updateFreshness` re-hashes every cell on every op
  (each keystroke). Keep the hash on the cell and update it on change.
  deps: freshness. Accept: test (#100).
- [ ] **Freshness after a restart.** Outputs from a lost kernel still show
  `fresh`. Decide whether a restart or crash marks them `order`; record it in
  freshness.ts. deps: freshness. Accept: test or decision (#101).
- [ ] **Input changes during a first run.** Watches start at `done`, so a file
  changed mid-run after the read is missed. Compare mtimes with the run start
  or watch from run start. deps: input-file staleness. Accept: test (#103).
- [ ] **Input watch upkeep.** Refresh the watch set when a cell is deleted or
  reloaded away, ignore `set` after `close`, watch realpaths and re-arm when a
  folder is replaced; log the ignored-folders rule. deps: input-file
  staleness. Accept: tests (#104, #105, #106).
