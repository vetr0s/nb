# CLAUDE.md

Guidance for any agent working in this repo. **Keep this file current** (see "Maintaining this file").

## What this is

`nb` (working name, final name open): a local-first notebook. Notebooks are `.nb.py` files (valid Python with
`# %%` cell markers). A Bun server owns sessions, Python kernels, uv-managed project environments and a SQLite
store. A web UI and a CLI are both clients of it. It's a design exercise: favor small, clear, well-reasoned code
over feature count.

## Layout

```
packages/protocol   shared message types: the contract between all parts. Also the rules for showing outputs as text
packages/format     .nb.py parse/serialize + cell matching (pure, heavily tested)
packages/server     Bun HTTP + WS server: sessions, kernels, SQLite, blobs, pins
packages/cli        `nb` command (bun build --compile)
packages/web        Vite + Preact + CodeMirror 6 frontend
kernel/kernel.py    stdlib-only Python kernel, NDJSON over fd 3
tools/              loop.sh: the unattended loop that builds BACKLOG.md (docs/LOOP.md). project.sh: what it knows of nb
docs/brief.md       the full product spec that backlog items refer to
docs/wireframes/    approved v2 wireframes (reference for UI work)
examples/iris/      sample project and notebook
BACKLOG.md          the task list the loop works from. IDEAS.md: what it noticed that is not a bug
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
10. **Agents are first-class users.** Whatever a person can see or change in the web UI, an agent can reach
    through the CLI or the `.nb.py` file. Output an agent reads has a `--json` form; text for people stays the default.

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

One line per decision that the code and its comments can't show, with its reason. Extend the matching entry first.

- **Stack:** Bun + TS server and CLI, Preact web, stdlib Python kernel: small, one language for app code.
- **Environments:** uv, else `venv` + pip. A missing `.venv` is made on open, so a fresh clone runs. An existing one is
  the user's: nb only offers a missing module, and `nb add` says to list the package, as pip can't write it there.
  An offer that says to restart, as setuptools' for distutils, has `restart`, and its `install` op sends it back, as
  `import setuptools` gets an offer of the same package that needs none. Then the install's message says to restart.
  `nb add` keeps its message, as it knows no offer.
- **Format:** metadata is only on the marker line, so a notebook is valid Python. A bad marker still opens a cell. A
  title is Jupytext's, and nb's flags after it still count. `# %% hide [md]` is an error, as Jupytext would drop `hide`.
  Bare `{...}` metadata isn't read, as Jupytext writes `key=value`. Clients show the title only in the pin dialog.
