# Neovim plugin

## Goal

Neovim already edits `.nb.py` files, and the server merges each save live. A person working in Neovim still has to
switch to the browser or a shell to run a cell and read what it printed. A Lua plugin in `editors/nvim/` closes that
gap. `:NbRun` runs the cell under the cursor and shows its outputs in a float. Freshness shows in the sign column.
`:NbPlot` opens the cell's figure. The plugin talks to nb only through the `nb` CLI and its `--json` output.

To find the cell under the cursor, the plugin needs each code cell's lines. Core rule 1 says only `packages/format`
knows the marker syntax, so the plugin does not parse `# %%` itself. `nb status --json` reports each code cell's lines
in the file instead, and `parse` in `packages/format` provides them.

## Acceptance criteria

1. **Cell spans from `parse`.** `parse(text).spans` holds one `{ first, last }` per cell, in cell order. Lines are
   1-based and inclusive. A cell with a marker starts on its marker line. A leading cell without a marker starts on
   line 1. A cell ends on the line before the next marker line, or on the file's last line. `parse("")` gives
   `spans: []`. `parse("# %% [md]\n# a\n\n# %%\nx = 1\n").spans` is `[{ first: 1, last: 3 }, { first: 4, last: 5 }]`.
   The same text with CRLF endings, or with a leading BOM, gives the same spans. A malformed marker line starts a
   span like any other marker line.
2. **Lines in `nb status --json`.** Each object gains `startLine` and `endLine`, the span of that code cell in the
   notebook file on disk. Take the five-cell notebook from the first command test in `status.test.ts`: a markdown
   cell, then `name=load`, `# sums`, `1 / 0` and `z = 3`. Code cells 1 to 4 report 4–7, 8–13, 14–16 and 17–18. The
   markdown cell's lines 1–3 are in no object. The text form of `nb status` is unchanged, and nothing runs.
3. **Lines nb can't match are null.** The file's code cells may not match the session's code cells by source, in
   order. A client's edit that could not be saved causes this. Then every object reports `startLine: null` and
   `endLine: null`.
4. **Freshness signs.** After `require("nb").setup()`, opening a `*.nb.py` buffer runs `nb status <file> --json`. It
   places one sign on the `startLine` of each code cell that is not fresh. Stale is `◆` in highlight group `NbStale`.
   Order is `◇` in `NbOrder`. Fresh cells and cells that never ran get no sign. `NbStale` links to `DiagnosticWarn`
   by default, and `NbOrder` to `DiagnosticInfo`. Writing the buffer refreshes the signs.
5. **`:NbRun` runs the cell under the cursor.** The cell under the cursor is the code cell whose `startLine` to
   `endLine` holds the cursor's line. That includes its marker line and the blank line below it. `:NbRun` runs
   `nb run <file> --cell <number> --json` for that cell and shows its outputs in a float. In a copy of `examples/iris`
   where cell 1 already ran, `:NbRun` with the cursor on line 10 opens a float whose lines contain the
   `sepal_length  sepal_width  petal_length  petal_width` header and a line that starts with `setosa`.
6. **Float contents.** The float shows each output in order, with each output's trailing empty line dropped:
   - A stream shows its text. Stdout and stderr look the same.
   - A value shows its `text/plain`.
   - An error shows its traceback.
   - A value with no `text/plain` is a figure, and shows `[figure: :NbPlot opens it]`.
   - A run with no outputs shows the single line `(no output)`.
7. **`:NbRun` saves first.** If the buffer is modified, `:NbRun` writes it before it asks nb anything, so the run
   uses the code on screen. A cell changed to `print("changed")` and left unsaved shows `changed` in the float, and
   the file on disk then holds `print("changed")`.
8. **`:NbRun` refreshes the signs.** Take a stale cell 1 and a cell 2 that ran before it. After `:NbRun` on cell 1,
   cell 1 has no sign and cell 2 shows `◇`.
9. **Not in a code cell.** With the cursor in a markdown cell, `:NbRun` and `:NbPlot` run nothing. No float opens,
   and `vim.notify` shows `nb: The cursor is not in a code cell. Move it into one, then try again.` at level ERROR.
   A notebook with no code cells gets the same message.
10. **Unmatched lines.** When `nb status --json` reports `startLine: null`, the plugin places no signs. `:NbRun` and
    `:NbPlot` run nothing and notify `nb: nb's copy of this notebook differs from the file, so the cell under the
    cursor is unknown. Run :write, then try again.` at level ERROR.
