# Edit markdown as rendered text

## Goal
Today a markdown cell is rendered HTML until a click or Enter swaps it for a raw text box. Closing the box swaps the HTML back. Because the HTML and the source have different heights, prose-cell.tsx and `blockSpan` in markdown.ts carry about 150 lines that guess which source line a click on the HTML meant. Six backlog items have fixed bugs in that guess. After this change a markdown cell is always its CodeMirror editor, drawn as in Obsidian's live preview. Headings, emphasis, links, lists, quotes, code blocks and tables are drawn in place by decorations. Markdown syntax shows only on the lines that hold the caret, and only while the cell has focus. The rendered text and the source are one layout, so a click lands on the character under the pointer with no mapping. The raw text box, `ProseCell`, `blockSpan` and the `.prose` styles go. `marked` stays only to draw tables. The protocol, server, format, CLI and kernel do not change.

## Acceptance criteria

Terms. A cell's lines are counted from 1. A **caret line** is a line that a selection range touches while the cell's editor has focus. A cell without focus has no caret lines. A line that is not a caret line is **drawn**. "Hidden" means the characters are not in the DOM, so a `.cm-line`'s `textContent` lacks them. "⌘" means Meta on macOS and Ctrl elsewhere, as now.

The look of each part reuses the tokens that the `.prose` rules use today. Class names are fixed here so that scenes can find each part:

| Part | Class | Where |
|---|---|---|
| Heading line, levels 1 to 6 | `md-h1` … `md-h6` | the `.cm-line` |
| Quote line | `md-quote` | the `.cm-line` |
| Code block line | `md-code` | the `.cm-line` |
| Emphasis, strong, inline code, link text | `md-em`, `md-strong`, `md-code-span`, `md-link` | a span over the text |
| Bullet | `md-bullet` | the element drawn in place of `-`, `*` or `+` |
| Drawn table | `md-table` | the block that holds the `<table>` |

Structure

1. A markdown cell is `div.cell.cell-prose[data-cell]` holding a CodeMirror editor from the moment it is drawn. It has no `.prose` element, no `tabIndex` of its own and no separate source box. Lines that are not headings or code use `--font-ui`, `--size-prose` and `--line-height`. At a 1280px window a line is 760px wide at left 260. An empty markdown cell is one line, 24px tall, and a click on it puts the caret there. Typing is sent and saved as in a code cell. A change from the file or from another client shows in the cell, drawn by these rules.

Caret lines

2. On a drawn line these are hidden: each `#` run of an ATX heading, plus the one space after the opening run. The `*`, `_`, `**` and `__` delimiters of emphasis. The backtick runs of inline code. The `[` of an inline link and everything from its `]` to its `)`. Each `>` of a quote, plus one space after it. The whole text of a code fence line, info string included. A bullet marker `-`, `*` or `+` is drawn as `•`. On a caret line each of these shows as typed. When the caret moves to a line, that line shows its syntax. When the caret leaves, the line is drawn again. A selection over several lines shows the syntax of every line it touches. When focus leaves the cell, every line is drawn.
3. While a mouse button that was pressed in the cell is held, no line of that cell changes between drawn and caret. The lines change when the button is released anywhere in the page. So a press and release a pixel apart on a drawn line leave a collapsed caret at the press point. They do not select the characters that the reveal moved under the pointer.

Drawn parts

