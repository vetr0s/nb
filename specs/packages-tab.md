# A fuller Packages tab

## Goal
The Packages tab lists `[project] dependencies` and nothing else. This item makes each row show the version installed in the project's `.venv`, or a `◆ missing` chip when that package isn't installed. A field below the list adds a package. It installs the package into `.venv` through the same server path that `nb add` uses, then adds the requirement to `[project] dependencies` in `pyproject.toml`. Each row has a `remove` button that takes the entry out of `pyproject.toml`. nb edits the file as text, so comments, order and every other key stay byte for byte. It refuses any edit that would change more than the one entry. The item says "Wireframe it first". No wireframe covers this tab, so AC 12 gives a sketch in v2Pins' sidebar frame. The owner accepts it with the shots, as the item is `(owner)`. No Inbox note is tagged `[packages-tab]`.

## Acceptance criteria
"⌘" means Meta on macOS and Ctrl elsewhere. "Token X" means the computed value equals that of `var(X)`. "The example" means `examples/iris/pyproject.toml`, whose dependencies line is `dependencies = ["pandas", "matplotlib"]`. A package's normalized name is its name in lower case, with each run of `-`, `_` and `.` made one `-`, as PEP 503 says. A requirement's name is the longest start of it that matches `[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?`.

Protocol

1. `ProjectListing.dependencies` is `readonly ProjectDependency[]`, where `ProjectDependency` is `{ requirement: string; version: string | null }`. `requirement` is the entry as written. `PROTOCOL_VERSION` is 6, and its comment adds `6: ProjectListing versions, and /api/dependencies.`

Listing

2. `GET /api/listing` gives each dependency in order. Its `version` comes from the `.dist-info` folders in `<project>/.venv/lib/python*/site-packages`. A folder name is `<name>-<version>.dist-info`, split at the first `-`. The version is that of the folder whose normalized name equals the requirement's. It is `null` when no folder matches, when the requirement has no name, and when `.venv`, `lib` or `site-packages` doesn't exist. Example: folders `pandas-2.2.3.dist-info`, `PyYAML-6.0.1.dist-info`, `scikit_learn-1.5.0.dist-info` and `zope.interface-6.0.dist-info` give, for `pandas>=2`, `pyyaml`, `scikit-learn[alldeps]`, `Zope-Interface` and `seaborn ; python_version >= '3.9'`, the versions `2.2.3`, `6.0.1`, `1.5.0`, `6.0` and `null`. The rest of the listing is as before.

Adding, on the server

3. `POST /api/dependencies?project=<absolute folder>&package=<requirement>` with the token installs and lists one package. Without the token it is 401. With an `Origin` that isn't the app's own, it is 403, as for every non-GET `/api` request, and nothing changes. A `project` that isn't absolute, or a `package` that is absent or given twice, gives 400 with `Add ?project= with the absolute path of the project folder and &package= with one package.`
4. Before anything is installed, the request is refused with 500 and one of these bodies, and no installer runs:
   - A requirement with no name at its start, such as `./local` or ` pandas`: `"<requirement>" doesn't start with a package name. Type a name such as seaborn, or one with a version such as seaborn>=0.13.`
   - A `pyproject.toml` that Bun can't parse: the message `readPyproject` throws now.
   - No `pyproject.toml`, or one whose parse has no `project` key: `<path> has no [project] table, so nb can't list <requirement> there. Add a [project] table with the project's name, then add the package again.`
   - A `dependencies` that isn't a list of strings: the message `readDependencies` throws now.
   - An entry with the same normalized name, such as `Pandas>=2` when the example lists `pandas`: `[project] dependencies in <path> already has "pandas". Remove it first, then add Pandas>=2.`
   - An edit that AC 8 refuses: its add message.
