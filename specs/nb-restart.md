# `nb restart <file>` and `nb interrupt <file>`

## Goal

Today an edited project module goes unnoticed. The live kernel keeps the module it imported, `nb run` prints the old value and exits 0, and nothing marks the cell stale. The only way to reload the module is `nb server stop`, which kills every kernel. Today a cell left running by a killed `nb run` blocks every later run, and the CLI has no way to stop it. This change adds `nb restart <file>`, which replaces the notebook's kernel, and `nb interrupt <file>`, which stops the running cell whoever started it. The kernel now reports the project modules that a cell's `import` statements name. The server watches those files like a cell's data inputs, so an edit marks the importing cell and the cells below it stale. A run whose import finds the module changed since this kernel imported it stays stale. Its `runFinished` then carries a note telling the user to restart. `nb run` prints that note and the web echo area shows it. `nb run` also says which cell its own cell is waiting for.

## Acceptance criteria

The CLI criteria use a project that has `helper.py` with `answer = 1` and a notebook `demo.nb.py`. Its cell 1 is `import helper\nprint(helper.answer)` and its cell 2 is `x = 1`. Edits to `helper.py` change its size, for example to `answer = 22`. Python trusts a `.pyc` whose source has the same size and the same whole-second mtime, so a same-size edit can be missed by the reload.

1. **A changed module marks its importer stale.** After `nb run demo.nb.py` prints `1`, writing `answer = 22` to `helper.py` makes `nb status demo.nb.py --json` report cells 1 and 2 as `"freshness":"stale"`. No cell runs: the latest status and output line of each cell are unchanged.
2. **A run before a restart says to restart.** Continuing from 1, `nb run demo.nb.py` prints `1` on stdout and exits 0. Its stderr is exactly `nb: Cell 1: helper.py changed after the kernel imported it, so this run used the old code. Restart the kernel, then run the cell again.\n`. `nb status` still reports cell 1 `stale`.
3. **A restart reads the module again.** Continuing from 2, `nb restart demo.nb.py` exits 0 and prints `The kernel was restarted, so variables and imports from earlier runs are gone.\n` on stdout with empty stderr. Then `nb run demo.nb.py` prints `22` with empty stderr, and `nb status` reports cells 1 and 2 `fresh`.
4. **The session does the same with a real kernel.** In a session of `x = 0`, `import helper`, `y = helper.answer`, run all three cells. Then edit `helper.py`. A `freshness` broadcast marks c2 and c3 `stale`, and no run starts. A run of c2 then ends with a `runFinished` whose `oldImports` is the text from criterion 2 after `Cell 1: `, and c2 is still `stale`. After a `restart` op, a run of c2 ends with a `runFinished` that has no `oldImports`, and c2 is `fresh`.
5. **The kernel lists a cell's project imports.** In a kernel started in a folder that holds `helper.py`, run `import json, helper\nfrom helper import answer`. Its `done` has `imports` equal to `[<folder>/helper.py]` as an absolute path, `reads` equal to `[]`, and no `old_imports`. A second run of `import helper` lists the same `imports`, though the module is already loaded. A run of `import os` has no `imports` key.
6. **The kernel lists a module that changed since it was imported.** After a run of `import helper`, rewrite `helper.py` with `answer = 4242`. A run of `import helper\nhelper.answer` returns `42`, and its `done` has `old_imports` equal to `[<folder>/helper.py]`. A run of `x = 1` has no `old_imports`.
7. **A reload counts as importing again.** Continuing from 6, a run of `import importlib, helper\nimportlib.reload(helper)` has no `old_imports`. A following run of `import helper\nhelper.answer` returns `4242` and has no `old_imports`.
8. **The web shows the note.** In the `changed-module` scene, after the edit and a re-run of c1, the echo area's toast reads `cell 1 · helper.py changed after the kernel imported it, so this run used the old code. Restart the kernel, then run the cell again.` c1 keeps its `◆ stale` chip. This holds in both themes.
9. **Restart without a kernel starts none.** For a notebook that no session has open, `nb restart a.nb.py` exits 0 and prints `No kernel runs for a.nb.py. Its next run starts a fresh one.\n` on stdout. Afterwards the project has no `.nb` folder.
10. **A failed restart exits 1 with the reason.** After `nb run` opens the notebook, make `.venv/bin/python` not executable. `nb restart demo.nb.py` then exits 1, and its stderr starts with `nb: ` and contains `Check the project's Python`.
11. **Interrupt stops a cell left by a killed `nb run`.** Cell 1 is `<STARTED>\nwhile True: pass` and cell 2 is `print('next')`. `nb run demo.nb.py` is SIGKILLed once cell 1 has started. `nb interrupt demo.nb.py` then exits 0 with empty stdout and stderr. `nb status demo.nb.py --json` reports cell 1 `"status":"interrupted"`. `nb run demo.nb.py --cell 2` prints `next` and exits 0.
12. **Interrupt with nothing running does nothing.** For a notebook that no session has open, `nb interrupt a.nb.py` exits 0 and prints `Nothing is running in a.nb.py.\n` on stdout, and no `.nb` folder is made. For an open notebook with an idle kernel, it prints the same line and exits 0.
13. **Interrupt names restart when a cell catches the interrupt.** A cell catches `KeyboardInterrupt` inside an endless loop, and a killed `nb run` left it running. `nb interrupt demo.nb.py` exits 1 between 5 and 10 s later. Its stderr is exactly `nb: The running cell did not stop within 5 s, so it may catch KeyboardInterrupt. Run "nb restart demo.nb.py" to stop it. This loses the kernel's variables.\n`. `nb restart demo.nb.py` then exits 0, and `nb status --json` reports that cell `"status":"interrupted"`.
14. **`nb run` says what it waits for.** A killed `nb run` left cell 1 looping. `nb run <path> --cell 2` prints `nb: Cell 2 waits for cell 1 to finish. Run "nb interrupt <path>" to stop it.\n` on stderr about 1 s after it starts. The path in the notice is the one given on the command line. `nb interrupt <path>` then makes that `nb run` exit 1, with `The code was not run, because the notebook was interrupted first.` on its stderr.
15. **Usage.** `nb --help` lists `nb restart <file>` and `nb interrupt <file>`. `nb restart` with no notebook or with two exits 1 with stderr `nb: "nb restart" takes one notebook. Run nb restart <file>.\n`. `nb interrupt` does the same with `nb: "nb interrupt" takes one notebook. Run nb interrupt <file>.\n`.

