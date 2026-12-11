# Pins

## Goal
A cell whose marker has `pin="figures/petal.svg"` rewrites that file after every run, so a paper or a slide deck always has the latest figure. Today nb reads that marker and writes nothing. This change writes the file, from the page, after an outside save and from `nb run`. It adds the pin dialog of v2Pins, a chip that says whether the file is up to date, and a count of pins in the mode line. It handles the `[pins]` notes in the Inbox.

## Acceptance criteria

A cell's pin is the first `pin` on its marker. Its path starts at the project folder, also for a notebook in a subfolder.

The file

1. Each run of a pinned code cell that ends as `ok` rewrites its file. It doesn't matter who asked for the run. A missing folder is created.
2. The extension says what is written, in either case. `.svg`, `.png` and `.pdf` get the cell's last figure. Without a figure, `.svg` and `.png` get the SVG or PNG of the cell's value. `.csv` gets the CSV of the DataFrame that the cell ends in.
3. A figure keeps its own size and is trimmed as on the page. `pin-size=800x500` on the marker makes it exactly 800 × 500 pixels of the figure's own dpi. A PNG has twice as many pixels each way. The user's figure object has its old size afterwards.
4. A run that fails or is interrupted leaves the file as it was, and so does a failed write. The file is replaced in one step. It gets the permissions of any new file, and a link stays a link.
5. A pin that can't be written doesn't fail the run. `runFinished` has a `pinError`. `nb run` prints it on stderr as `nb: Cell 2: <text>` and its exit code doesn't change. The page shows `cell 2 · <text>` in the echo area until that cell runs again. The texts:

| Cause | Text |
|---|---|
| no figure | `figures/a.svg was not written, because the cell shows no figure. Show one, or change its pin.` |
| no DataFrame | `tables/a.csv was not written, because the cell doesn't end in a DataFrame. End it in one, or change its pin.` |
| drawing or writing failed | `figures/a.svg was not written (PermissionError: <why>). Fix this, then run the cell again.` |
| another extension | `nb can't pin to a.txt. Pin to a .svg, .png, .pdf or .csv file.` |
| path outside the project | `../a.svg is outside the project folder. Pin to a file in it.` |
| unreadable size | `"big" is not a size. Write it like 800x500.` |

6. `nb check` writes no pinned file.

The marker

7. The new op `{ type: "pin", cellId, path, size }` pins a code cell. The file then has `# %% pin="figures/petal.svg"`, with `pin-size="800x500"` next if `size` isn't null, then the cell's other attributes. A null `path` removes both. Every client gets a `cellAttrs` broadcast. Nothing runs. The cell becomes stale if it has run, and no cell below it becomes `order`.
8. The op is refused, with nothing changed, for an unknown cell, a markdown cell, a cell whose marker can't be read, a path with a line break, and the last three causes of AC 5.
9. A pin set here survives an outside edit that arrives before it is saved. If the file changed the attributes of that cell too, the file's stay and a `conflict` says so. Neither runs a cell that the file didn't change.
10. nb writes attribute values in double quotes. A hand-written spelling stays.

Status

11. The server broadcasts `pins`, a list of `{ cellId, state }`, when it changes and to a client that joins. After a server restart it still knows.
   - `stale`: the cell is stale, or its last run didn't write the file, or the file was last written by another version of the cell.
   - `synced`: the file holds what this version of the cell produced.
   - Not listed: nb never tried to write the file and the cell isn't stale.
12. A listed pin has a `Chip` at the left of its output's toolbar: `● figures/petal.svg · synced` or `◆ figures/petal.svg · stale`.
13. The mode line has `⌖ 3 pins · 1 stale` after the freshness. The first number counts the code cells with a pin on their marker, also those that never ran. The second counts the `stale` ones of AC 11. One pin reads `⌖ 1 pin`. Without stale ones the end is left out. Without pins there is no segment.

The dialog

