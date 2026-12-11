# Minibuffer

## Goal
⌘K opens the minibuffer at the bottom of the page. It lists what the user can do to the notebook and the kernel, with each action's shortcut. Until now the web app could not run, add, move or delete a cell, or stop or restart the kernel. `code-editing` and `scratch` left those to this item. The minibuffer acts on the cell that had focus and says so on its `ACTING ON` line. ⇧↵ runs a cell and ⌘⇧P opens its pin dialog without opening the minibuffer. The echo area gets the hint line from v2Notebook, so a new user finds ⌘K. The `Minibuffer` primitive gets the fixes from the `[minibuffer]` Inbox notes: shortcuts are set in `--font-code`, long labels end in an ellipsis, a narrow window keeps every line whole, and focus goes back on close only if nothing else took it.

## Acceptance criteria

"Token X" means the computed value equals that of `var(X)`. "⌘" means Meta on macOS and Ctrl elsewhere, as CodeMirror's `Mod` does. Cells count code cells from 1, as `nb run --cell` does. "First" and "last" count all cells, prose included.

Opening and closing

1. With focus in code cell 2's editor, ⌘K opens the minibuffer and prevents the browser's default. `.shell` then ends in `.minibuffer`: the completions, the mode line, then the input row, whose bottom is the window's. The echo area is gone. The combobox has focus and is empty. The completions start with `ACTING ON · cell 2`.
2. With focus inside a code cell's outputs, such as its `pin…` button, the minibuffer acts on that cell too. With focus anywhere else, there is no `ACTING ON` line, and only the commands that need no cell are listed.
3. Escape closes it. The mode line and the echo area come back, and cell 2's editor has focus again. ⌘K while it is open gives its combobox focus and changes nothing else.
4. Choosing a command, by Enter or a click, closes the minibuffer first and runs the command once it has unmounted. Focus goes back to where it was on open, unless it left the minibuffer before. Example: open on cell 2, click cell 3's editor, then click `Run cell`. Cell 2 runs and cell 3's editor keeps focus. A shortcut pressed while the minibuffer is open also closes it before its command runs.
5. While a dialog is open, the app's shortcuts do nothing. ⌘K in the pin dialog opens no minibuffer.
6. While an HTML output has focus, ⌘K opens nothing, as the key goes to the output's own page. Tab leaves the output, and ⌘K then opens the minibuffer.

Commands

7. The options, in this order, each only when its condition holds:

   | Label | Keys | Hint | Listed when | Sends or does |
   |---|---|---|---|---|
   | `Run cell` | `⇧↵` | | a cell is acted on | `run` of that cell |
   | `Insert code cell below` | | | always | `insert` of an empty code cell after that cell. Without one, after the last cell. In an empty notebook, `after: null` |
   | `Delete cell` | | | a cell is acted on | `delete` of that cell |
   | `Move cell up` | | | the cell isn't first | `move` after the cell two above it, or `after: null` |
   | `Move cell down` | | | the cell isn't last | `move` after the cell below it |
   | `Pin output to file…` | `⌘⇧P` | | the cell's outputs have a `pin…` button | opens the dialog of the last one, as a click on it does |
   | `Promote latest scratch entry` | | | Scratch has an entry | `promote` of the newest entry |
   | `Interrupt kernel` | | | always | `interrupt` |
   | `Restart kernel` | | `loses variables` | always | `restart` |

   "Always" means once the snapshot has arrived and while `closed` is unset. Before the snapshot, and once `closed` is set, nothing is listed and the hint reads `0 matches · ↑↓ · ↵ run · esc`. A cell that was acted on and is then deleted counts as none.
8. Typing keeps the options whose label contains the text, ignoring case. `move` leaves `Move cell up` and `Move cell down`, and the hint reads `2 matches · ↑↓ · ↵ run · esc`.
9. The keys work without the minibuffer. ⇧↵ in a code cell's editor runs that cell and adds no line to it. ⌘⇧P in a code cell whose output has `pin…` opens that dialog. A key whose command isn't listed for the focused place does nothing and reaches the page as before. A key with Alt held, or with the other one of Meta and Ctrl, matches no command.
10. After `Move cell up` or `Move cell down`, the moved cell's editor has focus. After `Insert code cell below` and `Run cell`, the acted-on cell's editor keeps focus. After `Pin output to file…`, from the minibuffer or by ⌘⇧P, the dialog's path field has focus, and Escape leaves focus on that output's `pin…` button.
11. Each command's effect reaches the file or the kernel: a move changes the cells' order in the file, an insert adds an empty cell there, a delete removes it, a promote adds the entry's code as the last cell and removes the entry, an interrupt ends a running cell with the kernel `idle`, and a restart brings the kernel back to `idle`.

