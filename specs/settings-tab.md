# Settings in the sidebar

## Goal
The sidebar gets a third tab, `Settings`, after `Files` and `Packages`. It has two parts. Browser holds the theme as two pressed buttons, `Operandi` and `Vivendi`, which do what ⌘⇧T does: the choice is kept in this browser and wins over the system's. Project holds the two `[tool.nb]` keys nb reads today, `keep-versions` and `idle-timeout-minutes`, as fields. ↵ in a field sends it to a new `POST /api/settings`, and the server rewrites that key's line of `pyproject.toml`, leaving the rest of the file as it was. An empty field removes the key. Bun parses TOML but can't write it, so the server edits the text and refuses to write unless the edited file parses to the old one with only that key changed. The listing that the sidebar fetches on each show also carries the two values. Vim keys and later options go in this tab. The item says to wireframe it first, so the change starts with `docs/wireframes/v2Settings.dc.html`, and the owner approves it with the code. No Inbox note is tagged `[settings-tab]`.

## Acceptance criteria
"⌘" means Meta on macOS and Ctrl elsewhere. "Token X" means the computed value equals that of `var(X)`. "The example" is `examples/iris/pyproject.toml` as it is on `main`. "Left as it was" means the file's bytes are unchanged, or the file is still missing.

Wireframe

1. `docs/wireframes/v2Settings.dc.html` exists in v2Files' markup: the same `<head>`, `<x-dc>`, `<helmet>`, outer frame, `main`, and script block, with the title `Settings`. An HTML comment at the top of `<x-dc>` has one line each for: what ↵ in a field does, what an empty field does, where a refusal shows, what a theme button does, and that open notebooks keep the old values. Its nav is `aria-label="Settings"` with v2Files' nav style. It holds, in order:
   - `Files`, `Packages` and `Settings` buttons drawn as v2Files draws its two, with `Settings` pressed;
   - `BROWSER`, drawn as v2Files draws `PINS · 2` but in #000000;
   - a flex row with a gap of 4px and padding 8px 8px 0, holding `Operandi`, drawn as the pressed tab, and `Vivendi`, drawn as an unpressed one, each with `flex-grow: 1`;
   - the note `Theme for this browser. A choice here wins over the system's.`, drawn as v2Files draws its stale note, with padding 8px 8px 0;
   - `PROJECT`, drawn as `BROWSER` is;
   - a field: a flex column with a gap of 4px and padding 8px 8px 0, at 12px in #000000. It holds the label `keep-versions` above an input that shows `5`. The input has padding 4px 8px, a 1px solid #9f9f9f border, radius 4px, background #ffffff, and JetBrains Mono at 13.5px;
   - the note `Runs of a cell that keep their outputs. Empty: 20.`;
   - the same field for `idle-timeout-minutes`, with an empty input;
   - the note `Minutes before an idle kernel stops. Empty: never.`;
   - the note `↵ writes the value to [tool.nb] in pyproject.toml. Open notebooks keep the old value until "nb server stop".`

   The mode line reads `nb`, `iris/iris.nb.py`, a spacer, `uv · py3.12`, `idle`, `☀ operandi`. `docs/wireframes/README.md` lists it as `The Settings tab: theme and [tool.nb] keys`.

Tab

2. The sidebar's tab buttons are `Files`, `Packages` and `Settings`, in that order, on one row. The aside's label is `Files, packages and settings`. A click on `Settings` gives it `aria-pressed="true"`, gives the others `"false"`, and shows the Settings tab. Showing the sidebar again shows the last tab shown, until the page reloads, as for the other two.
3. Once the listing has arrived, Settings shows, in this order:
   - `h2.sidebar-heading` reading `Browser`;
   - `div.sidebar-theme` with `role="group"` and `aria-label="Theme"`, holding two outline `Button`s, `Operandi` and `Vivendi`;
   - `p.sidebar-note` reading AC 1's theme note;
   - `h2.sidebar-heading` reading `Project`;
   - a `Field` labelled `keep-versions`, then `p.sidebar-note` reading AC 1's `keep-versions` note;
   - a `Field` labelled `idle-timeout-minutes`, then `p.sidebar-note` reading AC 1's `idle-timeout-minutes` note;
   - `p.sidebar-note` reading AC 1's last note.

   When the listing fails, the tab shows `p.sidebar-error` in place of all of this, as Files and Packages do.