## Files to touch

- `packages/protocol/src/kernel.ts`: `DoneMessage` gains `imports?: readonly string[]`. It lists the files of the project modules that the cell's own `import` statements named, whether loaded by this run or before, as `reads` lists paths. It also gains `old_imports?: readonly string[]`, which lists those of `imports` whose file changed or went since this kernel first imported it. Each field is sent only when it has entries. Update the `reads` doc to say module files go in `imports`.
- `packages/protocol/src/client.ts`: `RunFinishedBroadcast` gains `oldImports?: string`. It says which modules changed after the kernel imported them, so the run used their old code, and what to do. `PROTOCOL_VERSION` stays 4.
- `packages/protocol/test/messages.test.ts`: a `done` sample with `imports` and `old_imports`, and a `runFinished` sample with `oldImports`.
- `kernel/kernel.py`:
  - `ReadTracker.install`'s `tracked_import` acts on a statement at depth 0 with `level == 0`, after it succeeds. It records the file of `sys.modules[name]` and of each `fromlist` entry that is a module, through `record` into a per-run `imports` set. `record`'s filters apply, so stdlib and venv modules are left out.
  - The tracker keeps a kernel-lifetime map from each such file to its `(st_ino, st_size, st_mtime_ns)`, taken the first time a run's import names it.
  - Wrap `importlib.reload` so that the reloaded module's file gets its look taken again.
  - `take()` also returns the run's imports and, computed at the run's end, those whose look now differs or that no longer exist.
  - `execute` adds `imports` and `old_imports` to `done` when they are non-empty.
  - Update the module docstring's "File reads" paragraph.
- `kernel/test_kernel.py`: tests in `ProjectImports`, listed below.
- `packages/server/src/session/session.ts`:
  - `end` and `finish` take the done message's `imports` and `old_imports`. The two paths that pass `[]`, restart and kernel death, pass none.
  - `readsOf` holds `reads` plus `imports`, so the existing watch marks importers stale. The `writtenSince` loop covers both.
  - For each path in `old_imports`, call `inputChanged(path)` after `readsOf` is set. That marks every cell that imported the module stale, and the cells below them too.
  - Put the notice in the run's `runFinished` as `oldImports`. Name each path relative to the project folder. For one file the text is the one in criterion 2. Several files are joined with `, ` in import order, with `them` in place of `it`.
  - Extend the "Input files" paragraph of the header comment.
