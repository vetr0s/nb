# Document column

## Goal
The page shows the notebook. Today it connects to the server and fills the store, but renders no cells. This change renders each cell in order in one centered column, 28px apart. Code cells are `--bg-dim` blocks with an accent outline when focused. Prose cells are plain text for now. The mode line moves to the bottom of the window, as the Inbox note on `app.css:12` asks. Later web items build editing, markdown, outputs and chips on this column.

## Acceptance criteria

"Token X" means the computed value equals that of `var(X)`. The window is 1280×800 unless a criterion says otherwise.

Cells

1. The page shows one `.cell` per entry in `store.cells`, in that order, as children of `.document`. A code cell is a `pre.cell.cell-code`. A markdown cell is a `div.cell.cell-prose`. Its text is the cell's `source`, unchanged and as plain text. `iris.nb.py` shows four cells in file order, including the last one, which is marked `hide`.
2. Each cell starts 28px below the end of the one before it.
3. Each cell is 760px wide and centered in the window. In a 420px wide window, each cell starts 20px from the left edge of `.document` and ends 20px from the right edge of its content area, not counting a scrollbar.
4. A code cell has background `--bg-dim`, text `--fg`, radius `--radius-control`, padding 12px × 14px, and font `--font-code` at `--size-code` with line height `--line-height`. It is drawn in the self-hosted JetBrains Mono.
5. A prose cell has no background, text `--fg`, and font `--font-ui` at `--size-prose` with line height `--line-height`. It is drawn in the self-hosted Inter. It keeps the source's line breaks and wraps long lines. A word wider than the column breaks.
6. Tab moves focus through the code cells in order, and a click on one focuses it. The focused code cell has a `1.5px` solid `--accent` outline. The others have none.
7. A code line wider than its cell scrolls sideways inside that cell. `.document` and the page never scroll sideways. Every cell is as tall as its text, however long the notebook.

Shell: the Inbox note

8. The bottom of the mode line is the bottom of the window, for a notebook shorter than the window and for one longer. Only `.document` scrolls. Scrolled to the end, it shows the last cell 40px above the mode line.
9. The mouse wheel over the empty margin beside the column scrolls the notebook.

Live changes

10. When the file gains a cell above the focused one on disk, the new cell appears in its place, and the focused cell keeps focus.
11. When the connection drops while the notebook is scrolled down, the alert from `store.closed` is inside the window, and no cell covers it. Before this change the page had nothing to scroll, so the alert was always in view.

## Files to touch
`packages/web/src/app.tsx`: after the alert, map `store.cells.value` to the two elements of AC 1. Use `key={cell.id}`, so a cell that moves keeps its element and focus (AC 10). The `pre` gets `tabIndex={0}`. This is a few lines, so it needs no component file.

`packages/web/src/app.css`:
- `.shell`: `height: 100vh` in place of `100%`.
- `.document`: delete `width`, `max-width`, `margin` and `box-sizing`, so the scrolling area spans the window (AC 9). Keep the padding.
- `.document > *`: `box-sizing: border-box`, `max-width: var(--column-width)`, `margin-inline: auto` and `overflow-wrap: break-word`. The last one covers prose (AC 5) and a long path in the alert (AC 7).
- `.cell`: block margins 0. `.cell + .cell`: `margin-top: var(--space-28)`. Keep block layout. In a flex or grid column of fixed height, a `pre` that scrolls sideways shrinks to its padding (AC 7).
- `.cell-code`: the styles of AC 4, plus `overflow-x: auto`. The 14px comes from DESIGN.md and has no token. `.cell-code:focus`: the outline of AC 6.
- `.cell-prose`: `white-space: pre-wrap`.
- `.document [role="alert"]`: add `position: sticky`, `top: calc(-1 * var(--space-56))` and `background: var(--bg)` (AC 11). A sticky `top` counts from inside the padding, so `0` would leave cells showing above the alert.

`packages/web/test/scenes.ts`: the scenes in the test plan. Delete `SPECIMEN` and its `shortcut:` comment, as it overwrites the cells. Update the file comment: `long-notebook` and `connection-lost` open notebooks of their own.

## Test plan
All tests are scenes in `packages/web/test/scenes.ts`, run in both themes. Write them before the code. Three are added, and `document-column` replaces `shell` and `fonts`. `open-failed` gains a check. `primitives` stays as it is.

New scene `document-column`, on `iris.nb.py`. It is the shot to compare with v2Notebook. Steps, in order:

