# A file tree in the sidebar

## Goal
The Files tab becomes a tree in place of the flat list that `sidebar` AC 9 built. Each folder gets a row that opens and closes as in VS Code. The arrow keys move through the rows. Enter or a click on a `.nb.py` row loads that notebook in the same tab. Pins keep their chips. A closed folder shows the chip of the pins inside it, so a stale pin is never hidden. The item says to wireframe it first, so the change starts with `docs/wireframes/v2Files.dc.html`, and the owner's accept approves it with the code. The server, the protocol and the listing stay as they are. The tree is built in the page from the listing's paths. No Inbox note is tagged `[file-tree]`.

## Acceptance criteria
"⌘" means Meta on macOS and Ctrl elsewhere. "Token X" means the computed value equals that of `var(X)`. A row's "name" is the text of its first child. "Shown" means in the page. Cells count code cells from 1.

Wireframe

1. `docs/wireframes/v2Files.dc.html` exists in v2Pins' markup: the same `<head>`, `<x-dc>`, `<helmet>`, outer frame, mode line and script block, with the title `Files tree`. An HTML comment at the top of `<x-dc>` lists the keys of AC 6 to 10 in one line each. Its `nav aria-label="Files"` holds, in order:
   - the `Files` and `Packages` buttons as v2Pins draws them, `Files` pressed;
   - these rows: `analysis.nb.py` as the current row, `data/` closed, `figures/` open, `petal.svg` one level in with a `● pinned` chip, `frames.py`, `iris.nb.py` with keyboard focus, `notes/` closed, `pictures.py`, `plots.py`, `pyproject.toml`, `tables/` closed with a `◆ stale` chip;
   - `PINS · 2`, then `figures/petal.svg ← cell 1` and `tables/summary.csv ← cell 2` as v2Pins draws its pin lines, then the app's stale note in #000000.

   A row is a flex row with a gap of 8px. Its left padding is 4px plus 16px per level. A 12px box comes first. It holds `›` before a closed folder, the same `›` turned 90° before an open one, and nothing before a file. A folder's name ends in `/`. The current row is v2Pins'. The focused row has a 1.5px #0031a9 outline inside its edge. Chips are the `Chip` primitive's Operandi colors: #006800 on #e0f6e0 and #6f5500 on #f8f0d0, radius 3px, 12px. `main` holds v2Pins' code cell, figure frame and toolbar, without the dialog. The mode line reads `nb`, `iris/analysis.nb.py`, `⌖ 2 pins · 1 stale`, a spacer, `uv · py3.12`, `idle`, `☀ operandi`. `docs/wireframes/README.md` lists it as `The Files tab as a tree, with pin chips and keyboard focus`.

Tree

2. Files shows `ul.sidebar-files` with `role="tree"` and `aria-label="Files"`. It holds one `li` with `role="treeitem"` per shown row, in the listing's order. Each folder that the listing's paths name gets a row right before its contents. A folder's name is its own name and `/`, such as `figures/`. A file's name is its own name without its folders, such as `petal.svg`. A row's `aria-level` is its depth, counting the project's top level as 1. A folder's row has `aria-expanded` of `"true"` or `"false"`. A file's row has none. Every folder is closed when the page loads. The rows inside a closed folder are not shown, nor are rows inside an open folder below a closed one. Folders match by whole names, so `ab/x` is not inside `a/`. With `more`, `p.sidebar-more` reads as before.
3. Each row starts with a `::before` box `--space-12` wide. On a folder its `content` is `"›" / ""`, so `›` is drawn and left out of the row's name. It is turned 90° on an open folder and not turned on a closed one. On a file it is empty. A row's left padding is `--space-4` plus its depth below the top times `--space-16`. So a row's name starts `--space-16` right of its folder's name, and a top-level name starts 24px right of its row's left edge. Names wrap and the chip stays at the row's end. Names and the chevron are `--fg`. The chevron is drawn in the self-hosted Inter. The current row keeps `sidebar` AC 6's look. A row with `:focus-visible` has a 1.5px solid `--accent` outline inside its edge.
4. A file's row ends in a chip as `sidebar` AC 10 and the Sidebar decision say. A closed folder's row ends in a chip for the pins of the files below it, at any depth: `◆ stale` if any of them is stale, else `● pinned` if any has a state. A closed folder with no pin that has a state, and every open folder, has no chip. Chips follow the store as it changes, without the sidebar being shown again.
5. Which folders are open, and the last row that had focus, outlive a hide by ⌘B. Both start over when the page loads.

