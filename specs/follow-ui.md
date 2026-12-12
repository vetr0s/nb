# Follow mode UI

## Goal
When another program saves the notebook, the page already shows the new source, re-runs the changed cells and counts freshness in the mode line. What it lacks is the marker on each cell. DESIGN.md's cell anatomy says status chips sit above a code cell on the right, and `document-column` left them to this item. This change draws a `◆ stale` or `◆ order` `Chip` above each code cell that the store's `freshness` has in that state, and nothing above a fresh one. A new scene saves the file on disk while the page is open and checks the whole follow flow: the source and output update in place, the cells below get `◆ order`, an edit here gets `◆ stale`, and a run clears the chip. No Inbox note is tagged `[follow-ui]`.

## Acceptance criteria
"Token X" means the computed value equals that of `var(X)`. The notebook is `follow.nb.py`: c1 is markdown `# Follow`, c2 is `a = 1\na`, c3 is `b = a + 1\nb`, c4 is `c = b + 1\nc`. "The chips" means the texts of `.cell-code > .chip` in page order, each with the cell it is in.

1. With c2, c3 and c4 run and all fresh, the page has no `.cell-code > .chip`.
2. With focus in c4's editor, writing the file on disk with c2 as `a = 10\na` changes the open page without a reload. c2's editor shows `a = 10` and `a`, and c2's output reads `10`, as the server re-ran it.
3. After that save, the chips are `◆ order` in c3 and `◆ order` in c4. c2 has none. Each is a `Chip` with status `order`: color token `--keyword`, background token `--bg-keyword`, font token `--font-ui`, size token `--size-small`, radius token `--radius-chip`.
4. After that save, focus is still in c4's editor.
5. A chip doesn't add or remove children of `.document`. Its children's classes are the same list before the save and after it, so `.document > :nth-child(n)` still picks the same cell or outputs.
6. Placement: a chip's right edge is the right edge of its code block, within 0.5px. Its bottom is 4px above the block's top. Its top is 28px below the bottom of the element above the cell, here c2's `.outputs`. All within 0.5px.
7. Running c3 and c4 from another client makes them fresh. The page then has no `.cell-code > .chip`.
8. Writing the file again with c2 as `a = 20\na` brings back `◆ order` in c3 and c4.
9. Typing in c4's editor makes c4 stale. The chips are then `◆ order` in c3 and `◆ stale` in c4. The stale chip has color token `--warn` and background token `--bg-warn`.
10. `tools/boxed.sh bun run shots` exits 0 and prints `66 shots, 0 problems`. `follow-mode-*.png` shows c3 with `◆ order` and c4 with `◆ stale` above their blocks, as v2Notebook places them, in both themes.

## Files to touch
`packages/web/src/app.tsx`: a small `Freshness({ cellId, store })` component that reads `store.freshness.value.get(cellId)` and renders `<Chip status={state}>{state}</Chip>`, or null when the cell is fresh. Render it inside each `div.cell-code`, before `<Editor>`. It reads the signal in its own component, so a freshness change redraws that chip and not App's cell list. Inside the cell, it leaves `.document`'s children as they are, which AC 5 needs and which the `nth(n)` selectors of the existing scenes rely on.

`packages/web/src/app.css`:
- `.cell-code`: `position: relative`.
- `.cell-code > .chip`: `position: absolute`, `right: 0`, `bottom: calc(100% + var(--space-4))`, `font-family: var(--font-ui)`, `white-space: nowrap`. The cell sets the code font, which the chip must not take.
- `.cell + .cell-code:has(> .chip)` and `.outputs + .cell-code:has(> .chip)`: `margin-top: calc(var(--space-28) + var(--size-small) * var(--line-height) + var(--space-4))`, so 28px stay above the chip as in v2Notebook. A first cell's chip sits in the document's 56px top padding.

`packages/web/test/scenes.ts`: the `follow-mode` scene below, as `followFile`, and its entry in `SCENES` after `mode-line-narrow`.

`CLAUDE.md`, decisions log. Extend the **Freshness** entry with: `A cell's chip reads DESIGN.md's ◆ stale or ◆ order, not the wireframes' longer text. v2Editor's per-cell re-run lines are out, as no message says which runs an outside save started (2026-12-11).` Put the two markers in backticks. This logs the departure from v2Notebook and v2Editor, as the UI rules ask.

