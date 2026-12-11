# UI primitives

## Goal
Later web items need the same eight building blocks: `Button`, `IconButton`, `Chip`, `Menu`, `Minibuffer`, `ModeLine`, `Dialog` and `Toast`. This change adds them to `packages/web/src/ui/` as small Preact components, styled only with the DESIGN.md tokens. Each one does its own keyboard work, so later items compose them without reaching inside. A test-only gallery page renders all eight. The new `primitives` scene opens that page, checks markup, colors and keys, and captures it in both themes. The app shell's mode line becomes the `ModeLine` primitive, so only one `.mode-line` style exists.

## Acceptance criteria

"Token X" means the computed value equals that of `var(X)`.

Tokens

1. No file in `packages/web/src/ui/` other than `tokens.css` contains a hex color, an `rgb(`, `rgba(`, `hsl(` or `hsla(` call, a `style=` attribute, or a length in `px`, `em` or `rem` other than `1px` and `1.5px`.

Button and IconButton: `button.tsx`

2. `<Button variant="solid">` renders `button.button.button-solid` with background `--fg`, text `--bg` and a 1px `--fg` border. `outline` renders `.button-outline` with a transparent background, text `--fg` and a 1px `--border` border. `quiet` renders `.button-quiet` with no border, a transparent background, text `--fg-dim` and font size `--size-small`. Solid and outline have radius `--radius-control`.
3. Every `.button` has `type="button"`. Other button attributes pass through, such as `aria-expanded` and `onClick`.
4. A `.button` with keyboard focus (`:focus-visible`) shows a `1.5px` solid `--accent` outline.
5. `<IconButton label="Next version">›</IconButton>` renders a quiet button with `aria-label="Next version"`. Leaving out `label` fails `bun run typecheck`.

Chip: `chip.tsx`

6. `<Chip status={s}>text</Chip>` renders `span.chip.chip-<s>` with font size `--size-small` and radius `--radius-chip`. Its prefix sits in an `aria-hidden="true"` span, followed by a space and the children. The status sets the rest:

   | status | prefix | color | background |
   |---|---|---|---|
   | `stale` | ◆ | `--warn` | `--bg-warn` |
   | `order` | ◆ | `--keyword` | `--bg-keyword` |
   | `synced` | ● | `--ok` | `--bg-ok` |
   | `running` | ● | `--accent` | transparent |

   DESIGN.md gives `running` no background. `--accent` on `--bg-accent` is 5.3:1 in Vivendi, so it gets none.

Menu: `menu.tsx`

7. `<Menu label items footer onClose>` renders `div.menu`. It holds a `[role=menu]` with `aria-label` set to `label` and one `button[role=menuitem].menu-item` per item, in order. After the `[role=menu]` comes `p.menu-footer`, which its `aria-describedby` names. The footer is `--fg-dim` at `--size-small`. `.menu` has background `--bg`, a 1px `--border` border, radius `--radius-float`, shadow `--shadow-float`, `position: absolute` and `z-index: 1`, so it lies over positioned elements that come later in the page.
8. On mount the first item has focus. ArrowDown focuses the next item and wraps from last to first. ArrowUp focuses the previous item and wraps from first to last. A focused or hovered item has background `--bg-accent`.
9. Escape calls `onClose`. Clicking an item, or Enter on it, calls its `onSelect`. A click anywhere in the menu leaves focus where it was. When the menu unmounts, focus returns to the element that had it before the menu opened.

Minibuffer: `minibuffer.tsx`

10. `<Minibuffer value onInput options onClose actingOn>children</Minibuffer>` renders `div.minibuffer` with, in this order:
    - `div.minibuffer-completions`, with a 1px `--border` top border. It holds `p.minibuffer-acting-on` reading `ACTING ON · <actingOn>`, shown only when `actingOn` is given. Below it is `[role=listbox]` with `aria-label="Commands"` and one `[role=option]` per option, showing its label and its hint.
    - The children.
    - `div.minibuffer-input`. It holds a `label` reading `⌘K ›` in `--accent`, then `input[role=combobox]` in `--font-code`, then `span.minibuffer-hint` reading `<n> matches · ↑↓ · ↵ run · esc`. For one option it reads `1 match · ↑↓ · ↵ run · esc`.

    The input has `aria-expanded="true"`, `aria-controls` set to the listbox id, and `aria-activedescendant` set to the selected option's id. The selected option has `aria-selected="true"` and background `--bg-accent`. The others have `aria-selected="false"`. Option hints are `--fg-dim` at `--size-small`. The selected option's hint is `--fg`, as `--fg-dim` on `--bg-accent` is under 7:1 in both themes.
