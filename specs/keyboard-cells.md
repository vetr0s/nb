# Build a report from the keyboard

## Goal
Today the web app inserts, moves and deletes cells only from the ⌘K minibuffer. It inserts only code cells, acts only on code cells, and leaves focus behind after an insert. ⇧↵ runs a cell and stays in it. A report needs headings and prose between its code, so writing one means reaching for the mouse. After this change, keys insert a code cell above or below, switch a cell between code and markdown, delete it and move it. Each key acts on the cell that has focus, code or markdown, and focus follows the action. ⇧↵ runs a code cell and goes to the next cell, adding a code cell at the end. Every key is listed in the minibuffer and in a new Keys section of DESIGN.md. A person can then start from an empty notebook and write a heading, prose, a plot and a closing paragraph without the mouse. The protocol and the server stay as they are: a switch is an insert and a delete, and the page recognises its own inserts by their position, kind and text.

## Acceptance criteria

"⌘" means Meta on macOS and Ctrl elsewhere, as now. A cell "has focus" when focus is in its editor, in its outputs, or on its rendered markdown. "Focus goes into" a code cell means its editor gets focus. For a markdown cell it means the cell opens for editing with focus in its source. "First", "last", "next" and "above" count all cells, markdown included. Scratch entries are not cells.

Commands

1. The minibuffer lists these options in this order, each only when its condition holds. Rows marked "unchanged" behave as before.

   | Label | Keys | Listed when | Sends or does |
   |---|---|---|---|
   | `Run cell` | | a code cell has focus | `run` of it. Focus stays. It no longer has keys |
   | `Run cell and go to next` | `⇧↵` | a code cell has focus | `run` of it, then AC 4 |
   | `Go to next cell` | `⇧↵` | a markdown cell has focus | no op, then AC 4 |
   | `Run all cells` | | unchanged | unchanged |
   | `Insert code cell below` | `⌘↵` | always | `insert` of an empty code cell after the cell with focus. Without one, after the last cell. In an empty notebook, `after: null` |
   | `Insert code cell above` | `⌘⇧↵` | a cell has focus | `insert` of an empty code cell after the cell above it, or `after: null` for the first cell |
   | `Switch cell to markdown` | `⌘⇧M` | a code cell has focus | `insert` of a markdown cell after it with its text, then `delete` of it. AC 6 |
   | `Switch cell to code` | `⌘⇧M` | a markdown cell has focus | `insert` of a code cell after it with its text, then `delete` of it. AC 6 |
   | `Delete cell` | `⌘⇧⌫` | a cell has focus | `delete` of it. AC 7 |
   | `Move cell up` | `⌘⇧↑` | a cell has focus and isn't first | `move` after the cell two above it, or `after: null` |
   | `Move cell down` | `⌘⇧↓` | a cell has focus and isn't last | `move` after the cell below it |
   | `Pin output to file…` | `⌘⇧P` | a code cell has focus and its outputs have `pin…` | unchanged |
   | `Compare output versions` | `⌘⇧H` | a code cell has focus | unchanged |
   | `Promote latest scratch entry`, `Restore from file history…`, `Interrupt kernel`, `Restart kernel` | | unchanged | unchanged |

   With no cell focused, the list is as now: `Run all cells`, `Insert code cell below`, then the rest. A cell that is deleted after it got focus counts as none.
2. Each key works without the minibuffer from a cell's editor, its outputs, and a markdown cell whether it is rendered or open. A key that runs a command prevents the browser's default and the editor's own binding. ⌘↵ in a code editor adds no blank line. ⇧↵ in an open markdown cell adds no line. ⌘⇧↑ and ⌘⇧↓ in an editor select nothing. A key whose command isn't listed for the focused place reaches the page as before. Alt and the other one of Meta and Ctrl still match no command.
3. `keysOf` reads ArrowUp as `↑`, ArrowDown as `↓` and Backspace as `⌫`. Meta+Shift+ArrowUp on macOS is `⌘⇧↑`, Ctrl+Shift+Backspace elsewhere is `⌘⇧⌫`, and Ctrl+Enter elsewhere is `⌘↵`.