11. **nb's errors and notices.** An `nb` command that exits non-zero without printing a run's JSON line opens no
    float and no file. Its stderr shows through `vim.notify` at level ERROR. `nb run` can print its JSON line and
    also write to stderr. A failing cell's `Cell N failed` line and a pin notice are examples. Then the float opens
    and the stderr shows at level WARN.
12. **`:NbPlot`.** For the cell under the cursor, `:NbPlot` runs `nb out <file> <number> --to <path>.png`. The path
    comes from `vim.fn.tempname()`. Then it opens the file with `vim.ui.open`. On iris, after cell 3 ran, the opened
    file starts with the PNG signature and equals the stored blob. On a cell that never ran, nb's `has never run`
    message shows at level ERROR and `vim.ui.open` is not called.
13. **nb missing.** If `cmd` can't be started, the plugin raises no Lua error. It notifies `nb: nb was not found. Put
    it on your PATH, or pass its path as cmd to require("nb").setup().` at level ERROR. `cmd` is a list and defaults
    to `{ "nb" }`.

## Files to touch

- `packages/format/src/parse.ts`: add `LineSpan { readonly first: number; readonly last: number }` and
  `ParsedNotebook.spans`. `flush` records each cell's first line, and the last line is the one before the next
  marker or the file's line count. Extend the header's layout rules by one line. No caller of `parse` reads the
  whole result, so adding a field breaks none.
- `packages/format/src/index.ts`: export the `LineSpan` type.
- `packages/format/test/parse.test.ts`: add the span tests.
- `packages/cli/src/status.ts`: read the notebook file and `parse` it, as `export.ts` already does for `--to py`.
  Add an exported pure helper `codeLines(text, cells: readonly CodeCell[]): readonly LineSpan[] | null`. It returns
  the spans of the file's code cells when their sources equal `cells`' sources in order, and null otherwise. Add
  `startLine` and `endLine` to `CellStatus`. Update the file comment. The text table is unchanged.
- `packages/cli/test/status.test.ts`: add `startLine` and `endLine` to the existing `--json` expectations in "each
  code cell shows its number…", "a cell that still runs…" and the iris test. Add the `codeLines` unit tests.
- `editors/nvim/lua/nb/init.lua`: the plugin, one module. Its file comment says how to install it: add `editors/nvim`
  to `runtimepath`, call `require("nb").setup()`, and use Neovim 0.10 or newer. It exports `setup(opts)`, `run()`
  and `plot()`. `setup` defines `:NbRun` and `:NbPlot`, the `NbStale` and `NbOrder` default links, and an `nb`
  augroup. The augroup refreshes signs on `BufReadPost` and `BufWritePost` for `*.nb.py`. Notes for the sde:
  - Every nb call is one async `vim.system` on `cmd` plus arguments, with the buffer's absolute path as `<file>`.
  - Signs are extmarks in namespace `nb` with `sign_text` and `sign_hl_group`. Clear the namespace before placing.
  - Decode JSON with `luanil = { object = true }`, so `null` is `nil`.
  - The float is `vim.lsp.util.open_floating_preview`, Neovim's hover float, so it closes when the cursor moves.
    Pass no `focus_id`, so a second `:NbRun` replaces the float instead of entering the old one.
  - Call `vim.ui.open` at the moment of opening, so a test can stub it.
- `editors/nvim/test/harness.lua`: the Lua side of the tests. See the test plan.
- `editors/nvim/test/nvim.test.ts`: the plugin's tests, run by `bun test`.
- `tsconfig.json`: add `"editors/*/test"` to `include`, so `bun run typecheck` covers the new test file.
- `CLAUDE.md`:
  - Layout: add `editors/nvim`, the Neovim plugin, which uses only the CLI.
  - Commands: the Neovim tests skip unless `nvim` 0.10+ is on PATH.
  - Decisions log: extend the CLI entry. `nb status --json` gives each code cell's `startLine` and `endLine`, null
    when the file's code cells differ from the session's, so an editor finds the cell under its cursor without
    reading markers.
  - Decisions log: add a **Neovim** entry. The plugin runs only `nb` commands. It saves the buffer before a run, as
    nb runs the file. Signs refresh on read, write and run, as it holds no connection. `:NbPlot` writes a PNG, as
    figures are stored as PNG.

## Test plan

**Harness.** `editors/nvim/test/nvim.test.ts` follows the CLI tests:
- One temp root, one server per file. `XDG_STATE_HOME` is under the root and `NB_PORT=0`. `afterAll` runs
  `nb server stop`.
- Each test has its own project with `useTestPython`.
- Each test spawns `nvim --headless --clean -n --cmd "set rtp^=<repo>/editors/nvim" -l editors/nvim/test/harness.lua`
  with the test's Lua chunk as its argument and the same env.

`harness.lua` does this, in order:
1. Stubs `vim.notify` and `vim.ui.open` to record their calls.
2. Calls `require("nb").setup({ cmd = ... })`. `cmd` comes from the test: `{ <bun>, <repo>/packages/cli/src/main.ts }`
   for the real CLI, else a stub.
3. Runs the chunk. The chunk can use `wait(cond)`, a `vim.wait` with a timeout that fails loudly, and helpers that
   read the open floats' lines and the `nb` namespace's signs as `{ line, text, hl }`.
4. Prints one JSON object on stdout: the chunk's result plus the floats, signs, notifications and opened paths.

Neovim deletes its `tempname()` folder on exit, so the `vim.ui.open` stub copies the file to the project before
recording it.

**Skips.** Every nvim test uses `test.skipIf` unless `nvim` 0.10+ is on PATH. The two iris tests also skip unless the
test Python has pandas and matplotlib, as in `out.test.ts`. CI has neither nvim nor pandas, so these tests run only
where both exist. The loop's Python has both. If nvim is missing where the sde or the reviewer runs `bun test`, they
must say so, and must not report the plugin as verified.

| # | File | Test | Asserts |
|---|---|---|---|
| 1 | `packages/format/test/parse.test.ts` | `describe("spans")`: "an empty file has none", "a leading cell starts on line 1", "markdown and code cells end before the next marker", "the last cell ends on the last line, with or without a final newline", "CRLF and a BOM give the same spans", "a malformed marker starts a span" | `parse(text).spans` equals the listed `{ first, last }` values. These include the AC 1 example, `"\n# %%\nx = 1\n"` giving `[{1,1},{2,3}]`, and `"# %%\na\n\n# %%"` giving `[{1,3},{4,4}]`. |
| 2 | `packages/cli/test/status.test.ts` | "each code cell shows its number, name, first line, freshness, status and first output line, and nothing runs" (updated) | The `--json` objects add `startLine`/`endLine` 4/7, 8/13, 14/16, 17/18. The text output and the file are unchanged, and no run was recorded. "a cell that still runs…" adds 1/5. The iris test adds 5/8, 9/11, 12/13. |
| 2 | `packages/cli/test/status.test.ts` | "codeLines: a code cell's lines come from the file, and markdown cells are skipped" | `codeLines` on a file with a leading cell, a markdown cell and two code cells returns the code cells' spans only. |
| 3 | `packages/cli/test/status.test.ts` | "codeLines: lines are null when the file's code cells differ from the session's" | Null for one extra code cell in `cells`, and null for one edited source. |
| 4 | `editors/nvim/test/nvim.test.ts` | "opening a notebook shows stale and order signs on marker lines, and writing it refreshes them" | Cells `x = 1`, `y = x + 1`, a markdown cell, then `z = 3`. `nb run --cell 1` and `--cell 2`, then cell 1 becomes `x = 2` on disk. On open: `◆ NbStale` on line 1, `◇ NbOrder` on line 4, no sign on cell 3's marker. After the chunk edits cell 2 and runs `:write`, line 4 shows `◆ NbStale`. |
| 5 | `editors/nvim/test/nvim.test.ts` | "iris: :NbRun runs the cell under the cursor and its output shows in a float" | Copy of iris, `nb run iris.nb.py --cell 1`. Cursor on line 10, `:NbRun`. The float's lines contain the four-column header and a line starting with `setosa`. This is the backlog item's acceptance test. |
| 5 | `editors/nvim/test/nvim.test.ts` | "the cell under the cursor is the one whose lines hold it: marker, code or the blank line below" | Cells `print("one")` and `print("two")`. The cursor on line 1, line 2 and line 3 each gives the float `["one"]`. Line 4 gives `["two"]`. |
| 6 | `editors/nvim/test/nvim.test.ts` | "the float shows printed text, values, a traceback, and (no output)" | Cells `print("a")\n"b"`, `1 / 0` and `x = 1`. The floats are `["a", "'b'"]`, lines that contain `ZeroDivisionError: division by zero`, and `["(no output)"]`. |
| 6, 12 | `editors/nvim/test/nvim.test.ts` | "iris: a figure shows as a line in the float, and :NbPlot opens its PNG" | Iris, cells 1 and 2 run by the CLI. `:NbRun` on line 13 gives a float that contains `[figure: :NbPlot opens it]`. `:NbPlot` on line 13 records one opened path ending `.png`. Its copy starts with the 8-byte PNG signature and equals `.nb/blobs/<sha256>` of its bytes. |
| 7 | `editors/nvim/test/nvim.test.ts` | ":NbRun saves a modified buffer first" | The chunk changes cell 2's line to `print("changed")` without writing, then runs `:NbRun` there. The float is `["changed"]`, and the file on disk contains `print("changed")`. |
| 8 | `editors/nvim/test/nvim.test.ts` | ":NbRun refreshes the signs" | Same setup as row 4. After `:NbRun` with the cursor on line 2, the chunk waits until line 1 has no sign. Line 4 shows `◇ NbOrder`. |
| 9 | `editors/nvim/test/nvim.test.ts` | "the cursor in a markdown cell runs nothing and says to move it" | Cursor in the markdown cell, `:NbRun`, then `:NbPlot`. No float, two ERROR notifications with the AC 9 text, no opened path. `nb status --json` afterwards shows every cell never run. |
| 10 | `editors/nvim/test/nvim.test.ts` | "lines nb can't match place no signs, run nothing and say to write" | `cmd` is a stub shell script written by the test. For `status`, it prints two code cells with `startLine: null`. It also logs its argv. No signs, an ERROR notification with the AC 10 text, and the argv log holds only `status` calls. |
| 11 | `editors/nvim/test/nvim.test.ts` | "nb's errors show as errors, and a run's notices as warnings" | `:NbPlot` on a cell that never ran: ERROR containing `has never run`, no float, no opened path. `:NbRun` on `1 / 0`: a traceback float and WARN containing `failed`. `:NbRun` on `# %% pin="b.svg"` with `x = 1`: float `["(no output)"]` and WARN containing `b.svg was not written`. |
| 13 | `editors/nvim/test/nvim.test.ts` | "a missing nb says how to point the plugin at it" | `cmd = { "<root>/no-such-nb" }`, then open a notebook. The chunk ends without a Lua error, nvim exits 0, and one ERROR notification has the AC 13 text. |