Looks

12. An option's keys are in `--font-code` and its hint in `--font-ui`. Both are `--fg-dim` at `--size-small`, and `--fg` on the selected option. The gallery's `⌘⇧P`, `⌘⇧H` and `⌘⇧T` are keys. Its `inserts code` and `on` are hints.
13. In a 1280×400 window the completions scroll inside themselves, and the input row's bottom stays the window's. ArrowUp from the first option selects the last, and the last is then fully inside the completions' box.
14. In a 360px wide window each option is one line. A label too long for it is cut with an ellipsis, while its keys or hint stay whole. The input row's `⌘K ›` and its hint each stay on one line, and the input gives way. Neither the minibuffer nor the page scrolls sideways.
15. While the minibuffer is closed, the echo area is always there. Its first child is `p.echo-hints` with the spans `⌘K commands` and `⇧↵ run`, in `--fg-dim` at `--size-small`. Messages follow below it as before. The echo area's bottom is the window's, and the mode line's bottom is the echo area's top.

Primitives

16. The menu also gives focus back only if nothing else took it. In the gallery, with the minibuffer open: click `petal_length ▾`, click the combobox, then click `Plot histogram`. The toast reads `selected · Plot histogram` and the combobox keeps focus. This and AC 4 replace the unconditional return in ui-primitives AC 9 and 12.

Scenes

17. `tools/boxed.sh bun run shots` exits 0 and prints `44 shots, 0 problems`. `minibuffer-operandi.png` and `minibuffer-vivendi.png` match v2Minibuffer, apart from the departures under Out of scope.

## Files to touch
`packages/web/src/commands.ts`: new. Plain functions of the store, so they can be tested without a DOM:
- `interface Command { label: string; keys?: string; hint?: string; run: () => void }`.
- `commands(store, send, cellId, pin?)` returns the AC 7 list. `cellId` is the acted-on cell or null. `pin` is given only when that cell's outputs have a `pin…` button, and it opens that dialog.
- `actingOn(store, cellId)` returns `cell 2`, or undefined for null or a cell that isn't a code cell in the store.
- `matching(commands, query)` filters as in AC 8.
- `keysOf(event, mac)` turns a key event into the AC 7 notation, such as `⌘⇧P` or `⇧↵`, or null for AC 9's Alt and other-modifier cases. Letters compare ignoring case. It takes only `key`, `metaKey`, `ctrlKey`, `altKey` and `shiftKey`, so a test can pass a plain object.

`packages/web/src/status.tsx`: Status owns the minibuffer, so opening it doesn't render the document again. Its state is `open`, `query` and the acted-on cell id. One `keydown` listener on `window`, in the capture phase, so CodeMirror never sees ⇧↵ and keeps no Shift-Enter newline:
- It skips IME composition and events from inside a `dialog`.
- ⌘K opens the minibuffer, or focuses its combobox if open. The acted-on cell is `document.activeElement?.closest("[data-cell]")`.
- From inside `.minibuffer` it handles only ⌘K.
- Elsewhere it builds the commands for the focused place and runs the one whose `keys` equal `keysOf(event)`, with `preventDefault` and `stopPropagation`. Mac means `/Mac/.test(navigator.platform)`.

All runs go through one function. If the minibuffer is open, it closes it, keeps the command in a ref, and runs it in a layout effect that follows the close. Otherwise it runs it at once. That is the fix of the `dialog.tsx:19` note. The `pin` function finds the last `[aria-haspopup=dialog]` in `.outputs[data-cell="<id>"]` and clicks it. While closed, it renders the mode line and the echo area with `p.echo-hints` first. While open, it renders `<Minibuffer>` with the mode line as its child, `keys` and `hint` from each command, and `actingOn`. Update the file comment.

`packages/web/src/app.tsx`: pass `send` to `Status`.

`packages/web/src/code-cell.tsx`: `data-cell={cell.id}` on the cell's div. If Preact's reorder takes focus from a moved editor, give it back. AC 10 decides. One way is to note in a layout effect whether the editor had focus and refocus it after a move.

`packages/web/src/outputs.tsx`: `data-cell={cellId}` on `.outputs`.

