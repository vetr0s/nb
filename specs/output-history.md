# Output history

## Goal
Every run of a cell is kept in `.nb/nb.db`, and `lineage` links each version of a cell to the one it was edited from. Nothing shows those runs yet. This change adds the history view of v2History. `compare` in an output's toolbar, ⌘⇧H, or `Compare output versions` in ⌘K opens it for a cell. The view lists the kept runs of the cell and of the versions it came from. It shows one of them beside the last, with the source diff between the two, and ← and → step through them. `Restore v2 code` puts the code that made a version back in the cell. Restoring needs the code, so each run now stores the code it ran, in migration 2. The change also handles the `[output-history]` notes in the Inbox.

## Acceptance criteria

A cell's versions are the finished runs, oldest first, of its hash and of every hash that `lineage` leads back to from it. vK is the K-th of them.

Server

1. Each recorded run stores the code it ran in the new column `runs.source`. This includes a scratch entry's run and a re-run after an outside save. A run recorded before migration 2 has null there.
2. The new op `{ type: "history", cellId }` gets `{ type: "history", cellId, versions }` back. Only the sender gets it. Each version has `seq`, `at`, `source` and `outputs`. `at` is when the run started. `outputs` are as `RunStore.outputs` reads them, so a traceback is one entry, and there are no install offers or hints. A run that is still `running` is left out.
3. The walk back through `lineage` ends on loops. An undone edit leaves a row A→A. An undo after a run leaves A→B→A. Each run comes once.
4. A blank cell has no versions. This holds when other blank cells have run, and when an old link ends at the blank hash.
5. The op gets a `rejected` reply and nothing else for an unknown cell, for a markdown cell, and when the database is lost. A `history` message without a string `cellId` closes the connection, as other bad ops do.
6. A late edit goes into a new cell below. That cell is now linked from the version of the cell that the client edited. So its versions include the runs of the cell it was made in, as a conflict copy made by an outside save already does. Later late edits to it extend that one link.

Opening

7. The toolbar of each image and table starts with a quiet `compare` at its left edge. The pin chip follows it. The other buttons stay at the right, and `pin…` stays last. Printed text, HTML and errors still have no toolbar.
8. Three things open the history view of a code cell and send the op: `compare`, ⌘⇧H while focus is in the cell or its outputs, and the minibuffer command `Compare output versions ⌘⇧H`. The command is listed for every code cell. It comes right after `Pin output to file…`, or where that would be.

The view

9. The view takes the place of the document column, above the mode line. It is centered and at most `--history-width` wide, and it scrolls by itself. While it is open the notebook is `inert`, so neither Tab nor a click reaches it. The mode line has `history · cell 2` right after the path.
10. The view's parts, from the top:
    - a line with the `h2` `Output history` at `--size-h3`, then the cell's first non-blank line in the code font, cut with `…` where it doesn't fit, then `3 versions` or `1 version` at the right in `--fg-dim`
    - the strip of versions
    - the two panes
    - the source diff
    - a row with `Restore v2 code`, and `←→ step · esc close` at the right in `--fg-dim`

    Until the answer comes, the view has `aria-busy="true"` and shows only the first line, without the count.