11. On mount the input has focus and the first option is selected. ArrowDown selects the next option and wraps from last to first. ArrowUp selects the previous option and wraps from first to last. Enter calls the selected option's `onRun`. Clicking an option calls its `onRun`. A click anywhere in the minibuffer leaves focus in the input.
12. Typing calls `onInput` with the input's new text and selects the first option again. With no options, the hint reads `0 matches · ↑↓ · ↵ run · esc`, the input has no `aria-activedescendant`, and the arrows and Enter do nothing. Escape calls `onClose`. When the minibuffer unmounts, focus returns to the element that had it before.

ModeLine: `mode-line.tsx`

13. `<ModeLine left right>` renders `footer.mode-line`: one `span` per left segment, then `span.mode-line-spacer`, then one `span` per right segment. The last right segment ends at the footer's content edge, within 1px. The footer has font `--font-code` at `--size-small`, background `--bg-mode-line` and text `--fg-mode-line`. It stays on one line and hides what doesn't fit, so it never makes the page scroll sideways.
14. The app shell renders `<ModeLine left={["nb"]} />`. `.shell > footer.mode-line` reads `nb`.

Dialog: `dialog.tsx`

15. `<Dialog title command actions onClose>children</Dialog>` renders `dialog.dialog` and opens it as a modal on mount, with focus inside. It holds an `h2` with the title, which `aria-labelledby` names. Then come the children, then `pre.dialog-command` with the command in `--font-code` on `--bg-dim`, which keeps its height in a dialog taller than the window, then `div.dialog-actions` with the actions. The dialog has background `--bg`, a 1px `--fg` border, radius `--radius-float` and shadow `--shadow-float`. Its `::backdrop` is transparent.
16. Escape calls `onClose`. When the dialog unmounts, by Escape or by one of its actions, focus returns to the element that had it before the dialog opened.

Toast: `toast.tsx`

17. `<Toast>re-ran 1 cell · 0.6s</Toast>` renders `p.toast[role=status]` in `--fg` at `--size-small`, in the normal flow of the page.

Scene

18. `bun run shots` writes `primitives-operandi.png` and `primitives-vivendi.png`. Each shows all eight primitives, with the menu and the dialog open. Neither covers another primitive, except that the menu lies over the `petal_width ▾` button. The run exits 0, so neither theme has a console error, page error or sideways scroll.

## Files to touch
`packages/web/src/ui/button.tsx`: new. `Button` takes `variant: "solid" | "outline" | "quiet"` and Preact's button attributes minus `class`, `className`, `style` and `type`. `IconButton` is a quiet `Button` with a required `label: string` that becomes `aria-label`.

`packages/web/src/ui/chip.tsx`: new. `Chip` and `type ChipStatus = "stale" | "order" | "synced" | "running"`. The prefixes are one `Record<ChipStatus, string>`. Colors live in the CSS.

`packages/web/src/ui/use-focus.ts`: new. `useFocus(ref)`, for `Menu` and `Minibuffer`. One layout effect remembers `document.activeElement`, focuses `ref`, and focuses the remembered element again on cleanup.

`packages/web/src/ui/menu.tsx`: new. `Menu` and `interface MenuItem { label: string; onSelect: () => void }`. `footer: string` is required, as DESIGN.md says it explains side effects. One `onKeyDown` on the `[role=menu]` handles the arrows and Escape. The arrows call `preventDefault`, so the page doesn't scroll. Ids come from `useId`.

`packages/web/src/ui/minibuffer.tsx`: new. `Minibuffer` and `interface MinibufferOption { label: string; hint?: string; onRun: () => void }`. The text is controlled by `value` and `onInput`, and filtering is the caller's job. The selected index is local state. Input resets it to 0, and it is clamped to the options at render. `mousedown` outside the input is cancelled, so a click keeps focus there. Keys during IME composition (`event.isComposing`) are left alone.