Focus

4. `Run cell and go to next` and `Go to next cell` move focus at once to the next cell. A next code cell gets focus in its editor. A next markdown cell gets focus on its rendered text and stays rendered. When the cell is last, an empty code cell is inserted after it, and focus goes into that cell once the server's `cellInserted` for it arrives. Either way the cell that gets focus is scrolled into view.
5. After `Insert code cell below` or `Insert code cell above`, from its key or the minibuffer, focus goes into the inserted cell once its `cellInserted` arrives, and that cell is scrolled into view. Focus stays where it is until then. This replaces the insert clause of minibuffer AC 10. A cell inserted by a column action or by another client takes no focus. Neither does a refused insert or any insert after it.
6. After a switch, the new cell takes the old cell's place. Its text is what the old cell's editor showed when the key was pressed, including typing that the server hasn't echoed yet. Focus goes into it with the caret at the end of its text.
7. After `Delete cell`, focus moves at once to the next cell, or to the cell above when the deleted one was last, as AC 4 places it. When no cell is left, nothing in the document has focus.
8. After `Move cell up` or `Move cell down`, the moved cell keeps focus. That holds for a rendered markdown cell too.

Minibuffer on markdown

9. With focus on a markdown cell, ⌘K shows `ACTING ON · markdown cell`, and the options are the rows of AC 1 that are listed for a markdown cell.

Docs

10. DESIGN.md has a `## Keys` section after `## Status vocabulary`. It says that ⌘ is Cmd on macOS and Ctrl elsewhere. It lists ⌘K and every key that a minibuffer option shows, each with what it does: `⌘K`, `⌘B`, `⌘⇧T`, `⇧↵`, `⌘↵`, `⌘⇧↵`, `⌘⇧M`, `⌘⇧⌫`, `⌘⇧↑`, `⌘⇧↓`, `⌘⇧P` and `⌘⇧H`.

Acceptance scene

11. A scene opens an empty `report.nb.py` and, pressing keys only, writes a heading, a paragraph, a code cell that plots iris, and a closing paragraph. It never clicks and never sets focus by script. The plot is drawn below the code cell. The file then reads exactly:

    ```
    # %% [md]
    # # Iris

    # %% [md]
    # Petal sizes of three species.

    # %%
    import pandas as pd
    fig = pd.read_csv("data/iris.csv").plot.scatter(x="petal_length", y="petal_width")

    # %% [md]
    # Petals grow together.
    ```

    with one newline after the last line.

Checks

12. `tools/boxed.sh bun run shots` exits 0 and prints `80 shots, 0 problems`. `bun test`, `python -m unittest discover kernel` and `bun run typecheck` pass.

## Files to touch
`packages/web/src/commands.ts`:
- `commands` acts on the cell with focus of either kind. It builds AC 1's list. `pin` and `compare` are offered only for a code cell. Status already passes `compare` for any cell id.
- It takes a new argument from Status with two functions. `focus(cellId)` gives an existing cell focus as AC 4 places it. `source(cellId)` returns a cell's text as its editor shows it, as a source.
- Each insert sent by AC 1's insert commands, by ⇧↵ at the last cell and by a switch is also put in `store.inserting`. A switch sends the insert first, then the delete. `Delete cell` and the go-to-next commands call `focus` at once.
- `actingOn` returns `markdown cell` for a markdown cell.
- `keysOf` names ArrowUp `↑`, ArrowDown `↓` and Backspace `⌫`, beside Enter's `↵`.

`packages/web/src/store.ts`:
- `inserting: Signal<InsertOp | null>`: an insert that a cell command sent, until its cell arrives or the server refuses an insert.
- `focus: Signal<CellId | null>`: the cell that `inserting` made, which takes focus as it is drawn.
- `cellInserted`: when `inserting` has the same `after`, `kind` and `source`, set `focus` to the new cell's id and clear `inserting`, in one batch with the cells.
- `rejected`: clear `inserting` when the refused op is an `insert`.
- Update the file comment: commands.ts sets `inserting`, and the cells clear `focus`.