4. An ATX heading line carries `md-hN` for its level on every line, caret lines included. Levels 1, 2 and 3 use `--size-h1`, `--size-h2` and `--size-h3`. Levels 4 to 6 use `--size-prose`. All use weight 600, and level 1 has letter spacing `-0.01em`, as `.prose` has today. Example: a cell holds `# Title`, a blank line, `One.`, a blank line and `## Sub`. A click right of `Title` and typing `s` makes the first line read `# Titles` at `--size-h1`. The `md-h2` line reads `Sub`. The file then holds `# # Titles`.
5. Emphasis is italic in `md-em`. Strong is weight 700 in `md-strong`. Inline code is `md-code-span`: `--font-code`, `--size-code`, `--bg-dim` background, `--radius-chip` corners, `0 var(--space-4)` padding and never italic. Inside a heading, inline code takes the heading's size. These styles hold on caret lines too.
6. An inline link `[text](url)` whose URL starts with `http:`, `https:` or `mailto:`, ignoring case, draws its text as `md-link` in `--accent`, underlined. A click on that text opens the URL with `window.open(url, "_blank", "noreferrer")`. The caret, the focus and the drawn lines stay as they were. A link to any other URL draws only its text, without `md-link`, and a click on it places the caret. On a caret line no text is `md-link`, so a click there places the caret.
7. A bullet marker is drawn as `md-bullet` reading `•`. Ordered list markers such as `10.` show as typed on every line. Each line inside a quote carries `md-quote`, with `var(--space-28)` left padding.
8. A fenced or indented code block at the top level of the cell gives each of its lines `md-code`: `--font-code`, `--size-code`, `--bg-dim` background and `0 14px` padding. The block's first line has rounded top corners and its last line rounded bottom corners, both `--radius-control`. A drawn fence line shows no text and keeps the background, so it reads as the block's padding. Text inside a code block is never drawn as markdown. Long code lines wrap, and the document does not scroll sideways.
9. A GFM table at the top level of the cell, while none of its lines is a caret line, is drawn as one `.md-table` block in place of its lines. It holds the `<table>` that `renderMarkdown` makes from the table's source. It keeps the current look: `th` has a 1px `--border` bottom line, columns follow their `:--` alignment, and a table wider than the cell scrolls sideways inside `.md-table` while `.document` does not. When any line of the table is a caret line, all its lines show as typed with no decoration. A click on a drawn table's header row puts the caret at the start of the table's first line. A click on its n-th body row puts the caret at the start of the table's line n + 2, as the `|---|` line shows no row. The table then shows as typed. ArrowDown from the line above a drawn table puts the caret on its first line, and ArrowUp from the line below puts it on its last line. Either way the table shows as typed.
10. Everything else shows as typed on every line: raw HTML, images, reference links, autolinks `<url>`, bare URLs, `~~strikethrough~~`, task boxes `[ ]` and `[x]`, setext headings, rules `---`, escapes and entities. Raw HTML is never an element: a markdown cell holds no `script` or `b` element for `<script>` or `<b onclick=…>` source, and no script in it runs. Code blocks and tables inside a list or quote show as typed, apart from the quote's `>` and the bullet that rule 2 hides or draws.

Clicks

11. A click anywhere on a line puts the caret at the character under the pointer, on drawn lines and caret lines alike. A drawn line then shows its syntax around the caret. Example: a paragraph that wraps to at least three visual lines. A click 1px right of the left edge of a word on its third visual line, then typing `!`, puts `!` right before that word in the source. Example: a cell of 30 one-line paragraphs separated by blank lines. A click on `Paragraph 24.` puts the caret in that line, and a click on the blank line below it puts the caret on the blank line.

Keys and focus

12. Tab from a cell's editor moves focus to the next cell's editor, markdown or code, and Shift+Tab to the previous one. A link inside a markdown cell is not a Tab stop. Enter in a markdown cell inserts a line break. Esc in a markdown cell changes nothing: focus stays and the lines stay as they are. The ⌘ keys of keyboard-cells work as before. ⇧↵ or `Delete cell` onto a markdown cell gives focus to its editor. A markdown cell made by ⌘⇧M takes focus with the caret at the end of its text. While its editor has focus, a markdown cell has a 1.5px `--accent` outline, 4px out. Without focus it has none.

Removed code and docs