11. The strip has one outline `Button` per version. They read `v1 · 14:02`, `v2 · 14:05` and so on, in 24-hour local time. The last reads `v3 · now`. A run from an earlier day shows its date, such as `v1 · 9 Dec`. The selected button has `aria-pressed="true"`. The last button has a `--keyword` border unless it is selected. When the view opens, the version before the last is selected, or the only one, and has focus.
12. The left pane shows the selected version's outputs, under `v2 · 14:05` in `--accent`. The right pane shows the last version's outputs, under `v3 · now` in `--keyword`. Both headings are in the code font at `--size-small`. Each pane has a 1px `--border` frame and scrolls inside once it is taller than `--history-pane-height`. Outputs are drawn as in the notebook. Their toolbars have no `compare`, no chip and no `pin…`. A version without outputs reads `no output` in `--fg-dim`. At 420px, nothing in the view scrolls sideways.
13. The diff box starts with `source diff v2 → v3` in `--fg-dim`. Every line of both sources follows, and a final newline is ignored. A line that only the selected version has starts with `- ` and is `--err`. A line that only the last version has starts with `+ ` and is `--ok`. A line both have starts with two spaces and is `--fg`. The box has a 1px `--border` frame and no fill. If either source is null, the box reads `v1 was run before nb kept the code it ran.` instead, naming that version, and has no lines.
14. A click on a version selects it. ← selects the previous version and → the next one, and focus moves to it. At the ends they do nothing. While focus is inside a pane, ← and → do there what they would do anyway. The left pane, the diff and the restore button follow the selection.
15. `Restore v2 code` is the view's only solid button. It sends `{ type: "edit", cellId, source, version }` with that version's source and the store's `version`, then closes the view. The cell then has that code, the file is saved, the cell is stale, and nothing runs. The button is disabled when the version's source is null, or equals the cell's source with a final newline ignored.
16. Escape closes the view, and so does a restore. Focus goes back to the element that had it before. If that element is gone, focus goes to the cell's editor. The notebook is scrolled as it was, and its editors are the same elements as before.
17. A cell without versions shows `0 versions` in the first line. Below it is only `No output of this cell is kept. Run it to keep one.`, with no strip, panes, diff or restore button.

## Files to touch

Protocol first.

`packages/protocol/src/client.ts`, `index.ts`: add `HistoryOp`, `Version` and `HistoryBroadcast`. The file comment says that a `history` op is answered to its sender only. `PROTOCOL_VERSION` stays 2. Only the web app sends the op, and only the sender gets the answer.