`packages/web/src/status.tsx`: pass the two functions of `commands`. `focus` focuses `.cell-code[data-cell] .cm-content` for a code cell or `.cell-prose[data-cell]` for a markdown cell, then scrolls the `.cell` into view with `block: "nearest"`, as scratch.tsx does. `source` reads the text of the cell's `.cm-editor` with `EditorView.findFromDOM` and turns it into a source with `sourceOf` from edits.ts. A markdown cell that was never opened has no editor, so it falls back to the store's source. `focusedCell` needs no change once prose cells carry `data-cell`.

`packages/web/src/editor.tsx`: when the editor is made and `store.focus` is its cell's id, it takes focus with the caret at the end of the text, scrolls its `.cell` into view, and clears `store.focus`.

`packages/web/src/prose-cell.tsx`: `data-cell={cell.id}` on the root `div.cell-prose`. When it mounts and `store.focus` is its id, it opens for editing, so its Editor mounts and takes the focus. The caret must end at the end of the text, so the `editing` effect keeps the head that the Editor set.

`DESIGN.md`: the `## Keys` section of AC 10, as a table of key and action. Tab between cells and Enter and Esc on a markdown cell may be listed too.

`CLAUDE.md`, decisions log. Extend entries and add no line:
- **Minibuffer**: replace "Delete and Restart ask nothing, as only a typed choice reaches them. ⇧↵ in a cell's outputs runs the cell." with: Restart asks nothing, as only a typed choice reaches it. Delete asks nothing, as file history keeps the notebook from the minute before. ⇧↵ runs a code cell from its editor or outputs and goes to the next cell, adding a code cell at the end.
- **Editing**: add: ⌘↵ inserts a cell below, as CodeMirror's inserts a line, so it doesn't run in place as Jupyter's does. A markdown cell is a code cell switched with ⌘⇧M, as in Jupyter. A switch is an insert and a delete, so the cell drops its outputs, history and marker.

`packages/web/test/commands.test.ts`, `packages/web/test/store.test.ts` and `packages/web/test/scenes.ts`: the tests below.

## Test plan
`packages/web/test/commands.test.ts`. The store has c1 code, c2 md, c3 code and c4 code, as now. The new argument is a stub: `focus` records the ids it gets, and `source` returns `"typed\n"`.

