# Code editing

## Goal
Code cells become editable. Each one is a CodeMirror 6 editor that looks as v2Notebook does, with Python keywords and strings in Modus colors. Every change goes to the server at once, and the server saves it to the file. Typing never jumps or loses a letter, however late the server answers. The echo area says when an edit could not be saved, was refused, or met another change in the file. A cell reached with Tab shows its whole focus outline.

## Acceptance criteria

"Token X" means the computed value equals that of `var(X)`. The window is 1280×800.

Editing

1. A code cell is a `div.cell.cell-code` that holds an editor with the cell's source. The source's final newline adds no line: `a = 1\n` shows one line. An empty cell shows one empty line and can be typed into.
2. Each change the user makes sends one `edit` with the cell's id, its new source and `store.version`. The source is the editor's text plus a final newline, or `""` for an empty editor. The notebook file then has the change. Opening a notebook, moving the caret and receiving a change send nothing.
3. A page's own edits that come back from the server never change its editor. With every server message held back 300 ms, letters typed into the middle of a line stay in order, in the editor and in the file.
4. A `cellEdited` from another client, or a snapshot with a new source, updates the editor. While this page has edits of that cell on their way, another client's edit is not shown, as the page's own will replace it. A change from the file is shown even then. The server keeps the page's edit in a new cell below.
5. An incoming change replaces only the span that differs. Focus stays, and the caret stays at the same place in the text. ⌘Z doesn't undo it.
6. ⌘Z and ⌘⇧Z undo and redo the user's own edits of that cell, and the file follows. Enter after a line that ends in `:` indents by four spaces. Tab and Shift-Tab still move between cells.
7. Once `store.closed` is set, the text of a cell can be selected and not changed. An edit made then could not be saved.

Look

8. A code cell keeps its background, radius, font and size. Its text starts 14px from the left edge and 12px from the top. The focused one has a `1.5px` solid `--accent` outline, the others have none, and CodeMirror's own focus ring never shows. The caret is `--fg`. Selected text is `--fg` on `--bg-accent`. A long line scrolls inside its cell, and the cell is as tall as its text.
9. Keywords, `True`, `False` and `None` are `--keyword`. Strings are `--accent`. All other code, comments included, is `--fg`.
10. Tab or Shift-Tab to a cell shorter than the window shows the whole cell and its outline, above the mode line and below the alert if there is one.

Echo area

11. `saveError` shows until a save works.
12. A `rejected` message shows until this page sends its next operation.
13. A conflict shows as `cell 3 · <message>`, numbered and grouped as `unrecorded` notices are. A markdown cell's has no number. It goes when its cell does.
14. The order is the kernel's message, `saveError`, `rejected`, then notices about cells. No text shows twice.

## Files to touch
`packages/web/package.json`, `bun.lock`: the packages under Dependencies.

`packages/web/src/edits.ts`: new. Plain functions without CodeMirror, so they are tested without a DOM.
- The text an editor shows for a source: `\r\n` and `\r` become `\n`, then one final `\n` is dropped. And the source for a text, as in AC 2.
- The one span in which two texts differ, as a CodeMirror change: skip the common start, then the common end.
- What to do with a source from the server (AC 3, 4). It keeps `sent`, this page's sources that haven't come back, and the server's last source and version. The first rule that fits decides:
  1. The version is new, so this is a snapshot and not an edit that comes back. If the source differs from the server's last one, the file changed the cell: empty `sent` and take the source. Otherwise, keep `sent` and the editor's text.
  2. The source is in `sent`. Drop it and all before it. Keep the editor's text.
  3. `sent` is empty. Take the source.
  4. Otherwise, keep the editor's text.

`packages/web/src/code-cell.tsx`: new. `CodeCell({ cell, store, send })` mounts an `EditorView` in its div and destroys it on unmount.
- It applies a new `cell` in a layout effect. A plain effect runs after paint, so a keystroke could go out with the new `version` and the old text, and overwrite the file's change.
- A source it takes is dispatched with `Transaction.remote` and without history. The update listener sends all other changes.
- Extensions: `history`, `defaultKeymap`, `historyKeymap`, `python()`, `indentUnit` of four spaces because CodeMirror's default is two, a `HighlightStyle` for AC 9, `aria-label` `Code cell`, `EditorState.readOnly` in a compartment for AC 7, and a `cursorScrollMargin` as wide as a line's padding, so Home shows AC 8's 14px again. Without `drawSelection`, the browser draws the caret and the selection.

