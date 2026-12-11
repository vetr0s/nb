# Sidebar

## Goal
⌘B shows a sidebar on the left of the document, and ⌘B again hides it. It is hidden on every page load, as the brief and v2Notebook ask. It has two tabs. Files lists the project's files, marks the open notebook, and shows this notebook's pins as v2Pins does: a chip on each pinned file and a `PINS · 3` list. `pins` left that part to this item. Packages lists the project's `[project] dependencies` from `pyproject.toml`. The server lists both through one new GET, since the page can't read the disk. The minibuffer gets `Show sidebar` and `Hide sidebar` with ⌘B, and the echo area's hints get `⌘B files`, which `minibuffer` left to this item. No Inbox note is tagged `[sidebar]`.

## Acceptance criteria
"⌘" means Meta on macOS and Ctrl elsewhere. "Token X" means the computed value equals that of `var(X)`. Cells count code cells from 1.

Showing and hiding

1. On a page load, and after a reload, the page has no `.sidebar`, and `.document` is as wide as the window.
2. ⌘B with focus in a cell's editor, or with focus on the page, shows the sidebar. ⌘B again hides it. A held ⌘B toggles it once.
3. ⌘K lists `Show sidebar` with keys `⌘B` while the sidebar is hidden, and `Hide sidebar` while it is shown. It comes after the notebook's commands, right before the theme command. It is listed without a notebook too, as the theme command is. Choosing it toggles the sidebar.
4. Showing the sidebar focuses its pressed tab button. Hiding it, while focus is inside it or on the page, gives focus back to what had it before the sidebar was shown. Example: click cell 2's editor and press ⌘B. `Files` has focus. Press ⌘B. Cell 2's editor has focus.

Layout and looks

5. `.shell` holds `.workspace`, then the mode line and the echo area as before. `.workspace` holds `aside.sidebar`, labelled `Files and packages`, then `main.document`. The sidebar is `--sidebar-width` wide and reaches from the window's top to the mode line's top. Its background is `--bg-dim` and its right border is 1px `--border`. Its content scrolls vertically inside it and never sideways, so a long path wraps. The document takes the rest of the width, and its column stays centered in it. The mode line and the echo area keep the full width at the window's bottom.
6. All text in the sidebar is `--fg`, except chips and the error. `--fg-dim` is not used there, as it is under 7:1 on `--bg-dim` in both themes. The error is `--err` on a `--bg` block, as `--err` on `--bg-dim` is under 7:1 in Vivendi. The open notebook's row has `--bg` behind it, weight 500 and `--radius-chip`, as in v2Pins.
7. The sidebar starts with two outline `Button`s, `Files` and `Packages`. The shown tab's button has `aria-pressed="true"` and the other `"false"`. The first show after a page load shows Files. A click on the other button shows that tab. Showing the sidebar again shows the tab last shown, until the page reloads.

Server

8. `GET /api/listing?project=<absolute folder>` with the token answers 200 with a JSON `ProjectListing`:
   - `files`: every entry under the folder that isn't a folder, as a `/`-separated path relative to it. The order is a depth-first walk that takes each folder's entries sorted by code unit, so `a/b/c.txt`, `a/z.txt`, `b.py`, `data/x.csv`, `data.txt`. A name that starts with `.`, and `__pycache__`, is left out and never entered. A symbolic link is listed and never followed, so a link loop can't hang the walk.
   - At most `FILE_LIMIT` files, which is 1000. `more` is true when any file was left out for that reason. The walk stops once it knows.
   - `dependencies`: `[project] dependencies` from the folder's `pyproject.toml`, as written and in order. `[]` without the file or the key.

   Without the token it is 401, as every request is. A `project` that isn't absolute gives 400 with `Add ?project= with the absolute path of the project folder.` A folder that can't be read gives 500 with `<folder> could not be listed (<reason>). Check that it exists and that you can read it.` A `dependencies` that isn't a list of strings gives 500 with the message `readDependencies` throws.

Files tab