- `packages/server/test/inputs.test.ts`: tests listed below.
- `packages/cli/src/restart.ts` (new): `restartCommand(file)`.
  - Join with `openNotebook(file, "readonly")`. If the kernel is `stopped`, print the criterion 9 line and send nothing.
  - Otherwise read up to `joined`, then send `{ type: "restart" }`. If the join already reported `starting`, send nothing and wait for that restart instead.
  - Wait for a `kernel` broadcast of `starting`, then for the next `kernel` broadcast whose state is not `starting`.
  - On `dead`, throw its message, which exits 1. Otherwise print its message on stdout.
- `packages/cli/src/interrupt.ts` (new): `interruptCommand(file)`.
  - Join with `openNotebook(file, "readonly")` and read up to `joined`. If the joined kernel state isn't `busy`, print the criterion 12 line.
  - Otherwise send `{ type: "interrupt" }` and wait for the next `runFinished`. Exit 0 silently when it comes.
  - If 5 s pass first, throw the criterion 13 message with the file as typed.
- `packages/cli/src/main.ts`: usage lines `nb restart <file>          a fresh kernel: edited modules load again, variables are lost` and `nb interrupt <file>        stop the running cell, whoever started it`, plus the two `case`s with the argument checks from criterion 15.
- `packages/cli/src/run.ts`:
  - `runCode` prints `runFinished.oldImports` with the other notices, labelled `Cell N: `. The exit code doesn't change.
  - `runCommand` tracks the run that is going, from the replay and later `runStarted` and `runFinished` messages. If its own cell's `runStarted` with `yours` hasn't come 1 s after the request, it prints the criterion 14 notice once for that cell. The notice names the running cell by its code-cell number. If the running code is no cell of the snapshot, it says `waits for another run to finish`. If no run is known to be going, it prints nothing.
  - `nb attach` doesn't change.
  - Update the file header.
- `packages/cli/test/restart.test.ts` (new) and `packages/cli/test/interrupt.test.ts` (new): CLI tests in the style of `vars.test.ts`, listed below.
- `packages/cli/test/run.test.ts`: the waiting-notice test.
- `packages/web/src/status.tsx`: `notices` adds `run?.finished?.oldImports` to the per-cell texts, next to `pinError`.
- `packages/web/test/scenes.ts`: the `changed-module` scene, listed below.
- `CLAUDE.md`, Decisions log:
  - **Freshness:** a project module that a cell's `import` names counts as an input. A run whose import finds it changed since this kernel imported it stays stale and says to restart, because the kernel keeps the old code. Only a cell's own imports count.
  - **CLI:** `nb interrupt` sends the web's `interrupt`, so it also drops queued runs. It waits 5 s, then points to `nb restart`. `nb restart` starts no kernel for a notebook that has none.

## Test plan

1. `packages/cli/test/restart.test.ts`, "an edited module marks the cell that imports it and the cells below stale, and runs nothing": runs the notebook, edits `helper.py` with a size change, then polls `nb status --json` until cell 1 is stale. It asserts cells 1 and 2 are `stale` and their `status` and `outputLine` are unchanged.
2. Same file, "a run before a restart prints the old value and says to restart": continues the flow. It asserts `{ code: 0, out: "1\n", err: "nb: Cell 1: helper.py changed after the kernel imported it, so this run used the old code. Restart the kernel, then run the cell again.\n" }` and that cell 1 is still `stale`.
3. Same file, "nb restart reads an edited module again": continues the flow. It asserts that `nb restart` gives `{ code: 0, out: "The kernel was restarted, so variables and imports from earlier runs are gone.\n", err: "" }`, that `nb run` gives `{ code: 0, out: "22\n", err: "" }`, and that both cells are `fresh`. Tests 1 to 3 may be one test.
4. `packages/server/test/inputs.test.ts`, inside "input-file staleness":
   - "an edited module that a cell imported marks it and the cells below stale, and runs nothing": `setup` with `helper.py` written in `dir`. It asserts the `freshness` broadcast lists c2 and c3 `stale`, and that `client.types()` is only `freshness` after 200 ms.
   - "a run that imports a changed module stays stale and says to restart, until a restart": asserts c2's `runFinished.oldImports` text, that c2 is `stale` after that run, and, after a `restart` op and a run of c2, no `oldImports` and c2 `fresh`.