`packages/web/src/connection.ts`: add `send(store, ws, op)`. It clears `store.rejected` and sends the op as JSON. `connect` stays as it is.

`packages/web/src/store.ts`: comments only. The connection now clears `rejected` too.

`packages/web/src/main.tsx`, `packages/web/src/app.tsx`: pass `send` down, and render `CodeCell` in place of the `pre`.

`packages/web/src/app.css`:
- `.cell-code` loses its padding and `overflow-x`, and its outline moves to `:focus-within`. The padding goes to `.cm-content` and `.cm-line`, so a click at a cell's edge reaches the editor. Override CodeMirror's font, focus ring and caret color here, and add `::selection`.
- `.document` gets `scroll-padding-block: var(--space-28)`. With an alert, its top is `calc(var(--space-56) + var(--space-28))`, which is taller than the alert's two lines.
- Chrome probably reveals only the caret of an editor that Tab focuses. If the scene fails for that reason, call the cell's `scrollIntoView({ block: "nearest" })` on Tab's `keyup`. Not on `focus`, as a click would then move the text under the pointer.

`packages/web/src/status.tsx`: `notices` covers AC 11 to 14.

`packages/web/test/edits.test.ts`: new. `packages/web/test/connection.test.ts`, `packages/web/test/status.test.tsx`, `packages/web/test/scenes.ts`: the tests below.

`CLAUDE.md`: add `@lezer/highlight` to the `@codemirror/*` row before installing it. Add one decision: an editor shows the server's text only when none of its own edits are on their way, as a late echo would undo typing. Tab moves between cells, and completion is left out. The file is at 173 lines, so shorten another entry by as much.

## Test plan
Write the tests first. Scenes run in both themes.

Unit tests
- AC 1, 2: edits.test.ts, `an editor shows a source without its final newline, and writes it back with one`. Cases: `""`, `"a\n"`, `"a"`, `"a\n\n"`, `"a\r\nb\r\n"`.
- AC 3: edits.test.ts, `a page's own edits coming back leave its text alone`. Send `x`, `xy`, `x`, and receive all three, then receive only the last.
- AC 4: edits.test.ts, `another client's edit is taken, unless an own edit is on its way`, `a change in the file is taken even then, and one elsewhere in the file is not`, and `a snapshot is never an own edit coming back, even with the source of one`.
- AC 5: edits.test.ts, `a change covers only the span that differs`. Cases: equal texts, an insert, a delete, a replacement, `aa` to `aaa`. Each change applied to the first text gives the second.
- AC 12: connection.test.ts, `send sends an operation and forgets the last refusal`.
- AC 11 to 14: status.test.tsx, `a failed save shows until one works`, `a refusal shows until it is forgotten`, `a conflict names its cell until that cell goes`, and `notices come in order, each once`. The last one has all kinds at once, and a refusal with the kernel message's text. The conflict test covers two cells with one message and a markdown cell.

New scene `code-editing`. It wraps `WebSocket` as `KEEP_SOCKET` does, and delays the page's `message` events by 300 ms. Its notebook has a marker with extra spaces, which any save would rewrite, then `import math` and `radius = 2  # cm`, then an empty cell.
1. AC 1: the lines of each `.cm-content`, with one empty line for the empty cell.
2. AC 2: click into the cell and move the caret. The file is still byte for byte the same.
3. AC 3, and the backlog item's criterion: put the caret after `radius` and type `_of_the_circle`, 60 ms per letter. The editor and the file both have `radius_of_the_circle = 2`. Wait out the delay and check again.
4. AC 6: type `if radius:`, Enter and `pass` on a new line. The file has `    pass`. ⌘Z until it is gone from the file, then ⌘⇧Z brings it back.
5. AC 2, 5: put the caret in the middle of a line. Change `import math` to `import math, sys` on disk, with the marker's extra spaces back. The editor shows it and keeps focus, and the file stays as written. The next letter lands at the caret's old place in the text. ⌘Z until `pass` is gone too. `, sys` stays.
6. AC 2: that letter made no new cell, which an edit with an old `version` would.
7. AC 4: another tab edits the empty cell with `sendOps`, and the editor shows it.
8. AC 9: the comment is `--fg`. AC 8: select a word, and its `::selection` style is as listed. Leave the cell focused.