Keys. Each applies with focus on a row and no Alt, Ctrl, Meta or Shift held. With one held, the key does nothing in the tree.

6. ↓ moves focus to the next shown row, and ↑ to the one before. At the last row ↓ does nothing, and at the first row ↑ does nothing.
7. → on a closed folder opens it, and focus stays on it. → on an open folder moves focus to its first row. → on a file does nothing.
8. ← on an open folder closes it, and focus stays on it. ← on a file or a closed folder moves focus to the folder that holds it. At the top level, ← on a file or a closed folder does nothing.
9. ↵ on a folder opens it if closed, and closes it if open. ↵ on a `.nb.py` file that isn't the open notebook loads it in this tab. The new URL is the page's own with `path` set to the file's path, so `project` and the rest stay. ↵ on the open notebook's row, or on any other file, does nothing. A click on a row focuses it and does what ↵ does.
10. The tree is one Tab stop, after the `Packages` button. The row Tab reaches is the last row that had focus while it is shown, else the open notebook's row while it is shown, else the first row. That row has `tabindex="0"` and every other row has `tabindex="-1"`.

Existing behavior

11. The `sidebar-files` and `sidebar-packages` scenes pass against the tree as Test plan says. The 1000-file limit, the long name that wraps, the pins list, the stale note, the error and Packages behave as before.
12. `CLAUDE.md`'s Sidebar entry reads as Files to touch gives it.
13. `tools/boxed.sh bun run shots` exits 0 and prints `<N> shots, 0 problems`, where N is two more than on `main` before this change. Today that is `88 shots, 0 problems`. Both `file-tree-*.png` show the sidebar of `v2Files.dc.html`, apart from the token colors of Vivendi.

## Files to touch
`docs/wireframes/v2Files.dc.html`: new, as AC 1 says. Write it first and take the CSS values below from it. Copy v2Pins' file and replace the nav's rows, the mode line's path and pins segment, and the title. Drop the dialog.

`docs/wireframes/README.md`: add the table row of AC 1.

