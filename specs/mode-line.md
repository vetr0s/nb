# Mode line

## Goal
The bar at the bottom of the page now tells the user where they are and what state the notebook is in: the path, how many cells are fresh, whether an outside editor is being followed, the Python environment, the kernel state and the theme. An echo area below it shows kernel messages. A notice that a run was not fully recorded names its cell there. It stays through later runs and page reloads, until that cell runs again. In a narrow window the path gives way first, so the kernel and theme stay visible.

## Acceptance criteria

Segments. Those in italics appear only when their criterion says so.

1. The line reads, left to right: `nb`, *path*, *freshness*, then at the right edge *editor*, *environment*, *kernel*, theme. Before the first snapshot, and when the notebook can't be opened, it has only `nb` and the theme.
2. **Path:** with `?project=/home/me/scratch-iris` and snapshot path `notes/a.nb.py`, it reads `scratch-iris/notes/a.nb.py`. A trailing slash in `project` changes nothing.
3. **Freshness:** it counts the code cells that have a run, by state. Three fresh, one stale and one order read `● 3 fresh ◆ 1 stale ◆ 1 order`. A zero count is left out. If no code cell has a run, there is no segment.
4. **Editor:** `⌁ following editor`, once a snapshot with `version` above 0 arrives.
5. **Environment:** snapshot `env: { tool: "uv", python: "3.12" }` reads `uv · py3.12`. Without `env` there is no segment.
6. **Kernel:** the state of the last `kernel` message: `starting`, `idle`, `busy`, `stopped` or `dead`. There is no segment before the first one, or once `closed` is set, as the state is then unknown.
7. While `busy`, a spinner in `--accent` comes before the word. It is `aria-hidden`. Under `prefers-reduced-motion: reduce` it doesn't move.
8. **Theme:** `☀ operandi` or `☾ vivendi`. It changes with the system's color scheme, as the page does.

Layout

9. With an empty echo area, the mode line's bottom edge is the window's, within 1px. `nb` has weight 500.
10. In a window 420px wide, with a busy kernel, the path is cut with an ellipsis. Every right segment is fully visible, and the last one ends at the line's content edge, within 1px. The page doesn't scroll sideways.

Server and protocol

11. A snapshot has `env` when `<project>/.venv/pyvenv.cfg` names a Python version, in `version` or `version_info`. `python` is its first two numbers. `tool` is `uv` if the file has a `uv` key, else `venv`. With no such file or version, `env` is absent and the notebook opens as before. The snapshot after an outside edit has the same `env`.
12. A replayed `runFinished` carries the run's `unrecorded`, as the live one does.

Echo area: below the mode line, one `Toast` per message. With no message it isn't in the page.

13. The `message` of the last `kernel` broadcast shows there. It goes when a `kernel` broadcast without one arrives.
14. A code cell whose last run has `unrecorded` shows `cell 1 · <unrecorded>`. Code cells count from 1, as in `nb run --cell`. Cells with the same text share one line, `cells 1, 3 · <unrecorded>`. Runs of other cells don't remove it. It goes when that cell starts a run or is deleted.
15. A message that arrives while the kernel is `busy` gets the running cell's number in the same way.
16. No text shows twice. A `kernel` message that equals or ends with a text shown for a cell shows only what is left of it.

Scenes

17. `bun run shots` exits 0. `mode-line-operandi.png` and `mode-line-vivendi.png` match the mode line in v2Notebook, apart from the departures under Out of scope.

## Files to touch
`packages/protocol/src/client.ts`: add `interface PythonEnv { tool: "uv" | "venv"; python: string }` and `SnapshotBroadcast.env?: PythonEnv`. Its comment says that it is read when the notebook opens. Drop "Never in a replay" from `unrecorded`. `PROTOCOL_VERSION` stays 1, as an older client ignores both.

`packages/protocol/test/messages.test.ts`: the snapshot sample gains `env`.

`packages/server/src/kernel/env.ts`: `describeEnv(projectDir): PythonEnv | undefined`. It reads `pyvenv.cfg` synchronously, because `SessionRegistry.start` may not await between `startKernel` and the `Session`.

`packages/server/src/session/registry.ts`: pass `env: describeEnv(project)` to the `Session`.

