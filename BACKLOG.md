# Backlog

The loop builds this list (docs/LOOP.md). It takes the first open item whose deps
are done. Each item names its acceptance criterion, and `docs/brief.md` has the
spec details.

An item the loop may build starts with its slug, and `deps:` lists slugs. `(spec)`
means a planner writes `specs/<slug>.md` first, and `(owner)` means the owner has to
accept the result before it merges. The loop skips items without a slug.

## Bugs

The loop adds the bugs it finds here, and builds them before anything else. What it
finds that is not a bug goes to `IDEAS.md`.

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
- [x] `environments` **Environments.** Create `.venv` with uv when present, else
  `python -m venv` + pip; spawn the kernel as `.venv/bin/python kernel.py` with
  `NB_BLOB_DIR` set to the project's absolute `.nb/blobs`. deps: none.
  Accept: test with uv mocked out, and a test that a blob the kernel writes is
  served by hash (#57).
- [x] `session-registry` **Session registry and WebSocket.** Map a notebook path to its
  one session and connect the WS endpoint to `join`/`apply`; a second `Session` for a
  path would close the first one's live runs. Add `Session.close()`. deps: environments.
  Accept: test that opening a notebook twice over WS reuses the session (#79).
- [x] `origin-check` **Origin on HTTP.** Cookies are shared by every 127.0.0.1 port, so
  another local app's page can call the API. Check `Origin` on every non-GET `/api`
  request. deps: none. Accept: test that a foreign-origin POST is refused (#108).
- [x] `save-safety` **Save conflicts and durable saves.** An outside edit just before a
  server save is overwritten: compare the disk hash with the known hash before writing
  and report a conflict (#89). Two `check()` calls can overlap and report older text
  after newer: keep one in flight plus a dirty flag (#88). fsync the temp file and
  folder around the rename, and resolve a symlinked notebook so saving keeps the link
  (#85). deps: none. Accept: a test for each.
- [x] `kernel-restart` **Restart failures.** `void this.restart()` has no catch, and a
  restart that can't find Python briefly reports `idle`: report `dead` with what to do,
  and `idle` only once the new process started (#81, #82). A `restart()` after
  `shutdown()` began leaks a process: make `restart()` and `send()` no-ops once closed
  (#68). deps: none. Accept: a test for each.
- [x] `kernel-io` **Kernel streams and stdin.** Buffer `stream` messages per run and
  flush before `result`, `error` and `done`, since one per `write()` floods the pipe
  (#31). A cell that rebinds `sys.stdout` loses every later cell's prints: reinstall
  the writers per run (#28). `input()` blocks forever: give it an empty stdin so it
  raises EOFError (#33). deps: none. Accept: a test for each, with stream order kept.
- [x] `replay-sqlite` **Replay from SQLite.** `Session.lastRun` keeps the latest outputs in
  memory and replays stale `vars` after a restart. Rebuild the replay from SQLite and
  drop old vars after a restart or crash. deps: session-registry. Accept: test (#83).
- [x] `idle-shutdown` **Idle shutdown.** Kernels stop after the `[tool.nb]` idle timeout;
  outputs stay and clients are told in-memory state was lost. deps: session-registry.
  Accept: test with a short timeout.
- [x] `missing-module` **Missing module install.** `ModuleNotFoundError` offers an install
  using the alias map (sklearn, cv2, PIL, yaml). deps: environments. Accept: test of
  the alias map and message.

## Phase 3: CLI

- [x] `server-cmd` **`nb server start|stop|status`.** Uses `server.json`; `start` is
  idempotent. deps: session-registry. Accept: manual run plus test of status output.
- [ ] `nb-run` **`nb run <file> [--cell N]`.** Headless run that prints text outputs and
  updates the cache and pins. deps: session-registry. Accept: runs `examples/iris`
  and exits 0.
- [ ] `nb-add` **`nb add <pkg...>`.** Installs into the project env. deps: environments.
  Accept: test with uv mocked out.
- [ ] `nb-export` **`nb export <file> --to html|py|md [--hide-code]`.** deps: none.
  Accept: snapshot tests for each format.
- [ ] `nb-ls` **`nb ls`.** Lists known projects from `~/.local/state/nb/index.db`.
  deps: server-cmd. Accept: test.
- [ ] `nb-new` **`nb new [name]`.** Scratch project in `~/nb-scratch/` with numpy, pandas,
  matplotlib. deps: environments. Accept: test with uv mocked out.
- [ ] `audit-core` **Audit the server, kernel and CLI.** Use them together as a user
  would, on a copy of `examples/iris`: run, edit, restart, interrupt, export, two clients
  at once, a full disk, a killed server. Read the code as a whole for dead paths, doubled
  logic and rules in CLAUDE.md that it breaks. Fix what is small and clearly wrong, report
  the rest as follow-ups, and prune CLAUDE.md to 170 lines. deps: idle-shutdown,
  missing-module, server-cmd, nb-run, nb-add, nb-export, nb-ls, nb-new. Accept: each fix
  has a test, and what was tried is in the final message.

## Phase 4: Web

Every item here adds or updates its scenes in `packages/web/test/scenes.ts`.

- [ ] `fonts` **Self-hosted fonts.** Inter and JetBrains Mono served from the app, no CDN.
  Take the woff2 files and licenses from the `@fontsource-variable` npm tarballs and
  commit them; don't add the packages. deps: none. Accept: a scene shows both fonts.
- [ ] `ws-client` (spec) **WS client.** Connects with the token, applies broadcasts to
  signals (add `@preact/signals`). `bun run shots` starts a real server with a fixture
  notebook. deps: session-registry. Accept: test of applying each broadcast.
- [ ] `ui-primitives` (spec) **UI primitives.** `Button`, `IconButton`, `Chip`, `Menu`,
  `Minibuffer`, `ModeLine`, `Dialog`, `Toast` in `src/ui/`, tokens only. deps: fonts.
  Accept: one scene shows them all.
- [ ] `document-column` (spec) (owner) **Document column.** Cells render in order, 28px apart, per
  DESIGN.md cell anatomy. deps: ws-client, fonts. Accept: scene matches `v2Notebook`.
- [ ] `editor-protocol` **Completion and inspect details.** State that `cursor`/`start`/`end`
  are UTF-16 code units and convert in the kernel (#30). Clamp `start`/`end` in empty
  replies to the code (#32). Format inspect defaults without running user reprs (#34).
  deps: none. Accept: a test for each, one with an astral character before the cursor.
- [ ] `cell-hash-cache` **Cache cell hashes.** `updateFreshness` re-hashes every cell on
  every op, so on each keystroke. Keep the hash on the cell and update it on change.
  deps: none. Accept: test (#100).
- [ ] `code-editing` (spec) **Code editing.** CodeMirror 6 with Modus syntax colors (add
  `@codemirror/*`). deps: document-column, editor-protocol, cell-hash-cache.
  Accept: a scene types into a cell and the server has the edit.
- [ ] `markdown-cells` **Markdown cells.** Render in place with `marked`, editable on click.
  deps: document-column, code-editing. Accept: scenes for both states.
- [ ] `outputs` (spec) **Outputs and toolbar.** Text, images, tables; quiet toolbar always
  visible. deps: document-column, ui-primitives. Accept: a scene for each output kind.
- [ ] `sandboxed-html` **Sandboxed HTML.** HTML outputs in an iframe with `sandbox` and no
  same-origin access. deps: outputs. Accept: an output script cannot read the token.
- [ ] `mode-line` (spec) **Mode line.** Segments: nb, path, freshness, editor, env, kernel,
  theme. deps: ui-primitives, ws-client. Accept: scene matches `v2Notebook`.
- [ ] `minibuffer` (spec) **Minibuffer.** ⌘K palette with every action and its shortcut.
  deps: ui-primitives, document-column. Accept: scene matches `v2Minibuffer`.
- [ ] `theme-toggle` **Theme toggle.** ⌘⇧T switches theme and remembers it per browser.
  deps: minibuffer, mode-line. Accept: a scene toggles it.
- [ ] `sidebar` (spec) **Sidebar.** Hidden until ⌘B; tabs Files and Packages.
  deps: minibuffer. Accept: a scene for each tab.
- [ ] `follow-ui` (spec) **Follow mode UI.** External edits appear live with stale and order
  chips. deps: document-column, ui-primitives. Accept: a scene edits the file on disk.
- [ ] `var-hints` **Inline var hints.** `--fg-dim` hint after the first assignment line.
  deps: code-editing. Accept: scene.
- [ ] `column-actions` **Column actions.** Table column menu inserts a code cell (core
  rule 5). deps: outputs. Accept: a scene inserts one.
- [ ] `long-run-notice` **Long-run notification.** Browser Notification when a long run
  finishes. deps: ws-client. Accept: test.
- [ ] `nb-open` **`nb` (no args).** Starts the server if needed and opens the web UI for the
  current folder. deps: server-cmd, document-column. Accept: test of the URL it opens.
- [ ] `audit-web` **Audit the web app.** Work through `docs/brief.md` in the real app in
  both themes, by mouse and by keyboard alone, with a long notebook, long output and two
  windows. Compare every screen with `docs/wireframes/` and with the others. Fix what is
  small and clearly wrong, report the rest as follow-ups, and prune CLAUDE.md to 170 lines.
  deps: code-editing, markdown-cells, outputs, sandboxed-html, mode-line, minibuffer,
  theme-toggle, sidebar, follow-ui. Accept: each fix has a test or a scene, and what was
  tried is in the final message.

## Phase 5: Batteries v1

- [ ] `pins` (spec) **Pins.** `pin="path"` rewrites the file after every run, including
  `nb run`; pin dialog shows the marker change. deps: nb-run, outputs.
  Accept: test of the rewrite, and a scene matches `v2Pins`.
- [ ] `lineage-links` **Lineage links.** Store an `old_hash → new_hash` row in `lineage` when
  `reload` matches an edited cell, and for client `edit`s, so output history follows a
  cell. deps: none. Accept: test (#94).
- [ ] `output-history` (spec) **Output history UI.** Step through and compare past outputs,
  restore the code that produced one. deps: lineage-links, outputs, code-editing.
  Accept: scene matches `v2History`.
- [ ] `file-history` **File history.** Every autosave kept in SQLite; restore from the
  palette or `nb history`. deps: minibuffer, server-cmd. Accept: test of a restore.
- [ ] `nb-check` **`nb check`.** Run top to bottom in a fresh kernel and compare output
  hashes with the live session. deps: nb-run. Accept: test.
- [ ] `scratch` (spec) **Scratch.** Code from `nb attach` lands in a collapsed Scratch
  section; one key promotes an entry to a real cell. deps: document-column.
  Accept: test of promoting, and a scene.
- [ ] `nb-attach` **`nb attach <file>`.** REPL on the live kernel; entries land in Scratch.
  deps: server-cmd, scratch. Accept: test that drives it over a pipe.
- [ ] `nb-gc` **`nb gc` and pruning.** Keep the last N versions per lineage (`[tool.nb]`,
  default 20). Collect blobs no `output_data` row references and stale `.tmp-*` files
  left by a crashed writer (#75). deps: server-cmd, lineage-links. Accept: test.

## Hardening

- [ ] `input-watch` **Input watching.** Watches start at `done`, so a change during a first
  run is missed: compare mtimes with the run start (#103). Refresh the watch set when a
  cell goes away, and ignore `set` after `close` (#104). Watch realpaths and re-arm when
  a folder is replaced (#105). Log the ignored-folders rule (#106). macOS drops events
  made just after a watch starts, as `NotebookFile` handles. deps: none.
  Accept: a test for each.
- [ ] `kernel-reads` **Kernel read tracking.** `ReadTracker.importing` is shared by all
  threads, so a background import hides the cell's reads: keep it per thread (#62).
  Decide whether `+` modes on an existing file count as reads (#63). deps: none.
  Accept: a test for each.
- [ ] `format-edges` **Format edge cases.** A leading BOM hides the first marker: strip it,
  record it next to `eol`, write it back (#25). A blank `#\r\n` markdown line in a
  mixed-ending file is written back as `# #\r\n` (#42). Keep Jupytext titles and
  `[...]`/`{...}` options as raw text so those cells stay markdown (#46), and so
  `# %% skip setup` doesn't set `skip` (#47). deps: none. Accept: a test for each.
- [ ] `test-cleanup` **Tests that can't fail or can flake.** Force a check during a save in
  the back-to-back test (#90). Wait for the event in the follow-mode watcher test (#96).
  Use `test.skipIf` for the root-only blob test (#76). Pre-create the temp file in the
  `server.json` permissions test (#111). deps: none. Accept: each test fails when the
  code it covers is broken.
- [ ] `db-checks` **Database checks.** `PRAGMA journal_mode = WAL` can fail silently: read
  the mode back and say what to do (#39). `foreign_key_check` blames a migration for
  older violations: compare with those before the step (#72). deps: none.
  Accept: a test for each.
- [ ] `restart-freshness` **Freshness after a restart.** Outputs from a lost kernel still
  show `fresh`. Decide whether a restart or crash marks them `order`; record it in
  freshness.ts. deps: kernel-restart. Accept: test (#101).
- [ ] `csv-cap` **Cap DataFrame CSV.** `to_csv()` renders the whole frame on every display.
  Cap it or produce it lazily on export. deps: nb-export. Accept: test (#55).
- [ ] `matching-cost` **Bound matching cost.** `matchCells` scores every unpaired old/new
  pair. Benchmark a 300-cell all-edited notebook; if slow, limit pass 2 to a window.
  deps: none. Accept: benchmark or test (#51).

## Later

- [ ] Full-text search across projects (SQLite FTS5).
- [ ] `nb out <file> <cell> > fig.png` and `nb cp <cell>`.
- [ ] Data file previews in the Files tab with "load in new cell".
- [ ] Precise downstream marking from `ast` name analysis.

## Inbox

Review notes. The loop handles a note with the item it is tagged with. It sorts the
`[standalone]` ones into Bugs and `IDEAS.md`. Keep this section last.

- [nb-add] server/src/session/missing.ts:21 `import foo_` offers to install `foo_`, which no
  package can be called. → Require a letter or digit at the end, with a test.
- [nb-add] server/src/session/missing.ts:23 A typo or a missing local file is offered under its
  own name, so one click could install an unrelated or hostile package. → Offer nothing for
  standard library modules, and word any name outside the alias map as a guess that says to
  check the spelling and the local files first.
- [nb-run] kernel/env.ts:26 `ensureEnv` creates an empty `.venv`, so `examples/iris` can't
  import pandas. → Decide when the dependencies in `pyproject.toml` are installed.
- [nb-export] format/src/export.ts:20 No command calls `exportPy`. → Wire `--to py`, expose
  `keepMarkdown`, and pick its default; the brief suggests keeping markdown (#53).
- [nb-export] kernel.py:249 Text over 256 KiB arrives as a blob, even text/html. → Resolve
  blob-backed text (#56).
- [outputs] kernel.py:249 Text over 256 KiB arrives as a blob, even text/html. → Resolve
  blob-backed text (#56).
- [ws-client] main.ts:9 Nothing gives the page on :5173 its token in dev. → Decide how, e.g.
  print a `?token=` URL and proxy `/ws` and `/api` through Vite. Document it (#110).
- [document-column] web/src/app.css:12 The mode line sits under the content, not at the
  bottom: `#app` has no height, so `.shell`'s 100% has nothing to fill. → Fix it.
- [var-hints] kernel.py:300 `vars` never reports a deleted global. → Decide between a removed
  list and a full snapshot, protocol first (#59).
- [pins] protocol/src/client.ts:45 No op changes a cell's attributes or kind, and
  `PinRequest` lacks size and dpi. → Add both (#14).
- [pins] session.ts `Session.reload` takes a cell's kind and attributes from the file, since
  clients can only change its source. → Merge them too once an op changes them, with a test.
- [pins] 0001_schema_v1.ts:78 A `written` pin can have a null `last_written`. → Enforce it in
  a new migration or in code, with a test (#73).
- [output-history] 0001_schema_v1.ts:13 `runs` stores a hash, not the source that ran. → Store
  the source in a new migration (#70).
- [nb-add] packages/server/src/kernel/env.ts:55 `uv venv` creates an environment without pip, so a project made with uv can't fall back to `.venv/bin/python -m pip` if uv is later missing. → Install with uv when present; otherwise run `python -m ensurepip` first when pip is absent, and test it.
- [outputs] packages/server/src/server.ts:75 `/api/blobs/<hash>` always answers `application/octet-stream` with `nosniff`, so an `<img src>` that points at an SVG blob won't render. → Fetch the bytes and build an object URL with the mime type from the output message. Keep the endpoint's content type as it is, and cover a blob-backed SVG in a scene.
- [ws-client] packages/server/src/session/session.ts:379 `edit` carries the whole source with no base version. If a client sends an edit after the server merged an outside edit to the same cell, but before it received that snapshot, the edit silently replaces the outside text and no `conflict` is sent. → Decide how the client and server detect an edit made against an older version (protocol first), and report it as a conflict, with a test.
- [standalone] packages/server/src/session/file.ts:81 The temp file is created with default permissions and filled before `chmod` copies the notebook's mode. The text of a 0600 notebook is briefly readable by other users on every save, and stays readable if the server crashes there. The order is older than this change, but saves now run on every edit. → Create the temp file as 0600 or set the mode before writing the text, keep the default mode for a new file, and test it.
- [standalone] packages/server/src/session/session.ts:504 Outside a restart, a failed SQLite write for an output or a run's end (e.g. a full disk) throws out of the kernel's message or exit listener, where nothing catches it. After a crash, `onKernelExit` then never reports `dead`. → Catch it, tell the clients what to do, keep the kernel state right, and test it.
- [standalone] packages/server/src/session/session.ts `Session.runOf` starts empty, so a notebook reopened after a server restart shows no outputs, though SQLite has them. → Decide whether to show each cell's latest run with the same hash, how two cells with the same source share runs, and what freshness they get (see `restart-freshness`).
- [restart-freshness] session.ts `Session.stopIdleKernel` also loses the kernel and leaves its
  outputs `fresh`. → Give an idle stop the same freshness as a restart or crash, with a test.
- [standalone] CLAUDE.md:1 The file is 184 lines, over its own limit of about 170. → Prune stale or code-visible entries from the decisions log.
- [standalone] packages/server/src/kernel/process.ts `python kernel.py` puts the folder of `kernel.py` first on `sys.path`, and never the project folder. A cell can't import a module that sits next to the notebook, though a script there could. → Replace that entry with the project folder once the kernel's own imports are done, and test it.
- [standalone] kernel/kernel.py:264 With Homebrew's Python 3.15, `sys.prefix` is a symlink (`/opt/homebrew/opt/...`) and library files open under its real path (`/opt/homebrew/Cellar/...`), so they are reported in `done.reads`. `test_reads_during_an_import_and_inside_python_are_left_out` fails there. → Ignore the real path of each prefix too.
- [standalone] kernel/kernel.py:220 Every `flush()` sends at once, and `logging.StreamHandler` flushes after each record. A cell that logs 1000 lines still sends 1000 `stream` messages, each stored as its own SQLite row. → Decide whether rapid flushes should be batched too, since the flusher already sends within 50 ms, weighed against losing the last text if the process dies. Test it with `logging`.
- [ws-client] packages/server/src/session/session.ts:380 If a cell is turned into markdown on disk while its run is still going, a client that joins then gets no `runStarted` for it. It still receives that run's live `output`, `vars` and `runFinished` messages. → Make the client ignore run messages for a markdown cell or for a `seq` it never saw start, and drop a cell's shown output when a snapshot turns it into markdown, with a test.
- [nb-add] protocol/src/client.ts `InstallOffer` names a package, but no op accepts it. → Add one
  that uses the same installer as `nb add` and reports progress and failure, with a test.
- [outputs] protocol/src/client.ts `InstallOffer` isn't shown. → Show its message under the error
  with an install button that sends the op from `nb-add`, with a scene.
- [nb-add] packages/server/src/session/missing.ts:21 A missing standard library module is offered as a package of the same name. On Python 3.12, `import distutils` fails with `No module named 'distutils'`, so the offer says to install `distutils`, but the module now comes from `setuptools`. → Before the offer can install anything, map `distutils` to `setuptools` and make no offer for other standard library names such as `tkinter`, with a test.