`packages/web/src/sidebar.tsx`:
- File comment: Files is a tree built from the listing's paths. Folders start closed on each load. The keys are VS Code's. Only a `.nb.py` opens, in this tab.
- `export interface TreeRow { readonly path: string; readonly name: string; readonly depth: number; readonly expanded: boolean | undefined }`. `path` is the row's path in the project, without a trailing `/`. `depth` counts from 0. `expanded` is undefined for a file, so it maps straight to `aria-expanded`.
- `export interface TreeState { readonly expanded: ReadonlySet<string>; readonly active: string | null }`. These are the open folders' paths and the path of the last row that had focus.
- `export function treeRows(files: readonly string[], expanded: ReadonlySet<string>): TreeRow[]`. It walks the listing once. For each file it emits a row for each folder in its path that differs, by whole names, from the previous file's folder at that depth. Then it emits the file. A row is kept only while every folder above it is in `expanded`. The doc comment says it relies on the listing keeping a folder's files together, which its depth-first walk does.
- `export type TreeMove = { readonly focus: number } | { readonly toggle: string } | { readonly open: string }`.
- `export function treeMove(rows: readonly TreeRow[], at: number, key: string): TreeMove | null`. This is AC 6 to 9 for row `at`, as a pure function. `ArrowDown` and `ArrowUp` give the next or previous index. `ArrowRight` gives `toggle` on a closed folder, or `focus: at + 1` on an open one, as an open folder always holds a row. `ArrowLeft` gives `toggle` on an open folder, or `focus` on the nearest row above whose depth is one less. `Enter` gives `toggle` on a folder, or `open` on a path that ends in `.nb.py`. Everything else gives null.
- `pinnedPaths`: also adds each folder above each pinned path, with the same rule: stale wins over synced. Folders come from splitting on `/`. Update its doc comment.
- `Sidebar`: `const [tree, setTree] = useState<TreeState>(...)` beside `tab`, starting with no open folders and no active row. Pass `tree` and `setTree` through `Panel` to `Files`.
- `Files({ listing, store, tree, onTree })`, with `onTree: (change: (tree: TreeState) => TreeState) => void`. It stays free of hooks, as `sidebar.test.ts` calls it as a function. It renders `treeRows(listing.files, tree.expanded)` as AC 2 to 4 and 10 say:
  - Each `li` has `key={row.path}`, so focus stays on its row when rows above it come or go.
  - Each `li` sets its depth with `style={{ "--depth": row.depth }}`. That is the only inline style, and it holds a count, not a size.
  - The name is the row's first child, a `span`. A folder's chip is `pinned.get(row.path)` while it is closed.
  - A row that gets focus calls `onTree` to make itself `active`.
  - The `ul`'s `onKeyDown` ignores events with a modifier. Otherwise it finds the focused row's index among the `ul`'s children and acts on `treeMove`. For `focus`, it focuses that child. For `toggle`, it calls `onTree` with the folder added or removed. For `open`, it calls `openNotebook` unless the path equals `store.path.value`. It calls `preventDefault` whenever it acted, so the sidebar doesn't scroll as well.
  - A row's `onClick` acts on `treeMove(rows, at, "Enter")` the same way.
- `openNotebook(path: string): void`, private: `new URL(location.href)`, set `path`, `location.assign`. The token is in the cookie, so nothing else changes.

`packages/web/src/app.css`:
- `.sidebar-files > li`: drop `justify-content: space-between`. Left padding `calc(var(--space-4) + var(--depth) * var(--space-16))`, with the other sides as now. `border-radius: var(--radius-chip)`.
- `.sidebar-files > li::before`: `content: ""`, `flex: none`, `width: var(--space-12)`, `text-align: center`.
- `.sidebar-files > [aria-expanded]::before`: `content: "›" / ""`. `.sidebar-files > [aria-expanded="true"]::before`: `rotate: 90deg`.
- `.sidebar-files > li > :first-child`: `flex: 1`, `min-width: 0`.
- `.sidebar-files > li:focus-visible`: `outline: 1.5px solid var(--accent)`, `outline-offset: -1.5px`.

`packages/web/test/sidebar.test.ts`: the unit tests below. Update the file comment to name the `file-tree` scene too.

`packages/web/test/scenes.ts`: the `file-tree` scene, the changed scenes and `SCENES`, as Test plan says. Add beside the sidebar constants:
- `ROOT`: `["analysis.nb.py", "data/", "figures/", "frames.py", "iris.nb.py", "notes/", "pictures.py", "plots.py", "pyproject.toml", "tables/"]`.
- `rowOf(view, name): Promise<string>`, the selector `.sidebar-files > li:nth-child(<n>)` of the row whose name is `name`. It throws if no row has it.
- `expectFocusedRow(view, name)`: `expectTexts` on `.sidebar-files > li:focus > :first-child` gives `[name]`.

`CLAUDE.md`, decisions log. Replace the two lines of the Sidebar entry with these four:

```
- **Sidebar:** Packages lists [project] dependencies, as a fresh clone installs those. Files is v2Files' tree of up to 1000
  paths, each folder closed on load. v2Pins' `data/iris.csv` row is a folder there, as its `tables/` is. A closed folder shows
  its pins' chip. Only a `.nb.py` opens, in this tab, as saving a module would add cell markers. ⌘B moves focus in and
  back. A file is stale if any pin of it is, and has no chip if no pin has a state.
```

