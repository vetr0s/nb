# Sort and filter from a column

## Goal
A table's column menu offers `Sort · Filter…`, as v2Notebook shows. No wireframe shows how the value is typed, so this spec settles it. The item opens the `Dialog` primitive under the column's button. The dialog has one `Field` for the filter and three outline buttons for the sort order. The filter is typed as Python that follows the column, such as `> 6` or `.between(1, 2)`. The dialog's command line shows the exact code it will insert before anything is written. Insert adds one code cell below the table's cell and runs nothing, as every GUI action writes code. The same dialog opens from the minibuffer. This handles both `[table-sort-filter]` Inbox notes. The second note gets this decision: ⌘K pressed inside an open column menu acts on that column, as it does from the column's button.

## Acceptance criteria
All scene criteria use `columns.nb.py` with `COLUMN_CELLS` run through `openColumns`. Its first cell ends in `df`, and that frame's index counts its rows.

1. Click `petal_length ▾` in cell 1's table. The menu lists `Plot histogram`, `Plot against column…` and `Sort · Filter…` in that order. Its footer still reads `Each action inserts a code cell below`. `species` and the index still have no button. A column gets `Sort · Filter…` only when it already has a menu. That means a column of numbers after the index, in a cell that ends in a variable.
2. Choose `Sort · Filter…`. The column menu closes and a modal `dialog.dialog` opens. Its top edge is at the bottom edge of `petal_length ▾`. Its title is `Sort · filter petal_length`. Focus is in a `Field` labelled `Keep rows where petal_length` with placeholder `> 1.5`. A `role=group` labelled `Sort` holds the outline buttons `unsorted`, `ascending` and `descending`. Only `unsorted` has `aria-pressed=true`. The command line reads `inserts nothing until a filter or a sort is set`. The actions are `Cancel` as an outline button and `Insert` as a solid one. `Insert` starts disabled.
3. Type `> 6` in the field. The command line reads `inserts: df[df["petal_length"] > 6]` and `Insert` is enabled. Click `descending`. Only `descending` is pressed, and the command line reads `inserts: df[df["petal_length"] > 6].sort_values("petal_length", ascending=False)`. Clear the field and click `ascending`. The command line reads `inserts: df.sort_values("petal_length")`.
4. With `> 6` and `descending` set, click `Insert`. The page sends exactly one op: `{ type: "insert", after: "c1", kind: "code", source: 'df[df["petal_length"] > 6].sort_values("petal_length", ascending=False)' }`. The new cell is directly below cell 1 on the page. The file has `\n# %%\n<that source>\n` after cell 1's code. No `run` op is sent and the kernel stays `idle`. The dialog closes and focus is on `petal_length ▾`. Pressing Enter in the field inserts the same way as clicking `Insert`. Enter does nothing while `Insert` is disabled.
5. Open the dialog, type `> 6`, then press Esc. Do it again and click `Cancel`. Each time the dialog closes, no op is sent and focus is on `petal_length ▾`.
6. Run the cell that AC 4 inserted. Its table shows all 9 rows. Its first column is the index and reads `118, 117, 122, 105, 131, 107, 109, 130, 135`. Its `petal_length` column reads `6.9, 6.7, 6.7, 6.6, 6.4, 6.3, 6.1, 6.1, 6.1`.
7. The code follows these rules:
   - It names the variable the table's cell ends in, as `means` or `longest`.
   - It filters before it sorts.
   - A column with a string label is named by that label. Any other column is taken by its place: `df.iloc[:, n]` in the filter and `df.columns[n]` in the sort. The same `isName` rule as the plot code decides which.
   - The filter text is trimmed. Text that starts with `.` joins the column with no space. Other text joins with one space.
   - With no filter and `unsorted`, there is no code.