`packages/web/src/ui/mode-line.tsx`: new. `ModeLine` with `left: readonly ComponentChildren[]` and an optional `right` of the same type.

`packages/web/src/ui/dialog.tsx`: new. `Dialog` with `title: string`, `command: string`, `actions: ComponentChildren`, `onClose: () => void` and optional `children`. A layout effect calls `showModal()`, and its cleanup calls `close()`, which gives focus back natively. Escape reaches `onClose` through the native `cancel` event. Don't use the `close` event: the cleanup would fire it too. The caller unmounts the dialog in `onClose`.

`packages/web/src/ui/toast.tsx`: new. `Toast` with children.

`packages/web/src/ui/ui.css`: new. All primitive styles. The `.mode-line` rule moves here from app.css and becomes a flex row with `gap: var(--space-16)`, `white-space: nowrap`, `overflow: hidden` and a spacer that grows. Sizes the criteria don't give:
- `--size-code`: menu items, minibuffer options and the minibuffer input. It is the token nearest the wireframes' 13 and 14px.
- `--size-small`: the menu footer, the acting-on line, the minibuffer hint and `.dialog-command`.
- `--size-prose` at weight 600: the dialog title.

Solid and outline buttons inherit the font. Menu items and the minibuffer input have no outline, as the background and the caret show their focus.

`packages/web/src/main.tsx`: import `./ui/ui.css` after `./ui/tokens.css`.

`packages/web/src/app.tsx`: replace the footer with `<ModeLine left={["nb"]} />`.

`packages/web/src/app.css`: delete the `.mode-line` rule.

`packages/web/test/gallery.html`: new. Like `index.html`, with title `nb primitives`, the script `./gallery.tsx` and a `<style>` for the gallery's own layout. Vite serves it at `/test/gallery.html`. `vite build` builds only `index.html`, so it never ships.

`packages/web/test/gallery.tsx`: new. It imports the app's `fonts.css`, `tokens.css`, `ui.css` and `app.css` from `../src/`. `app.css` sets the page's background and font. It sets `data-theme` from `prefers-color-scheme`. Its state is `message`, initially `re-ran 1 cell · 0.6s`, `query`, initially empty, `menuOpen` and `dialogOpen`, initially false, and `minibufferOpen`, initially true. Content, in order:
- Buttons: solid `Pin…`, which opens the dialog. Outline `Compare`, which does nothing. Quiet `⌘K commands`, which opens the minibuffer.
- Icon buttons: `‹` labelled `Previous version` and `›` labelled `Next version`.
- Chips, one per status, each reading its status: `stale`, `order`, `synced`, `running`.
- `<Toast>{message}</Toast>`.
- A quiet button `petal_length ▾` with `aria-haspopup="menu"` and `aria-expanded` set from `menuOpen`, in a `position: relative` wrapper with the menu. The menu is labelled `Column actions`, with items `Plot histogram`, `Plot against column…` and `Sort · Filter…`, and footer `Each action inserts a code cell below`. Selecting an item sets `message` to `selected · <label>` and closes the menu. `onClose` sets `closed the menu` and closes it.
- A quiet button `petal_width ▾` in another `position: relative` wrapper. It does nothing: the menu opens over it.
- Fixed to the bottom of the window when `minibufferOpen`: the Minibuffer, acting on `cell 2 · column petal_length`. Its options are `Plot histogram of petal_length` and `Plot petal_length against…`, both with hint `inserts code`, `Pin output to file…` with `⌘⇧P`, `Compare output versions` with `⌘⇧H`, `Theme: switch to Modus Vivendi` with `⌘⇧T`, and `Follow external editor` with `on`. They are filtered by case-insensitive substring of `query`. `onRun` sets `ran · <label>`. `onClose` sets `closed the minibuffer`, clears `query` and closes it. Its child is a ModeLine with left `nb`, `iris.nb.py`, `● 3 fresh ◆ 1 stale` and right `uv · py3.12`, `idle`, and `☀ operandi` or `☾ vivendi`.
- When `dialogOpen`: a Dialog titled `Pin output to a file`, with body `<p>Writes cell 2's figure to the project after every run.</p>` and command `writes: # %% pin="figures/petal.svg"`. Its actions are outline `Cancel` and solid `Pin`, which both close it. `onClose` sets `closed the dialog` and closes it.

