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
docs/brief.md       the full product spec that backlog items refer to
docs/wireframes/    approved v2 wireframes (reference for UI work)
examples/iris/      sample project and notebook
BACKLOG.md          the task list; implementation loops work from it
DESIGN.md           design system: Modus tokens, primitives, layout rules
```

## Commands

- Install: `bun install`
- Dev (server + web): `bun run dev` (server 127.0.0.1:7878, web :5173)
- Tests: `bun test` and `python -m unittest discover kernel`
- Typecheck: `bun run typecheck`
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
   request, check Origin on WebSocket upgrades, and render HTML outputs in a
   sandboxed iframe with no access to the app's page.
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
  freshness rules, migrations, pins. UI tests are optional.
- One logical change per commit, with a message that explains why.

## Working from the backlog

- Pick the first unchecked item in `BACKLOG.md` whose dependencies are done.
  Before starting, read the open GitHub issues labeled `loop:follow-up` whose
  target is that item: they are review notes it must handle. Implement it,
  make the tests and typecheck pass, and tick it off in the same change.
- An item already done by another change (or duplicated, e.g. under "Review
  follow-ups")? Tick it with a short note naming the change; don't redo it.
- Found a bug or follow-up outside the current task? Add it to `BACKLOG.md`;
  don't widen the current change.
- A task is done only when its acceptance criterion is met and verified.

## Decisions log

Append one line per significant decision: date, decision, why.

- 2026-12-06: Bun + TS server and CLI, Preact web, stdlib Python kernel. Small,
  one language for app code, minimal deps.
- 2026-12-06: Notebook format is `.nb.py` (valid Python, `# %%` markers, metadata
  only on the marker line). Readable, diffable, works in any editor. Export to a
  plain `.py` file is one command.
- 2026-12-06: SQLite (`.nb/nb.db`) for runs, outputs, lineage, file history and
  pins. Blobs are files named by content hash. Zero deps, and it enables
  history, search and the run log.
- 2026-12-06: Freshness markers (fresh/stale/order) replace execution counts.
- 2026-12-06: External save re-runs only changed cells. Input-file changes mark
  cells stale only.
- 2026-12-06: Modus Operandi (light) and Modus Vivendi (dark), following the
  system setting.
- 2026-12-06: uv for environments, with a venv + pip fallback.
- 2026-12-06: One root `tsconfig.json` for every package. One typecheck, no
  per-package config to keep in sync.
- 2026-12-06: Review findings are BLOCKING, SHOULD-FIX (both fixed before merge)
  or FOLLOW-UP (filed as `loop:follow-up` issues targeting a backlog item), so
  no review note is lost when a PR merges.
- 2026-12-06: `# %% [markdown]` is an alias for `[md]`, and each cell keeps the
  spelling it was read with (`Cell.mdTag`). Jupytext files round-trip unchanged.
  Jupytext titles and `tags=[...]` aren't parsed: plain-word titles read as
  flags, others make an invalid marker kept verbatim (#10, #19).
- 2026-12-06: The loop runs continuously and merges its own PRs, but only when a
  fresh reviewer subagent approved the current head commit and CI passed.
  Throughput over a human merge gate; the owner audits merged work afterwards.
- 2026-12-06: Protocol messages are tagged unions on `type`. Kernel messages use
  snake_case fields (the other end is Python); client/server messages use
  camelCase. Clients anchor positions to cell ids, not indexes, so concurrent
  edits don't shift them. `complete`/`inspect` get `*_reply` messages.
- 2026-12-06: Review rounds after the first are delta reviews (fixes plus changed
  lines only), with at most 3 SHOULD-FIX items, so reviews converge (#20, #27).
- 2026-12-06: Vite 8 compiles Preact JSX through its built-in oxc options, so
  no `@preact/preset-vite` dependency.
- 2026-12-06: A marker is `# %%` at column 0 followed by whitespace or end of line
  (`#%%`, `# %%%` are comments). `pin`/`name` need a value, `hide`/`skip` take
  none; a bad marker tail is reported as an error with a column, not dropped.
- 2026-12-06: The schema version is SQLite's `user_version`; each migration runs
  in one transaction with its bump. Migrations are TS modules listed in
  `db/migrations/index.ts`, so they bundle into the compiled CLI.
- 2026-12-06: Every kernel request gets an answer: `execute` always ends with
  `done`, a failed `complete`/`inspect` sends an empty reply with its `req_id`,
  and an unreadable line gets a `ProtocolError` with `exec_id: null` (#15).
- 2026-12-06: A cell's source keeps each line's newline; the one blank line nb
  writes between cells is dropped on parse. An all-CRLF file becomes LF in
  sources and keeps its line ending; a mixed file is LF and only its body lines
  keep their CRs. A malformed marker still opens a cell and keeps its line in
  `invalidMarker`; parse reports it and never rejects the file.
- 2026-12-06: Serialize keeps an attr's `raw` only if it reads back as its value;
  marker whitespace isn't kept; a body line that reads as a marker throws (#21).
- 2026-12-06: `matchCells` takes hashes from the caller (format stays crypto-free):
  exact hash, then bigram similarity >= 0.5, then same gap by position.
- 2026-12-06: The kernel writes blobs to `$NB_BLOB_DIR` (default `.nb/blobs` in its
  start dir) and forces Agg. Text over 256 KiB also goes to a blob.
- 2026-12-06: `done.reads` skips reads made during imports and under sys.prefix,
  /proc, /sys, /dev: config and fonts aren't data and must not mark cells stale.
- 2026-12-06: SIGINT interrupts only user code (held while a line is written);
  `KernelProcess` uses node:child_process, whose extra stdio pipe is duplex.
- 2026-12-06: Schema v1 tables are STRICT; display/result data is relational
  (`output_data`, text or blob hash), never JSON; `runs.seq` is AUTOINCREMENT.
  Migrations run with foreign keys off and end with `foreign_key_check` (#37).
- 2026-12-06: A joining client gets snapshot, kernel state, then each cell's last
  run replayed (#12). A cell's hash covers kind, source and `pin` (#50).
- 2026-12-06: Freshness measures time in run seqs: edits/inserts stamp a cell and
  deleting a code cell stamps those below; cells as loaded carry no stamp.
- 2026-12-06: `?token=` works only on a page load: it becomes an HttpOnly SameSite
  cookie and is redirected away. `/ws` refuses foreign Origins. server.json (0600)
  is a process handoff, so JSON is allowed there (core rule 4).

## Open questions

- Final product name.

## Maintaining this file

Any agent working here must update this file **in the same change** when it:
adds or removes a dependency, changes a command, moves or adds a package,
changes the protocol, schema or a core rule, or makes a decision worth
remembering (log it). Resolve or remove open questions when they are settled.
Keep it under ~170 lines: prune stale detail instead of letting it grow. If this
file and the code disagree, fix whichever is wrong before finishing the task.
