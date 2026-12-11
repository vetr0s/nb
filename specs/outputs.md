# Outputs and toolbar

## Goal
The page shows what cells produce. Today the store holds every output and the page draws none. This change draws printed text, values, images, tables and errors below their cell. Images and tables get a quiet toolbar to copy or save them. An error that nb can explain shows its hint, or an offer to install the missing package with a button that does it. It also handles the six `[outputs]` notes in the Inbox.

## Acceptance criteria

"Token X" means the computed value equals that of `var(X)`. The window is 1280×800 unless a criterion says otherwise. Outputs arrive in the kernel's order and show in that order.

Text

1. Printed text shows in a `pre.output-text`. Neighbouring stdout and stderr outputs are one block. It shows what `nb export` shows: each line from its last `\r`, and no CSI sequences. Text that is blank after that shows nothing.
2. Printed text of more than 1,000 lines shows its last 1,000. A line in `--fg-dim` above them counts the rest: for 3,000 lines it reads `… 2,000 earlier lines · nb export shows them all`.
3. A value's text shows in a `pre.output-text` in full, also when it is over 256 KiB and so arrives as a blob.
4. Text is `--fg` in `--font-code` at `--size-code`. It keeps its line breaks and wraps long lines. In a 420px wide window `.document` doesn't scroll sideways.

Placement

5. A code cell's outputs start 12px below it and are 12px apart. The next cell starts 28px below them. A cell with nothing to show has no `.outputs`, and the gap after it stays 28px.
6. A page that is opened or reloaded later shows the same outputs.

Images and tables

7. An output shows as the first of these that it has: CSV, SVG, PNG, plain text. HTML never becomes part of the page. A value with HTML and plain text shows the plain text. A frame without columns also shows its plain text.
8. An image is an `img.output-image` with a 1px `--border` frame, at its own size and at most as wide as the column. Its `alt` is the value's plain text, or `Figure` if it has none. An SVG over 256 KiB shows too. The `src` is a `data:` URL of the output's type.
9. A DataFrame is a `table`. Its header row has the column names. Up to 60 rows all show. A longer one shows its first 10, then a row in `--fg-dim` that reads `… 140 more rows`. If the CSV arrives as a blob, only its first 256 KiB are drawn from, and that row reads `… more rows`. An index column without a name that counts 0, 1, 2 and so on is left out.
10. A table cell shows its value as text, markup included. A number with more than six decimals shows six, without zeros at its end: `5.005999999999999` reads `5.006`. A value over 50 characters shows 49 and `…`.
11. A table is in `--font-code` at `--size-code`, aligned left. Its header has weight 500 and a 1px `--border` line below. A wide one scrolls sideways in its own box.

Toolbar

12. Each image and each table has a toolbar row below it, at the right, visible without hover or focus. Its buttons are the quiet `Button`. An image has `copy`, then `png` and `svg` for the formats that it has. A table has `copy csv`, `copy md` and `save`. Text and errors have no toolbar.
13. On an image, `copy` puts the PNG on the clipboard, or the SVG's source if there is no PNG. `png` and `svg` save `figure.png` and `figure.svg`.
14. On a table, `copy csv` copies the CSV as the kernel sent it. `copy md` copies all rows as a Markdown table, with the columns shown and the values unrounded. `save` saves the CSV as `table.csv`.
15. After a copy worked, that button reads `copied` for 2 s.

Errors

16. An error shows its traceback in `--err`, or `ename: evalue` if it has none.
17. An error with a `hint` shows it under the traceback.
18. An error with an `install` offer shows the offer's message under the traceback, then an outline button `Install <package>`. The button sends `{ type: "install", package }`.
19. Once an `install` broadcast about that package arrives, its message takes the place of the offer's. While `installing`, the button reads `Installing <package>…` and is disabled. Once `installed`, it reads `Installed <package>` and is disabled. After `failed`, it reads `Install <package>` and works again.
20. An output that can't be read shows `An output could not be read (<reason>). Run the cell again.` in `--err`. The reason is the server's answer, e.g. `no such blob`.