New scene `edit-notices`, on two cells `a = 1` and `b = 2`, with `KEEP_SOCKET`. After each step, `expectTexts` on `.toast`.
1. AC 13: change the second cell on disk, then `sendOps` an edit of it with version 0. The conflict shows with `cell 3 · `.
2. AC 12: send an edit of a cell `c99` from `window.nbSocket`. The refusal shows above the conflict.
3. AC 11, 12: type `# %%` on a new line of the first cell. The refusal goes, and the save error shows. Backspace: the save error goes.
4. AC 14: type `%` and repeat step 2. All three show in order. Leave them for the shot.

New scene `tab-through`, on 40 one-line code cells and then one of 6 lines, with `KEEP_SOCKET`. AC 10: focus the first cell and Tab to the last. After each Tab, the focused cell with 1.5px around it is inside the window and above the mode line. Shift-Tab halfway back with the same check. Close the socket, scroll the next cell back partly under the alert, and Shift-Tab to the first cell: each is also below the alert. End on a cell right under the alert.

Changed scenes
- `document-column`. AC 1: `div.cell-code`, with a helper that joins a cell's `.cm-line` texts. AC 6: the click and Tab checks, on `:focus-within`. AC 8: every style listed. AC 9: `import`, `as` and `True` are `--keyword`, `"data/iris.csv"` is `--accent`, and `df` is `--fg`.
- `long-notebook`. AC 8: the sideways scroll is now `.cm-scroller`'s, and End then Home leaves it at 0. AC 5: focus survives the cell added on disk.
- `connection-lost`. AC 7: after the alert, click a code cell and type. Its text stays the same, and it has `aria-readonly="true"`.

Run: `tools/boxed.sh bun run shots` prints `22 shots, 0 problems`. Compare `document-column` with v2Notebook and v2NotebookDark.

## Out of scope
- Completion and help. The Inbox note on `kernel.ts:36` asks for that decision. No wireframe shows them, and they need operations of their own. Nothing calls `inspect` until then, so the two notes on it wait too. Merging deletes all three. The one on annotations is already in IDEAS.md, so the sde reports the other two as `[standalone]` follow-ups.
- More syntax colors. Modus also has them for comments, function names, builtins and types. v2Notebook shows only AC 9's, and DESIGN.md has no tokens for the rest. Modus's comment color, `--fg-dim`, is 6.3:1 on a code cell in Operandi and 5.8:1 in Vivendi, below the 7:1 rule.
- The contrast of strings. DESIGN.md sets `--accent` on `--bg-dim`, which is 6.9:1 in Vivendi. The sde reports it as a follow-up.
- Running, adding, moving and deleting cells. They come with `minibuffer`. Until then ⇧↵ adds a line.
- Tab as indent. ⌘] and ⌘[ indent. Tab already moves between cells, and keyboard users would get stuck.
- Editing prose, which is `markdown-cells`.
- Dismissing a conflict. Deleting its cell or reloading the page removes the notice, as the store already does.
- Line numbers, closing brackets, search and wrapping.
- Keeping `\r` line ends in a file that mixes them. Editing a cell writes `\n` there.
- Mounting only the editors in view. CodeMirror draws only part of a cell much taller than the window, so the browser's ⌘F can miss the rest.
- Moving the alert. The `[audit-web]` notes have it.
- BACKLOG.md and IDEAS.md. The loop keeps them.

## Dependencies
All in `packages/web`.
- `@codemirror/state`, `@codemirror/view`, `@codemirror/commands`, `@codemirror/language` and `@codemirror/lang-python`. The backlog item and CLAUDE.md name `@codemirror/*`.
- `@lezer/highlight`. A `HighlightStyle` needs its `tags`, which no `@codemirror` package exports. `@codemirror/language` already depends on it, so it adds no code.