Everything but the minibuffer and the dialog goes in a left column `--sidebar-width` wide, so the centered dialog covers none of it at 1280×800.

`packages/web/test/ui.test.tsx`: new. The two tests below.

`packages/web/test/scenes.ts`: add `expectStyle(view, selector, expected)`. For each CSS property given, it throws unless the element's computed value equals that of the same declaration on a probe element. The probe has a solid border and outline, so widths compute. `openFailed` uses it in place of its inline probe. Add the `primitives` scene. The file comment says that `primitives` goes on to open the gallery.

## Test plan
AC 1: `packages/web/test/ui.test.tsx`, `the primitives use only design tokens`. It reads every file in `src/ui/` except `tokens.css` and asserts no match for `/#[0-9a-fA-F]{3,8}\b/`, `/\b(rgba?|hsla?)\(/` or `/\bstyle=/`. Every match of `/\d*\.?\d+(px|r?em)\b/` is `1px` or `1.5px`. A failure names the file and the match.

AC 5, missing label: `ui.test.tsx`, `IconButton needs a label`. A `// @ts-expect-error` line above `<IconButton>‹</IconButton>`, so `bun run typecheck` fails once a missing label is allowed.

All other criteria: `packages/web/test/scenes.ts`, new scene `primitives`, in both themes. `expectStyle` checks every token and style its criterion names. Steps, in order:

1. AC 14: `connected(view)`, then `.shell > footer.mode-line` reads `nb`.
2. Navigate to `new URL("/test/gallery.html", view.url)`, wait for `.minibuffer`, then for `document.fonts.ready`.
3. AC 11, mount: `document.activeElement` is the combobox, and option 1 is selected.
4. AC 2 and 3: `expectStyle` on `.button-solid`, `.button-outline` and `.button-quiet`. Every `.button` has `type="button"`. The `petal_length ▾` button has `aria-haspopup="menu"` and `aria-expanded="false"`.
5. AC 5: both icon buttons have the gallery's `aria-label` and the classes of a quiet button.
6. AC 4: `.focus()` a solid, an outline and a quiet button in turn. Each matches `:focus-visible` and passes `expectStyle` for the outline. This comes before the first click, as a click changes when `:focus-visible` matches.
7. AC 6: each chip's text is its prefix, a space and its status. The prefix span has `aria-hidden="true"`. `expectStyle` on each chip.
8. AC 17: `.toast` has `role="status"` and reads `re-ran 1 cell · 0.6s`. `expectStyle` on it, with `position: static`.
9. AC 10: `.minibuffer` has the children `.minibuffer-completions`, `footer.mode-line` and `.minibuffer-input`, in that order. `.minibuffer-acting-on` reads `ACTING ON · cell 2 · column petal_length`. The listbox is named `Commands` and has 6 options. The hint reads `6 matches · ↑↓ · ↵ run · esc`. The `aria-controls` and `aria-activedescendant` ids are those of the listbox and option 1. `expectStyle` on the completions, the label, the input, option 1, its hint, and option 2's hint.
10. AC 13: the mode line's spans are `nb`, `iris.nb.py`, `● 3 fresh ◆ 1 stale`, the spacer, `uv · py3.12`, `idle` and the theme. The last one's right edge is the footer's right edge minus its padding, within 1px. `expectStyle` on the footer, with `white-space: nowrap` and `overflow-x: hidden`.
11. AC 11, keys: focus the input. ArrowDown selects option 2, and `aria-activedescendant` follows. ArrowUp twice selects option 6. ArrowDown selects option 1. Enter makes the toast read `ran · Plot histogram of petal_length`. Clicking option 3 makes it read `ran · Pin output to file…`, and the combobox still has focus.
12. AC 12: ArrowDown, then type `plot`. The input reads `plot`, the hint starts `2 matches`, and option 1 is selected. Type ` hist`: the hint starts `1 match ·`. Type `z`: the hint starts `0 matches`, and the combobox has no `aria-activedescendant`. ArrowDown and Enter leave the toast as it was. Backspace brings back 1 match, with option 1 selected.
13. AC 12, closing: Escape makes the toast read `closed the minibuffer`, and `.minibuffer` is gone. Click `⌘K commands`: the combobox has focus. Escape: that button has focus. Click it again, so the minibuffer is open for the shot.
14. AC 7 and 8: click `petal_length ▾`. It now has `aria-expanded="true"`. The `[role=menu]` is named `Column actions` and has the gallery's three items. Its `aria-describedby` names `.menu-footer`, which is outside it and has the gallery's text. Item 1 has focus. ArrowDown focuses item 2. ArrowUp twice focuses item 3. ArrowDown focuses item 1. `expectStyle` on `.menu`, the footer and item 1.
15. AC 9: Escape makes the toast read `closed the menu`, `.menu` is gone, and the `petal_length ▾` button has focus. Click it and click item 2: the toast reads `selected · Plot against column…`. Click it again, ArrowDown twice and Enter: the toast reads `selected · Sort · Filter…`. Click it once more, so the menu is open for the shot.
16. AC 15: click `Pin…`. `dialog.dialog` matches `:modal` and contains `document.activeElement`. Its `aria-labelledby` names an `h2` reading `Pin output to a file`. Its children are the `h2`, the `p`, `.dialog-command` with the gallery's command, and `.dialog-actions`. `expectStyle` on the dialog and `.dialog-command`. The computed background of its `::backdrop` is `rgba(0, 0, 0, 0)`.
17. AC 16: Escape makes the toast read `closed the dialog`, no `dialog` is left, and `Pin…` has focus. Click `Pin…`, then `Cancel`: no `dialog` is left, and `Pin…` has focus. Click `Pin…` again, so the dialog is open for the shot.