4. Field labels, headings and notes in the sidebar are `--fg`, as `--fg-dim` is under 7:1 on `--bg-dim`. A field's label is `--size-small`, and its input keeps the `Field` look: `--bg`, `--font-code`, a 1px `--border` border. The two theme buttons are equally wide. The sidebar never scrolls sideways.

Browser

5. The button of the shown theme has `aria-pressed="true"` and the other has `"false"`. A click on a button shows that theme and stores it under `nb-theme` in `localStorage`, as ⌘⇧T does. So it outlives a reload and wins over the system's theme. A click on the pressed button stores its theme too. ⌘⇧T while the tab is shown moves `aria-pressed` to the new theme's button.

Project, in the page

6. Each field starts with its key's value from the listing, written as `String(value)`, or empty where the value is null. Typing alone writes nothing. ↵ in a field sends its text, as typed, to `POST /api/settings` for that key. On a 200 answer, that field shows the answer's value for its key in the same form, the other field keeps its text, and focus stays in the field.
7. When the answer isn't 200, a `p.sidebar-error` with `role="alert"` shows right after that field's `Field`. It reads the answer's body, or connection.ts's `LOST` message when no answer came. The field keeps the typed text. The next ↵ in that field that gets a 200 answer removes the error.
8. A value that a field wrote is shown again after a switch to another tab and back, without a new listing. Showing the sidebar again shows the values of the new listing.

Server

9. `GET /api/listing` answers `settings` as well, a `ProjectSettings`: `{ "keep-versions": number | null, "idle-timeout-minutes": number | null }`, with null where `[tool.nb]` lacks the key. A value that `readKeepVersions` or `readIdleTimeout` refuses makes the listing answer 500 with that reader's message.
10. `POST /api/settings?project=<absolute folder>&key=<key>&value=<text>` with the token changes `<folder>/pyproject.toml` and answers 200 with the file's `ProjectSettings`, read back as AC 9 reads them.
    - `key` is `keep-versions` or `idle-timeout-minutes`. The text is trimmed. Empty text removes the key. Other text must be digits, optionally followed by `.` and more digits, and its number must pass the key's reader rule. The number is written as `String(Number(text))`, so ` 05 ` becomes `5` and `0.50` becomes `0.5`.
    - The key's line in the `[tool.nb]` table is changed in place: its indent, its `=` spacing and a comment after the value stay. A key the table lacks gets the line `<key> = <number>` after the table's last line that isn't blank, or right after the header of an empty table. A file without the table gets its text with trailing whitespace cut, a blank line, `[tool.nb]` and the key's line. A missing file is made with only those two lines. A new line ends in `\r\n` if the file's first line does, else `\n`.
    - A removal deletes the key's line. Removing a key the table lacks, or setting the value it already has, writes nothing and makes no file.
    - The file is written atomically, through `NotebookFile`, so a symlink stays a symlink and the file keeps its mode.