5. Otherwise the server installs the requirement as `nb add` does. It calls `SessionRegistry.install` with the project as the folder to run in. `pyproject.toml` is unchanged until the installer ends. A failed install answers 500 with `installPackages`' message, which starts `<requirement> could not be installed.`, and `pyproject.toml` stays unchanged. After a successful install, the server reads `pyproject.toml` again, applies AC 7, writes it, and answers 200 with an empty body. If the file changed during the install so that the edit is refused, the answer is 500 with that refusal and the package stays installed.
6. The install and the write go on when the client leaves first, as `POST /api/env` does, so a reload doesn't leave a package installed and unlisted.

Editing pyproject.toml

7. An add of `seaborn` changes only the `dependencies` array under the `[project]` header line. The array ends at its matching `]`, and the search for its key stops at the next table header line. Every other byte of the file stays as it was. The new entry is written as a TOML basic string, as `JSON.stringify` gives it.
   - `dependencies = ["pandas", "matplotlib"]` becomes `dependencies = ["pandas", "matplotlib", "seaborn"]`.
   - `dependencies = []` becomes `dependencies = ["seaborn"]`.
   - `dependencies = ['pandas',]` becomes `dependencies = ['pandas', "seaborn",]`.
   - When the last entry is alone on its line with a comma after it and at most a comment, a new line with the same leading whitespace follows that line. So
     ```
     [project]
     name = "p"
     dependencies = [
         "pandas>=2", # plots need it
         "matplotlib",
     ]

     [project.optional-dependencies]
     dev = ["pytest"]
     ```
     gets the line `    "seaborn",` right after `    "matplotlib",`, and nothing else changes.
   - In every other case with entries, `, "seaborn"` goes right after the last entry.
   - A `[project]` table without the key gets the line `dependencies = ["seaborn"]` right after its header line.
8. Each edit is checked before it is written. Bun must parse the new text. Its `project.dependencies` must equal the old list with the change. With `project.dependencies` deleted from both, the new parse must deep-equal the old one. If any check fails, the file is left alone. An add then answers `nb could not add <requirement> to [project] dependencies in <path> without changing more of the file. Add it by hand.` A remove answers `nb could not remove "<requirement>" from [project] dependencies in <path> without changing more of the file. Remove it by hand.` Example: `[project]\n"dependencies" = ["pandas"]\n` refuses both an add of `seaborn` and a remove of `pandas`.
9. A remove takes out the first entry whose parsed value equals the requirement, a literal string too.
   - When that entry is alone on its line with at most a comma and a comment, the whole line goes, with its newline. In AC 7's multi-line example, removing `pandas>=2` deletes the line `    "pandas>=2", # plots need it`.
   - Otherwise, when a comma follows it, the entry, that comma and the spaces after it go. `["pandas", "matplotlib"]` minus `pandas` is `["matplotlib"]`. `['pandas', "matplotlib"]` minus `pandas` is `["matplotlib"]` too.
   - Otherwise everything from the end of the entry before it goes. `["pandas", "matplotlib"]` minus `matplotlib` is `["pandas"]`. `["seaborn"]` minus `seaborn` is `[]`.
10. Each change reads, edits and writes `pyproject.toml` with no `await` between those steps, so two changes at once can't lose one.

Removing, on the server

11. `DELETE /api/dependencies?project=<absolute folder>&package=<requirement as written>` applies AC 9 and answers 200 with an empty body. No installer runs, and nothing in `.venv` changes. The token, Origin and 400 rules of AC 3 hold. An entry that isn't listed gives 500 with `[project] dependencies in <path> has no "<requirement>". Show the sidebar again to see the list as it is now.` An unparsable file and a bad `dependencies` give AC 4's messages.

The tab