## Test plan
`packages/web/test/sidebar.test.ts`, with the store fed by `applyBroadcast` as the file does now:
- AC 2: `the tree shows a folder's rows only while it and every folder above it are open`. Files `["a.nb.py", "data/iris.csv", "notes/2026/june.md", "notes/todo.md", "plots.py"]`. With no folder open, `treeRows` gives `a.nb.py` depth 0 file, `data` depth 0 closed, `notes` depth 0 closed, `plots.py` depth 0 file, with names `a.nb.py`, `data`, `notes`, `plots.py`. With `notes` open: `notes` open, then `notes/2026` depth 1 closed with name `2026`, then `notes/todo.md` depth 1 file with name `todo.md`, then `plots.py`. With only `notes/2026` open, the rows equal those with none open. With both open, `notes/2026/june.md` depth 2 follows `notes/2026`.
- AC 2: `folders match by whole names`. Files `["a/b/c.txt", "a/z.txt", "ab/x"]` with `a` open give `a` open, `a/b` depth 1 closed, `a/z.txt` depth 1, `ab` depth 0 closed.
- AC 6, 7, 8, 9: `keys move, open and close as in VS Code`. Rows of the first test with `notes` open, indexes 0 to 5. `ArrowDown` at 0 gives `{ focus: 1 }` and at 5 null. `ArrowUp` at 3 gives `{ focus: 2 }` and at 0 null. `ArrowRight` at 1 gives `{ toggle: "data" }`, at 2 `{ focus: 3 }`, at 4 null. `ArrowLeft` at 2 gives `{ toggle: "notes" }`, at 3 `{ focus: 2 }`, at 4 `{ focus: 2 }`, at 1 null and at 0 null. `Enter` at 1 gives `{ toggle: "data" }`, at 2 `{ toggle: "notes" }`, at 0 `{ open: "a.nb.py" }`, at 5 null for `plots.py`. `Home` at 3 gives null.
- AC 4: `a folder takes the state of the pins below it`. Cells pin `figures/a.svg`, `figures/b.png`, `tables/s.csv`, `t.csv` and `deep/x/y.csv`. After `pins` with the first synced, the second stale, the third and fifth synced and `t.csv` without a state, `pinnedPaths` holds the four paths that have a state, plus `figures` stale, `tables` synced, `deep/x` synced and `deep` synced. It holds nothing for `t.csv`. The test `a file that two cells pin is stale if either pin is, else synced if either is` stays as it is.
- AC 2 and 4: `a row shows its chip, and a closed folder shows its files' chip`. This replaces `a file row shows no chip until a pin of it has a state`, with listing `["a.nb.py", "data/iris.csv"]` and c2 pinning `data/iris.csv`. With no folder open, the `li`s read `a.nb.py` and `data/`. `data/` has `role="treeitem"`, `aria-level` 1 and `aria-expanded` false. It has no chip, then `chip chip-synced: ● pinned` after `pins` gives synced, then `chip chip-stale: ◆ stale` after stale, then none after `pins` with no cells. With `data` open and the pin stale, `data/` has `aria-expanded` true and no chip, and `iris.csv` has `aria-level` 2, no `aria-expanded` and the stale chip. The text still holds `data/iris.csv ← cell 2`.
- AC 10: `Tab reaches the last focused row, else the open notebook's, else the first`. Listing `["a.csv", "b.nb.py", "data/iris.csv"]` and notebook path `b.nb.py`. Exactly one `li` has `tabIndex` 0 in each case. With no active row it is `b.nb.py`. With active `data` it is `data/`. With active `data/iris.csv` and `data` closed it is `b.nb.py`. After a snapshot whose path is `x.nb.py`, with no active row, it is `a.csv`.