Send keys with `view.press` and text with `view.type`. If a key or focus doesn't reach the page in headless Chrome, use CDP `Input.dispatchKeyEvent` or `Emulation.setFocusEmulationEnabled`.

AC 14 also: the existing `shell` and `fonts` scenes pass unchanged. `fonts` checks that `.mode-line` is drawn in JetBrains Mono.

AC 18: `tools/boxed.sh bun run shots` exits 0 and prints `8 shots, 0 problems`. Open both `primitives-*.png` and compare them with v2Notebook, v2Minibuffer and v2Pins.

## Out of scope
- No Inbox note is tagged `[ui-primitives]`.
- Using the primitives in the app beyond the shell's `nb`. The ⌘K binding and commands belong to `minibuffer`, the segments to `mode-line`, chips to `follow-ui`, toolbars to `outputs`, and the pin dialog to `pins`.
- Showing the store's `rejected`, `save` and `conflict` messages, an error look for `Toast`, and toast timing. The first caller adds what it needs.
- The echo area's hint line `⌘K commands · ⌘B files · ⇧↵ run`. It belongs to `minibuffer`.
- A minibuffer list taller than the window, and bold verbs in its options. Both belong to `minibuffer`.
- Placing the menu beyond its spot under the trigger, and closing it on Tab or an outside click. Its first caller, `column-actions`, decides.
- Placing the dialog next to its trigger as v2Pins does. The primitive is a centered modal.
- Form fields, disabled buttons, button sizes, icons and the running spinner.
- Wireframe sizes with no token: 11, 12.5, 13 and 14px, and the menu and dialog widths. The nearest token or the content's own width stands in.
- Changing tokens. By calculation, three chip pairs that DESIGN.md sets are under its own 7:1 rule: `--warn` on `--bg-warn` in Operandi at 6.2:1, and `--ok` on `--bg-ok` at 6.2:1 in Operandi and 6.3:1 in Vivendi. This change uses them as given. The sde reports them as a follow-up.
- The `.shell` height bug from the `[document-column]` Inbox note.
- CLAUDE.md, DESIGN.md and BACKLOG.md. No dependency, command, package or token changes, and the loop ticks the item.
- Choices where the item was ambiguous. "Tokens only" means no color literals and no lengths but 1px and 1.5px lines, enforced by a test. "One scene shows them all" means a test-only page, not a route in the app.

## Dependencies
None.