12. The tab matches this sketch. `◆ missing` is the `Chip` primitive with status `stale`, and `remove` is an `IconButton`.
    ```
    ┌ aside.sidebar ──────────────────────────┐
    │ [ Files ]  [ Packages ]                 │  tabs as now, Packages pressed
    │                                         │
    │ pandas                  2.2.3   remove  │  requirement, version, button
    │ matplotlib          ◆ missing   remove  │  stale Chip when not installed
    │ seaborn                0.13.2   remove  │
    │                                         │
    │ Add a package                           │  Field label
    │ [seaborn or pandas>=2       ]   [ Add ] │  Field input, outline Button
    │ Installing seaborn…                     │  only while an add runs
    │ ┌─────────────────────────────────────┐ │
    │ │ pandsa could not be installed. …    │ │  only after a failed change
    │ └─────────────────────────────────────┘ │
    │ From [project] dependencies in          │
    │ pyproject.toml. Add installs a package  │
    │ into .venv and lists it. Remove takes   │
    │ it off the list and leaves it           │
    │ installed.                              │
    └─────────────────────────────────────────┘
    ```
13. Each `li` of `ul.sidebar-packages` is a flex row. It holds `span.sidebar-package` with the requirement as written. The span takes the free width and wraps. Next comes `span.sidebar-version` with the version, or the `◆ missing` chip when the version is `null`. Last is the `remove` button, labelled `Remove <requirement>`. The version, the chip and the button don't shrink. The list stays `--font-code` at `--size-small`. The version and the button are `--fg`. The button is `--font-ui`. The chip is `--warn` on `--bg-warn`.
14. Below the list, or below the empty note when nothing is listed, `div.sidebar-add` holds a `Field` labelled `Add a package` with the placeholder `seaborn or pandas>=2`, and beside it an outline `Button` reading `Add`. The label is `--fg`. With dependencies, the last `p.sidebar-note` reads `From [project] dependencies in pyproject.toml. Add installs a package into .venv and lists it. Remove takes it off the list and leaves it installed.` The empty text is unchanged.
15. Enter in the field, or a click on `Add`, sends AC 3's POST with the field's text trimmed. An empty trimmed text sends nothing. While the POST runs, `p.sidebar-status` with `role="status"` reads `Installing <requirement>…` below `div.sidebar-add`. `Add` and every `remove` have `disabled`, and Enter sends nothing. The field stays editable.
16. When the POST answers 200, the field empties and keeps focus if it had it. The status line goes, and the tab asks for the listing again and shows the new row with its version.
17. A click on `remove` sends AC 11's DELETE with the row's requirement as written. While it runs, `Add` and every `remove` have `disabled`. On 200 the tab asks for the listing again, and focus moves to the field.
18. A change that fails shows `p.sidebar-error` with `role="alert"` below `div.sidebar-add`. Its text is the answer's body, or connection.ts's `LOST` message when no answer came. It is `--err` on `--bg` with `white-space: pre-wrap`, so the installer's output keeps its lines. The field keeps its text. The error goes when the next change starts. When any change ends with focus on `<body>`, as a pressed `Add` or `remove` drops it once disabled, focus moves to the field.
19. Tab from the pressed `Packages` button reaches each `remove` in row order, then the field, then `Add`.
20. Hiding the sidebar, or switching tabs, while a change runs drops its answer, as a late listing is dropped. The server still finishes it.

Scenes

21. `tools/boxed.sh bun run shots` exits 0 and prints `88 shots, 0 problems`. `packages-tab-*.png` shows AC 12's sketch in both themes, with `pandas 2.2.3`, `matplotlib ◆ missing` and `seaborn 0.13.2`.

## Files to touch
`packages/protocol/src/client.ts`: add `ProjectDependency`. `ProjectListing.dependencies` becomes `readonly ProjectDependency[]`, and its doc comment adds AC 2's rule. Raise `PROTOCOL_VERSION` to 6 with AC 1's note.

`packages/protocol/src/index.ts`: export `ProjectDependency`.

`packages/server/src/config.ts`: export what `dependencies.ts` needs, so each message has one copy: the parse of a pyproject text with `readPyproject`'s error, and the check of `dependencies` with `readDependencies`' error. `readDependencies` keeps its behavior.