9. The sidebar asks for the listing each time it is shown. Files shows `ul.sidebar-files` with one `li` per path, in the server's order, the path in a `span` first. The row of the open notebook has `aria-current="true"`. With `more`, `p.sidebar-more` reads `Only the first 1000 files are listed.` below the list.
10. Pins of the open notebook. A code cell's `pin` value names its file. A row whose path equals a pin's ends in a `Chip`: `◆ stale` with status `stale` if the store's `pins` has that pin stale, else `● pinned` with status `synced`. When the notebook has pins, `h2.sidebar-heading` reads `Pins · <count>` below the list, shown in capitals, and `ul.sidebar-pins` has one `li` per pinned cell in notebook order, reading `<path> ← cell <n>`, in `--font-code` at `--size-small`. When one of them is stale, `p.sidebar-note` below reads `A stale pin's file doesn't hold what its cell makes now. Run the cell to update it.` Chips, the list and the note follow the store as it changes, without the sidebar being shown again.

Packages tab

11. Packages shows `ul.sidebar-packages` with one `li` per dependency, as written and in order, in `--font-code` at `--size-small`. `p.sidebar-note` below reads `From [project] dependencies in pyproject.toml.` With no dependencies, only `p.sidebar-note` shows, reading `pyproject.toml lists no dependencies. Add the packages this notebook needs to [project] dependencies.`

Errors

12. When the listing fails, both tabs show `p.sidebar-error` with `role="alert"` in place of their content. For an answer that isn't 200, its text is the answer's body. For a request that never got an answer, it is connection.ts's `LOST` message.

Echo area

13. While the minibuffer is closed, `p.echo-hints` holds the spans `⌘K commands`, `⌘B files` and `⇧↵ run`, as in v2Notebook.

Scenes

14. `tools/boxed.sh bun run shots` exits 0 and prints `58 shots, 0 problems`. `sidebar-files-*.png` matches the sidebar of v2Pins and `sidebar-packages-*.png` shows the Packages tab in the same frame, apart from the departures under Out of scope.

## Files to touch
`packages/protocol/src/client.ts`: add `export const FILE_LIMIT = 1000` and the `ProjectListing` interface, `{ files: readonly string[]; more: boolean; dependencies: readonly string[] }`. Its doc comment says it is the body of `GET /api/listing` and restates AC 8's rules.

`packages/protocol/src/index.ts`: export both.

`packages/server/src/files.ts`: new. `listFiles(dir: string, limit: number): Promise<{ files: string[]; more: boolean }>`, the walk of AC 8. `readdir` with `withFileTypes` tells folders from links without following them. A folder it can't read throws AC 8's message naming that folder. File comment of two lines.

`packages/server/src/server.ts`: route `GET /api/listing` to a handler beside `blob`. It checks `isAbsolute`, then answers `Response.json` with `listFiles(project, FILE_LIMIT)` and `readDependencies(project)`. Any error becomes 500 with its message, as `prepareEnv` does. No Origin check, as it is a GET that changes nothing.

`packages/web/src/connection.ts`: `readProject(page: URL): Promise<ProjectListing>`. It fetches `/api/listing?project=<page's project>` on the page's origin. On an answer that isn't 200 it throws the body's text. On a failed fetch it throws `LOST`.

`packages/web/src/sidebar.tsx`: new, with a file comment.
- `sidebarCommand(open: Signal<boolean>): Command`, as `themeCommand` is: AC 3's labels, keys `⌘B`, and `run` flips `open`. ⌘B then goes through Status's one listener, so it does nothing in a dialog, the minibuffer or an HTML output's frame, as the other shortcuts do.
- `pinsOf(store): { path: string; cell: number; stale: boolean }[]`: the code cells whose `pin` has a value, in order, numbered as AC 10 says. `stale` is `store.pins` giving `stale`.
- `Sidebar({ open, store, list })`. It reads `open.value` and renders nothing while hidden, so toggling draws no cell again. It keeps the tab in state, so AC 7's last tab survives a hide. While shown it renders `aside.sidebar` with a panel that fetches on mount, keeps the listing or the error, and uses `useFocus` on the pressed tab button within the aside for AC 4. A reply that arrives after the panel unmounted is dropped. Until the reply, the panel shows only the tab buttons.

`packages/web/src/app.tsx`: `const sidebar = useSignal(false)`. App never reads its value. Wrap `<Sidebar>` and `main.document` in `div.workspace`. Pass `sidebar` to `Sidebar` and `Status`. New prop `list: () => Promise<ProjectListing>`.

`packages/web/src/main.tsx`: pass `list={() => readProject(page)}`.

`packages/web/src/status.tsx`: new prop `sidebar: Signal<boolean>`. `commandsOf` appends `sidebarCommand(sidebar)` before `themeCommand`. The hints get `<span>⌘B files</span>` between the two that are there.