`packages/web/src/ui/use-focus.ts`: `useFocus(ref, within)`. On unmount it gives focus back only if `document.activeElement` is inside `within` or is `body`. Fix the comment.

`packages/web/src/ui/minibuffer.tsx`: `MinibufferOption` gains `keys?: string`. An option renders its label, then `span.minibuffer-option-hint` if it has a hint, then `span.minibuffer-option-keys` if it has keys. `useFocus(input, root)`, with a ref on `div.minibuffer`. A layout effect scrolls the selected option into view with `block: "nearest"`.

`packages/web/src/ui/menu.tsx`: `useFocus(first, root)`, with a ref on `div.menu`.

`packages/web/src/ui/ui.css`:
- `.minibuffer`: `flex-shrink: 0`.
- `.minibuffer-completions`: `max-height: 50vh` and `overflow-y: auto`.
- `.minibuffer-option-label`: `min-width: 0`, `overflow: hidden`, `text-overflow: ellipsis`, `white-space: nowrap`.
- `.minibuffer-option-keys`: as `.minibuffer-option-hint`, plus `font-family: var(--font-code)`. Both get `flex-shrink: 0` and `white-space: nowrap`. The selected option's rule covers keys too.
- `.minibuffer-input > label` and `.minibuffer-hint`: `flex-shrink: 0` and `white-space: nowrap`.

`packages/web/src/app.css`: `.echo-hints` is a flex row with `gap: var(--space-16)`, `margin: 0`, `--fg-dim` and `--size-small`.

`packages/web/test/gallery.tsx`: `COMMANDS` gives `⌘⇧P`, `⌘⇧H` and `⌘⇧T` as `keys` and the rest as `hint`.

`packages/web/test/commands.test.ts`: new. The tests below.

`packages/web/test/scenes.ts`: the scenes below, the helpers they need, and the file comment.

`CLAUDE.md`, decisions log. The file is 188 lines, so extend entries and add at most one:
- **Mode line**: drop "and the hints for the minibuffer".
- **Scratch**: replace "until there is a minibuffer" with: the minibuffer promotes only the latest entry, so its labels hold no code.
- **Outputs**: add that the app's shortcuts don't reach an HTML output with focus and none are forwarded, as its scripts could send them too. Tab leads out.
- New `**Minibuffer** (2026-12-11)**:**`: it lists the ops a client sends, plus pin and promote. Copy, save and install stay on their buttons, which Tab reaches. A command runs once the minibuffer has closed, so the focus it sets stays. Delete and Restart ask nothing, as only a typed choice reaches them.

## Test plan
`packages/web/test/commands.test.ts`, on a store fed with `applyBroadcast` as in status.test.tsx. The cells are c1 code, c2 md, c3 code and c4 code. `send` pushes into an array.
- AC 7: `a cell in the middle gets every cell command, in order`. For c3, the labels, keys and hints equal AC 7's table without the pin and promote rows. With a `pin` function, `Pin output to file…` with `⌘⇧P` comes after `Move cell down`, and its `run` calls `pin`.
- AC 7: `the first cell can't move up and the last can't move down`. c1 has no `Move cell up`. c4 has no `Move cell down`.
- AC 2 and 7: `without a cell, only the commands that need none`. For null, and for c3 after `cellDeleted` of c3: `Insert code cell below`, `Interrupt kernel`, `Restart kernel`.
- AC 7: `scratch entries add a promote of the newest`. Two entries give `Promote latest scratch entry` before `Interrupt kernel`, and its `run` sends `promote` of the second entry's id.
- AC 7: `each command sends its op`. For c3, `run` sends `{ type: "run", cellIds: ["c3"] }`. Insert sends `insert` after c3 with kind `code` and source `""`. Delete sends `delete` of c3. Move up sends `move` after c1, and for c3 in `c1, c3, c4` after null. Move down sends `move` after c4. Interrupt and restart send theirs. Insert without a cell goes after c4, and in a snapshot with no cells after null.
- AC 7: `nothing is listed before the snapshot or once closed`. A new store, and a store after `openFailed`, list nothing.
- AC 1: `acting on names the code cell's number`. c3 is `cell 2`. c2, null and an unknown id give undefined.
- AC 8: `matching ignores case`. `move` and `MOVE` keep both moves. `""` keeps all. `zz` keeps none.
- AC 9: `keys read as the minibuffer shows them`. On mac, Meta+`k` is `⌘K`, and Meta+Shift+`p` and `P` are both `⌘⇧P`. Shift+Enter is `⇧↵`. Ctrl+`k` isn't `⌘K`. Elsewhere, Ctrl+`k` is `⌘K` and Meta+`k` isn't. Alt+Shift+Enter gives null.