14. A quiet `pin…` is the last button in the toolbar of each table and of a cell's last image. An earlier image of that cell has none, as it isn't the one written.
15. `pin…` opens a modal `Dialog` with what v2Pins shows, in that order: the title `Pin output to a file`, the field `Path in project`, the format buttons, `Size` with `px · 2× dpi`, the checked box `Update on every run`, the `writes:` line, `Cancel` and `Pin`.
16. The path has focus. It starts as the cell's pin, or as `figures/cell-2.svg` or `tables/cell-3.csv`, with the cell's number among code cells. The formats are svg, png and pdf for a figure, and what the value has for another image. A format button changes the path's extension. The one that fits the path is pressed. With one format there are no buttons.
17. Only a figure has the `Size` row. The field has the marker's `pin-size`, else it is empty with the image's own size as its placeholder. It takes `800 × 500` and `800x500`. Empty means the figure's own size.
18. The `writes:` line is the marker that will be written, such as `writes: # %% pin="figures/petal.svg" hide`. It follows each change.
19. `Pin` sends the op and closes the dialog. Without the checkmark the button reads `Unpin`, the line has no pin, and it sends a null `path`. It is disabled if the path has none of the formats, the size can't be read, or there is nothing to unpin.
20. Enter in a field does what that button does. Escape and `Cancel` change nothing. Focus then returns to `pin…`.
21. The dialog is `--dialog-width` wide. Its right edge is at that of `pin…` and its top at the button's bottom, or as much higher as it takes to end inside the window.
22. Escape in a `Menu` is cancelled and doesn't reach what is around it.

## Files to touch

Protocol first.

`packages/protocol/src/kernel.ts`: `ExecuteRequest.pins` becomes `pin?: PinRequest`, as a cell has one. `PinRequest` gets `size?: { width, height }` and `scale`, which the server sets to 2 and multiplies the figure's dpi. `DoneMessage` gets `pin_error?`.

`packages/protocol/src/client.ts`, `index.ts`: add `PinOp`, `CellAttrsBroadcast`, `PinsBroadcast` and `RunFinishedBroadcast.pinError?`. Say in `SnapshotBroadcast` when `pins` comes. `PROTOCOL_VERSION` stays 2, as only the web app sends the op and the CLI ignores the broadcasts.

`packages/format/src/cell.ts`, `marker.ts`, `serialize.ts`, `index.ts`:
- `pin-size` is a known key with a value.
- `quoteValue` always quotes.
- `withPin(attrs, path, size)` returns the attributes of AC 7. `parseSize(text)` reads a size or gives null. `markerLine` is exported.

`kernel/kernel.py`:
- `execute` takes `pin`. If the status is still `ok` after the figures, it writes the pin. The path starts at the folder the kernel started in, as a cell can change its folder.
- `send_figures` saves the last figure once more before it closes it, inside `user_code()`. An error there goes to `pin_error`, not to stderr.
- Take a value's bytes before they go to a blob. Reading a blob back would add it to `reads`.

`packages/server/src/session/pins.ts`: new. `pinProblem(project, path, size)` gives the last three texts of AC 5 or null. `pinOf(cell)` gives the path and size on a marker.

`packages/server/src/session/ops.ts`: check the fields of `pin`.

`packages/server/src/session/runs.ts`: one method records how the write of a pin went, in the `pins` table. With `written` it always sets `last_written`, which is note #73. A failure keeps the old `last_written`. Another method reads all rows, as two notebooks can pin to one file.

`packages/server/src/session/session.ts`:
- A queued run takes the cell's pin when it takes its code. `execute` sends it, unless `pinProblem` objects or `dropOutputs` is set. A pinned file is an output that is kept, so a session from `openFresh` writes none. Say so at `dropOutputs`.
- The end of a run records its pin through `record`, and `runFinished` gets `pinError`.
- `pins` is worked out where freshness is, and at the end of a run.
- `cellHash` includes `pin-size`. A cell without one keeps its hash.
- The op links the hashes as an edit does, and sets no `changedAt`. `reload` merges attributes, and the file's cell object stays if nothing here differs, else every outside edit would cause a save.

`packages/cli/src/run.ts`: print `pinError` as it prints `unrecorded`.

`packages/web/src/pin.tsx`: new. The chip, the button and the dialog.

`packages/web/src/outputs.tsx`: put them in the toolbars. A second figure that arrives must take `pin…` from the first. Typing in a cell must still not draw its outputs again, so read its attributes with `useComputed`.

`packages/web/src/store.ts`, `status.tsx`: the two broadcasts, the segment and the notice.

`packages/web/src/ui/`: `field.tsx` is new, a labelled text input. `dialog.tsx` gets `under?`, a ref to the button it opens under. `menu.tsx` is AC 22. `ui.css` gets the field and a pressed button, which has `--fg` as its border and `--bg-accent` behind it. `tokens.css` gets `--dialog-width: 340px`.