`packages/web/test/scenes.ts`, new scene `file-tree` with steps `browseFileTree`, in both themes:
1. Setup. Write `pictures.py`, `plots.py` and `frames.py` as `showFilesTab` does, plus `notes/2026/june.md` and `notes/todo.md`. Open `analysis.nb.py` with two cells: `# %% pin="figures/petal.svg"` with `from plots import plot` and `plot()`, then `# %% pin="tables/summary.csv"` with `csv(MEANS)`. Run both from a second socket. The mode line reads `nb`, `iris/analysis.nb.py`, `● 2 fresh`, `⌖ 2 pins`, `uv · py3.12`, `idle`, and both files hold what `showFilesTab` checks.
2. AC 2, 4 and 10. Click cell 1's editor and press ⌘B. `.sidebar-files` has `role="tree"` and `aria-label="Files"`. The names read `ROOT`. Every `li` has `role="treeitem"` and `aria-level` 1. `data/`, `figures/`, `notes/` and `tables/` have `aria-expanded="false"` and the others have none. `.sidebar-files .chip` reads `● pinned` twice, in the rows of `figures/` and `tables/`. The only `li[tabindex="0"]` is `analysis.nb.py`'s.
3. AC 10 and 6. Press Tab. `analysis.nb.py` has focus. Press ↑. It still has focus.
4. AC 6, 7, 4 and 10. Press ↓ twice. `figures/` has focus and is the only `li[tabindex="0"]`. Press →. `figures/` has `aria-expanded="true"` and keeps focus. The names are `ROOT` with `petal.svg` after `figures/`. `petal.svg` has `aria-level` 2 and the chip `● pinned`. `figures/` has no chip and `tables/` keeps its own.
5. AC 7, 8 and 9. Press →. `petal.svg` has focus. Press →. It keeps focus. Press ←. `figures/` has focus and is still open. Press ←. It is closed, the names read `ROOT` and its chip is back. Press ↵. It is open again.
6. AC 6, 7 and 8. Press ↓ 4 times. `notes/` has focus. Press →. `2026/` and `todo.md` follow it at level 2. Press →. `2026/` has focus. Press →. `june.md` follows it at level 3. Press →. `june.md` has focus. Press ←. `2026/` has focus. Press ←. `june.md` is gone. Press ←. `notes/` has focus. Press ←. `2026/` and `todo.md` are gone. Press ←. `notes/` keeps focus and the names are `ROOT` with `petal.svg`.
7. AC 10. Press Shift+Tab. `Packages` has focus. Press Tab. `notes/` has focus.
8. AC 9 and 6. Press ↓ twice. `plots.py` has focus. Press ↵. After 300 ms `location.href` is unchanged, `.sidebar` is there and `plots.py` has focus. Press Shift+↓. `plots.py` keeps focus. Press ↓ twice. `tables/` has focus. Press ↓. It keeps focus.
9. AC 4 and 9. Edit cell 2 from a second socket as `showFilesTab` edits its cell 3. Without showing the sidebar again, `tables/`'s chip reads `◆ stale`. Click `tables/`. It is open and has focus, `summary.csv` follows it at level 2 with `◆ stale`, and `tables/` has no chip. Click it again. It is closed and its chip reads `◆ stale`.
10. AC 5 and 10. `showAgain`. `petal.svg` still follows `figures/`, and `Files` has focus. Press Tab. `tables/` has focus.
11. AC 9. Click `analysis.nb.py`. After 300 ms `location.href` is unchanged and it has focus. Press ↵. After 300 ms `location.href` is unchanged. Press ↓ 5 times. `iris.nb.py` has focus. Press ↵ and wait for `connected`. The URL's `path` is `iris.nb.py` and its `project` is the one before. The mode line's second segment reads `iris/iris.nb.py`. There is no `.sidebar`.
12. AC 5, 10 and 2. Press ⌘B. The names read `ROOT` with every folder `aria-expanded="false"`. `iris.nb.py` has `aria-current="true"` and is the only `li[tabindex="0"]`. Press Tab. It has focus.
13. AC 9. Click `analysis.nb.py` and wait for `connected`. The URL's `path` is `analysis.nb.py`.
14. AC 3, 4 and 13, for the shot. Press ⌘B, then Tab, ↓ twice, →, and ↓ 3 times. `iris.nb.py` has focus. The names read `analysis.nb.py`, `data/`, `figures/`, `petal.svg`, `frames.py`, `iris.nb.py`, `notes/`, `pictures.py`, `plots.py`, `pyproject.toml`, `tables/`. The chips read `● pinned` and `◆ stale`. `.sidebar-heading` reads `Pins · 2`, and `.sidebar-note` reads `STALE_NOTE`. Then:
    - `petal.svg`'s name starts 16px right of `figures/`'s name, and `figures/`'s name starts 24px right of its row's left edge.
    - `getComputedStyle(row, "::before")` gives `content` `"›" / ""` and `rotate` `90deg` for `figures/`, `"›" / ""` and `none` for `notes/`, and `""` for `frames.py`.
    - `expectStyle` gives the focused row `outline-style: solid`, `outline-width: 1.5px` and `outline-color: var(--accent)`. It gives a name `color: var(--fg)`.
    - `expectFont` gives `notes/`'s row Inter.