`packages/web/src/app.css`:
- `.workspace`: a flex row with `flex-grow: 1` and `min-height: 0`.
- `.document`: `min-width: 0`. It keeps `flex-grow: 1` and its own scrolling.
- `.sidebar`: `flex: 0 0 var(--sidebar-width)`, `box-sizing: border-box`, `overflow-y: auto`, `padding: var(--space-16)`, `--bg-dim`, a 1px `--border` right border, `--font-ui` at `--size-code`, `overflow-wrap: anywhere`.
- `.sidebar-tabs`: a flex row, gap `--space-4`, each button `flex: 1`.
- Rows: no list style, padding `--space-4 --space-8`. A row with a chip is a flex row with the chip at its end. `[aria-current="true"]` as AC 6 says.
- `.sidebar-heading`: `--size-small`, weight 600, `text-transform: uppercase`, `letter-spacing: 0.06em`, `--fg`.
- `.sidebar-pins`, `.sidebar-packages`: `--font-code` at `--size-small`. `.sidebar-note` and `.sidebar-more`: `--size-small`, `--fg`.
- `.sidebar-error`: `--err` on `--bg`, padding `--space-8`, `--radius-control`.

`packages/web/test/sidebar.test.ts`: new. The unit tests below.

`packages/web/test/connection.test.ts`: the `readProject` test below.

`packages/server/test/listing.test.ts`: new. The server tests below.

`packages/web/test/scenes.ts`: the two scenes below, the changed scenes, and `SCENES`.

`CLAUDE.md`, decisions log. The file is over its limit, so extend one entry and add one:
- **Minibuffer**: "plus pin, promote and theme" becomes "plus pin, promote, sidebar and theme".
- New: `**Sidebar** (2026-12-11)**:** Packages lists [project] dependencies, as that is what a fresh clone installs. Files lists paths, not v2Pins' tree, without dot names or __pycache__, and stops at 1000, as a data folder can hold more than a page can draw. ⌘B moves focus in and back, as Tab moves by cell.`

## Test plan
`packages/server/test/listing.test.ts`. A server from `createServer` with token `secret` and a temporary folder per test, as projects.test.ts does. A helper GETs `/api/listing?project=<dir>` with the token.
- AC 8: `files are listed depth first, sorted, without dot names or __pycache__`. The folder holds `b.py`, `a/z.txt`, `a/b/c.txt`, `data.txt`, `data/x.csv`, `.env`, `.git/x`, `__pycache__/m.pyc`, `sub/__pycache__/n.pyc`, `sub/.hidden/y`, a link `link.txt` to `b.py` and a link `loop` to the folder itself. The body equals `{ files: ["a/b/c.txt", "a/z.txt", "b.py", "data/x.csv", "data.txt", "link.txt", "loop"], more: false, dependencies: [] }`, and the content type is JSON.
- AC 8: `dependencies are pyproject's, as written`. With `dependencies = ["pandas>=2", "matplotlib"]`, `dependencies` equals that list and `files` holds `pyproject.toml`. With a `[project]` table and no key, it is `[]`.
- AC 8: `only the first FILE_LIMIT files are listed, and more says so`. `FILE_LIMIT + 1` files named `f0000` up: `files` has `FILE_LIMIT` entries, the last `f0999`, and `more` is true. With `FILE_LIMIT` files, `more` is false.
- AC 8: `a request without the token, or with a relative project, is refused`. No token gives 401. `project=rel` gives 400 with AC 8's text.
- AC 8: `a folder that can't be listed, or bad dependencies, gives the reason`. A missing folder gives 500 whose body starts with that folder and holds `could not be listed`. `dependencies = "pandas"` gives 500 with `readDependencies`'s message.

`packages/web/test/connection.test.ts`:
- AC 12: `readProject lists the page's project, and says why it can't`. A stand-in server answers `/api/listing` with a listing for `project=/my p`. `readProject` resolves to it, and the request was `/api/listing?project=%2Fmy+p`. An answer of 500 `nope` rejects with `nope`. After the server stops, it rejects with `LOST`.