`packages/server/src/dependencies.ts`: new, with a file comment that says the file is edited as text so the rest stays as written.
- `packageName(requirement: string): string | null`: the normalized name, or `null` without one.
- `listDependencies(projectDir: string): Promise<ProjectDependency[]>`: `readDependencies` paired with AC 2's versions. Only a missing folder means no versions. Any other error is thrown, so the listing answers 500.
- `withDependency(text: string, requirement: string, path: string): string` and `withoutDependency(text: string, requirement: string, path: string): string`: pure. They give the new text or throw AC 4, 8, 9 and 11's messages. A missing file is the text `""`. A small scanner from the array's `[` finds each entry's span in order. It skips whitespace, commas and `#` comments, and reads `"`, `'`, `"""` and `'''` strings with `\` escapes in basic ones. The nth span is the nth parsed value, so no TOML string is decoded by hand. A `[project]` header line is `^[ \t]*\[[ \t]*project[ \t]*\][ \t]*(#.*)?$`. Finding none while the parse has `project` is AC 8's refusal.
- `changePyproject(projectDir: string, change: (text: string, path: string) => string): void`: AC 10. It uses `readFileSync` and `writeFileSync`.

`packages/server/src/server.ts`:
- `listing` uses `listDependencies`.
- Route `POST /api/dependencies` with `srv.timeout(req, 0)`, as `/api/packages` has. The handler checks AC 3. It runs `withDependency` on the current text and drops the result, which gives AC 4. Then it calls `sessions.install(project, [requirement], project, new AbortController().signal)` for AC 6, and then `changePyproject` with `withDependency`. Errors become 500 with their message.
- Route `DELETE /api/dependencies` to a handler that checks AC 3's query and calls `changePyproject` with `withoutDependency`.

`packages/web/src/connection.ts`: `changePackage(page: URL, change: "add" | "remove", requirement: string): Promise<void>`. It sends POST or DELETE to `/api/dependencies?project=<page's project>&package=<requirement>` on the page's origin. On an answer that isn't 200 it throws the body's text. On a failed fetch it throws `LOST`. The file comment adds that package changes go to the same server.

`packages/web/src/sidebar.tsx`: `SidebarProps` gets `change: (change: "add" | "remove", requirement: string) => Promise<void>`. `Packages` takes the dependencies and `change`, and keeps the field's text, the running change and its error in state. The Panel can fetch the listing again after a change, as AC 16 and 17 need. AC 17's focus goes through the aside's `input`, so `Field` needs no ref. A reply after unmount is dropped, as AC 20 says. The file comment says Packages adds and removes.

`packages/web/src/app.tsx`: new prop `change`, passed to `Sidebar`.

`packages/web/src/main.tsx`: pass `change={(change, requirement) => changePackage(page, change, requirement)}`.

`packages/web/src/app.css`, tokens only:
- `.sidebar-packages > li`: a flex row, `align-items: center`, gap `--space-8`. `.sidebar-package`: `flex: 1`, `min-width: 0`. `.sidebar-version`, the chip and the button: `flex: none`.
- `.sidebar-packages .button`: `--fg`, `--font-ui`. Quiet buttons are `--fg-dim`, which is under 7:1 on `--bg-dim`.
- `.sidebar-add`: a flex row, `align-items: flex-end`, gap `--space-8`, padding-top `--space-12`. Its `.field`: `flex: 1`, `min-width: 0`, `--fg`.
- `.sidebar-status`: joins the `.sidebar-note` rules.
- `.sidebar-error`: `white-space: pre-wrap`. A tab error needs `margin-top: var(--space-8)`.

`DESIGN.md`: the Status vocabulary gets `| package missing | ◆ missing | warn |`. The `Chip` row reads "Freshness, pin and package status".

`CLAUDE.md`: the file is over its limit, so extend the **Sidebar** entry rather than add one. After "as a fresh clone installs those", add: `A version is a dist-info folder's name in .venv, so no Python starts. Add installs as nb add does, then writes the entry as text, so the rest of pyproject.toml stays, and refuses an edit that would change more. nb writes it, not uv as the brief says, as venv + pip has no uv. Remove only unlists, as the .venv is the user's. Both stay in the tab, as install stays on its button.`

`packages/server/test/dependencies.test.ts`: new. Unit tests below.

`packages/server/test/install.test.ts`: the `/api/dependencies` tests below. They reuse its fake uv, which waits for `go` and fails `pandsa`.

`packages/server/test/listing.test.ts`: `dependencies` expectations become objects, plus the versions test.

`packages/web/test/connection.test.ts`: the listing literal becomes `[{ requirement: "pandas", version: null }]`, plus the `changePackage` test.

`packages/web/test/scenes.ts`: the new scene, the changed `sidebar-packages` scene, and `SCENES`.

## Test plan
`packages/server/test/dependencies.test.ts`. Texts are strings in the test. Path `/p/pyproject.toml`.
- AC 2: `packageName finds and normalizes the name`. `Zope.Interface>=6` gives `zope-interface`. `scikit_learn[alldeps]` gives `scikit-learn`. `requests @ https://x/r.whl` gives `requests`. `./local`, ` pandas` and `""` give `null`.
- AC 2: `listDependencies pairs each entry with its dist-info version`. A temporary project with AC 2's folders and a `six.py` in `site-packages`, and AC 2's five dependencies, gives AC 2's versions in order. Without `.venv`, every version is `null`.
- AC 7: `an add changes only the dependencies array`. Each AC 7 case is checked with `toBe` on the whole text. That covers the inline list, `[]`, `['pandas',]`, the multi-line example with its comment and `[project.optional-dependencies]`, and a `[project]` without the key.
- AC 9: `a remove takes out the entry and its separator`. Each AC 9 case is checked with `toBe` on the whole text, the multi-line example included.
- AC 4: `an add is refused with the reason`. `./local` gives the name message. `""` and `[tool.nb]\n` give the no-table message naming `/p/pyproject.toml` and the requirement. `[project]\ndependencies = "pandas"\n` gives `readDependencies`' message. The example plus `Pandas>=2` gives `[project] dependencies in /p/pyproject.toml already has "pandas". Remove it first, then add Pandas>=2.` `[project` gives `readPyproject`'s message.
- AC 8 and 11: `an edit that would change more, or a missing entry, is refused`. `[project]\n"dependencies" = ["pandas"]\n` refuses an add of `seaborn` and a remove of `pandas` with AC 8's two texts. The example minus `seaborn` gives AC 11's text.

`packages/server/test/install.test.ts`, with a `pyproject.toml` of `[project]\nname = "demo"\nversion = "1"\ndependencies = ["pandas"]\n` and helpers that POST and DELETE `/api/dependencies` with the token:
- AC 5: `an add from the tab installs, then lists the package`. POST `seaborn`. After `installing()`, `pyproject.toml` is unchanged. Write `go`. The answer is 200 with an empty body. The file's dependencies line is `["pandas", "seaborn"]`. `calls()` holds one call, `installed("seaborn")`.
- AC 5: `an add whose install fails lists nothing`. POST `pandsa` with `go` written. 500, the body starts `pandsa could not be installed.`, and the file is unchanged.
- AC 4: `an add that can't be listed installs nothing`. POST `Pandas>=2`, then `./local`, then `seaborn` with the file removed. Each gives 500 with AC 4's text, and `calls()` stays empty.
- AC 3: `an add or a remove needs the token, the app's origin, a project and one package`. A wrong token gives 401. `Origin: http://evil.example` gives 403. No `package`, two `package`s and `project=rel` give 400 with AC 3's text. Each uses POST and DELETE, and the file is unchanged after all of them.
- AC 6: `an add goes on when the client leaves`. POST `seaborn` with an `AbortController`. After `installing()`, abort and write `go`. Within 2 s the file lists `seaborn`.
- AC 11: `a remove unlists the package and installs nothing`. DELETE `pandas` gives 200 and `dependencies = []`, and `calls()` stays empty. DELETE `pandas` again gives 500 with AC 11's text.
- AC 10: `two changes at once both land`. With `go` written, POST `seaborn` and DELETE `pandas` together. Both are 200, and the line is `dependencies = ["seaborn"]`.

`packages/server/test/listing.test.ts`:
- AC 1 and 2: `dependencies are pyproject's, as written`. The expectations become `{ requirement, version: null }` objects.
- AC 2: `each dependency has the version that .venv holds`. With `.venv/lib/python3.12/site-packages/pandas-2.2.3.dist-info` and `dependencies = ["pandas>=2", "matplotlib"]`, the listing gives `2.2.3` and `null`. `files` holds no `.venv` path.

`packages/web/test/connection.test.ts`:
- AC 17 and 18: `changePackage sends the change, and says why it failed`. A stand-in server records method and URL. `add` of `pandas>=2` for `project=/my p` is POST `/api/dependencies?project=%2Fmy+p&package=pandas%3E%3D2`, and `remove` is DELETE to the same URL. Both resolve on 200. An answer of 500 `nope` rejects with `nope`. After the server stops, it rejects with `LOST`.

`packages/web/test/scenes.ts`. Selectors: `ROWS = ".sidebar-packages > li"`, `NAMES = ".sidebar-package"`, `FIELD = ".sidebar-add input"`, `ADD = ".sidebar-add .button"`.

New scene `packages-tab`, in both themes, after `sidebar-packages` in `SCENES`. Its steps run in `try`, and `finally` puts back `process.env.PATH`.
1. Setup: after `connected`, make `.venv/lib/python3.12/site-packages/pandas-2.2.3.dist-info` in the project. Write an executable `uv` into `bin/` beside the project folder. It logs `$*` to `uv.log` beside it and waits for `go` there. For `$6` = `pandsa` it prints `pandsa was not found in the package registry` to stderr and exits 1. Otherwise it makes `site-packages/$6-0.13.2.dist-info`. Put `bin` first on `process.env.PATH`. The server runs in this process and finds uv there.
2. AC 2 and 13: press ⌘B and click `Packages`. `NAMES` read `pandas`, `matplotlib`. Row 1's `.sidebar-version` reads `2.2.3`. Row 2 has no `.sidebar-version`, and its `.chip` reads `◆ missing`. The buttons' `aria-label`s are `Remove pandas` and `Remove matplotlib`. `expectStyle`: `.sidebar-version` and a row's `.button` are `--fg`, the button is `--font-ui`, `.chip-stale` is `--warn`, and `.sidebar-add .field` is `--fg`.
3. AC 14: the label reads `Add a package`, the placeholder is `seaborn or pandas>=2`, `ADD` reads `Add`, and the last `.sidebar-note` reads AC 14's text.
4. AC 19: with focus on `Packages`, Tab focuses `Remove pandas`, `Remove matplotlib`, `FIELD` and `ADD` in turn.
5. AC 15: `fill` `FIELD` with `  seaborn ` and press Enter. `.sidebar-status[role=status]` reads `Installing seaborn…`. `ADD` and both remove buttons are `disabled`. `pyproject.toml` still equals the example. Press Enter again, which step 8 shows sent nothing.
6. AC 5, 16 and the item's criterion: write `go`. `NAMES` read `pandas`, `matplotlib`, `seaborn`. Row 3's `.sidebar-version` reads `0.13.2`. `expectFile` gives the example with `dependencies = ["pandas", "matplotlib", "seaborn"]`. `FIELD` is empty and has focus, and there is no `.sidebar-status`.
7. AC 18: `fill` `pandsa` and press Enter. `.sidebar-error[role=alert]` starts with `pandsa could not be installed. Fix the problem below, then try again.` and holds `pandsa was not found in the package registry`. `expectStyle` gives it `--err` on `--bg` and `white-space: pre-wrap`. `FIELD` still reads `pandsa`, and the file is as in step 6.
8. AC 4 and 15: `fill` `Pandas>=2` and press Enter. The alert reads AC 4's duplicate text for this project's path. `uv.log` has two lines, `seaborn`'s and `pandsa`'s, so step 5's second Enter started no install.
9. AC 11 and 17: click `[aria-label="Remove seaborn"]`. `NAMES` read `pandas`, `matplotlib`. `expectFile` gives the example byte for byte. `seaborn-0.13.2.dist-info` still exists. `FIELD` has focus, and there is no `.sidebar-error`.
10. AC 20: delete `go`. `fill` `seaborn`, press Enter, and wait for `.sidebar-status`. Press ⌘B, and wait until there is no `.sidebar`. Write `go`. `expectFile` gives the example with `seaborn` listed as in step 6. Press ⌘B. Packages is still the pressed tab, and `NAMES` read `pandas`, `matplotlib`, `seaborn`. The run reports no page error from the dropped answer. This leaves the state for AC 21's shot.

Changed scene `sidebar-packages`:
- AC 13: the four checks of `.sidebar-packages > li` texts check `NAMES` instead. The style check stays on `ROWS`.
- AC 14: `.sidebar-note` with the example's list reads AC 14's text. The empty case keeps its text, and `.sidebar-add` is there in it too.

AC 12 and 21: `tools/boxed.sh bun run shots` prints `88 shots, 0 problems`. Open both `packages-tab-*.png` and compare them with AC 12's sketch and v2Pins' sidebar frame.

Also run `bun test`, `python -m unittest discover kernel` and `bun run typecheck`.

## Out of scope
Narrower readings:
- The item says the tab "writes pyproject.toml as nb add does", but `nb add` writes no `pyproject.toml`. env.ts's file comment and CLAUDE.md's Environments entry both say so. This spec reads it as "installs as `nb add` does, and writes `pyproject.toml`". `nb add` and the inline install offer keep their behavior and messages.
- Remove only takes the entry out of `pyproject.toml`. Nothing is uninstalled, as the `.venv` is the user's and another package may need it.
- "Missing" means no matching `.dist-info` folder. A version that doesn't meet the requirement's specifier isn't flagged. A package installed as `.egg-info`, one seen through system site-packages, and a legacy folder with `-` in its name show as missing.
- One package per add. Changing an entry's version in place is out. Remove it, then add it.
- nb doesn't create `pyproject.toml` or a `[project]` table. AC 4 says to add one.
- Only `[project] dependencies` changes. `[project.optional-dependencies]`, `[dependency-groups]`, `[tool.uv.sources]` and `uv.lock` are left alone. An added line ends in `\n` even in a CRLF file.
- The brief says uv owns writing the dependency sections. `uv add` would also lock and sync, and needs uv, which the venv + pip path lacks. CLAUDE.md logs the departure.

Left for later:
- A CLI command that lists versions or removes an entry. An agent edits `pyproject.toml` and runs `nb add`, as the `sidebar` item left listing to the web.
- Minibuffer commands for add and remove. They stay in the tab, as install stays on its button.
- Showing an add's progress to other pages. Only the page that asked sees it, and others see the row on their next listing. No broadcast is added.
- Following the disk. A hand edit of `pyproject.toml`, or an install by `nb add`, shows on the next show, as the file list does.
- A wireframe file in `docs/wireframes/`. Only the owner's canvas exports those. AC 12's sketch and the shots stand in for the owner's `accept`.
- A disabled look for `Button` and the 7:1 gap of `--warn` on `--bg-warn`. The `[contrast]` notes track both. AC 15's status line says what runs while the buttons look the same.

Left alone:
- Notes tagged with other slugs.
- `BACKLOG.md` and `IDEAS.md`. The loop keeps them.

## Dependencies
None.