Changed scenes in `packages/web/test/scenes.ts`, for AC 11:
- `sidebar-files`. `paths` becomes `ROOT`. The first chip check reads `● pinned` twice, for `figures/` and `tables/`, as `data/iris.csv`'s pin has no state. The row check on `data/iris.csv` becomes `data/`'s row reading `["data/"]`. After the edit of cell 3, the chips read `● pinned` and `◆ stale`. With `many/` written and `showAgain`, there are 6 rows, `many/` last, and `.sidebar-more` reads as before. Click `many/`. There are 1000 rows. After `many` is removed and `showAgain`, there are `ROOT.length` rows and no `.sidebar-more`. Click `notes/` before the resize to 1280×400, so the long name shows at level 2 and the checks on scrolling and no sideways scroll cover it. After the reload, the chips read `● pinned` and `◆ stale`.
- `sidebar-packages`. Step 1's names read `data/`, `iris.nb.py` and `pyproject.toml`.
- `SCENES` adds `{ name: "file-tree", steps: browseFileTree }` after `sidebar-packages`.

AC 1 and 13: run `tools/boxed.sh bun run shots` as a command of its own. It prints `88 shots, 0 problems`, or two more than `main`'s count. Open both `file-tree-*.png` beside `docs/wireframes/v2Files.dc.html` and check the rows, chevrons, indents, chips, focus outline and pins list match. Read the wireframe file to check AC 1's content and the README row.

AC 12: read `CLAUDE.md`'s Sidebar entry against Files to touch.

Also run `bun test`, `python -m unittest discover kernel` and `bun run typecheck`.

## Out of scope
Narrower readings:
- Every folder is its own row. VS Code's compact folders are left out. So is v2Pins' `data/iris.csv` on one row, which its own `tables/` row contradicts.
- Rows keep the listing's order, with folders among files by name. VS Code's folders-first order is left out.
- Only `.nb.py` files open. A plain `.py` module would open too, but saving it would add cell markers. Data files and previews stay out, as previews are a `Later` item.
- A notebook opens in this tab. A new tab, ⌘-click and middle-click are left out.
- The sidebar is hidden after the new page loads, and every folder starts closed. That matches `sidebar` AC 1. The open notebook's folder isn't opened to show its row.
- Keys beyond ↑ ↓ ← → ↵: Home, End, type-ahead, `*` and Space do nothing.
- No minibuffer command opens a notebook. The Minibuffer decision lists ops, and opening isn't one. Every row is reachable by keyboard.
- Empty folders aren't shown, as the listing has only files.
- The tree doesn't follow the disk. It is built from the listing that each show fetches, as before.
- The wireframe comes in this change. The owner approves it with the code at `accept`, not in a round of its own.

Left alone:
- The server, `GET /api/listing`, `listFiles`, `FILE_LIMIT` and the protocol.
- Renaming, deleting, making or dragging files from the tree. Selecting several rows.
- A layout for narrow windows.
- The CLI. The tree only moves between notebooks, and an agent lists files with `ls`.
- `DESIGN.md`. The tree uses existing tokens, and arrow keys inside a widget aren't in its Keys table, as the menu's and the minibuffer's aren't.
- Notes tagged with other slugs, including `[keyboard-a11y]`'s note on Tab stops in tables.
- `BACKLOG.md` and `IDEAS.md`. The loop keeps them.

## Dependencies
None.