`packages/web/test/sidebar.test.ts`, on a store fed with `applyBroadcast` as in status.test.tsx:
- AC 3: `the command shows or hides the sidebar by ⌘B`. With `signal(false)`, label `Show sidebar` and keys `⌘B`. `run` makes it true. A new command then reads `Hide sidebar`, and its `run` makes it false.
- AC 10: `pins are the pinned code cells, numbered among code cells`. Cells c1 code with `pin="figures/a.svg"`, c2 md, c3 code, c4 code with `pin="b.csv"`, c5 code with a bare `pin`. `pinsOf` gives `figures/a.svg` cell 1 and `b.csv` cell 3, neither stale. After `pins` with c1 synced and c4 stale, only `b.csv` is stale. After `cellAttrs` drops c1's pin, only `b.csv` is left.

`packages/web/test/scenes.ts`. Keys go through `pressChord`. A helper `showAgain` presses ⌘B, waits until there is no `.sidebar`, presses ⌘B and waits for `.sidebar`.

New scene `sidebar-files`, in both themes:
1. AC 1: after `connected`, there is no `.sidebar` and `.document`'s width is `innerWidth`.
2. Write `pictures.py`, `plots.py` and `frames.py` as `showPins` does, `.gitignore`, `__pycache__/old.pyc`, `notes/.cache/x.txt` and `notes/${"long-".repeat(12)}name.md`. Open `analysis.nb.py` with three cells: `pin="figures/petal.svg"` with `from plots import plot` and `plot()`, `pin="figures/sepal-hist.png"` with `plot()`, and `pin="tables/summary.csv"` with `showPins`' table of means. Run all three from a second socket, and wait for the mode line's `⌖ 3 pins` and the three files.
3. AC 2, 4 and 7: click cell 2's editor and press ⌘B. `.sidebar` is there, `Files` has focus with `aria-pressed="true"`, and `Packages` has `"false"`.
4. AC 5: `.workspace`'s children are `aside.sidebar` and `main.document`, and the aside's label is `Files and packages`. The sidebar's box is left 0, top 0, width 280, and its bottom is the mode line's top. `.document` starts at 280 and ends at `innerWidth`. The first cell's center is within 1px of `(280 + innerWidth) / 2`. `expectStyle` on `.sidebar` for width, background and right border. `expectModeLineAtBottom`.
5. AC 8 and 9: the paths of `.sidebar-files > li > :first-child` are `analysis.nb.py`, `data/iris.csv`, `figures/petal.svg`, `figures/sepal-hist.png`, `frames.py`, `iris.nb.py`, the long `notes/…name.md`, `pictures.py`, `plots.py`, `pyproject.toml`, `tables/summary.csv`. The only `li[aria-current=true]` starts with `analysis.nb.py`. There is no `.sidebar-more`.
6. AC 10: `.sidebar-files .chip` texts are `● pinned` three times. `.sidebar-heading` reads `Pins · 3`. `.sidebar-pins > li` read `figures/petal.svg ← cell 1`, `figures/sepal-hist.png ← cell 2` and `tables/summary.csv ← cell 3`. There is no `.sidebar-note`. Edit cell 3 from a second socket. Without showing the sidebar again, the chips read `● pinned`, `● pinned`, `◆ stale` and the note reads AC 10's text.
7. AC 6: `expectStyle` gives `--fg` to a path, `.sidebar-heading`, a `.sidebar-pins` line and `.sidebar-note`, and `--font-code` to the pins line. The current row has `--bg` behind it and weight 500. The stale chip is `--warn`.
8. AC 2 and 4: press ⌘B held with 3 repeats. There is no `.sidebar`, and cell 2's editor has focus.
9. AC 3: press ⌘K and type `sidebar`. The options read `Show sidebar⌘B`. Enter. `.sidebar` is there and `Files` has focus. Press ⌘K and type `sidebar`. The options read `Hide sidebar⌘B`. Escape.
10. AC 9: write 1000 files `many/0000.txt` to `many/0999.txt`. `showAgain`. `.sidebar-files > li` count 1000 and `.sidebar-more` reads `Only the first 1000 files are listed.` Remove `many`. `showAgain`. 11 rows and no `.sidebar-more`.
11. AC 5: resize to 1280×400. The sidebar's `scrollHeight` is above its `clientHeight`. `expectNoSidewaysScroll` on `.sidebar` and `html`. `expectModeLineAtBottom`. Resize to 1280×800.
12. AC 1: reload and wait for `connected`. There is no `.sidebar`.
13. AC 14: click cell 2's editor and press ⌘B, so the shot shows Files with the pins.