13. `packages/web/src/prose-cell.tsx` is gone, and so are `blockSpan` and `inside` in markdown.ts and every `.prose` rule in app.css. `renderMarkdown` remains and is used only for tables. DESIGN.md describes the prose cell as live preview and its Keys table has no `↵` / `Esc` row. CLAUDE.md lists `@lezer/markdown` in the dependency table and its Prose decision describes live preview.

Checks

14. `tools/boxed.sh bun run shots` exits 0 and prints `80 shots, 0 problems`. `bun test`, `python -m unittest discover kernel` and `bun run typecheck` pass.

## Files to touch
`packages/web/package.json` and `bun.lock`: add `@lezer/markdown` with `bun add @lezer/markdown` in `packages/web`. See Dependencies.

`packages/web/src/live-markdown.ts`, new. A file comment explains the design: the cell is parsed whole by `@lezer/markdown` configured with its `Table` extension, and decorations draw it. It exports:
- `previewOf(state: EditorState, caretLines: ReadonlySet<number>): DecorationSet`. It parses `state.doc` and walks the tree. It returns line decorations for AC 4, 7 and 8, mark decorations for AC 5 and 6, replace decorations that hide the syntax of AC 2 on lines not in `caretLines`, a `•` widget for each bullet marker not on a caret line, and a block replace widget for each top-level table with no line in `caretLines`. It skips every decoration in a table that has a caret line. Line numbers are 1-based, as `doc.line` counts.
- `livePreview: Extension`. It is a `StateField` that holds the focus, whether a press is held, the caret lines and the `DecorationSet`. Block widgets must come from a state field, not a view plugin. Focus arrives through `EditorView.focusChangeEffect`. The caret lines are none without focus, the lines saved at the press while a press is held, and else the lines the selection touches. The field provides `EditorView.decorations`. `EditorView.domEventHandlers` handles `mousedown`. On a `.md-link` it opens the URL as AC 6 says, prevents the default and returns true so CodeMirror leaves the caret alone. Otherwise it marks a press, and a `mouseup` listener on the window ends it.
- The table widget's `toDOM` builds `div.md-table` from `renderMarkdown`. Its own `mousedown` handler finds the row and puts the caret at that row's line as AC 9 says, then focuses the editor.
- The parse runs on each change. Mark it `shortcut: parses the whole cell on every edit, move to an incremental Language if long cells lag`.

`packages/web/src/editor.tsx`: `MARKDOWN` gains `livePreview` and its content `aria-label` becomes `Markdown cell`.

`packages/web/src/app.tsx`: a markdown cell renders as `<div class="cell cell-prose" data-cell={cell.id}>` around `<Editor>`, keyed by its id, as a code cell does. Drop the `ProseCell` import.

`packages/web/src/prose-cell.tsx`: delete.

`packages/web/src/markdown.ts`: delete `blockSpan` and `inside`. The file comment says it renders the tables of markdown cells.

`packages/web/src/status.tsx`: `focusCell` focuses `.cell[data-cell="…"] .cm-content` for either kind. `sourceOfCell` drops the fallback for a markdown cell without an editor, as every drawn cell now has one, and no longer needs the store. Fix both comments.

`packages/web/src/commands.ts`: the comment on `Page.focus` says it gives a cell's editor focus.

`packages/web/src/app.css`:
- Remove every `.prose` rule, `.cell-prose:focus-visible` and the `min-height` of `.cell-prose`. Give the outline of AC 12 to `.cell-prose` with focus within.
- Add the `md-*` rules of AC 4 to 9. The `.md-table` rules take over what `.prose table`, `th`, `td`, `a`, `code` and `img` did, since marked's table cells can hold links, code and images.

`DESIGN.md`:
- In Cell anatomy, the Prose cell line becomes: drawn as rendered text while it is edited, as in Obsidian's live preview. Markdown syntax shows only on the lines with the caret, while the cell has focus. Headings take the h1 to h3 sizes. Code blocks are `--bg-dim` blocks in the code font with 14px side padding. A table shows as source while the caret is in it. Focus gives the cell the focus outline, 4px out.
- In Keys, delete the `↵` / `Esc` row.