- **Protocol:** snake_case for kernel messages, camelCase for clients. Positions are anchored to cell ids, and offsets
  are UTF-16 code units. Every request and asked-for run gets an answer (#15). `PROTOCOL_VERSION` is nb's version, as nb
  has no release number and only a protocol change leaves a reply unsent. Only the CLI checks it, from `/api/health`
  first. Every command but `nb server stop` refuses a server that reports another version or none.
- **Re-runs:** changed cells re-run after an outside save only while a client that isn't `headless` is connected, else
  nobody can stop them and `nb run` would run them twice. A client's runs outlive it, so a reload kills no long run.
  A `run` op stops at its first cell that fails, as `nb run` does, so Run all is one op. No wireframe gives it keys.
  It also stops at a cell an outside save changes, queued, running or ran, as later cells would miss the new code.
  A client's run takes over a re-run of its cell and code only while it is queued, or running as the op's first cell, as
  the op's order holds then. A finished one runs again, so `nb run` still runs an edited cell twice after a cell above it.
  A queued run of a cell that an outside save changes is refused even if the cell re-runs, as the item asked only for
  the message. The message says to run it again only if no re-run is queued.
- **Storage:** tables are STRICT and output data is relational (#37). Only the kernel writes blobs. A new `.nb` is 0700.
  A client's edits of a cell between two runs make one `lineage` link. `lineage` is never pruned, as ids are reused.
  A run is pruned once each cell that may have made it has N newer ones. Blobs go only on `nb gc`, after 10 minutes.
- **Database errors:** a session that loses `nb.db` or its WAL refuses runs until the server restarts, as a new file
  would restart run numbers. No error stops a restart or a started run, so a cell that filled the disk can be killed.
  A disk where SQLite can't use WAL, as an SMB share on macOS, is refused, as only an error reaches the user (#39).
- **Kernel:** forces Agg. Cells import from the project folder, not through PYTHONPATH. It never stops by itself unless
  `idle-timeout-minutes` is set, as that loses work. Each run shows its warnings again, else `nb check` sees a change.
  A run whose server is gone ends the kernel at once, as a stop's SIGKILL would, so a cell can't catch it and go on.
  On 3.14+ help reads a copy of the function whose `__annotate__` has no globals, as Python's STRING format first runs
  the real one with real globals (gh-138764). Below 3.14 help leaves out annotations like `list[int]`, as their repr runs.
  A cell that ends in `;` shows no value, as in IPython, so a column's plot binds no name, not even a user's `_`.
- **Freshness:** markers replace execution counts. Reads during imports or of system folders don't count, as config and
  fonts aren't data. A thread that an import starts counts, as #62 keeps the import depth per thread and no library is
  known to read config so. A run's own writes don't make its cell stale, even if another program wrote too, else a cell
  that saves and reads back is never fresh. A write is a file opened to write or renamed onto, or a path given to pandas'
  `to_parquet` or `to_hdf`, as its other writers use `open` and the brief names only pandas. A read file changed
  during its run if the watch saw it change then or its mtime is past the run's start, as a first read has no watch.
  So on a disk with whole-second mtimes, a first read misses a change made in the second its run started. A run that
  dies with its kernel goes by the watch alone, as its reads never come. Its own writes mark it then too, as its writes
  never come either, and after a crash its cell needs a run anyway. A replaced folder is watched anew as a run
  starts, as on macOS its parent's watch gets every event below it.
  Chips read `◆ stale` or `◆ order` and take a row above the cell, as in v2Notebook, so a cell's first
  edit moves it down a row. v2Editor's re-run lines are out, as no message says which runs an outside save started.
  A restart, crash, idle stop or server restart marks all outputs `order`, as their state is gone. A run after it is judged
  as on open. On open, each code cell that isn't blank shows its hash's latest run, and cells of one hash share it.
  A project module that a cell's `import` names counts as an input. A run whose import finds it changed since this kernel
  imported it stays stale and says to restart, as the kernel keeps the old code. Only a cell's own imports count: those
  run with the cell's globals, so a module's import inside one of its functions doesn't.
- **Saving:** edits are saved at once, and an outside edit is merged by cell. Where both changed a cell, the file's
  version stays and the client's goes in a new cell below (#89, #95). A save never opens a private notebook to others.
  Similarity compares a cell only within 20 places of where the exact pairs around it put it, as scoring all pairs
  grows with the square, to over 2 s at 1000 cells (#51).
- **Sessions:** one per notebook real path. A notebook outside its project, or open in another, is refused (#79).
- **Security:** `?token=` works only on a page load and becomes a cookie that every 127.0.0.1 port shares, so Origin is
  checked on all but GETs, which never change state (#108). Blobs are octet-stream (#57). Vite keeps the Origin (#110).
- **CLI:** one server per user, `bun run dev` included. It ignores `.env` and `bunfig.toml`, as all projects share it.
  `nb --help` lists only commands that exist. A project is the nearest folder up with `pyproject.toml` or `.nb/nb.db`.
  `nb run` uses the live kernel, as a fresh one is `nb check`'s job. `nb check` fails if a cell has no finished live
  run, else exit 0 could mean nothing was compared. `nb gc` cleans only the project it runs in. `nb new` opens no
  browser. `nb` opens the folder's notebook that changed last, and a folder without one is an error. `--cell` takes a
  number, else a code cell's `name=`, so `--cell 2` keeps its meaning. A name on two cells is an error, not a guess.
  Under `bun run dev`, `nb` opens Vite's page, as the built one may be old. It opens the server's own if Vite's port
  doesn't pass on a health check, as another app may hold it. An opener still running after 2 s counts
  as opened, so one that fails at once is still reported, and xdg-open's foreground browser doesn't hold `nb`.
  `nb status` and `nb out` join read-only, so a notebook that isn't open shows its cells as never run. `nb out` exits 0
  after any run, as it showed it. `--to` writes the last output of its type, as a pin does, so it refuses a running cell
  and doesn't wait, as a run can take hours. A figure is stored as a PNG, so the iris test writes `fig.png` and `fig.svg`
  names `png`, the item's reverse. Status lines are each cell's first that isn't blank, cut at 60 characters, as a
  value's can be all of it. An error's line is its type and message.
  `nb vars` lists the names and kinds the hints show, and a shape only for an ndarray or a DataFrame, as the item names
  only those. It waits for a running cell, as the kernel reads requests between cells. Its `--json` is a line per global.
  A column label that is a tuple holding a tuple or list shows as `<tuple>`, as the item named only scalars and dates.
  `nb interrupt` sends the web's `interrupt`, so it also drops queued runs. It waits 5 s, then points to `nb restart`.
  `nb restart` starts no kernel for a notebook that has none. `nb run` names the cell it waits for by the going run's
  cell id, so a scratch entry's run is `another run`.
  `nb run --json` outputs are the protocol's, with only text/plain, images, CSV and its shape, as the item names no more.
  A PNG always gets a path, but an SVG or CSV only past 256 KiB, as shorter text has no blob. A stream's chunks are joined
  but stdout and stderr stay apart. Other commands refuse `--json`, so text can't pass.
  `nb help` has one topic, `agents`, and alone is an error. The guide's examples run on iris as written, its plot cell
  named by the guide's edit step. A plot's `nb out` prints nothing, so the guide points to `Figure` and `--to fig.png`.
  The agent audit ran its iris tests with pandas and changed only the guide, as its item asks, so CI still skips them.
  `nb export --to typst` writes beside the notebook, as `typst compile` writes beside its input, and prints the path.
  Its images and tables go in `<name>_files/`, as nbconvert's do, so no file of the user's is replaced. It refuses that
  folder if a name nb doesn't write is in it, dotfiles aside, as no record says which files nb wrote.
  `--to pdf` keeps the `.typ` and its files, as the item compiles what `--to typst` writes. Without typst it writes nothing.
- **Editing:** an editor shows the server's text only while none of its own edits are on their way, as a late echo would
  undo typing. Tab moves between cells, so nobody gets stuck. Completion and help come from the live kernel, as only it
  knows a frame's columns. Completion opens after a `.` outside comments and strings, or on Ctrl-Space, as Enter takes a
  match. Help is ⌘I, as Tab moves between cells. Both answer nothing while a cell runs, as the kernel reads requests
  only between runs. The list keeps the kernel's order among equal matches, and narrows by prefix as the kernel's does:
  case-sensitively. It asks again once the text stops starting with the answer's partial, or starts with a `_` the
  partial lacked, as the answer holds no other names. Help closes when focus moves to another cell, not to the
  minibuffer. ⌘↵ inserts a cell below, as CodeMirror's inserts a line, so it doesn't run in place as Jupyter's does. A
  markdown cell is a code cell switched with ⌘⇧M, as in Jupyter. A switch is an insert and a delete, so the cell drops
  its outputs, history and marker.
- **Hints:** `--fg` at size 12 after the first top-level `=` binding the name, as `--fg-dim` is under 7:1 on `--bg-dim`.
- **Prose:** raw HTML shows as text and only web and mail links work, as a script in the app's page could run code. A
  click keeps its line: its row in any code or table, else its height below the last code or table above it in its
  block, or below the block's top. A gap goes to the nearer block. An image beside the notebook shows its alt text, as
  the server serves no project files. Web and `data:` images load, as in Jupyter, though a web one tells its site. A cell
  that `marked` throws any error on shows its source, as Firefox's stack overflow is an InternalError, not a RangeError.
- **Mode line:** `env` is read from `.venv/pyvenv.cfg`. Unlike v2Notebook, `idle` shows no time and `following editor` no
  program, as no message has them. `terms` counts clients with `&headless=1` and no `&readonly=1`, as the item names only
  `nb run` and `nb attach`, so `nb history` counts while it waits. It kept `PROTOCOL_VERSION`, as clients skip a message
  they don't know. A narrow window shows `⇄ 1`, as it shows only `⌁`.
- **Outputs:** a table is drawn from the CSV, as HTML runs only in the sandboxed iframe. Images are `data:` URLs, as an
  SVG's object URL in a tab of its own would run as the app. HTML may run scripts and load from the network, but not
  open tabs or download, as a tab out of the sandbox and a saved file both reach past it. Forms never send, without
  `allow-forms`. Only `#` links work. A page that loads another anyway, by a script, a closed shadow root or a frame
  without scripts, starts again from its HTML, as an opaque origin gets no `navigate` event. So does `location.href =
  "#x"`, as `#x` goes by the `nb.invalid` base. One that leaves by itself twice with no click or key between would loop,
  so an output shows advice instead, and a nested page stays where it went. A page that `document.open` rewrites loses
  these guards, as it drops their listeners. A nested page's own `<base>` loses to ours, as no library is known to set
  one. It follows the theme. Its frame ignores what its own resize makes the layout do, as a page that fits its frame has
  no height of its own. So `100vh` and a margin stop at the first fit. Of scripts, it ignores only a shrink after the
  frame shrank, made in a `resize` handler or a timer or frame one asks for, as a feed's row can come with a resize. So a
  row such a handler removes leaves a gap. A timer or frame that replaces one a change of width asked for is told, as a
  debounced redraw for the width can come after the frame shrank. So a debounced chart that fits its frame's height,
  below text that a wider frame shortens, keeps a gap of one step. Timers those ask for in turn aren't tracked, as a
  feed's loop can start there, and nor are promises. So a chart a margin taller than its frame grows to the max-height.
  A hidden frame tells nothing, as it measures 0, and tells what changed once shown. A frame's CSV has its first 1,000
  rows and 100 columns, as all of it took seconds to make (#55). Copy, save, `nb out --to` and a typst export get only
  those, and `nb out` and a caption in the export say so. Its shape and its columns' kinds are mimes of their own, as
  a field needs an output_data column. Only a .csv pin writes all of it, as only the kernel has the frame. Printed
  text keeps only SGR colours with a token: red, green, yellow, blue and magenta, bright ones as those. Bold,
  backgrounds and other colours show plain, as DESIGN.md has no token for them. Blank data is skipped, and an image
  that won't load shows the next type. A figure has none, so it stays with its tools. A figure or table narrower than
  the column is centered, unlike v2Notebook, as the owner asked. An HTML frame spans the column, as centering its page
  would center its text too.
- **Columns:** a column's menu inserts code below its cell and runs nothing. The code names the variable the cell ends
  in, so a cell that ends in another expression, as iris' `groupby`, gets none, as running it again could take hours.
  The kernel marks the index's columns and those of ints or floats, which alone get a histogram, so older outputs get no
  menus. Only they get a scatter plot too, as pandas' fails on bools and mixed objects. A float16 one is only its y, as
  pandas has no float16 index. The code casts nothing, the narrower of the item's two fixes, so an older output still
  offers it as x. Only numpy's float16 is marked, as pyarrow's was not tried. Strings get none, though pandas
  plots them, as the item names only numbers. `Sort · Filter…` is out, as no wireframe shows its input. A minibuffer
  command finds its column as it runs. One that finds none says so until the page sends an op, as a refusal does, and
  focuses the cell's editor.
- **Pins:** the kernel writes the file, as only it has the figure. Pinning runs nothing, as a run can take hours.
  Unchecking `Update on every run` unpins. A pin nb can't write, such as `a.txt`, is stale only once its cell is.
- **Scratch:** entries live in the session's memory, as their variables do. A promoted cell hasn't run. "One key" is
  Enter on `promote ↑`, and the minibuffer promotes only the latest entry.
- **Minibuffer:** it lists the ops a client sends, plus pin, promote, file history, sidebar and theme. Copy, save and
  install stay on their buttons. Restart asks nothing, as only a typed choice reaches it. Delete asks nothing, as file
  history keeps the notebook from the minute before. ⇧↵ runs a code cell from its editor or outputs and goes to the next
  cell, adding a code cell at the end. It outlines no cell and bolds no text: v2Minibuffer bolds `Plot` but not the
  matched `pet`.
- **History:** a run keeps its code for a restore, except runs from before migration 2. The right pane is always the
  last version, so the toolbar has `compare` and no `‹ v4/6 ›`. `Pin v3 to file…` is out, as a pin writes the next run.
- **File history:** a version is a minute of saves, and an outside edit ends one. A text nb didn't write is kept once a
  save or restore replaces it. A restore is a client's edit, so it runs nothing.
- **Theme:** a ⌘⇧T choice goes in `localStorage`, as it is per browser, and beats the system's. A held shortcut runs once.
  The 7:1 test checks the text pairs DESIGN.md lists, not all pairs, as Modus' own `--fg-dim` is under 7:1 on all but
  `--bg`. `--ok` and Operandi's `--warn` are Modus' faint ones, as no Modus background takes the plain ones to 7:1 on a
  chip. Only failing pairs changed, so Vivendi's chip backgrounds still aren't Modus'. Operandi strings keep `--accent`'s
  blue, as Modus' blue-warmer is 6.3:1 on `--bg-dim`. Both fonts take ⌘ ⇧ ↵ ⌫ from one DejaVu Sans subset, so a key
  looks the same in both. Not DejaVu Sans Mono's, as its ↵ is 0.42 em tall to a capital's 0.73. The code font's blocks
  are DejaVu Sans Mono's. ← and → stay the system's, as the item named only ⌘ ⇧ ↵ and ↑ ↓ are the fonts' own.
- **Sidebar:** Packages lists [project] dependencies, as a fresh clone installs those. Files is v2Files' tree of up to 1000
  paths, each folder closed on load. v2Pins' `data/iris.csv` row is a folder there, as its `tables/` is. A closed folder shows
  its pins' chip. Only a `.nb.py` opens, in this tab, as saving a module would add cell markers. ⌘B moves focus in and
  back. A file is stale if any pin of it is, and has no chip if no pin has a state. A pin's path shows as `pinKey`
  reads it in the URL's `project`, so `./a.svg` lists as `a.svg`. `nb` sends the real path, as the server keys by it.
- **Long-run notice:** a run this page asked for notifies if it ends after 30 s or more while the page lacks focus.
  Permission is asked with the first run, as browsers ask only after a key or click. The CLI bell isn't built.
- **Tests:** one that only Linux can fail says so. None sees `nb attach` keep every message, as only memory shows it.
- **Loop:** it runs on the owner's Mac and merges its own PRs, gated by fresh reviewers and CI. The script owns git
  and GitHub and agents only edit files, so nothing written on a public repo can steer or approve a change.

## Maintaining this file

Update this file **in the same change** when you add or remove a dependency, change a command, a package, the
protocol, the schema or a core rule, or make a decision worth logging. Keep it under ~170 lines: prune stale detail
instead of letting it grow. If this file and the code disagree, fix whichever is wrong before finishing the task.