- AC 1: `a cell in the middle gets every cell command, in order`. For c3, the labels, keys and hints equal AC 1's rows for a code cell without pin and promote: `Run cell`, `Run cell and go to next ⇧↵`, `Run all cells`, `Insert code cell below ⌘↵`, `Insert code cell above ⌘⇧↵`, `Switch cell to markdown ⌘⇧M`, `Delete cell ⌘⇧⌫`, `Move cell up ⌘⇧↑`, `Move cell down ⌘⇧↓`, `Interrupt kernel`, `Restart kernel` with hint `loses variables`. With `pin` and `compare` given, `Pin output to file…` and `Compare output versions` follow `Move cell down`.
- AC 1 and 9: `a markdown cell gets the commands that fit it`. For c2 with `pin` and `compare` given: `Go to next cell ⇧↵`, `Run all cells`, `Insert code cell below ⌘↵`, `Insert code cell above ⌘⇧↵`, `Switch cell to code ⌘⇧M`, `Delete cell ⌘⇧⌫`, `Move cell up ⌘⇧↑`, `Move cell down ⌘⇧↓`, `Interrupt kernel`, `Restart kernel`. No run, pin or compare.
- AC 1: `the first cell can't move up and the last can't move down`, unchanged, plus the same for c2 in a notebook where it is first.
- AC 1: `without a cell, only the commands that need none`, unchanged.
- AC 1: `each command sends its op`. Existing cases stay. Insert above for c3 sends `insert` after c2, and for c1 after null. Switch for c3 sends `insert` after c3 with kind `md` and source `"typed\n"`, then `delete` of c3. Switch for c2 sends `insert` after c2 with kind `code` and source `"typed\n"`, then `delete` of c2. Delete of c2 sends `delete` of c2. Move up of c2 sends `move` after null, and move down sends `move` after c3. `Go to next cell` for c2 sends nothing.
- AC 4: `going to the next cell runs a code cell and focuses the next one`. For c1, `Run cell and go to next` sends `run` of c1 and calls `focus("c2")`. For c2, `Go to next cell` sends nothing and calls `focus("c3")`. For c4, it sends `run` of c4 then `insert` after c4 of an empty code cell, calls no `focus`, and leaves that insert in `store.inserting`. `Run cell` for c3 sends `run` of c3 and calls no `focus`.
- AC 5 and 6: `inserts and switches wait for their cell`. After `Insert code cell below` for c3, `Insert code cell above` for c3, and the switch of c3, `store.inserting` equals the insert that was sent. `Move cell up` leaves it as it was.
- AC 7: `a delete focuses the next cell, else the one above`. Delete of c3 calls `focus("c4")`. Delete of c4 calls `focus("c3")`. In a snapshot with only c1, delete of c1 calls no `focus`.
- AC 9: `acting on names the code cell's number`. c3 is `cell 2`, c2 is `markdown cell`, null and an unknown id give undefined.
- AC 2 and 3: `keys read as the minibuffer shows them`. Existing cases stay, Alt+Shift+Enter included. Add: Meta+Shift+ArrowUp and ArrowDown on mac are `⌘⇧↑` and `⌘⇧↓`. Ctrl+Shift+Backspace elsewhere is `⌘⇧⌫`. Ctrl+Enter elsewhere is `⌘↵`. Meta+Shift+Enter on mac is `⌘⇧↵`. Meta+Shift+`m` on mac is `⌘⇧M`.
- AC 10: `every key the minibuffer shows is in DESIGN.md`. Read `DESIGN.md` from the repo root and take the text from `## Keys` to the next `## `. It holds `⌘K`, and the `keys` of every command that `commands` gives for c3 and for c2 with `pin` and `compare`, of `sidebarCommand`, and of `themeCommand` with a stub storage.

`packages/web/test/store.test.ts`:
- AC 5: `a cell command's insert gives its cell focus`. Set `inserting` to an insert after c1 of an empty code cell. A `cellInserted` after c1 of a markdown cell, and one after c1 of a code cell with source `"x\n"`, leave `focus` null and `inserting` set. That is what another client's insert looks like. A `cellInserted` after c1 of an empty code cell sets `focus` to its id and clears `inserting`.
- AC 5: `a refused insert stops waiting`. With `inserting` set, a `rejected` of a `delete` keeps it, and a `rejected` of an `insert` clears it. A later matching `cellInserted` then leaves `focus` null.

`packages/web/test/scenes.ts`. Add a helper that presses a key with ⌘, and Shift if asked, through `view.press` with `Meta` on macOS and `Control` elsewhere, for Enter, ArrowUp, ArrowDown and Backspace. ⌘⇧M uses `pressChord(view, "m", true)`. `REPORT` holds AC 11's file text.

