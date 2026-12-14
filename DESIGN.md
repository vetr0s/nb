# DESIGN.md

The design system for nb. Every screen uses only these tokens and the
primitives listed below. The approved layout is in `docs/wireframes/` (v2).

> Color values come from the Modus themes (Protesilaos Stavrou). Verify each
> one against the official modus-themes palette before release, and credit the
> project in the README.

## Principles

- **A document, not an app.** One centered text column, no top bar, no gutter.
- **Calm by default.** Most cells show no status at all, and markers only appear
  when something needs attention.
- **Low weight, never low contrast.** Secondary controls are made quiet by
  removing borders, backgrounds and size, never by lightening text. Keep text
  at 7:1 or better.
- **Keyboard first.** Every action is in the ⌘K minibuffer, with its shortcut
  shown there.

## Theme

- Follows `prefers-color-scheme` by default. The ⌘⇧T toggle switches theme and
  remembers the choice (per browser).
- Tokens are CSS custom properties on `:root[data-theme="operandi"]` and
  `:root[data-theme="vivendi"]`.

| Token | Operandi (light) | Vivendi (dark) | Use |
|---|---|---|---|
| `--bg` | #ffffff | #000000 | page |
| `--fg` | #000000 | #ffffff | text |
| `--fg-dim` | #595959 | #989898 | secondary text, toolbars |
| `--bg-dim` | #f2f2f2 | #1e1e1e | code cells, sidebar |
| `--border` | #9f9f9f | #646464 | dividers, figure frames |
| `--bg-mode-line` | #c8c8c8 | #505050 | mode line |
| `--fg-mode-line` | #000000 | #ffffff | mode line text |
| `--accent` | #0031a9 | #2fafff | focus, links |
| `--string` | #0031a9 | #79a8ff | strings in code |
| `--keyword` | #721045 | #feacd0 | keywords; the "order" marker |
| `--warn` | #624416 | #d0bc00 | "stale" marker |
| `--ok` | #2a5045 | #88ca9f | pin synced, success |
| `--err` | #a60000 | #ff5f59 | errors |
| `--bg-accent` | #ccdfff | #242679 | selection, active menu item |
| `--bg-warn` | #f8f0d0 | #2f2a00 | stale chip |
| `--bg-keyword` | #f8e6f5 | #3a1d33 | order chip |
| `--bg-ok` | #e0f6e0 | #0f2a0f | pin chip |

Check the subtle backgrounds (`--bg-*`) against the official palette.
Syntax highlighting should follow Modus's own mapping for Python.

### Text on backgrounds

Text goes only on these backgrounds, and `contrast.test.ts` checks each pair at 7:1
in both themes. Add a pair here before drawing it.

| Background | Text on it |
|---|---|
| `--bg` | `--fg`, `--fg-dim`, `--accent`, `--keyword`, `--warn`, `--ok`, `--err` |
| `--bg-dim` | `--fg`, `--keyword`, `--string` |
| `--bg-mode-line` | `--fg-mode-line` |
| `--bg-accent` | `--fg` |
| `--bg-warn` | `--warn` |
| `--bg-keyword` | `--keyword` |
| `--bg-ok` | `--ok` |
| `--fg` | `--bg` |

## Type

- UI and prose: `Inter, system-ui, sans-serif`. Code and mode line: `JetBrains
  Mono, ui-monospace, monospace`. Self-host the fonts. No runtime font CDN.
- Their subsets lack the key glyphs ⌘ ⇧ ↵ ⌫ and the block elements ▀–▟. Both
  families draw the keys from DejaVu Sans, and the code font draws the blocks from
  DejaVu Sans Mono, sized to its grid.
- Sizes: 12 (chips, toolbars, mode line), 13.5 (code), 15 (prose),
  18 (h3), 22 (h2), 30 (h1). Line height 1.6 for prose and code.

## Space and shape

- 4px base scale: 4, 8, 12, 16, 20, 28, 40, 56.
- Cells are 28px apart. Code cells have 12px × 14px padding.
- Radius: 3px (chips), 4px (cells, inputs, buttons), 8px (popovers and dialogs).
- One shadow, for floating layers only: `0 8px 24px rgba(0,0,0,.18)`.
- Document column: max 760px wide, centered. Sidebar: 260–300px, hidden by default.
- History view: max 1120px wide (`--history-width`), centered. Its panes scroll past
  260px (`--history-pane-height`).
- Help: at most 640px wide (`--help-width`) and 260px tall (`--help-height`), and scrolls past that.

## Layout

```
┌───────────────────────────────────────────────┐
│ [sidebar ⌘B]   document column (≤760, centered)│
│                                                │
├────────────────────────────────────────────────┤
│ mode line: nb · path · history · freshness · pins · editor · env · kernel · terms · theme │
│ minibuffer / echo area (⌘K opens completions upward)                            │
└────────────────────────────────────────────────┘
```