`packages/web/src/app.css`: the chip's place and the dialog's rows.

`packages/web/package.json`, `bun.lock`: `@nb/format`, as only that package may know how a marker is written.

`DESIGN.md`: the `Field` primitive, the dialog's width and place, and `pins` in the mode line.

`.gitignore`: `examples/iris/figures/`, which running the example now makes.

`CLAUDE.md`, a **Pins** entry dated 2026-12-11: the kernel writes the file, as only it has the figure. `pin-size` is in the figure's own pixels. Pinning runs nothing. Unchecking `Update on every run` unpins. Shorten another entry by as much.

## Test plan
Write these first.

| AC | File | Test | Asserts |
|---|---|---|---|
| 1, 2 | `kernel/test_kernel.py`, new class `Pins` with its own folder | `test_a_pin_writes_the_last_figure` | a fake pyplot with two figures: the file has the second one's bytes, in a new folder, and a second run rewrites it. `A.SVG` works. `savefig` got twice the dpi and `tight` |
| 2 | same | `test_a_pin_writes_a_value` | SVG, PNG, and a CSV over 256 KiB whose run reports no `reads` |
| 3 | same | `test_a_pin_with_a_size_gives_the_figure_its_own_back` | the fake's sizes during and after, and no `tight` |
| 4 | same | `test_a_run_that_fails_leaves_the_pin_alone` | an error, and an interrupt while drawing: old bytes, no `pin_error` |
| 4 | same | `test_a_pin_is_replaced_in_one_step` | mode 0644 under umask 022, a link that stays, no temporary file left, and a cell that called `os.chdir` |
| 5 | same | `test_a_pin_that_cannot_be_written_says_why` | no figure, no DataFrame, a `savefig` that raises, a folder at the path: each text, status `ok`, and the old file where there was one |
| 2, 3 | same, needs matplotlib | `test_real_figures` | a 1600×1000 PNG from `800x500`, an SVG and a PDF |
| 7, 17 | `packages/format/test/marker.test.ts` | `withPin sets, replaces and removes the pin`, `parseSize reads a size` | exact attributes, and `800x500`, `800 × 500`, `0x5`, `big` |
| 10 | `packages/format/test/serialize.test.ts`, `cell.test.ts` | the present cases | their expected spellings change, and `KNOWN_KEYS` has `pin-size` |
| 5, 7, 11 | `packages/protocol/test/messages.test.ts` | samples | one for each new message and field |
| 1, 5 | `packages/server/test/pins.test.ts`, new, with a fake kernel | `a run asks for the pin its cell had when it was queued` | the request with and without a size, none for a cell without a pin or for scratch code |
| 5 | same | `a pin that can't be written is not asked for` | the last three texts in `pinError`, also in a replay |
| 7 | same | `the pin op changes the marker, for every client and in the file` | pin, pin with a size beside `hide`, unpin, a first cell without a marker. Cells below stay fresh |
| 8 | same | `a pin that can't be is refused` | every cause, and the file as it was |
| 9 | same | `an outside edit keeps a pin that isn't saved yet` | an edit of another cell, of that cell's source, the same pin, and another pin with its `conflict`. Which cells ran |
| 11 | same | `a pin goes stale and is synced again` | each state through a run, an edit, a failed run and a failed write, a late client, and two cells with one path |
| 11 | same | `pin states outlive the session` | a second `Session` on the same database. A `written` row has `last_written`, also after a failure |
| 7 | `packages/server/test/lineage.test.ts` | `links a cell pinned by a client` | the link, and the old hash of a cell without `pin-size` |
| 6 | `packages/server/test/registry.test.ts` | `a fresh session writes no pinned files` | no file after a fresh run, and one after a live run |
| 1, 5 | `packages/cli/test/run.test.ts` | `a run rewrites pinned files, and says when it can't` | a value with an SVG, run twice with other contents. A pin without a figure: its notice and exit code 0. The iris test also finds `figures/petal.svg` |
| 11 | `packages/web/test/store.test.ts` | `cellAttrs` and `pins` cases | the attributes of one cell, and a list that replaces the last |
| 5, 13 | `packages/web/test/status.test.tsx` | `pins are counted, with the stale ones`, `a pin that wasn't written names its cell` | the segment for no pin, one that never ran, and three with one stale. The notice until the next run |
| 12, 14 to 22 | `packages/web/test/scenes.ts` | the scenes below | what each step says |