## Files to touch
`packages/protocol/src/output.ts`: new. `joinStreams`, `asTerminal` and `chomp` move here from `export.ts`, and `errorText` from `run.ts`, all unchanged. The page and the report then follow one set of rules. The page depends only on this package.

`packages/protocol/src/index.ts`: export the four. The file comment says that it also has the rules for showing outputs as text. No message changes, so `PROTOCOL_VERSION` stays 2.

`packages/cli/src/export.ts`, `packages/cli/src/run.ts`: import them.

`packages/web/src/connection.ts`: add `readData(page: URL, data: OutputData): Promise<Blob>`.
- Inline text becomes a `Blob` of the output's type. A hash is fetched from `/api/blobs/<hash>?project=`, with the project from `page`, and gets the output's type with `slice`.
- It throws the message of AC 20, for a refusal and for a failed request.
- The server keeps `application/octet-stream`. No server file changes.

`packages/web/src/table.ts`: new. Plain functions.
- `tableOf(csv: string, cut: boolean): Table`, with `Table` as `{ header: string[]; rows: string[][] }`. It parses quoted fields with commas, doubled quotes and newlines. `cut` drops the last row, which may be half. It leaves out the index column of AC 9.
- `cellText(value: string): string` is AC 10.
- `markdownOf(table: Table): string` is AC 14. It writes `|` as `\|`, and a newline as a space.

`packages/web/src/outputs.tsx`: new. `Outputs({ cellId, store, send, read })`, where `read` is `(data: OutputData) => Promise<Blob>`. It renders `div.outputs`, with one `div.output` per output, or nothing.
- It reads its run with `useComputed`. All its props are stable. So neither a keystroke nor another cell's output draws it again.
- Key each output by the run's `seq` and its index.
- `shownOutputs(outputs): Output[]` joins streams, applies `asTerminal` and `chomp`, and drops what shows nothing. `shownData(data): OutputData | undefined` is AC 7. `lastLines(text): { text: string; earlier: number }` is AC 2. All three are exported for the tests.
- A component loads one `OutputData` in an effect and ignores an answer that comes after it is gone. For an image it makes the `data:` URL with `FileReader.readAsDataURL`.
- A toolbar button calls `read` again when it is pressed. Saving clicks an `<a download>` that points to an object URL, which is then revoked.

`packages/web/src/app.tsx`: a prop `read`. Wrap each `CodeCell` in a keyed `Fragment` with `Outputs` after it. The outputs are a sibling of `.cell`, so `code-cell.tsx`, the focus outline and the selectors of other scenes stay as they are.

`packages/web/src/main.tsx`: pass `read={(data) => readData(page, data)}`.

`packages/web/src/app.css`: the styles of AC 4, 5, 8, 11, 12 and 16. Add `.outputs + .cell` to the 28px rule. The toolbar's gap is `--space-8`, as a quiet button has 4px of padding on each side. Advice is in `--font-ui` with `white-space: pre-wrap`, as pip's errors have many lines. The wireframe's 12.5px becomes `--size-code`.

`DESIGN.md`, Cell anatomy: the toolbar row is below a figure or a table. Text has none.

`CLAUDE.md`:
- Layout: `packages/protocol` also has the rules for showing outputs as text.
- Decisions log, one **Outputs** entry dated 2026-12-11: a table is drawn from the CSV, as HTML may only run in the sandboxed iframe. Images are `data:` URLs, as an SVG's object URL opened in a tab of its own would run its scripts as the app. Printed text shows its last 1,000 lines, as each message draws it again.
- The file is over its limit, so shorten another entry by as much.

Tests: `packages/protocol/test/output.test.ts`, `packages/web/test/outputs.test.tsx` and `packages/web/test/table.test.ts` are new. `packages/web/test/connection.test.ts` and `packages/web/test/scenes.ts` change.