New scene `keyboard-report`, in both themes, after `commands` in `SCENES`. It adds `KEEP_SOCKET` before it opens the notebook. Steps 1 to 9 use only key presses and typing, and wait for state between keys.
1. AC 11: write `report.nb.py` as `""` and open it with `openNotebook`. There is no `.cell`. `KEEP_SENT`.
2. AC 1 and 5: press ⌘↵. The document has one `.cell-code`, and its `.cm-content` has focus.
3. AC 1 and 6: press ⌘⇧M. The document has one `.cell-prose` and no `.cell-code`. A `.cm-content` inside the `.cell-prose` has focus. Type `# Iris`.
4. AC 2, 5 and 6: press ⌘↵, wait for focus in the new code cell's editor, then press ⌘⇧M. Focus is in the second `.cell-prose`'s source, and the first `.cell-prose` renders an `h1` reading `Iris`. Type `Petal sizes of three species.`
5. AC 5: press ⌘↵. Focus is in the editor of the only `.cell-code`. Type `import pandas as pd`, press Enter, and type `fig = pd.read_csv("data/iris.csv").plot.scatter(x="petal_length", y="petal_width")`.
6. AC 2 and 4: press ⇧↵. `window.sent` holds a `run` of the code cell, then an `insert` after it. The document has a second `.cell-code`, last, and its editor has focus. `expectCellInView(view, 3)`.
7. AC 6: type `Petals grow` and at once press ⌘⇧M, without waiting for the edit's echo. Focus is in the last `.cell-prose`'s source. Type ` together.` The cell's editor shows `Petals grow together.`, which shows that the text came along and that the caret was at the end.
8. AC 11: press Escape. The cells in order are md, md, code, md. `.cell-prose h1` reads `Iris`. Wait up to 20 s for `img.output-image` in the code cell's outputs.
9. AC 2 and 11: `expectFile` gives `REPORT` exactly. That also shows that ⌘↵ and ⇧↵ added no line to the cells they were pressed in.
10. AC 9: with focus on the closing paragraph's rendered text, press ⌘K. `.minibuffer-acting-on` reads `ACTING ON · markdown cell`. The labels are `Go to next cell`, `Run all cells`, `Insert code cell below`, `Insert code cell above`, `Switch cell to code`, `Delete cell`, `Move cell up`, `Restore from file history…`, `Interrupt kernel`, `Restart kernel`, `Show sidebar` and the theme option. The last spans show `⇧↵`, `⌘↵`, `⌘⇧↵`, `⌘⇧M`, `⌘⇧⌫`, `⌘⇧↑`, `⌘B` and `⌘⇧T` on those options. Escape, and the closing paragraph has focus again.
11. AC 8: press ⌘⇧↑. The closing paragraph is the third cell and keeps focus, and the file has it above the code cell. Press ⌘⇧↓. The file reads `REPORT` again, and the paragraph still has focus.
12. AC 5 and 7: press ⌘⇧↵. An empty `.cell-code` is the fourth of five cells, and its editor has focus. Press ⌘⇧⌫. Four cells are left, the closing paragraph's rendered text has focus, and the file reads `REPORT`.
13. AC 2 and 4: focus the first `.cell-prose` with `.focus()` and press Enter, which opens it. Note `window.sent.length`. Press ⇧↵. The heading renders, the second `.cell-prose` has focus and shows no open editor, and the file still reads `REPORT`. Press ⇧↵. The code cell's editor has focus. `window.sent` has grown by nothing. Press ⇧↵. `window.sent` ends with a `run` of the code cell, the closing paragraph's rendered text has focus, and there are still four cells.
14. AC 6: focus the first `.cell-prose` with `.focus()` and press ⌘⇧M. The first cell is a `.cell-code` showing `# Iris`, and its editor has focus. Type `!`. It shows `# Iris!`. Press Backspace, then ⌘⇧M. The first cell is a `.cell-prose` open for editing with focus in its source. Press Escape. The file reads `REPORT`, the plot is still drawn, and the column is scrolled to its top for the shot.