`packages/server/src/session/session.ts`: an optional `env` in `SessionOptions`. The two snapshot literals become one private `snapshot()` that adds it. `reportFinished` keeps `unrecorded` in `run.finished` and broadcasts that. Fix the comment above it.

`packages/web/src/store.ts`: add a signal `env`, set by `snapshot`. `version` becomes a signal, so the editor segment follows it.

`packages/web/src/status.tsx`: new. `leftSegments(store, project)`, `rightSegments(store, theme)` and `notices(store)` are plain functions, so they can be tested without a DOM. `Status` renders `ModeLine` and the echo area from them. It is a component of its own, so a kernel message doesn't render the document again.

`packages/web/src/app.tsx`: take `project` and the `theme` signal, and render `<Status>` in place of `<ModeLine left={["nb"]} />`.

`packages/web/src/main.tsx`: hold the theme in a signal that sets `data-theme`. Pass it and the page's `project` to `App`.

`packages/web/src/app.css`: `#app { height: 100%; }` and the `.echo-area` padding. Criterion 9 needs the height. It is also the `[document-column]` note on app.css:12, so the sde reports that note as done.

`packages/web/src/ui/mode-line.tsx`: put the left segments in `div.mode-line-left` and drop the spacer. The comment on `left` says that the second segment is the path, which gives way.

`packages/web/src/ui/ui.css`:
- `.mode-line-left` is a flex row that takes the free space, with `min-width: 0` and `overflow: hidden`.
- No segment shrinks but `.mode-line-left > :nth-child(2)`. That one has an ellipsis and `min-width: var(--space-28)`.
- `.mode-line-left > :first-child` has weight 500.
- `.spinner` is a `--space-8` ring with a 1.5px border. It is drawn and not typed: `--accent` on `--bg-mode-line` is about 3.3:1 in Vivendi, enough for a graphic and too low for text.

`packages/web/test/shots.ts`: each shot gets a project of its own at `<temp>/<scene>-<theme>/iris`, as scenes now run and edit cells. Its `.venv` gains a `pyvenv.cfg` with `uv = 0` and `version_info = 3.12.0`. Update the file comment.

`packages/web/test/scenes.ts`: the scenes below, and the file comment.

`packages/web/test/status.test.tsx`: new.

`packages/web/test/store.test.ts`, `packages/server/test/env.test.ts`, `packages/server/test/registry.test.ts`, `packages/server/test/replay.test.ts`: the tests below.

`CLAUDE.md`, decisions log:
- Under Kernel, replace "A replay leaves it out, as a joining client gets the `kernel` message" with: a replay has it too, as a later run's `kernel` message replaces the notice.
- Add one `**Mode line**` entry dated 2026-12-10: `env` comes from `pyvenv.cfg`, and the departures from v2Notebook with their reasons.

## Test plan
`packages/web/test/status.test.tsx`, on a store fed with `applyBroadcast`:
- AC 1: `before a snapshot, the line has only nb and the theme`.
- AC 2: `the path starts with the project folder's name`, with and without a trailing slash.
- AC 3: `freshness counts the code cells that have run, and leaves out zeros`. It covers all three states, a markdown cell, a code cell that never ran, and no runs at all.
- AC 4: `following shows once the file changed outside nb`: versions 0 and 1.
- AC 5: `the environment shows its tool and Python`, with and without `env`.
- AC 6: `the kernel segment shows the state, until the page is closed`: `starting`, `idle`, `stopped`, `dead`, none, and `closed` set. The `mode-line-narrow` scene covers `busy`.
- AC 8: `the theme has its glyph`, for both themes.
- AC 13: `a kernel message shows until one without it arrives`.
- AC 14: `an unrecorded run names its cell until that cell runs again`. c1 fails, then c3 runs: the line stays. A new run of c1 removes it. Deleting c1 removes it too.
- AC 14: `cells with the same notice share a line`.
- AC 15: `a notice during a run names the running cell`.
- AC 16: `a kernel message doesn't repeat a cell's notice`: one that equals it leaves nothing. `The kernel was restarted… <notice>` leaves only the first sentence.

`packages/web/test/store.test.ts`:
- AC 4 and 5: the `snapshot` case also asserts `env` and `version.value`.

`packages/server/test/env.test.ts`:
- AC 11: `describeEnv tells what made the .venv, and its Python`. Cases: text as uv writes it, a real `python -m venv --without-pip`, no file, and a file with no version.