The history view of a cell (`compare`, ⌘⇧H) takes the place of the document column
until Esc. From the top: the title line with the version count, the strip of
versions, the selected version's outputs beside the last one's, the source diff
between the two, and `Restore vN code`.

## Primitives (`packages/web/src/ui/`)

| Primitive | Notes |
|---|---|
| `Button` | Variants: solid (primary action, one per view), outline, quiet (text only, `--fg-dim`). Disabled, a solid or outline one has `--fg-dim` text in a `--border` outline and no background. A quiet one is never disabled, as it would look the same |
| `IconButton` | Always has an `aria-label` |
| `Chip` | Freshness and pin status. Colored text on its subtle background, prefixed with ◆ or ● |
| `Menu` | Popover list. The footer line explains side effects ("inserts a code cell") |
| `Minibuffer` | Bottom input with completions above. Shows what it's acting on and shortcuts |
| `ModeLine` | Monospace segments. Left: identity and state. Right: environment |
| `Field` | A text input below its label |
| `Dialog` | Pin, export. Always shows the equivalent CLI command or file change. 340px wide (`--dialog-width`), under the button that opened it |
| `Toast` | Echo-area messages ("re-ran 1 cell · 0.6s"), not floating popups |

## Cell anatomy

- Code cell: a `--bg-dim` block. When focused, a 1.5px `--accent` outline.
  Status chips sit above it on the right. A fresh cell shows nothing.
- Prose cell: renders in place and becomes editable on click, or on Enter when
  it has focus. The source keeps the prose font and gets the focus outline, 4px
  out. It renders again on Esc, or when focus leaves.
- Output: below the code, no box (figures get a 1px `--border` frame). A figure
  or table narrower than the column is centered in it. Text stays at the left,
  and an HTML frame spans the column.
  Printed ANSI colours take Modus's: red `--err`, green `--ok`, yellow `--warn`, blue `--accent` and
  magenta `--keyword`. Others stay `--fg`, as black or white would vanish in one theme. The
  toolbar row below a figure or a table is always visible, in quiet buttons: copy ·
  format(s) · pin… on the right, and `compare` plus the pin chip on the left. Text and HTML have none. HTML is as tall as its content, up to 80% of the
  window, and scrolls past that. Tab stops at one that scrolls, with a focused cell's
  outline.
- Inline variable hint: `--fg` text at size 12 after the first assignment line,
  for example `df · DataFrame 150×5`. `--fg-dim` is under 7:1 on `--bg-dim`.
- Completion and help: popovers below the caret of a code cell, drawn as `Menu` is.
  The chosen completion has `--bg-accent`. Help shows the kernel's text as is: the
  signature, a blank line, then the docstring.
- Scratch section: after the last cell, behind a dashed divider, collapsed by
  default. Entries show their time and a "promote ↑" action.

## Status vocabulary

| State | Marker | Color |
|---|---|---|
| fresh | none | — |
| stale | `◆ stale` | warn |
| out of order | `◆ order` | keyword |
| running | spinner in the mode line + `running` chip | accent |
| error | error block, with an inline fix when one is known | err |
| pin synced / stale | `● synced` / `◆ stale` | ok / warn |

## Keys

⌘ is Cmd on macOS and Ctrl elsewhere. A key that acts on a cell acts on the one
with focus, code or markdown, and is listed in the minibuffer only where it works.

| Key | Action |
|---|---|
| `⌘K` | Open the minibuffer |
| `⌘B` | Show or hide the sidebar, and move focus into it and back |
| `⌘⇧T` | Switch theme |
| `⇧↵` | Run a code cell and go to the next cell. On markdown, go to the next cell. The last cell adds a code cell |
| `⌘↵` | Insert a code cell below |
| `⌘⇧↵` | Insert a code cell above |
| `⌘⇧M` | Switch a cell between code and markdown |
| `⌘⇧⌫` | Delete a cell |
| `⌘⇧↑` | Move a cell up |
| `⌘⇧↓` | Move a cell down |
| `⌘⇧P` | Pin a code cell's output to a file |
| `⌘⇧H` | Compare a code cell's output versions |
| `⌘I` | Show help for the name at the caret in a code cell |
| `Ctrl Space` | Complete the name at the caret in a code cell. A `.` opens completion too |
| `Tab` | Move to the next cell, or the next control in its outputs |
| `↵` / `Esc` | Open a rendered markdown cell for editing / render it again |

## Don't

- Gradients, emoji, left-border accent cards, animated decoration.
- Gray text for anything a user needs to read.
- New colors or sizes outside this file. Add a token here first.