## Test plan
Write these first. `packages/cli/test/export.test.ts` passes unchanged, which shows that the move changed nothing.

Unit tests

| AC | File | Test | Asserts |
|---|---|---|---|
| 1 | protocol `output.test.ts` | `stream text shows as a terminal leaves it` | `asTerminal` of `progress\r50%\r100%\n`, `a\r\nb\n`, a colored word, and a bar that ends blank |
| 1 | protocol `output.test.ts` | `neighbouring streams are one, and other outputs part them` | `joinStreams` of stdout, stderr, a result, stdout |
| 16 | protocol `output.test.ts` | `an error shows its traceback, or its type and message` | `errorText` with and without entries |
| 1 | web `outputs.test.tsx` | `shown outputs leave out what shows nothing` | blank streams, data with only `text/html`, and an empty list are gone. Two streams come back as one |
| 2 | web `outputs.test.tsx` | `printed text keeps its last 1,000 lines` | 1,000 lines: `earlier` is 0. 3,000 lines: it is 2,000, and the text starts at line 2,001 |
| 7 | web `outputs.test.tsx` | `an output shows as its best type, and never as HTML` | each pair of the order, HTML with plain text, and the CSV `""\n` with plain text |
| 9 | web `table.test.ts` | `a table drops only a plain counting index` | `,a\n0,x\n1,y\n` drops it. A named index, one from 5, and two index columns stay |
| 9 | web `table.test.ts` | `quoted fields keep their commas, quotes and newlines` | one row with all three, and `cut` dropping a half row |
| 10 | web `table.test.ts` | `a cell shows six decimals and 50 characters` | `5.005999999999999`, `5.1`, `1e-05`, `1.2.34567890`, 50 and 51 letters |
| 14 | web `table.test.ts` | `a Markdown table escapes bars and joins lines` | the exact text |
| 8, 20 | web `connection.test.ts` | `readData gives an output's data its type, and says why it can't` | inline SVG, a blob fetched with the page's project, and a 404 `no such blob` |

New scenes in `packages/web/test/scenes.ts`, run in both themes. They use only the standard library, as `python3` may lack pandas. A class named `DataFrame` with `__module__ = "pandas"` and a `to_csv` passes for one. A `_repr_png_` can build a 480×320 PNG with `zlib` and `struct`. Run cells with `sendOps`, and wait for `idle` with `expectModeLine`.

`KEEP_FILES`, a new page script like `KEEP_SOCKET`, replaces `navigator.clipboard.writeText`, `navigator.clipboard.write` and `HTMLAnchorElement.prototype.click`. They keep what was copied or saved in `window`, so a shot never touches the owner's clipboard or folders.

Scene `outputs-text`
1. AC 1: a cell writes `\r0%`, `\r50%` and `\r100%` to stderr, then prints a red word. Its block reads `100%` and the word. A cell that only prints `\r \r` has no `.outputs`.
2. AC 3: a value with a `repr` of 300,000 letters shows all of them.
3. AC 2: a cell prints 3,000 numbered lines. The line above them has `2,000`, and the block starts at the 2,001st.
4. AC 5: a cell that prints and then ends in a value has two outputs. Check the 12px above and between them, and the 28px to the next cell, within 0.5px. The gap after the cell without outputs is 28px too.
5. AC 4: `expectStyle`, and `expectNoSidewaysScroll` at 420px.
6. AC 6: reload the page. The texts are the same. Leave the first cells in view.

Scene `outputs-images`, with `KEEP_FILES`
1. AC 8: a PNG value, and a value with a PNG and an SVG over 256 KiB. Every `naturalWidth` is above 0. Each `src` starts with `data:image/png` or `data:image/svg+xml`. `alt` is the `repr`. `expectStyle` gives the frame. An image 2,000px wide is 760px wide on the page.
2. AC 12: the buttons read `copy`, `png`, and `copy`, `png`, `svg`. `expectStyle` gives `--fg-dim`, `--size-small` and opacity 1. The last one ends at the column's right edge.
3. AC 13, 15: click each. What was copied is a PNG `Blob`. The saved names and first bytes fit. A value with only an SVG copies its source. The button reads `copied`, then `copy` again.