8. In real pandas, the code for each of these runs with status `ok` and shows a table: filter `> 4`, filter `.between(1, 2)`, `ascending`, `descending`, and `> 4` with `descending`. It is run on iris, on the frames that `groupby`, `sort_values` and `tail` give, and on a frame whose columns are named by numbers.
9. Focus `petal_length ▾` and press ⌘K. The first three options are `Plot histogram of petal_length`, `Plot petal_length against…` and `Sort · filter petal_length…`. Each has the hint `inserts code`. Running `Sort · filter petal_length…` opens the AC 2 dialog under `petal_length ▾`. If its table changed while the minibuffer was open, it reports `gone` as the other column commands do.
10. Click `petal_length ▾`, then press ⌘K while a menu item has focus. The minibuffer shows `ACTING ON · cell 1 · column petal_length`. It lists the three AC 9 options first. The column menu is gone. Esc closes the minibuffer and puts focus on `petal_length ▾`. Choosing `Sort · filter petal_length…` opens the AC 2 dialog.
11. The dialog's width is `var(--dialog-width)`. A pressed sort button has `background-color: var(--bg-accent)`. `bun run shots` writes the scene in both themes, ending with the dialog open on `petal_length`, `> 6` typed and `descending` pressed.

## Files to touch
- `packages/web/src/columns.tsx`:
  - Add an exported `sortFilter(frame, header, at, filter, order)` that returns the AC 7 code, or null when nothing is set.
  - `actionsOf` appends `Sort · Filter…`, with command `Sort · filter <name>…`, to every column that has other actions. Its `run(button)` opens the dialog under that button.
  - `OpenMenu` records which of the three views is open: the actions, the columns to plot against, or the dialog. `ColumnMenu` draws the dialog in place of the `Menu`. Use `Dialog` with `under` set to the button, plus `Field` and outline `Button`s with `aria-pressed`, as `PinDialog` does. The dialog must sit inside the `.column-menu` box so that the box's click-away listener doesn't close it.
  - `focusedColumn` treats focus inside an open `.column-menu` as focus on the button whose `aria-expanded` is true. It moves focus to that button first, so the minibuffer gives focus back to it.
  - Update the file comment.
- `packages/web/src/app.css`: lay out the sort group with the existing `.pin-formats` rules by adding its selector to them. Add no new tokens.
- `packages/web/test/columns.test.ts`: the unit and pandas tests below. Update `menusOf` for the new `OpenMenu` shape, and update the labels test.
- `packages/web/test/scenes.ts`:
  - Add the `column-sort-filter` scene and register it after `column-frames`.
  - Give `FRAMES` a `DataFrame.__getitem__`. A column name returns an object whose `>` against a number gives a row mask. A mask returns the rows it keeps. Only `>` is needed.
  - In `useColumnActions` and `showColumnCommands`, add `Sort · Filter…` to the expected menu items and `Sort · filter <name>…` to the expected minibuffer options.
- `CLAUDE.md`: in the Columns decision, replace "`Sort · Filter…` is out, as no wireframe shows its input" with the decisions here. The dialog types the filter as Python after the column, because the command line shows it before it is inserted. Only columns of numbers get the item. ⌘K from an open column menu acts on its column.

## Test plan
- AC 1:
  - `packages/web/test/columns.test.ts`, update "only a column of numbers offers a scatter plot…". It asserts that the labels are `["Plot histogram", "Plot against column…", "Sort · Filter…"]` for numbers, `[]` for the bool and string columns, and `["Plot histogram", "Sort · Filter…"]` for the lone column of numbers.
  - Scene `column-sort-filter`: after `openColumns`, click `columnButton(3)` and `expectTexts(MENU_ITEMS, [...3 items])`. Assert that `species` has no `.button`.
  - The updated `column-actions` assertions pass.
- AC 2: scene `column-sort-filter`. Press ArrowUp then Enter to choose `Sort · Filter…`. Then assert:
  - `COLUMN_MENU` is empty.
  - `dialog.dialog:modal > h2` reads `Sort · filter petal_length`.
  - Dialog top is within 0.5px of the button's bottom.
  - `expectFocus` on the field input. Its label text and `placeholder` match AC 2.
  - `[role=group][aria-label=Sort] > .button` texts are the three buttons. The `aria-pressed=true` button is `unsorted`.
  - The `.dialog-command` text matches AC 2.
  - `.dialog-actions > .button-solid` is `Insert` and disabled.
- AC 3: scene `column-sort-filter`. `fill` the field with `> 6` and check `.dialog-command` and `Insert` enabled. Click `descending` and check the pressed texts and the command. Clear the field, click `ascending` and check the command.
- AC 4: scene `column-sort-filter`, with `KEEP_SOCKET` and `KEEP_SENT`. Set `> 6` and `descending`, then click `Insert`. Assert:
  - `window.sent.at(-1)` equals the op.
  - `window.sent` has no op besides inserts.
  - `expectCode(".document > .cell-code", [cells[0], code, ...rest])`.
  - `expectInFile(file, "\n# %%\n<code>\n")`.
  - `KERNEL_STATE` is `idle`.
  - Dialog gone, and `expectFocus(columnButton(3))`.

  Then open the dialog again, click `ascending`, and press Enter in the empty field. Assert that the op inserts `df.sort_values("petal_length")`. Pressing Enter while `Insert` is disabled sends nothing.