`packages/server/src/db/migrations/0002_run_source.ts`: new. `ALTER TABLE runs ADD COLUMN source TEXT`. Its comment says that the column is null for runs from before it (#70). `index.ts` lists it.

`packages/server/src/session/runs.ts`:
- `start` takes the source as a fourth argument. It is null by default, so the tests that only need a run stay as they are.
- `history(notebook, hash)` returns `seq`, `at` and `source` of the finished runs, oldest first. Its recursive query uses `UNION`, not `UNION ALL`.
- The file comment names migration 0002 too.

`packages/server/src/session/ops.ts`: check the fields of `history`.

`packages/server/src/session/session.ts`:
- `pump` passes `next.code` to `start`.
- `check` refuses the op as AC 5 says. `applyOp` calls `storeLinks` first, so that the latest edits are linked, then answers the sender. A blank cell gets an empty list. A failed read gets a `rejected` that says what happened and what to do.
- `DocCell` keeps the cell as it was before the file last changed its source. It is set where `fileVersion` is set in `reload`. The late copy that the `edit` case makes gets an `Edit` from that cell, and the `Edit` goes into `unlinked`.
- File comment: the Lineage paragraph says how a late copy is linked. A new History paragraph says what the op answers.

`packages/web/src/history.tsx`: new. The view. Also exports `lineDiff(before, after)` and `versionTime(at, now)` for tests.

`packages/web/src/outputs.tsx`: the list of outputs is drawn from an `Output[]`, so a pane reuses it. `Toolbar` takes an optional `compare` and puts it first. `Outputs` takes what `compare` calls.

`packages/web/src/app.tsx`: holds which cell's history is open and what had focus when it opened. Renders the view and makes `.document` inert while it is open. Passes the opener to `Outputs` and `Status`.

`packages/web/src/store.ts`: a `history` signal that holds the latest answer.

`packages/web/src/connection.ts`: `send` of a `history` op clears `store.history`, as it clears `rejected`. A view then never shows an old answer for its cell.

`packages/web/src/commands.ts`: a `compare?: () => void` argument after `pin`. Its command comes after the pin's.

`packages/web/src/status.tsx`: takes the open history's cell and the opener. `leftSegments` adds `history · cell N`.

`packages/web/src/app.css`: the view's layout, its panes and its diff.

`packages/web/src/ui/tokens.css`: `--history-width: 1120px` and `--history-pane-height: 260px`.

`DESIGN.md`: the two tokens. The history view, under Layout. `compare` in place of `‹ v4/6 › compare` in Cell anatomy. `history` in the mode line after the path.

`CLAUDE.md`: a **History** entry dated 2026-12-11. A run keeps the code it ran, so a version can be restored, and older runs can't be. Stepping happens only in the view, and the right pane is always the last version, so the toolbar has `compare` without `‹ v4/6 ›`. `Pin v3 to file…` is left out, as a pin writes what the next run makes. Fills are left out where `--fg-dim` or `--ok` on them would fall below 7:1. A late edit's cell gets the history of the cell it was made in, as a conflict copy does. Shorten another entry by as much.

## Test plan
Write these first.

| AC | File | Test | Asserts |
|---|---|---|---|
| 2 | `packages/protocol/test/messages.test.ts` | samples | a `history` op, and an answer with two versions, one of them with a null `source` |
| 1 | `packages/server/test/schema.test.ts`, new `describe("schema v2")` | `a run keeps the code it ran, and a run from before has none` | a database migrated to v1 only gets a run. After all migrations that run's `source` is null, and a new run's source round-trips. `creates the v1 tables` opens with v1 only, as `fresh()` is now at version 2 |
| 1 | `packages/server/test/history.test.ts`, new, with a fake kernel | `each run keeps the code it ran` | `runs.source` of a cell's run, of a scratch entry's run, and of a re-run after an outside save |
| 2 | same | `the answer lists the runs of the cell and of the versions it came from, to the sender only` | `seq`, `at`, `source` and `outputs` of each version, oldest first. Outputs are a stream, an error with two traceback entries as one, and a display with a blob hash. A run in progress is left out. A second client gets nothing |
| 3 | same | `loops in the lineage end` | an undone edit (A→A) and an undo after a run (A→B→A): the answer comes, and each seq is in it once |
| 4 | same | `a blank cell has no history` | a blank cell has run, and a row X→blank is inserted by hand: a blank cell's answer has no versions |
| 5 | same | `the op is refused for an unknown cell, a markdown cell and a lost database` | a `rejected` with its message each time, and nothing else sent |
| 5 | `packages/server/test/registry.test.ts` | `a message that isn't an operation closes that connection and changes nothing` | its list gets `{"type":"history"}` and `{"type":"history","cellId":1}` |
| 6 | `packages/server/test/lineage.test.ts` | `a late edit's cell has the history of the cell it was made in` | the note's repro: run c2, the file changes `b = 2` to `b = 20`, then late edits `late1` and `late2` at version 0. The links have `b = 2` → `late2` as one row, and the new cell's history has c2's first run |
| 11, 13 | `packages/web/test/history.test.ts`, new | `lineDiff marks removed, added and shared lines` | one changed line, a line added at the end, equal sources, an empty source, and a final newline that is ignored |
| 11 | same | `versionTime is the time today and the date before` | `14:02` for a time today and `9 Dec` for a day before, with a fixed `now` in local time |
| 2 | `packages/web/test/store.test.ts` | `history keeps the latest answer` | two answers: the second replaces the first |
| 10 | `packages/web/test/connection.test.ts` | `sending a history op forgets the last answer` | `store.history` is null after `send`, and other ops leave it |
| 8 | `packages/web/test/commands.test.ts` | `a cell in the middle gets every cell command, in order` | with `compare` given, `Compare output versions ⌘⇧H` comes after `Pin output to file…`, and after `Move cell down` without a pin. Running it calls `compare`. Without a cell it is not listed |
| 9 | `packages/web/test/status.test.tsx` | `the history segment names its cell` | `history · cell 2` right after the path, and no segment once it is closed |
| 7 to 17 | `packages/web/test/scenes.ts` | the scenes below | what each step says |

Scenes in `packages/web/test/scenes.ts`, in both themes.

New scene `history`, 1280×820. Its shot is the one to compare with v2History.
1. Setup: a project with `pictures.py`. Cell 1 prints 80 lines. Cell 2 is `from pictures import Picture\n\nPicture(480, 320)`. Run both. Use `sendOps` to edit cell 2 to `Picture(480, 200)` and run it, then to `Picture(480, 120)` and run it. Scroll the document down to cell 2. Remember `scrollTop` and the editor elements.
2. AC 7: cell 2's toolbar is `compare`, `copy`, `png`, `pin…`. The left edge of `compare` is the cell's.
3. AC 2, 8 to 13: click `compare`. The last sent op is `{ type: "history", cellId }`. Check every part of AC 10 to 13 and its styles:
   - `from pictures import Picture` and `3 versions`
   - the strip, with `v2` pressed and focused and `v3 · now` last
   - the pane headings and their colors, and images 200 and 120 pixels high
   - the four diff lines and their colors
   - `Restore v2 code`, enabled
   - `history · cell 2` in the mode line, and `.document` inert
4. AC 14: press ← twice. `v1` is selected, the left image is 320 high, the diff is `source diff v1 → v3`, and the button reads `Restore v1 code`. Tab to `copy` in the left pane and press →. The selection stays. Click `v3 · now`. Every diff line starts with two spaces, and the restore button is disabled.
5. AC 16: press Escape. The view is gone, focus is on `compare`, `scrollTop` is the same, and so are the editor elements.
6. AC 8, 15, 16: in cell 2's editor, press ⌘K, type `compare` and press Enter. Select `v1` and click `Restore v1 code`. Check the sent edit. The notebook file has `Picture(480, 320)`. Focus is in cell 2's editor. No `run` was sent, the kernel stays idle, and the image is still 120 high.
7. AC 3, 8: press ⌘⇧H in cell 2. The view reads `3 versions`, as the restored code links back to v1. Leave it open.

New scene `history-states`
1. AC 17: a code cell `x = 1` that never ran. ⌘⇧H shows `0 versions` and the message, with no strip and no restore button. Escape puts focus back in its editor.
2. AC 11, 12: a cell that printed once. ⌘⇧H shows `1 version`, with `v1 · now` selected and focused and the text in both panes, without toolbars. Then a cell that ran `y = 2`: both panes read `no output`.
3. AC 13, 15: a cell runs `print(1)`, is edited to `print(2)` and runs again. Set the first run's `source` to null through a second connection to `.nb/nb.db`. ⌘⇧H shows `v1 was run before nb kept the code it ran.`, and the restore button is disabled.
4. AC 12: at 420px, `.history` doesn't scroll sideways. Go back to 1280px and leave the view open.

Changed scenes
- `outputs-images`, `outputs-table`, `outputs-error`, `pins`, `pin-states`: each toolbar starts with `compare`. The `nth-child` indices of toolbar buttons move up by one. `.chip:first-child` becomes the chip after `compare`.
- `minibuffer`: the labels have `Compare output versions` after `Pin output to file…`, and the keys have `⌘⇧H` after `⌘⇧P`.

Run: `tools/boxed.sh bun run shots` prints `56 shots, 0 problems`. `bun run typecheck`, `bun test` and `python -m unittest discover kernel` pass.

## Out of scope
Narrower readings:
- The toolbar has `compare`, but not the `‹ v4/6 ›` of v2Notebook and DESIGN.md. Stepping happens in the view. A cell's outputs in the notebook are always its latest run. Stepping there would need a count of versions for every cell on screen.
- The right pane is always the last version. v2History has no way to pick another.
- `Pin v3 to file…` is left out. A pin writes what the cell's next run makes, so it can't hold an old version. `Copy v3 image` is the `copy` in the pane's own toolbar.
- The count reads `3 versions`. v2History's `· 1.2 MB · from .nb/cache` is left out, as no table holds sizes and there is no `.nb/cache`.
- A pane heading has no note such as `linear y`, as nothing stores one.
- The selected version has the pressed look of `Button`, not v2History's blue border. The version buttons and the diff have no `--bg-dim` fill, as `--fg-dim` and `--ok` on it fall below 7:1.
- The notes offered "starts fresh" for a late copy. It gets the original cell's history instead, as a conflict copy made by an outside save does.
- Restore changes the source only. The marker stays.
- A run that finishes while the view is open doesn't change it. Opening it again asks again.
- A view whose cell is deleted stays open until it is closed. Its restore is refused.
- Two cells with the same code share a hash, so they share a history. Pruning counts it the same way.
- A run from before migration 2 has no code, so it can't be diffed or restored.

Left to other items:
- File history and `nb history`, which are `file-history`.
- The stale chip above a restored cell, which is `follow-ui`.

Also left alone:
- Undoing a restore with CodeMirror's undo.
- BACKLOG.md and IDEAS.md. The loop keeps them.

## Dependencies
None.