## Out of scope

- **Lua marker parsing.** Rejected by core rule 1. The cell lines come from `nb status --json`.
- **Narrower readings of the item.** "Running the cell under the cursor" runs that one cell. It does not advance,
  run all, or run a selection. "Outputs in a float" means after the cell ends. There is no live stream and no progress
  indicator while it runs. "Opening a plot" means the latest PNG through `vim.ui.open`. SVG, CSV and HTML outputs
  are not opened, as the kernel stores figures as PNG.
- **Live sign updates.** Signs refresh on read, write and `:NbRun`. A run made in the browser shows after the next
  write or `:edit`. No polling, no `FocusGained` hook, no WebSocket client.
- **More commands.** No `:NbInterrupt`, `:NbRestart` or `:NbVars`, no `nb attach` terminal, no completion, and no
  default keymaps.
- **Float extras.** No `\r` or ANSI handling of stream text, which shows raw. No install offers or hints under an
  error. No inline images.
- **Never-run cells.** They get no sign.
- **Files nb rewrites.** After a merge conflict, Neovim's own file-changed handling applies.
- **Other file types.** The autocmds cover `*.nb.py` only. `:NbRun` works wherever nb opens the file.
- **Other changes to the CLI.** The text form of `nb status` gains no line column. `nb run --json` gains no lines.
- **Neovim versions.** 0.9 and older are unsupported, as the plugin uses `vim.system` and `vim.ui.open`.
- **Packaging.** No help file, no plugin-manager spec and no README. Install steps live in the plugin's file comment.
- **CI.** It stays as is, so the nvim tests skip there. Running them in CI needs a Neovim 0.10 setup step, which is
  the owner's call. `.github` is protected anyway.
- **Look.** DESIGN.md and the wireframes govern the web app, not Neovim. No web change, so no scenes.
- **BACKLOG.md.** The loop ticks the item. No Inbox notes are tagged `[nvim-plugin]`.

## Dependencies

None. Neovim 0.10+ is an optional tool for the plugin and its tests, like uv or typst. It is not a package.