11. These requests are refused, and the file is left as it was:
    - Without the token, 401. With an `Origin` that isn't nb's own or an allowed one, 403. The existing checks do both.
    - A `project` that isn't absolute: 400 `Add ?project= with the absolute path of the project folder.`
    - A `key` that isn't one of the two, `toString` included, or no `value`: 400 `Add &key= with keep-versions or idle-timeout-minutes, and &value= with its new value. An empty value removes it.`
    - A bad `keep-versions`, such as `0`, `1.5`, `-1`, `1e3`, `abc` or `9007199254740992`: 400 `keep-versions must be a whole number above 0, such as 20. Type one, or clear the field to keep the last 20.`
    - A bad `idle-timeout-minutes`, such as `0` or `35792`: 400 `idle-timeout-minutes must be a number above 0 and at most 35791, such as 30. Type one, or clear the field to keep idle kernels running.`
    - A `pyproject.toml` that isn't TOML: 500 with the message that `readPyproject` throws.
    - An edit whose result doesn't parse, or parses to more than the old file with `tool.nb.<key>` changed, as with `[tool]` holding `nb.keep-versions = 3`: 500 `<path> sets [tool.nb] in a way nb can't change in place. Change <key> there by hand.`
    - A write that fails: 500 `<path> could not be written (<reason>). Check that you can write to it, then try again.` A file that another program changed between nb's read and its rename: 500 `<path> changed while nb was writing it, so nothing was written. Try again.`

Existing behavior

12. The `sidebar-files`, `sidebar-packages`, `file-tree` and `theme-toggle` scenes pass with the changes under Test plan. Files, Packages, ⌘B and the theme command behave as before. An open session keeps the `[tool.nb]` values it read on open, and `nb gc` reads `keep-versions` on each run, as today.
13. `CLAUDE.md`'s Theme and Sidebar entries read as Files to touch gives them.
14. `tools/boxed.sh bun run shots` exits 0 and prints `<N> shots, 0 problems`, where N is two more than on `main` before this change. Today that is `96 shots, 0 problems`. Both `sidebar-settings-*.png` show the sidebar of `v2Settings.dc.html`, apart from the Vivendi token colors and the pressed look that v2Files already departs from.

## Files to touch
`docs/wireframes/v2Settings.dc.html`: new, as AC 1 says. Write it first, and take the CSS values below from it. Copy v2Files' file. Replace the comment, the title, the nav's label and contents, and the mode line's path and pins segment.

`docs/wireframes/README.md`: add AC 1's table row.

`packages/protocol/src/client.ts`, beside `ProjectListing`:
- `export interface ProjectSettings { readonly "keep-versions": number | null; readonly "idle-timeout-minutes": number | null }`. Its doc comment says it is `[tool.nb]` in the project's `pyproject.toml`, null where the table lacks a key. It is the listing's `settings` and the body of a `POST /api/settings` answer.
- `export type ProjectSetting = keyof ProjectSettings`.
- `ProjectListing` gets `readonly settings: ProjectSettings`. Its doc comment says so in one sentence.
- `PROTOCOL_VERSION` stays. Only the page that the same server serves reads the listing.

`packages/protocol/src/index.ts`: export both.

`packages/server/src/config.ts`. The file comment says it reads and writes. Add:
- One rule per key, which its reader and `parseSetting` both use, so the tab can't write a value its reader refuses. The readers' messages stay as they are.
- `isProjectSetting(key: string): key is ProjectSetting`, with `Object.hasOwn`, so `toString` isn't one.
- `parseSetting(key: ProjectSetting, text: string): number | null`. Null for empty text. Throws AC 11's message for text that breaks AC 10's rule.
- `readSettings(projectDir: string): Promise<ProjectSettings>`, as AC 9 says. It throws what the readers throw.
- `withSetting(text: string, key: ProjectSetting, value: number | null): string`, pure, as AC 10 says. Lines split on `\n`, and a line's `\r` stays with it. The table header matches `/^\s*\[\s*tool\s*\.\s*nb\s*\]\s*(#.*)?$/`. The table ends at the next line that starts with `[` after any spaces. The key's line matches `^(\s*<key>\s*=\s*)([^\s#]+)(.*)$`, and only the middle group is replaced.
- `writeSetting(projectDir: string, key: ProjectSetting, value: number | null): Promise<ProjectSettings>`. It reads the file with `NotebookFile.read`, where a missing file is empty text. Text that isn't TOML throws `readPyproject`'s message. It makes the new text with `withSetting`. When the text is the same, it writes nothing. Otherwise it checks the new text with `Bun.deepEquals` against the old parse with only `tool.nb.<key>` set or deleted. A failed parse or a mismatch throws AC 11's in-place message. Then it calls `NotebookFile.save`. False, or a throw, becomes AC 11's message. It ends with `readSettings`.

`packages/server/src/server.ts`:
- `listing` adds `settings: await readSettings(project)`.
- Route `POST /api/settings` to `settings(url.searchParams)`, beside `collectGarbage`. It checks `isAbsolute`, then `isProjectSetting` and `has("value")`, then `parseSetting`, each failure a 400 with AC 11's text. Then it answers `Response.json(await writeSetting(...))`, and any error there becomes a 500 with its message. The existing Origin check covers it, as for every non-GET `/api` request.

`packages/web/src/connection.ts`: `saveSetting(page: URL, key: ProjectSetting, value: string): Promise<ProjectSettings>`. It POSTs `/api/settings?project=<page's project>&key=<key>&value=<value>` on the page's origin. On an answer that isn't 200 it throws the body's text. On a failed fetch it throws `LOST`. The file comment adds the settings to what is fetched.

`packages/web/src/theme.ts`: `export function chooseTheme(theme: Signal<Theme>, storage: Pick<Storage, "setItem">, choice: Theme): void`. It sets the theme and stores it. `themeCommand`'s `run` calls it. The file comment adds the Settings buttons.

`packages/web/src/sidebar.tsx`:
- File comment: Settings shows the theme, which the browser keeps, and `[tool.nb]`, which ↵ writes through the server.
- `Tab` adds `"settings"`. The tab row adds `Settings` last. The aside's label is `Files, packages and settings`.
- `SidebarProps` adds `theme: Signal<Theme>` and `saveSetting: (key: ProjectSetting, value: string) => Promise<ProjectSettings>`.
- `const SETTING_NOTES: Readonly<Record<ProjectSetting, string>>`, with `keep-versions` first. It holds AC 1's two notes. The tab draws one `Field` and note per entry, in that order. Later keys go here.
- `Settings({ settings, theme, saveSetting, onSaved })`, private, drawn by `Panel` for the `settings` tab. It keeps each field's text and error in state, starting from `settings`. `onSaved` puts the answer's settings into `Panel`'s reply, so AC 8 holds after a tab switch. Theme buttons use `chooseTheme(theme, localStorage, ...)`. Their labels come from `{ operandi: "Operandi", vivendi: "Vivendi" }`.

`packages/web/src/app.tsx`: new prop `saveSetting`, passed to `Sidebar` with `theme`.

`packages/web/src/main.tsx`: pass `saveSetting={(key, value) => saveSetting(page, key, value)}`.

`packages/web/src/app.css`:
- `.sidebar .field`: `padding: var(--space-8) var(--space-8) 0`, `color: var(--fg)`, with a one-line comment that `--fg-dim` is under 7:1 on `--bg-dim`.
- `.sidebar-theme`: a flex row, gap `--space-4`, `padding: var(--space-8) var(--space-8) 0`. `.sidebar-theme > .button`: `flex: 1`.
- `.sidebar .field + .sidebar-error`: `margin: var(--space-8) var(--space-8) 0`.

`packages/server/test/config.test.ts`, `packages/server/test/settings.test.ts` (new), `packages/server/test/listing.test.ts`, `packages/web/test/connection.test.ts`, `packages/web/test/theme.test.ts`: the tests below.

`packages/web/test/sidebar.test.ts`: the two listing literals get `settings: { "keep-versions": null, "idle-timeout-minutes": null }`, so typecheck passes. The file comment names the `sidebar-settings` scene.

`packages/web/test/scenes.ts`: the scene, the changed scenes and `SCENES`, as Test plan says. Beside the sidebar constants:
- `PACKAGES_TAB` becomes `${TABS}:nth-child(2)`. New `SETTINGS_TAB`, `${TABS}:last-child`.
- `SETTING_INPUTS = ".sidebar .field > input"` and `THEME_BUTTONS = ".sidebar-theme > .button"`.
- `expectFileIs(path, text)`: throws unless the file is exactly `text` within 2 s, as `expectInFile` waits.

`CLAUDE.md`, decisions log:
- Theme: `a ⌘⇧T choice goes` becomes `a ⌘⇧T or Settings choice goes`.
- Sidebar: append these two lines.

```
  Settings rewrites only its key's line of `[tool.nb]`, as Bun parses TOML but can't write it, and writes nothing if the
  file would then parse to more than that change. Open notebooks keep the values they read, as a session reads them on open.
```

## Test plan
`packages/server/test/config.test.ts`:
- AC 10: `withSetting changes the key's line in place, keeping its indent and comment`. `[project]\nname = "p"\n\n[tool.nb]\n  keep-versions   =  3  # mine\nidle-timeout-minutes = 30\n` with `keep-versions` 8 gives the same text with `  keep-versions   =  8  # mine`. `[tool.nb]\nkeep-versions=3#x\n` with 4 gives `[tool.nb]\nkeep-versions=4#x\n`.
- AC 10: `withSetting adds a missing key after the table's last line, and a missing table at the end`. `[tool.nb]\nidle-timeout-minutes = 30\n\n[tool.uv]\nx = 1\n` with `keep-versions` 5 puts `keep-versions = 5\n` right after the `idle-timeout-minutes` line. `[tool.nb]\n[tool.uv]\n` puts it right after `[tool.nb]`. `[project]\nname = "p"` and `[project]\nname = "p"\n\n\n` both give `[project]\nname = "p"\n\n[tool.nb]\nkeep-versions = 5\n`. `""` gives `[tool.nb]\nkeep-versions = 5\n`.
- AC 10: `withSetting removes the key's line, and leaves a file without it as it was`. Removing `idle-timeout-minutes` from the first test's text drops that line only. Removing it again returns the text unchanged. Removing from `""` returns `""`.
- AC 10: `withSetting keeps CRLF line ends and tells [tool.nb] from [tool.nb.x]`. `[tool.nb]\r\nkeep-versions = 3\r\n` with 4 gives `[tool.nb]\r\nkeep-versions = 4\r\n`. `[project]\r\nname = "p"\r\n` with 4 gives `[project]\r\nname = "p"\r\n\r\n[tool.nb]\r\nkeep-versions = 4\r\n`. `[tool.nb.x]\nkeep-versions = 3\n` with 4 appends a `[tool.nb]` table and leaves line 2. `[ tool . nb ]  # nb\n` with 4 adds the line below that header.
- AC 10 and 11: `parseSetting takes digits and one fraction, and refuses what the reader would`. `keep-versions`: `"5"` gives 5, `" 05 "` gives 5, `""` and `"  "` give null, `"9007199254740991"` gives that number. `0`, `1.5`, `-1`, `1e3`, `0x10`, `1_000`, `abc` and `9007199254740992` throw AC 11's exact `keep-versions` message. `idle-timeout-minutes`: `"0.50"` gives 0.5 and `"35791"` gives 35791. `0`, `35792` and `.5` throw AC 11's exact message.
- AC 9: `readSettings gives each key's value, null where [tool.nb] lacks it`. With no file, with `[tool.uv]\n` and with `[tool.nb]\n`, both are null. `[tool.nb]\nkeep-versions = 3\nidle-timeout-minutes = 0.5\n` gives 3 and 0.5. `keep-versions = 0` rejects with `readKeepVersions`' message.

`packages/server/test/settings.test.ts`, new. A server from `createServer` with token `secret` and a temporary folder per test, as listing.test.ts does. A helper POSTs `/api/settings` with a query and the token, and an optional `Origin`.
- AC 10: `a setting is written to [tool.nb], and the answer is the settings as nb reads them`. Write the example's text. `keep-versions` `5` answers 200 with `{ "keep-versions": 5, "idle-timeout-minutes": null }`, and the file is the example plus `\n[tool.nb]\nkeep-versions = 5\n`. `007` makes the line `keep-versions = 7`. `idle-timeout-minutes` `0.5` answers both values and adds `idle-timeout-minutes = 0.5\n` after the `keep-versions` line. An empty `idle-timeout-minutes` answers it as null, and the file is the example plus `\n[tool.nb]\nkeep-versions = 7\n`. `GET /api/listing` then gives the same `settings`.
- AC 10: `without pyproject.toml, a setting makes one and a removal makes none`. In an empty folder, an empty `keep-versions` answers 200 with both null, and there is no `pyproject.toml`. `keep-versions` `3` makes it `[tool.nb]\nkeep-versions = 3\n`. Setting `3` again leaves its mtime as it was.
- AC 10: `a symlinked pyproject.toml stays a link`. With `pyproject.toml` a link to `real.toml`, `keep-versions` `4` leaves the link, and `real.toml` holds the line.
- AC 11: `a bad key or value is refused, and the file is left as it was`. With the example written: `key=toString`, `key=nope`, no `key` and no `value` each give 400 with AC 11's key text. Each bad value of AC 11 gives 400 with its key's text. `project=rel` gives 400. The file's bytes equal the example after each.
- AC 11: `a request without the token or from another site changes nothing`. A wrong token gives 401. `Origin: http://evil.example` gives 403. The file is still the example.
- AC 11: `a file nb can't change in place is refused and left as it was`. `[tool]\nnb.keep-versions = 3\n` and `tool = { nb = { keep-versions = 3 } }\n` each give 500 with AC 11's in-place text for that path and `keep-versions`, and stay as they were. `[tool.nb\n` gives 500 with `readPyproject`'s message.

`packages/server/test/listing.test.ts`:
- AC 9: `files are listed depth first, sorted, without dot names or __pycache__` expects `settings: { "keep-versions": null, "idle-timeout-minutes": null }` in the body too.
- AC 9: new `settings are [tool.nb]'s, and a bad one gives its reader's reason`. `[tool.nb]\nkeep-versions = 3\n` gives `{ "keep-versions": 3, "idle-timeout-minutes": null }`. `idle-timeout-minutes = 0` gives 500 whose body matches `readIdleTimeout`'s message for that file.

`packages/web/test/connection.test.ts`:
- AC 6 and 7: `saveSetting posts the key and value for the page's project, and says why it can't`. A stand-in server records each method, path and query, and answers settings. `saveSetting(page, "keep-versions", " 5")` resolves to the settings, and the request was `POST /api/settings?project=%2Fmy+p&key=keep-versions&value=+5`. An answer of 400 `nope` rejects with `nope`. After the server stops, it rejects with `LOST`.
- `readProject lists the page's project` gets `settings` in its listing literal.

`packages/web/test/theme.test.ts`:
- AC 5: `a choice sets the theme, and this browser keeps it over the system's`. With the system on Operandi, `chooseTheme(theme, storage, "vivendi")` gives `vivendi`, and storage holds `nb-theme` `vivendi`. The system going dark and light again leaves `vivendi`. `chooseTheme(theme, storage, "operandi")` gives `operandi`, and a new `pageTheme` on a dark system reads `operandi`.

`packages/web/test/scenes.ts`, new scene `sidebar-settings` with steps `changeSettings`, in both themes. `theme` is `shownTheme`, `other` the other one, `pyproject` the project's file and `example` its text.
1. AC 2. After `connected`, press ⌘B and click `SETTINGS_TAB`. `${TABS}` read `Files false`, `Packages false`, `Settings true` as text and `aria-pressed`, and all three have the same `top`. The aside's label is `Files, packages and settings`.
2. AC 3. `.sidebar-heading` reads `Browser`, `Project`. `.sidebar-theme` has `role="group"` and `aria-label="Theme"`, and `THEME_BUTTONS` read `Operandi`, `Vivendi`. The inputs' `labels[0].textContent` are `keep-versions`, `idle-timeout-minutes`, and their values are `""`, `""`. `.sidebar-note` reads AC 1's four notes in order. There is no `.sidebar-error`.
3. AC 5. `${THEME_BUTTONS}[aria-pressed=true]` reads `theme`'s name.
4. AC 4. `expectStyle` gives `.sidebar .field` `--fg` and `--size-small`, `.sidebar-heading` and `.sidebar-note` `--fg`, and the first input `--bg`, `--font-code` and a 1px `--border` border. The two theme buttons' widths are equal. `expectNoSidewaysScroll` on `.sidebar`.
5. AC 6 and 10, the item's check. `fill` the `keep-versions` input with `12`. `expectNoSave(pyproject, example)`. Press ↵. `expectFileIs(pyproject, example + "\n[tool.nb]\nkeep-versions = 12\n")`. The input's value is `12`, and it has focus.
6. AC 7 and 11. `fill` it with `0` and press ↵. `.sidebar-error[role=alert]` reads AC 11's `keep-versions` text, its previous sibling's text is `keep-versions`, and `expectStyle` gives it `--err` on `--bg`. The input's value is `0`. The file is still the one of step 5.
7. AC 6, 7 and 10. `fill` it with ` 05 ` and press ↵. The file is the example plus `\n[tool.nb]\nkeep-versions = 5\n`. The input's value is `5`, and there is no `.sidebar-error`.
8. AC 6 and 10. `fill` the `idle-timeout-minutes` input with `30` and press ↵. The file ends in `keep-versions = 5\nidle-timeout-minutes = 30\n`. `fill` it with nothing, press Backspace, then ↵. The file is that of step 7, and the inputs' values are `5` and `""`.
9. AC 8. Click `FILES_TAB`, then `SETTINGS_TAB`. The values are `5` and `""`. `showAgain`. `Settings` has `aria-pressed="true"`, and the values are `5` and `""`.
10. AC 3 and 9. Write the example plus `\n[tool.nb]\nkeep-versions = 0\n`. `showAgain`. `.sidebar-error[role=alert]` reads `readKeepVersions`' message for that file, and there is no `.sidebar-theme` and no input.
11. AC 6, 9 and 10. Write the example plus `\n[tool.nb]\nkeep-versions = 7  # mine\n`. `showAgain`. The values are `7` and `""`. `fill` `keep-versions` with `5` and press ↵. The file is the example plus `\n[tool.nb]\nkeep-versions = 5  # mine\n`.
12. AC 5. Click `other`'s button. `expectTheme(view, other)`. Its button is the only pressed one, and `localStorage.getItem("nb-theme")` is `other`. Press ⌘⇧T. `expectTheme(view, theme)`. `theme`'s button is the only pressed one.
13. AC 14, for the shot. The sidebar shows Settings with `5` and an empty `idle-timeout-minutes`.

Changed scenes in `packages/web/test/scenes.ts`, for AC 12:
- `sidebar-files`: the tab check reads `Files true`, `Packages false`, `Settings false`. The label check reads `Files, packages and settings`.
- `sidebar-packages`: no change to its steps. It uses the new `PACKAGES_TAB`.
- `SCENES` adds `{ name: "sidebar-settings", steps: changeSettings }` after `sidebar-packages`.

AC 1 and 14: run `tools/boxed.sh bun run shots` as a command of its own. It prints `96 shots, 0 problems`, or two more than `main`'s count. Open both `sidebar-settings-*.png` beside `docs/wireframes/v2Settings.dc.html`. Check the tab row, headings, theme buttons, fields, notes and spacing. Read the wireframe file to check AC 1's content and the README row.

AC 12: the four scenes named there pass in the same shots run. `theme.test.ts`' existing tests pass unchanged.

AC 13: read `CLAUDE.md`'s Theme and Sidebar entries against Files to touch.

Also run `bun test`, `python -m unittest discover kernel` and `bun run typecheck`.

## Out of scope
Narrower readings:
- The change ends at writing the file. Open sessions keep the values they read on open, and only `nb server stop` makes them read again. Telling open sessions of the new values is left out, and the tab's last note says so.
- The Project part lists the two keys nb reads today. No other `[tool.nb]` key exists.
- A field writes on ↵ only. A save on blur, a save button and a pending state are left out. Text typed and not sent is dropped on a tab switch or a hide.
- The theme has two choices. Going back to following the system's theme is left out, as ⌘⇧T can't do that either.
- Only a bare key in a `[tool.nb]` header table is changed in place. Dotted keys, inline tables and quoted keys are refused with the in-place message, and the user edits them by hand.
- A field takes digits and one optional fraction. TOML's `1_000`, `1e3` and hex forms are refused there, though the file may hold them, and the tab then shows the number Bun reads.
- A bad value in the file fails the whole listing, as a bad `dependencies` does. The tab can't fix it, and the error says what to fix in the file.
- While the listing has failed, the tab shows only the error, theme buttons included. ⌘⇧T still switches the theme.
- A field's note is not tied to its input by `aria-describedby`, as the `Field` primitive has no such prop. The note follows the input in reading order.
- No minibuffer command shows Settings or changes a key, as the tab buttons are reachable by Tab, like copy and save. The theme command stays.
- The tab names no shortcut, as `browser-shortcuts` may change ⌘⇧T.
- The wireframe comes in this change. The owner approves it with the code at `accept`, not in a round of its own.

Left alone:
- The CLI. An agent changes these keys in `pyproject.toml`, so core rule 10 holds. `nb config` is not added.
- `readKeepVersions`, `readIdleTimeout` and their messages, the session, the registry, pruning and `nb gc`.
- The WebSocket protocol and `PROTOCOL_VERSION`.
- `DESIGN.md`, `Field`, `Button` and the other primitives. The tab uses existing tokens and primitives.
- Vim keys, `packages-tab`, `browser-shortcuts` and notes tagged with other slugs.
- `BACKLOG.md` and `IDEAS.md`. The loop keeps them.

## Dependencies
None. `Bun.TOML.parse` reads the file, and the server edits the text itself, so no TOML writer is added.