- AC 5: scene `column-sort-filter`. Open the dialog, `fill` `> 6`, press Escape. Assert that `window.sent.length` is unchanged, `DIALOG` is empty and focus is on the button. Repeat with a click on `Cancel`.
- AC 6: scene `column-sort-filter`. Run the cell that AC 4 inserted by sending a `run` op for its `data-cell` id. Wait for its table. `expectTexts` its `tbody > tr > td:first-child` against the index list and its `td:nth-child(4)` against the `petal_length` list.
- AC 7: `packages/web/test/columns.test.ts`, new tests:
  - "sort and filter code names the cell's frame and the column, and filters before it sorts". It covers `df`, `means` and `longest` with each order alone, the filter alone, and both together.
  - "sort and filter code takes a column that isn't a string label by its place". It uses the header from the existing place test. It expects `df[df.iloc[:, 0] > 1].sort_values(df.columns[0])` and `df["a"]` for the last column.
  - "filter text is trimmed, and text that starts with a dot follows the column with no space". `"  > 6 "` gives `df[df["x"] > 6]`, and `".between(1, 2)"` gives `df[df["x"].between(1, 2)]`.
  - "with no filter and no order there is no code". `sortFilter(..., "", "unsorted")` returns null, and so does a filter of only spaces.
- AC 8: `packages/web/test/columns.test.ts`, new `test.skipIf(!hasDeps)` "iris: sort and filter code runs in pandas after groupby, sort_values and tail, and on columns named by numbers, and shows a table". It reuses `run` and the `cells` frames of the existing pandas test. For each frame and each AC 8 setting on its first number column, it asserts that the run ends `ok` and that its `result` has `text/csv`.
- AC 9: scene `column-sort-filter`. Focus `columnButton(3)` and `pressChord("k")`. Assert that `OPTION_LABELS` starts with the three labels and that each `.minibuffer-option-hint` reads `inserts code`. Type `sort` and press Enter. Assert that the dialog's title matches and that its top is at the button's bottom. The updated `column-commands` list also covers this. The `gone` path is the shared one that `column-actions` already tests.
- AC 10: scene `column-sort-filter`. Click `columnButton(3)`, assert `MENU_ITEMS:focus` is `Plot histogram`, then `pressChord("k")`. Assert:
  - `.minibuffer-acting-on` reads `ACTING ON · cell 1 · column petal_length`.
  - The first three options match AC 9.
  - `COLUMN_MENU` is empty.

  Press Escape and `expectFocus(columnButton(3))`. Open it the same way again, type `sort` and press Enter. Assert that the dialog is open.
- AC 11: scene `column-sort-filter`. `expectStyle(DIALOG, { width: "var(--dialog-width)" })` and `expectStyle` on the pressed sort button for `--bg-accent`. The scene ends with the dialog open, `> 6` typed and `descending` pressed. `bun run shots` captures it in both themes.

## Out of scope
- `Sort · Filter…` on columns of strings, bools or mixed objects, and on the index. The kernel only marks columns `number` or `other`, so a string column can't be told from a mixed one, and sorting a mixed column fails in pandas. Sorting by the index needs `sort_index`. This is the narrower reading of "from a column": it adds the item to the menus that exist today.
- Parsing or checking the filter text. The command line shows the code before it is inserted, the cell runs nothing, and a typo fails on its run like any other typed code.
- Several conditions, several sort keys, `&` and `|` precedence help, and pickers for operators or values.
- Binding the result to a name so that its table gets column menus too. The inserted cell ends in an expression, so its table has none.
- Running the inserted cell from the dialog.
- A CLI command for sorting or filtering. An agent writes the same code straight into the `.nb.py` file.
- The gallery's static `Sort · Filter…` item, `DESIGN.md` and the wireframes. They need no change.
- `BACKLOG.md` and `IDEAS.md`. The loop keeps them.
- The `keyboard-a11y` header Tab stops and the `table-cap-edges` notes.

## Dependencies
None.