Scene `outputs-table`, with `KEEP_FILES`. This is the shot to compare with v2Notebook.
1. AC 9, 10: a frame of 150 rows, with `5.005999999999999` and `<b>setosa</b>` in the first one. The header has no index. There are 10 rows, then `… 140 more rows`. The first reads `5.006` and `<b>setosa</b>`, and no table on the page has a `b` element.
2. AC 9: a frame of three rows with an index named `species` shows that column, its three rows and no `more rows`. One over 256 KiB ends in `… more rows`.
3. AC 7: the frames' `_repr_html_` has an element with the id `injected`. The page has none. A value with that HTML and a `repr` shows the `repr`.
4. AC 12, 14, 15: the buttons' texts. `copy csv` and `save` give the exact CSV of the first frame. `copy md` gives 152 lines, and the first value is unrounded.
5. AC 11: `expectStyle`. At 420px a frame of 12 columns scrolls in its box, and `.document` doesn't. Back to 1280, at the top.

Scene `outputs-error`. A page script replaces `fetch` for `/api/blobs/` with an answer of 404 `no such blob`.
1. AC 16: a cell fails inside a function. Its block ends in `ZeroDivisionError: division by zero`, in `--err`.
2. AC 17: the notebook is `notes/demo.nb.py`, and `notes/helper.py` exists. `import helper` shows the hint about `notes/helper.py`, and no button.
3. AC 20: a PNG value shows the sentence with `no such blob`.

Scene `install-offer`, with `KEEP_SOCKET`. Four cells import four modules that don't exist, `nb_missing_a` to `nb_missing_d`.
1. AC 18: each block shows its offer and its button. Replace `window.nbSocket.send` with one that keeps what it gets. Click the first button: it kept the `install` of that package.
2. AC 19: dispatch `message` events on `window.nbSocket`, with `install` broadcasts: `installing` for the second, `installed` for the third, `failed` for the fourth. Check each message, label and `disabled`. Click the fourth: it sends again. Leave all four states for the shot.

Run: `tools/boxed.sh bun run shots` prints `34 shots, 0 problems`. Compare `outputs-table` and `outputs-images` with v2Notebook and v2NotebookDark. `bun run typecheck` and `bun test` pass.

## Out of scope
Narrower readings:
- The notes ask for a scene per install state. One scene shows all four side by side.
- The SVG note asks for an object URL. A `data:` URL shows the same image. An SVG opened from an object URL in its own tab would run its scripts with the app's origin, which core rule 7 forbids.
- "Quiet toolbar always visible" is read for images and tables. v2Notebook shows text without one, and text can be selected.
- `png` and `svg` save the image. The wireframe doesn't say what they do.

Left to other items:
- HTML, blob-backed too, which is `sandboxed-html`. It can use `readData`.
- The column menu, which is `column-actions`. `pin…` and the pin chip, which are `pins`. Versions and `compare`, which are `output-history`.
- Chips, and the mark on a stale output, which are `follow-ui`. The toolbar's actions in ⌘K, which are `minibuffer`.
- The size of a DataFrame's CSV, which is `csv-cap`.

Also left alone:
- Showing the rows that are left out, sorting, and column levels. The extra header lines of a `MultiIndex` show as rows.
- Text colors from ANSI codes, and escapes other than CSI. IDEAS.md has the second.
- A limit on a value's text, which is drawn once, and on what a run stores.
- Keeping the old output on screen until a new run prints something.
- Offering a package again after it was installed and then removed. Reloading the page does.
- Running the cell after an install. Core rule 6 forbids it.
- The output of scratch code.
- A background for transparent images.
- BACKLOG.md and IDEAS.md. The loop keeps them.

## Dependencies
None.