`packages/web/test/scenes.ts`. A helper presses a chord with CDP `Input.dispatchKeyEvent`, as `pressUndo` does, using Meta on macOS and Control elsewhere. Another opens `palette.nb.py` after writing `pictures.py` from `PICTURES`. Its code cells are `a = 1`, `from pictures import Picture\n\nPicture(480, 320)` and `b = 2`. It runs all three and waits for `idle`.

New scene `minibuffer`, in both themes:
1. AC 15: the echo area holds only `p.echo-hints` with `⌘K commands` and `⇧↵ run`. Check its styles, and the updated `expectModeLineAtBottom`.
2. AC 1 and 12: click cell 2's editor and press ⌘K. The combobox has focus with value `""`. There is no `.echo-area`. `.shell > .minibuffer` has the completions, `footer.mode-line` and `.minibuffer-input`. The input row's bottom is `innerHeight`. `.minibuffer-acting-on` reads `ACTING ON · cell 2`. The labels and the last spans equal AC 7 for cell 2, pin included and promote left out. `expectStyle` on `.minibuffer-option-keys` for `--font-code` and on `.minibuffer-option-hint` for `--font-ui`.
3. AC 3: Escape. `.minibuffer` is gone, the hints are back, and cell 2's editor has focus.
4. AC 3 and 4: press ⌘K, click cell 3's editor and press ⌘K again. The combobox has focus and the line still reads `cell 2`. Click cell 3's editor, then the `Run cell` option. `.minibuffer` is gone and cell 3's editor has focus. Press ⌘K, click cell 1's editor and press Shift+Enter. `.minibuffer` is gone and cell 1's editor has focus.
5. AC 2 and 9: focus cell 2's `pin…` with `.focus()` and press ⌘K. The line reads `ACTING ON · cell 2`. Escape. Blur the active element and press ⌘K. There is no `.minibuffer-acting-on`, and the labels are `Insert code cell below`, `Interrupt kernel` and `Restart kernel`. Escape. Press ⌘⇧P. After 200 ms there is no `dialog`.
6. AC 5: click cell 2's `pin…` and press ⌘K. After 200 ms there is no `.minibuffer` and the dialog is still open. Then Escape.
7. AC 13: resize to 1280×400, focus cell 2 and press ⌘K. The completions' `scrollHeight` is above their `clientHeight`, and the input row's bottom is 400. ArrowUp selects `Restart kernel`, whose box lies inside the completions' box. Escape, and resize to 1280×800.
8. AC 14: resize to 360×800 and press ⌘K on cell 2. Every option is as tall as the first. Set the first label's text to 400 `w`s with `evaluate`. Its `scrollWidth` is then above its `clientWidth`, its keys span's `scrollWidth` equals its `clientWidth`, and that span's right edge is at most `innerWidth`. The label and the hint of `.minibuffer-input` each have one client rect. `expectNoSidewaysScroll` on `.minibuffer`. Escape, and resize to 1280×800.
9. AC 17: click cell 2's editor and press ⌘K, so the shot shows v2Minibuffer's state.

New scene `commands`, in both themes. It adds `KEEP_SOCKET` and wraps `nbSocket.send` so each op is also pushed to `window.sent`.
1. AC 9 and 10: click cell 2's editor and press Shift+Enter. `window.sent` ends with `run` of `c2`. Cell 2's code is unchanged and its editor keeps focus.
2. AC 8, 10 and 11: press ⌘K and type `move`. The hint reads `2 matches · ↑↓ · ↵ run · esc`. Enter. The page's code reads cell 2, cell 1, cell 3, the file has them in that order, and the moved cell's editor has focus. Press ⌘K, type `move cell down` and press Enter. The original order is back in the page and the file, and focus is unchanged.
3. AC 9 and 10: press ⌘⇧P. The path field has focus with `figures/cell-2.png`. Escape. `.button:focus` is cell 2's `pin…`.
4. AC 4 and 10: click cell 2's editor, press ⌘K, type `pin` and press Enter. The path field has focus. Escape. Cell 2's `pin…` has focus.
5. AC 10 and 11: click cell 2's editor, press ⌘K, type `insert` and press Enter. The page has four code cells, the third empty, and the file has four markers. Cell 2's editor keeps focus. Keep the file's text from before this step.
6. AC 11: press Tab to reach the empty cell, press ⌘K, type `delete` and press Enter. The page has three code cells, and the file reads as kept in step 5.
7. AC 7 and 11: send a `scratch` of `c = 3\n` and wait for `.scratch`. Press ⌘K, type `promote` and press Enter. The last code cell reads `c = 3`, the file ends with that cell, and `.scratch` is gone.
8. AC 11: send a `scratch` of `import time\ntime.sleep(600)\n` and wait for `busy`. Press ⌘K, type `interrupt` and press Enter. The kernel segment reads `idle`.
9. AC 11: press ⌘K, type `restart` and press Enter. `window.sent` ends with `{ type: "restart" }`, and the kernel segment reads `idle` again within 10 s.