## Test plan
All in `packages/web/test/scenes.ts`, new scene `follow-mode`, function `followFile`, run in both themes by `bun run shots`. `NOTEBOOK(a)` is the notebook above with `a = ${a}` in c2. `CHIPS` is `[...document.querySelectorAll(".cell-code > .chip")].map((chip) => [chip.parentElement.dataset.cell, chip.textContent])`. `CHILDREN` is `[...document.querySelectorAll(".document > *")].map((child) => child.className)`.

1. AC 1: `openNotebook(view, "follow.nb.py", NOTEBOOK(1))`. `sendOps` runs c2, c3 and c4. `expectModeLine(view, "nb", "iris/follow.nb.py", "● 3 fresh", "uv · py3.12", "idle")`. `.outputs[data-cell=…] .output-text` read `1`, `2` and `3`. `CHIPS` is `[]`. Keep the value of `CHILDREN`.
2. AC 2 and 4: focus `editorOf("c4")` with `.focus()`, as `history-sidebar` does. Set `window.sameLoad = true`. `Bun.write` the file with `NOTEBOOK(10)`. `expectModeLine` with `● 1 fresh ◆ 2 order` and `⌁ following editor`. `expectCode(view, cellOf("c2"), ["a = 10\na"])`. c2's output reads `10`. `window.sameLoad` is `true`. `expectFocus(view, editorOf("c4"))`.
3. AC 3: `CHIPS` is `[["c3", "◆ order"], ["c4", "◆ order"]]`. `expectStyle` on `.cell-code[data-cell="c3"] > .chip-order` for color, background, font family, font size and border radius as AC 3 lists.
4. AC 5: `CHILDREN` equals the value kept in step 1.
5. AC 6: `expectGap(view, '.outputs[data-cell="c2"]', '.cell-code[data-cell="c3"] > .chip', 28)`. `expectGap(view, '.cell-code[data-cell="c3"] > .chip', cellOf("c3"), 4)`. The chip's `right` and the cell's `right` differ by at most 0.5.
6. AC 7: `sendOps` runs c3 and c4. `expectModeLine` with `● 3 fresh` and `⌁ following editor`. c3 and c4's outputs read `11` and `12`. `CHIPS` is `[]`.
7. AC 8: `Bun.write` the file with `NOTEBOOK(20)`. `expectModeLine` with `● 1 fresh ◆ 2 order`. c2's output reads `20`. `CHIPS` is `[["c3", "◆ order"], ["c4", "◆ order"]]`.
8. AC 9: `expectFocus(view, editorOf("c4"))`. Press End and type ` + 1`. `expectModeLine` with `● 1 fresh ◆ 1 stale ◆ 1 order`. `CHIPS` is `[["c3", "◆ order"], ["c4", "◆ stale"]]`. `expectStyle` on `.cell-code[data-cell="c4"] > .chip-stale` for color `--warn` and background `--bg-warn`. The scene ends here, for the shot.
9. AC 10: `tools/boxed.sh bun run shots` prints `66 shots, 0 problems`. Open both `follow-mode-*.png` and compare the chips with v2Notebook's stale and order cells.

Also run `bun test`, `python -m unittest discover kernel` and `bun run typecheck`.

## Out of scope
Narrower readings:
- "External edits appear live" already holds. `code-editing`, `markdown-editing` and `long-notebook` write the file and see the page change. The mode line's `⌁ following editor` and freshness counts exist too. This item adds only the per-cell chips and the scene.
- Chip text is DESIGN.md's `◆ stale` and `◆ order`. v2Notebook's `◆ stale · source changed since this output` and `◆ out of order · an earlier cell changed after this ran` are left out.
- Chips are plain status. They are not buttons and don't run the cell. v2Editor's `run? ⇧↵` hint is left out.

Departures from v2Editor, as no message carries the data:
- The per-cell lines `unchanged · skipped` and `changed in vim · re-ran · 0.6s`, and the `--bg-accent` fill on a cell an outside save changed.
- The mode line's `following vim`, `saved 14:33:05` and `re-ran 1 of 4`.

Departures from v2Notebook:
- The dashed left border on a stale cell's output. DESIGN.md's Don't list forbids left-border accents.

Left alone:
- Freshness rules, the server and the protocol. Markdown cells and cells that never ran are always fresh there, so they never get a chip.
- Staleness from a changed input file. The server already sends it. The scene makes a stale cell by typing, as input watches are unreliable on macOS until `input-watch` lands.
- What a restart or an idle stop does to freshness. That is `restart-freshness`.
- The `[audit-web]` notes on the width of `⌁ following editor` in a narrow window.
- `BACKLOG.md` and `IDEAS.md`. The loop keeps them.

## Dependencies
None.