Scenes in `packages/web/test/scenes.ts`, in both themes. `python3` may lack matplotlib, so a module in the project puts a fake `matplotlib.pyplot` in `sys.modules`. Its figure is 800×500 and saves a PNG or an SVG. `runCells` expects a mode line without pins, so these scenes check their own.

New scene `pins`, 1280×880. This is the shot to compare with v2Pins.
1. AC 1, 2, 13: three cells. The first shows the figure. The second is pinned to `figures/sepal-hist.png` and the third to `tables/summary.csv`. Run them. Both files are right, and the mode line has `⌖ 2 pins`.
2. AC 14 to 18: click `pin…` under the figure. Check each part of the dialog, its styles, and the path `figures/cell-1.svg` with focus. Press `png`, then `svg`. Type `figures/petal.svg`. The line reads `writes: # %% pin="figures/petal.svg"`.
3. AC 7, 12, 19, 20: press Enter. The notebook file has the marker, `pin…` has focus, the chip is `◆ figures/petal.svg · stale`, and there is no such file yet.
4. AC 1, 12: run that cell. The chip is `● figures/petal.svg · synced` and the file starts with `<svg`.
5. AC 13, 21: edit the third cell with `sendOps`. The mode line has `⌖ 3 pins · 1 stale`. Click `pin…` under the figure again. Check the dialog's right edge and that it ends inside the window. Leave it open.

New scene `pin-states`
1. AC 5: a cell pinned to `a.txt`, and one pinned to `b.svg` that only prints. Both notices show.
2. AC 14: a cell with two figures has one `pin…`, below the second.
3. AC 17, 19: for that cell, the size `big` disables `Pin`. `640 × 480` writes `pin-size="640x480"`.
4. AC 8: the path `../a.svg` shows the refusal, and the notebook file doesn't change.
5. AC 19, 20: on a pinned cell with `hide`, Escape and `Cancel` change nothing. Uncheck the box. The line reads `writes: # %% hide`. Click `Unpin`. The chip is gone and the pinned file is still there.
6. AC 21: at 420px the dialog is inside the window and `.document` doesn't scroll sideways. Leave it open at 1280px.

Changed scenes
- `outputs-images`, `outputs-table`, `outputs-error`: the toolbars end in `pin…`.
- `outputs-table`: AC 16, 17: the dialog of a table starts at its `tables/cell-N.csv`, without format buttons or `Size`.
- `document-column`: AC 13: the mode line has `⌖ 1 pin`, though no cell has run.
- `primitives`: the gallery shows a `Field` and a pressed button. AC 22: an Escape event on an open menu comes back cancelled.

Run: `tools/boxed.sh bun run shots` prints `38 shots, 0 problems`. `bun run typecheck`, `bun test` and the kernel tests pass, the last with matplotlib.

## Out of scope
Narrower readings:
- `Pin` doesn't run the cell, as a run can take hours. The file is written by the next run. The page has no way to run a cell yet.
- v2Pins doesn't say what unchecking `Update on every run` does. A pin is an update on every run, so it unpins. The page shows no markers, so nothing else there can.
- v2Pins shows the size as a filled-in value. Here it is a placeholder until the user types one, as that size is the figure's own and isn't written.
- The note asks for an op that changes attributes or kind. This one changes `pin` and `pin-size`, as nothing here needs more.
- The dpi is always twice the figure's. v2Pins has no control for it.
- A second `pin` on one marker is ignored.
- A failed pin leaves the exit code of `nb run` alone, as an unrecorded run does.

Left to other items:
- The Files tab and the list `PINS · 3` of v2Pins, which are `sidebar`. ⌘⇧P and the command in ⌘K, which are `minibuffer`.
- Chips above cells, which are `follow-ui`. Versions in the toolbar, which are `output-history`.

Also left alone:
- The note on `.dialog-command`. `ui.css` has that fix and `primitives` checks it.
- A migration for #73. One method writes the table, and it keeps the rule.
- A warning before a pin replaces a file that nb didn't write.
- Noticing that a pinned file was deleted or changed by another program.
- Deleting the file of a removed pin.
- The date and ids that matplotlib puts in each SVG, which make it differ after every run.
- Keeping the dialog open when its cell runs again meanwhile.
- BACKLOG.md and IDEAS.md. The loop keeps them.

## Dependencies
None. `packages/web` now uses the workspace's own `@nb/format`.