`CLAUDE.md`:
- Dependency table: add `@lezer/markdown | web | markdown's syntax tree with positions, which live preview draws`. Change marked's reason to `tables in markdown cells`.
- Decisions log. Replace the **Prose** entry with: a markdown cell is always its editor, drawn as in Obsidian's live preview, so a click lands where it points. Syntax shows only on the caret's lines while the cell has focus, and a press shows it only once released, else a reveal moves text under the pointer. Only top-level code blocks and tables are drawn, as a list's or quote's prefix splits their lines. A table is marked's HTML until the caret enters it. Raw HTML shows as text and only web and mail links open, as a script in the app's page could run code.

`packages/web/test/live-markdown.test.ts`, new. `packages/web/test/markdown.test.ts` and `packages/web/test/scenes.ts`: the tests below.

## Test plan
`packages/web/test/live-markdown.test.ts`. A helper `shown(doc, caretLines = [])` makes `EditorState.create({ doc })`, calls `previewOf` and lists every decoration in order as a string. A line decoration is `line N class`. A mark is `mark "text" class`, with the href of a `md-link` after it. A replace without a widget is `hide "text"`. A block widget is `table "text"`, and any other widget is `bullet "text"`.

- AC 2 and 4: `heading marks hide off the caret line and the size stays`. For `# Title ##\n\n## Sub\n#### Four` with no caret lines: `line 1 md-h1`, `hide "# "`, `hide "##"`, `line 3 md-h2`, `hide "## "`, `line 4 md-h4`, `hide "#### "`. With caret line 1: the same without the two hides on line 1.
- AC 2 and 5: `emphasis and code keep their style and hide their delimiters`. For ``*a* **b** _c_ __d__ `e` *f `g`*`` with no caret lines: `md-em` over `*a*`, `_c_` and the last emphasis, `md-strong` over `**b**` and `__d__`, `md-code-span` over `` `e` `` and `` `g` ``, and a hide for each delimiter and backtick run. With caret line 1: the same marks and no hides.
- AC 2 and 6: `only web and mail links are links, and every inline link hides its syntax`. For `[a](https://x.com "t") [b](javascript:alert(1)) [c](mailto:m@x.com) [d](HTTP://X.COM)` with no caret lines: `md-link` over `a`, `c` and `d` with their URLs, none over `b`. Each of the four hides its `[` and its `](…)`. With caret line 1: no decorations.
- AC 2 and 7: `bullets are drawn, numbers are typed, quotes are indented`. For `- a\n* b\n+ c\n1. d\n> e` with no caret lines: `bullet "-"`, `bullet "*"`, `bullet "+"`, nothing on line 4, `line 5 md-quote`, `hide "> "`. With caret lines 1 and 5: no bullet on line 1 and no hide on line 5. The other decorations stay.
- AC 2 and 8: `top-level code blocks are drawn and their text is not markdown`. For ```` ```py\n# not *x*\n```\n\n    indented ```` with no caret lines: `line 1 md-code`, `hide "```py"`, `line 2 md-code`, `line 3 md-code`, `hide "```"`, `line 5 md-code`, and no `md-h1` or `md-em`. With caret line 1: no hide on line 1, and line 3's hide stays. For ```` - a\n\n  ```\n  x\n  ``` ```` only `bullet "-"`.
- AC 9: `a top-level table is one block until the caret enters it`. For `| a |\n|-|\n| *1* |\n\nafter` with no caret lines: exactly `table "| a |\n|-|\n| *1* |"`. With caret line 2: no decorations at all. For `> | a |\n> |-|\n> | 1 |`: no table, only `md-quote` lines and `hide "> "` on each line.
- AC 10: `everything else is left as typed`. For ``![i](https://x.com/y.png) [r][ref] <https://x.com> https://x.com ~~s~~ <b>x</b> \*e\* &amp;\n\nTitle\n===\n\n---\n\n- [x] done\n\n[ref]: https://x.com`` with no caret lines: only `bullet "-"` on the task line. For `""`: nothing.

`packages/web/test/markdown.test.ts`:
- AC 13: delete the four `blockSpan` tests and its import. `markdown renders as HTML`, `raw HTML shows as text`, the link test and `text can't break out of an attribute` stay, as tables still go through `renderMarkdown`.
- AC 9 and 10: add `a table's cells keep raw HTML as text and only web links`. `renderMarkdown("| <b>x</b> | [a](javascript:alert(1)) | [b](https://x.com) |\n|-|-|-|\n")` contains `&lt;b&gt;`, no `<b>`, no `javascript:`, and one `<a target="_blank" rel="noreferrer" href="https://x.com"`.

`packages/web/test/scenes.ts`. The three markdown scenes keep their names and are rewritten. Other scenes change only their selectors. A helper `clickAt(view, x, y)` and the existing `drag` drive the mouse through `Input.dispatchMouseEvent`.

Scene `markdown`, rewritten `showProse`. It opens the same notebook as now: an empty markdown cell, `SAMPLE` and `x = 1`. Nothing has focus.
1. AC 1: the empty `.cell-prose` is 24px tall. `.cell-prose .prose` matches nothing, and each `.cell-prose` holds one `.cm-editor`.
2. AC 2 and 4: the `.md-h1`, `.md-h2` and `.md-h3` lines read `Iris quick look at df`, `Species` and `Sizes`, at `--size-h1`, `--size-h2` and `--size-h3`, weight 600. No `.cm-line` of the `SAMPLE` cell starts with `#` or `>`.
3. AC 5: the first `.md-em` reads `quick` and is italic in Inter. `.md-strong` reads `strong` at weight 700. The paragraph's `.md-code-span` has `--font-code`, `--size-code` and `--bg-dim`, in JetBrains Mono. The `.md-code-span` in `.md-h1` has the computed font size of `--size-h1`. `.md-em .md-code-span` has `font-style: normal`. One italic font face is loaded, as now.
4. AC 6: `.md-link` texts are `["a link"]`, in `--accent`. The second paragraph's line contains `a script` and not `javascript`. Stub `window.open` to record its arguments into `window.opened`. Click `.md-link`. `window.opened` is `[["https://example.com", "_blank", "noreferrer"]]`, no `.cm-focused` is in the page, and the `.md-h1` line still reads without `#`.
5. AC 7: the bullet lines read `• Iris setosa`, `• Iris versicolor`, `  • found in the north`, `• [x] load the data` and `• [ ] plot it`. A line reads `10. first`. The `.md-quote` line reads `Petals are measured at their widest.` with `padding-left` of `--space-28`.
6. AC 8: the `.md-code` lines read `""`, the `df.groupby…` line and `""`, in `--font-code` and `--size-code` on `--bg-dim`. The first has `border-top-left-radius` and the last `border-bottom-left-radius` of `--radius-control`. The `df.groupby` line is taller than one line, and `.document` does not scroll sideways.
7. AC 9: `.md-table th` texts are the four headers. `th` has a 1px solid `--border` bottom border, the first `th` is left aligned and the last right aligned. At a 240px window `.md-table` scrolls sideways and `.document` does not. Back to 1280px.
8. AC 10: `.cell-prose :is(script, b)` matches nothing and `document.title` is unchanged. Lines contain `<b onclick=`, `~~struck~~` and `---` as typed.
9. AC 3: `drag` along the `Load the sample data…` line. `getSelection().toString()` starts with `Load`, and `.cell-prose .cm-line::selection` has `--bg-accent` behind `--fg`. Clear the selection and blur.

Scene `markdown-editing`, rewritten `editProse`, on the slow server. Its notebook: a markdown cell `# Title\n\nOne [link](https://example.com).\n\n## Sub`, a markdown cell `[Below](https://example.com).`, an empty markdown cell and `x = 1`. The first marker is untidy, as now, so a save shows.
1. AC 4, the backlog's acceptance: no save happens on open. Click 4px right of the end of `Title` on the `.md-h1` line and type `s`. The `.md-h1` line reads `# Titles` at `--size-h1`, the `.md-h2` line reads `Sub`, and the file gets `\n# # Titles\n#\n# One`.
2. AC 1 and 12: the focused `.cell-prose` has a 1.5px `--accent` outline and a transparent background. The second has no outline. A paragraph line has `--fg`, `--font-ui`, `--size-prose` and `--line-height`, at left 260 and 760 wide.
3. AC 2: press ArrowDown twice. The caret line reads `One [link](https://example.com).` and the `.md-h1` line reads `Titles`. Press Shift+ArrowUp twice. Both lines show their syntax: `# Titles` and the full link line. Press ArrowRight, which collapses the selection at its end on the link line.
4. AC 12: press End, then Enter, and type `Two.`. A new line reads `Two.`. Press Escape. Focus stays in the same `.cm-content`, and the lines are unchanged.
5. AC 2 and 12: press Tab. Focus is in the second `.cell-prose`'s `.cm-content`. The first cell's lines read `Titles`, `""`, `One link.`, `Two.`, `""`, `Sub`. Press Shift+Tab and focus is back in the first. Press Tab three times. Focus is in the code cell's editor. That shows the link in the second cell is no Tab stop.
6. AC 1: write the file with `Below` as `**Below**`. The second cell's `.md-strong` reads `Below`, its line reads `Below.`, and the page saves nothing.

Scene `markdown-clicks`, rewritten `clickProse`, with `COUNT_EDITS`. Keep `clickLine` for clicks that type `!` into a line, and wait for the echo after each Backspace.
1. AC 11: open a cell with one paragraph, `**Bold** start` and then enough words to wrap to at least three visual lines, with the unique word `WORD3` on the third. Check the three lines with the paragraph's client rects. Click 1px right of the left edge of `WORD3`, found with a `Range` over it. Type `!`. The line contains `!WORD3`. Backspace.
2. AC 3: blur. Press 1px right of the left edge of `start`, move 1px right, release. `getSelection().isCollapsed` is true. Type `!`. The line contains `**Bold** !start`. Backspace.
3. AC 11: open `paragraphs(30)`. Click the middle of `Paragraph 24.` and see typing land in it. Click the blank line below it, type `!`, and see a line that reads `!`. Backspace.
4. AC 8 and 11: open `paragraphs(30)` followed by a fence of `c1 = 1` to `c15 = 1`. Click the middle of the lines of `c1`, `c5` and `c15`. Typing lands in each.
5. AC 9: open `paragraphs(30)`, a blank line, the 14-line table of today's scene, a blank line and `after.`. For rows 0, 1 and 12 of `.md-table table`: click the row's middle, type `!`, and see `!` at the start of `table[row === 0 ? 0 : row + 1]`. `.md-table` is gone. Backspace, then blur, and `.md-table` is back.
6. AC 9: click the blank line right above the table and press ArrowDown. `.md-table` is gone. Type `!`. The table's first line is the one with `!`. Backspace, blur, click the blank line right below the table and press ArrowUp. The table's last line takes the `!`.

Changed scenes, selectors only:
- `document-column`: the `.cell-prose .cm-line` texts are `Iris quick look` and `Load the sample data and plot petal sizes.`. The `.cell-prose .md-h1` line has `--size-h1` and weight 600, and the margin check goes. The Inter check moves to the paragraph's `.cm-line`.
- `long-notebook`: the `.cm-scroller` list is `[false, true, false]`, as the markdown cell has an editor now and its long word wraps. The line height comes from `.cell-code .cm-line`.
- `outputs-text`: `.outputs + .cell-prose .cm-line` reads `Below.`.
- `keyboard-report`: delete `expectProseFocus` and use `expectFocusIn(view, ".cell-prose", n)` in its place. `HEADING` reads the first `.cell-prose`'s `.md-h1` text. Delete both Escape presses that rendered a cell. In the ⇧↵ step, focus the first `.cell-prose`'s `.cm-content` and press no Enter. In the switch step, focus that `.cm-content` before ⌘⇧M. The file checks, the minibuffer labels and the shot stay.
- Any other scene that fails only because a markdown cell now has an editor from the start gets its selector narrowed, such as `.cm-line` to `.cell-code .cm-line`. Its checks stay.

AC 12 is also covered by the existing `tab-through` scene, which tabs through markdown cells and passes unchanged. ⇧↵ onto a markdown cell is in `keyboard-report`.

AC 13: the unit tests above no longer import `blockSpan`. `bun run typecheck` fails if any import of `prose-cell.tsx` or `blockSpan` is left. A reviewer greps `packages/web/src` for `\.prose\b`, `ProseCell` and `blockSpan` and finds nothing. The reviewer also reads the DESIGN.md and CLAUDE.md changes.

AC 14: run `tools/boxed.sh bun run shots` and see `80 shots, 0 problems`. Open the shots of `markdown`, `markdown-editing` and `markdown-clicks` in both themes. Check the headings, bullets, quote, code block and table drawn in place, and `# Titles` shown only on its own line. Also run `bun test`, `python -m unittest discover kernel` and `bun run typecheck`.

## Out of scope
Narrower readings:
- Strikethrough, task boxes, images, reference links, autolinks, bare URLs, setext headings, rules, footnotes and escapes are not drawn. They show as typed. marked drew several of them before. The item lists headings, emphasis, links, lists, quotes, code blocks and tables, and only those are drawn.
- Code blocks and tables inside a list or quote show as typed. Their lines start with a prefix that a line style or block widget would have to split.
- Inline links only. A reference link `[text][ref]` shows as typed, and a link opens only on a plain click. Modifier clicks and middle clicks place the caret.
- No syntax highlighting inside code blocks.
- Code lines wrap instead of scrolling sideways, as the markdown editor already wraps.
- Copying drawn text copies its markdown source.
- List items keep their source indentation. There is no hanging indent for continuation lines.
- To edit a drawn link's text, the caret goes on its line first, by a click beside the link or by the arrow keys. A click on the link opens it, as in Obsidian.

Left alone:
- Cells below a table move when the table switches between drawn and typed. Nothing keeps them still. The scroll keeping in `ProseCell` goes with it.
- An incremental parse. The cell is parsed whole on each edit and the field is marked as a shortcut.
- Math, which is its own backlog item and needs its own dependency.
- The `[output-fallbacks]` Inbox notes on markdown.ts:18 and markdown.ts:5. After this change marked parses only tables, and images show as typed. That item decides what is left of them.
- `aria-keyshortcuts`, the cell's former `role="group"` and other screen reader work. That belongs to `keyboard-a11y`.
- The protocol, the server, the format, the CLI and the kernel.
- The Inbox has no notes tagged `[live-markdown]`.
- `BACKLOG.md` and `IDEAS.md`. The loop keeps them.

## Dependencies
`@lezer/markdown`, latest 1.x, in `packages/web`. The decorations need the position of every markdown node, inline ones included, and GFM tables through its `Table` extension. marked's lexer gives no inline positions, and it lexes list items and quotes without their prefixes. Writing a CommonMark inline parser ourselves would be clearly worse. It comes from the CodeMirror project, and its own dependencies `@lezer/common` and `@lezer/highlight` are already installed. `@codemirror/lang-markdown` fits the existing `@codemirror/*` row, but it also pulls in `@codemirror/lang-html`, `lang-css`, `lang-javascript` and `autocomplete`, and nothing here uses them. The owner approves this before it is added, and CLAUDE.md records it in the same change.