1. AC 1: after `connected(view)`, `expectTexts` on `.document > .cell` gives the four sources in file order. Each source ends in `\n`. `.document > div.cell-prose` matches the first one only, and `.document > pre.cell-code` the other three.
2. AC 2: for each pair of neighbours, the next cell's top minus the previous one's bottom is 28, within 0.5px.
3. AC 3: every `.cell` has left 260 and width 760, from `getBoundingClientRect`.
4. AC 4: `expectStyle` on `.cell-code` for every style listed, with `font-size` before `line-height`. After `document.fonts.ready`, `expectFont(view, ".cell-code", "JetBrains Mono")`.
5. AC 5: `expectStyle` on `.cell-prose`, with `white-space: pre-wrap`. `expectFont(view, ".cell-prose", "Inter")`. Keep the old `fonts` check that `.mode-line` is in JetBrains Mono.
6. AC 8, short notebook: the bottom of `.mode-line` equals `innerHeight`.
7. AC 6: click the second code cell. `.cell-code:focus` is that cell. Tab moves focus to the third, which reads `fig = df.plot.scatter(…)`. `expectStyle` on `.cell-code:focus` for the outline, and on `.cell-code:not(:focus)` for `outline-style: none`. Leave it focused for the shot, as v2Notebook does.

New helper `openNotebook(view, name, source)`: writes `source` to `<name>-<theme>.nb.py` in the project folder, navigates to it and calls `connected`. The folder is the `project` parameter of `view.url`. The theme is `document.documentElement.dataset.theme`. One file per theme means one server session per shot, so no shot sees another's edits.

New const `LONG`, a notebook with three cells: a markdown cell with one 200-letter word, a code cell with one 200-character line, and a code cell with 60 short lines.

New scene `long-notebook`, on `LONG`. Steps, in order:

1. AC 7: the first `.cell-code` has `scrollWidth > clientWidth`. `.document` has `scrollWidth === clientWidth`. Every `.cell` has `scrollHeight === clientHeight`. The last one is over 1200px tall.
2. AC 5: the `.cell-prose` is 760px wide and over one line tall, with `scrollWidth === clientWidth`.
3. AC 3: set the window to 420×800 with `Emulation.setDeviceMetricsOverride`. Every `.cell` has left 20 and right `.document.clientWidth - 20`. `.document` still has `scrollWidth === clientWidth`. Set it back to 1280×800.
4. AC 9: send a CDP `mouseWheel` at x 20, y 400 with a positive `deltaY`. `.document.scrollTop` becomes greater than 0.
5. AC 10: focus the first code cell. Write the file again with a code cell `# Added above` before the rest. Wait for four `.cell`. The first reads `# Added above`. `.cell-code:focus` is still the cell with the long line. A markdown cell would not do: without keys, Preact still pairs the `pre` elements by type. The new cell holds only a comment, so running it does no harm.
6. AC 8, long notebook: scroll `.document` to the end. The bottom of `.mode-line` equals `innerHeight`. The last cell's bottom is 40 above the mode line's top, within 0.5px. The page itself has not scrolled: `document.documentElement.scrollHeight` equals `innerHeight`. Leave it there for the shot.

New scene `connection-lost`, on `LONG`. AC 11. Before navigating, wrap `WebSocket` with CDP `Page.addScriptToEvaluateOnNewDocument`, so the scene can reach the page's `/ws` socket. Vite's own socket must not be mistaken for it. Scroll `.document` to the end, close the socket from the page, and wait for `.document [role=alert]`. Its text starts with `Lost the connection`. Its top is the window's top, and its bottom is above the mode line. `document.elementFromPoint` at its center is the alert. `expectStyle` gives it background `--bg`.

`open-failed`, on a missing file with a 134-character name without hyphens. After the existing checks, AC 7: `.document` has `scrollWidth === clientWidth`. AC 8, empty page: the bottom of `.mode-line` equals `innerHeight`.

Run: `tools/boxed.sh bun run shots` exits 0 and prints `10 shots, 0 problems`. Open `document-column-*.png` and compare the column, the code blocks, the outline and the mode line's place with v2Notebook. `bun run typecheck` and `bun test` pass.

## Out of scope
- "Scene matches `v2Notebook`" is read as the column, the order and spacing of cells, the code blocks, the focus outline, and the mode line at the bottom. The rest of that wireframe belongs to open items that depend on this one or come after it: `markdown-cells`, `code-editing`, `outputs`, `follow-ui`, `var-hints`, `mode-line`, `minibuffer` and `scratch`.
- Rendering markdown. Until `markdown-cells`, prose shows its source, so the title reads `# Iris quick look`. Parsing headings here would be thrown away.
- Showing runs. The store's `runs`, `freshness`, `vars` and `conflicts` stay unused.
- Sending ops. specs/ws-client.md says `document-column` builds edits, but nothing edits until `code-editing`.
- Focusable prose cells. They get focus when they become editable.
- Cells with no text. A blank code cell is only its padding, and a blank prose cell only its gap. The items that make cells editable give them a line.
- Scrolling by key before anything has focus. One Tab or click puts focus in the column.
- Rendering only the visible part of a very long notebook.
- The wireframe's 24px side padding. It is not on DESIGN.md's scale, so the column keeps `--space-20`.
- CLAUDE.md, DESIGN.md and BACKLOG.md. No dependency, command or token changes, and the loop ticks the item and removes its note.

## Dependencies
None.