Changed scenes:
- `commands`, AC 4: after ⇧↵ on cell 2, `window.sent` ends with its `run`, its code is unchanged, and cell 3's editor has focus. Click cell 2's editor before the `move` step.
- `commands`, AC 2 and 8: with cell 2's editor focused, press ⌘⇧↑. The page and the file read cell 2, cell 1, cell 3, cell 2's editor keeps focus, and `getSelection().isCollapsed` is true. Press ⌘⇧↓, and the original order is back in the page and the file.
- `commands`: the step that runs cell 2 while its `pin…` has focus uses ⌘K, `run cell` and Enter instead of ⇧↵, so `Run cell` runs in place and the replaced outputs still give focus back to cell 2's editor.
- `commands`, AC 5: after `insert` from the minibuffer, the third `.cell-code` is empty and its editor has focus. Drop the Tab loop that reached it.
- `commands`, AC 7: after `delete` from the minibuffer, cell 3's editor has focus and the file reads as kept.
- `minibuffer`, AC 1: for cell 2 the labels are `Run cell`, `Run cell and go to next`, `Run all cells`, `Insert code cell below`, `Insert code cell above`, `Switch cell to markdown`, `Delete cell`, `Move cell up`, `Move cell down`, `Pin output to file…`, `Compare output versions`, `Restore from file history…`, `Interrupt kernel`, `Restart kernel`, `Show sidebar` and the theme option. The last spans are `Run cell`, `⇧↵`, `Run all cells`, `⌘↵`, `⌘⇧↵`, `⌘⇧M`, `⌘⇧⌫`, `⌘⇧↑`, `⌘⇧↓`, `⌘⇧P`, `⌘⇧H`, `Restore from file history…`, `Interrupt kernel`, `loses variables`, `⌘B` and `⌘⇧T`.
- `minibuffer`, AC 4: after ⌘K, a click on cell 1's editor and ⇧↵, `.minibuffer` is gone and cell 2's editor has focus.
- `minibuffer`: the 360px step lengthens the label of the second option, the first one with keys, and checks that option's keys.
- `minibuffer`, AC 2: the existing check that ⌘⇧P with no cell focused opens no dialog stays, and shows that an unlisted key does nothing.
- `column-commands`, AC 1: after `Run cell` the labels gain `Run cell and go to next`, and after `Insert code cell below` they gain `Insert code cell above` and `Switch cell to markdown`.
- `column-actions`, AC 5: unchanged. Its checks that the column button keeps focus after each insert now show that a column action's cell takes no focus.
- `long-run-notice`, AC 4: unchanged steps. ⇧↵ on the only cell now adds an empty second cell, which its shots show.

AC 12: run `tools/boxed.sh bun run shots` and see `80 shots, 0 problems`. Open both `keyboard-report-*.png`: the heading, the paragraph, the code with its scatter plot and the closing paragraph, in both themes. Also run `bun test`, `python -m unittest discover kernel` and `bun run typecheck`.

## Out of scope
Narrower readings:
- `Insert markdown cell below` and `above`. A markdown cell is an inserted code cell switched with ⌘⇧M. Jupyter makes one with B and then M too.
- A run in place on ⌘↵, as Jupyter, VS Code and Colab have it. `Run cell` keeps running in place from the minibuffer, without keys.
- A switch that keeps the cell. The new cell has a new id, so the old cell's outputs, history, marker attributes and title are gone. Switching a pinned code cell drops its pin. Switching a code cell that ran marks the run cells below it `◆ order`, as a delete does. Keeping them needs a protocol op, and markdown has no outputs to keep.
- A `yours` flag on `cellInserted`. The page tells its own insert by `after`, kind and source. Another tab that sends the same insert at the same moment could take the focus, and its cell would look the same.
- An undo or a confirmation for a delete or a switch. File history keeps the notebook from the minute before.
- Moving an open markdown cell by key keeps its focus through the reorder that app.tsx already handles, but no scene checks it.

Wider reading, chosen on purpose:
- ⇧↵ in a markdown cell goes to the next cell and runs nothing, as in Jupyter. Without it, ⇧↵ through a notebook would stop at the first markdown cell and open it or type a line break into it.

Left alone:
- A command mode with plain letter keys, selecting several cells, and copying or pasting cells.
- Moving focus between cells with ⌘↑ and ⌘↓. Tab already does it.
- Checking the new keys in Firefox and Safari. Only Chrome runs the scenes, and the owner's `browser-shortcuts` item covers the three browsers. ⌘⇧M is Chrome's profile menu and, on Windows and Linux, Firefox's responsive design mode. ⌘⇧⌫ is Chrome's Clear browsing data on macOS. The page takes them only while a cell has focus.
- `↑`, `↓` and `⌫` falling back to another font in the minibuffer. `contrast` handles glyphs that JetBrains Mono lacks.
- `aria-keyshortcuts` for the new keys. That belongs to `keyboard-a11y`.
- Keys pressed while the history view is open. `Insert code cell below` still inserts at the end there, as its minibuffer entry already did.
- The protocol, the server, the CLI and the kernel.
- The Inbox has no notes tagged `[keyboard-cells]`. Notes tagged with other slugs stay.
- `BACKLOG.md` and `IDEAS.md`. The loop keeps them.

## Dependencies
None.