New scene `sidebar-packages`, in both themes:
1. AC 3 and 9: open a missing notebook as `open-failed` does and wait for the alert. Press ⌘K. The options read `Show sidebar` then the theme command. Escape. Press ⌘B. The paths are `data/iris.csv`, `iris.nb.py` and `pyproject.toml`, and no row has `aria-current`.
2. AC 7 and 11: open `iris.nb.py` again. Press ⌘B and click `Packages`. Its button has `aria-pressed="true"`. `.sidebar-packages > li` read `pandas` and `matplotlib`, and `.sidebar-note` reads `From [project] dependencies in pyproject.toml.` `expectStyle` gives the items `--font-code` and `--size-small`, and the note `--fg`.
3. AC 7: `showAgain`. `Packages` still has `aria-pressed="true"` and the list is back.
4. AC 11: write `pyproject.toml` without `dependencies`. `showAgain`. There is no `.sidebar-packages`, and `.sidebar-note` reads AC 11's empty text.
5. AC 12 and 6: write `dependencies = "pandas"`. `showAgain`. `.sidebar-error` has `role="alert"` and reads `readDependencies`'s message for that file. `expectStyle` gives it `--err` on `--bg`. Click `Files`. The same error shows. Click `Packages`.
6. AC 14: write the example's `pyproject.toml` back. `showAgain`. `pandas` and `matplotlib` are listed, for the shot.

Changed scenes:
- `mode-line`, AC 13: `.echo-area` reads `⌘K commands⌘B files⇧↵ run`.
- `minibuffer`, AC 3 and 13: both checks of `.echo-hints > span` expect `⌘K commands`, `⌘B files`, `⇧↵ run`. The cell 2 labels get `Show sidebar` before the theme command, and the last spans get `⌘B` before `⌘⇧T`. Without a cell, the labels are `NO_CELL`, `Show sidebar`, then the theme command. ArrowUp from the first still selects the theme command.
- `SCENES` adds `sidebar-files` and `sidebar-packages` after `theme-toggle`.

AC 14: `tools/boxed.sh bun run shots` prints `58 shots, 0 problems`. Open both `sidebar-files-*.png` and compare them with v2Pins' sidebar. Open both `sidebar-packages-*.png` and check the frame is the same.

Also run `bun test`, `python -m unittest discover kernel` and `bun run typecheck`.

## Out of scope
Narrower readings:
- Packages lists the declared dependencies only. Installed packages, their versions, and installing from the sidebar are left out. `nb add` and the inline install don't write `pyproject.toml`, so such a package shows once the user lists it.
- Files is a flat list of paths. v2Pins' tree, with folder rows, indented children and `data/iris.csv` folded onto one row, is left out. So are expanding and collapsing.
- The list is read-only. Opening a notebook or a file from it, and previews with "load in new cell", are left out. Previews are a `Later` item.
- The file list is fetched when the sidebar is shown and doesn't follow the disk. A file that a pin writes for the first time shows on the next show. Chips and the pins list follow the store live.
- The pins are the open notebook's. Pins of other notebooks in the project aren't marked. A pin path is matched to a file path exactly, so `./figures/a.svg` marks no row.
- Hidden on every load. Neither the open state nor the tab is kept across reloads.
- Escape, a click outside, or Tab past the end don't hide the sidebar. Only ⌘B and the minibuffer do.
- The tabs are two toggle buttons with `aria-pressed`, as the pin dialog's formats are. No arrow-key tablist. Switching tabs has no minibuffer command, as the buttons are reachable by Tab, like copy and save.
- A layout for narrow windows. The sidebar keeps its width and the document gets what is left.
- Whether a real browser lets the page have ⌘B. Firefox opens its bookmarks sidebar on it. The scenes send keys through CDP, which skips the browser's own shortcuts, as the `[audit-web]` ⌘⇧T notes say.

Departures from v2Pins:
- `PINS · 3` is `--size-small`, as 11px has no token. The rows use `--size-code` and the token spaces nearest to the wireframe's.
- The file chips are the `Chip` primitive, with its background, not bare colored text.
- The stale note names what to do. The wireframe's text named only one of the reasons a pin goes stale.
- Notes are `--fg`, not the wireframe's gray, which is under 7:1 on `--bg-dim`.

Left alone:
- `readDependencies`' message, which ends `then open the notebook again`.
- The CLI. No command lists files or dependencies.
- Notes tagged with other slugs, including the `[audit-web]` mode line and ⌘⇧T notes.
- `BACKLOG.md` and `IDEAS.md`. The loop keeps them.

## Dependencies
None.