5. `kernel/test_kernel.py`, `ProjectImports.test_a_cells_project_imports_are_listed_in_done`: asserts `imports == [str(self.cwd / "helper.py")]`, `reads == []` and no `old_imports` for `import json, helper\nfrom helper import answer`. It asserts the same `imports` for a second `import helper`, and no `imports` key for `import os`. The existing `FileReads.test_reads_during_an_import_and_inside_python_are_left_out` must still pass unchanged.
6. `kernel/test_kernel.py`, `ProjectImports.test_a_module_changed_since_its_import_is_listed_as_old`: rewrites `helper.py` with a different size. It asserts the value `42` and `old_imports == [str(self.cwd / "helper.py")]`, then no `old_imports` for `x = 1`.
7. `kernel/test_kernel.py`, `ProjectImports.test_a_reloaded_module_is_not_old`: asserts no `old_imports` for the reload run, and value `4242` with no `old_imports` for the next import.
8. `packages/web/test/scenes.ts`, scene `changed-module`, run by `bun run shots` in both themes. It writes `helper.py` with `answer = 1` into the project and opens `mod.nb.py` with `# %%\nimport helper\nprint(helper.answer)\n`. It runs c1 with `sendOps` and expects `OUTPUT_TEXTS` `["1"]`, then writes `answer = 22`. It expects `CHIPS` `[["c1", "◆ stale"]]`, runs c1 again, and expects the `.toast` text from criterion 8. It expects `CHIPS` still `[["c1", "◆ stale"]]` and `OUTPUT_TEXTS` `["1"]`.
9. `packages/cli/test/restart.test.ts`, "a notebook without a kernel gets none": asserts `{ code: 0, out: "No kernel runs for a.nb.py. Its next run starts a fresh one.\n", err: "" }` and `existsSync(join(project, ".nb")) === false`.
10. Same file, "a restart that can't start Python exits 1 with the reason": runs once, makes the python file mode 0o644, then asserts `code: 1` and that `err` starts with `nb: ` and contains `Check the project's Python`. It sets the mode back afterwards.
11. `packages/cli/test/interrupt.test.ts`, "it stops a while True cell left by a killed nb run": starts `nb run`, waits for the `started` file, and sends SIGKILL to the child. It asserts that `nb interrupt` gives `{ code: 0, out: "", err: "" }`, that `nb status --json` shows cell 1 `"status":"interrupted"`, and that `nb run --cell 2` gives `{ code: 0, out: "next\n", err: "" }`.
12. Same file, "with nothing running it says so and opens nothing": asserts the criterion 12 output and no `.nb` for an unopened notebook. After an `nb run` that finished, it asserts the same output again.
13. Same file, "a cell that catches the interrupt gets the advice to restart, and a restart stops it": the cell is `while True:\n    try:\n        <STARTED>\n        while True: pass\n    except KeyboardInterrupt: pass`, left by a SIGKILLed `nb run`. It measures how long `nb interrupt` takes and asserts 5 to 10 s, code 1 and the exact stderr. It then asserts `nb restart` exits 0 and `nb status --json` shows `"status":"interrupted"`. Timeout 20 s.
14. `packages/cli/test/run.test.ts`, "a run that waits for another client's cell says which, and nb interrupt ends the wait": cell 1 loops, left by a SIGKILLed `nb run`. It starts `nb run <path> --cell 2`, sleeps 2 s, then runs `nb interrupt <path>`. It asserts the waiting run's result has `code: 1` and that its `err` contains `nb: Cell 2 waits for cell 1 to finish. Run "nb interrupt <path>" to stop it.` and `The code was not run, because the notebook was interrupted first.`
15. `packages/cli/test/restart.test.ts`, "usage": asserts `(await nb("--help")).out` contains `nb restart <file>` and `nb interrupt <file>`. It asserts the two usage errors for zero and for two arguments of each command.

## Out of scope

- The note arrives with the end of a run, not at the moment the module changes. The `◆ stale` chip and `nb status` show the change at once. No kernel message is added.
- Only modules that a cell's own `import` statements name count. Modules imported by those modules, `importlib.import_module`, and imports run inside library code are not tracked.
- Python's bytecode cache can load an old `.pyc` after an edit in the same second that keeps the file's size. nb doesn't work around it.
- `nb run`'s exit code doesn't change when a run used old module code. The note is a notice, like `pinError`.
- `nb interrupt` sends the existing `interrupt` op, so it also drops every client's queued runs, as the web's interrupt does. Changing that op, or `cancel`, is a protocol change for another item. The Inbox note asks that `cancel` keep sparing departed clients' runs, and it does.
- `nb restart` and `nb interrupt` have no `--json`. Their result is the exit code plus at most one line.
- `nb attach` gets no waiting notice.
- `nb status` doesn't say why a cell is stale.
- `PROTOCOL_VERSION` stays 4. The new fields are optional, and no side waits for them.
- `docs/brief.md`'s CLI list isn't updated. The `agent-guide` item owns that.
- No web control is added. The minibuffer already sends `restart` and `interrupt`.

## Dependencies

None.