`packages/server/test/registry.test.ts`:
- AC 11: `the snapshot says what the environment is`. Write `pyvenv.cfg` into the project, open a notebook, change its file outside, and assert `env` on both snapshots. A project without the file gets a snapshot with no `env`.

`packages/server/test/replay.test.ts`:
- AC 12: new `a replay says which run was not fully recorded, after a later run that was`. c1 fails under a trigger, the trigger is dropped, and c2 runs. A joining client gets a plain `idle`, c1's `runFinished` with `unrecorded`, and c2's without.
- AC 12: `a run whose end could not be recorded still replays as finished` and `an output that could only be half recorded is left out` now expect `unrecorded`.

`packages/web/test/scenes.ts`. Two helpers: one writes a notebook into the page's `project` folder and opens it, and one sends ops from a second WebSocket opened in the page, as another tab would. Wait up to 10 s for anything that needs the kernel.

- New scene `mode-line` (AC 1 to 6, 8, 9, 17). Its `analysis.nb.py` has a markdown cell c1 and code cells c2 to c6, each a plain assignment.
  1. Run c2 to c6. Wait for `● 5 fresh` and `idle`.
  2. Change c5 in the file on disk. Wait for `● 4 fresh ◆ 1 order`, `⌁ following editor` and `idle`.
  3. Send an `edit` of c5 with version 1. The segments then read `nb`, `iris/analysis.nb.py`, `● 3 fresh ◆ 1 stale ◆ 1 order`, `⌁ following editor`, `uv · py3.12`, `idle` and the theme.
  4. Check the bottom edge and the weight of `nb`. There is no `.echo-area`.
  5. Emulate the other color scheme, check the theme segment, and switch back.
- New scene `mode-line-narrow` (AC 7, 10). Its one cell sleeps for 600 s. Set the page to 420×800, run the cell and wait for `busy`. Check that the path's `scrollWidth` is above its `clientWidth`, that it has `text-overflow: ellipsis`, and the last segment's right edge. The spinner has `--accent` and an animation. Emulate reduced motion, keeping the color scheme: it has none.
- New scene `unrecorded` (AC 12 to 14, 16). Its two cells print `one` and `two`. Open `.nb/nb.db` with `bun:sqlite` and add the trigger that replay.test.ts uses, on `outputs` with `NEW.text` equal to `one` and a newline. Run both cells as one queue. Once the kernel is `idle`, the only toast reads `cell 1 · The cell's run was not fully recorded: disk is full. Fix this, then run the cell again to record it.` Reload the page: the same toast is there.
- `shell` (AC 1): also expects `nb`, `iris/iris.nb.py`, `uv · py3.12`, `idle` and the theme.
- `open-failed` (AC 1): also expects only `nb` and the theme.
- `fonts`: check `.mode-line-left > :first-child`, as the bundled JetBrains Mono lacks ☀ and ☾.
- `primitives`: drop the check that the shell's line reads `nb`, and update the gallery's checks for the new markup.

AC 17: `tools/boxed.sh bun run shots` prints `14 shots, 0 problems`. Open the PNGs of all seven scenes and compare `mode-line` with v2Notebook.

## Out of scope
Departures from v2Notebook, each the narrower reading:
- `idle`, not `idle · 0.9s`. No message carries a run's duration, and v2Minibuffer shows `idle` alone.
- `⌁ following editor`, not `following vim`. The server can't tell which program wrote the file.
- No `⇄ 1 term`. The backlog item leaves it out, and `nb attach` doesn't exist yet.
- No hints under the line, such as `⌘K commands`. They belong to `minibuffer`.

Also left alone:
- A button that dismisses a notice. The note allows "dismissed or recorded", and running the cell again is enough.
- Showing `saveError`, `conflicts` and `rejected`. The `[code-editing]` note has them.
- Switching the theme, and remembering it. That is `theme-toggle`.
- Freshness after a restart, which still shows `fresh`. That is `restart-freshness`.
- Updating `env` when `.venv` is made again while the notebook is open.
- Windows under 420px, where the right segments can be cut.
- The wording of the server's messages, and the server's own copy of the notice in `kernel` messages.
- `BACKLOG.md` and `IDEAS.md`. The loop keeps them.

## Dependencies
None.