Changed scenes:
- `outputs-html`, AC 6. Once Tab has reached the 10th child's frame, press ⌘K. After 200 ms there is no `.minibuffer`. After the existing Tab to the 11th child, press ⌘K. The combobox has focus. Escape. The 11th child holds focus again.
- `primitives`, AC 12: in `useMinibuffer`, `expectStyle` gives option 3's keys `--font-code` and option 1's hint `--font-ui`. AC 16: in `useMenu`, before the last click of `petal_length ▾`, run AC 16's steps and check the toast and `${COMBOBOX}:focus`.
- `mode-line`, AC 15: `.echo-area` reads `⌘K commands⇧↵ run`, and there is no `.toast`.
- All scenes, AC 15: `expectModeLineAtBottom` checks that the echo area's bottom is `innerHeight` and that the mode line's bottom is the echo area's top. Every existing scene passes. Where a fixed window height no longer fits what its shot shows, raise it.
- `SCENES` adds `minibuffer` and `commands` after `mode-line-narrow`.

AC 17: `tools/boxed.sh bun run shots` prints `44 shots, 0 problems`. Open both `minibuffer-*.png` and compare them with v2Minibuffer. Open `mode-line-*.png` and compare the hint line with v2Notebook.

Also run `bun test`, `python -m unittest discover kernel` and `bun run typecheck`.

## Out of scope
Departures from v2Minibuffer and v2Notebook:
- The wireframe's options. `Plot …` and bold verbs belong to `column-actions`. `Compare output versions ⌘⇧H` belongs to `output-history`. `Theme: switch to Modus Vivendi ⌘⇧T` belongs to `theme-toggle`. `Follow external editor` has no item, and following isn't a setting.
- The query `plot pet` and `column petal_length` on the `ACTING ON` line. The shot has an empty query.
- `⌘B files` in the hint line. It belongs to `sidebar`.
- The hints have a line of their own above the messages, not one row with them. Notices are long sentences.

Narrower readings:
- "Every action" means the ops a client sends, plus pin and promote. Copy, png, svg, copy csv, copy md, save and `Install <package>` stay as buttons on their output, which Tab reaches. `cancel` is left out, as `Interrupt kernel` stops runs too.
- Run all, run below, insert above, inserting markdown and changing a cell's kind. No item asks for them.
- Shortcuts beyond ⌘K, ⇧↵ and ⌘⇧P. Only those three appear in the wireframes. The minibuffer shows ⌘ on every system, even where the key is Ctrl.
- Focusing the inserted cell. It would need to know which `cellInserted` is this client's, and Tab reaches it. After `Delete cell`, focus goes to the page.
- A confirmation or an undo for `Delete cell` and `Restart kernel`. Restart's hint says it loses variables. Undo of a delete waits for `file-history`.
- Forwarding the app's shortcuts from an HTML output's frame. The three notes on outputs.tsx:147 allow logging it instead, and a forwarded key could be sent by the output's own scripts.
- The `ui.css:61` note on `.menu` over `.minibuffer`. The app has no menu yet. A menu inside `.document` is clipped by its `overflow-y: auto`, so it can't cover the minibuffer below it. `column-actions` adds the first menu and checks this.
- Closing the minibuffer on an outside click or on Tab. It stays until Escape or a command, as Emacs's does, and ⌘K returns to it.
- Fuzzy matching. Matching is by substring.
- Keeping the acted-on cell in view when the completions shorten the column.
- Notes tagged with other slugs, including the `[audit-web]` mode line notes.
- `BACKLOG.md` and `IDEAS.md`. The loop keeps them.

## Dependencies
None.
