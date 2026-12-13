# Completion and help from the live kernel

## Goal
The kernel already answers `complete` and `inspect`, but no client op reaches them, so the editor has no completion and no help. After this change a code cell's editor completes from the live kernel. Typing a `.` lists the object's attributes, and for a pandas DataFrame its columns too, which a static language server can't know. ⌘I, or `Show help` in the minibuffer, shows the signature and docstring of the name at the caret below it. Two new client ops carry the requests through the server, which answers only the client that asked and answers at once while the kernel can't. The kernel's help also stops running user code through annotations, keeps its text when a signature can't be read, and describes numpy functions such as `np.sum` by the function they wrap. The Editing decision records the choice.

## Acceptance criteria

"Empty answer" means `matches: []` with `start` and `end` both at the op's `cursor` clamped into `0..code.length` for `complete`, and `text: null` for `inspect`.

Protocol

1. `ClientOp` gains `CompleteOp { type: "complete"; reqId: number; code: string; cursor: number }` and `InspectOp`, the same with `type: "inspect"`. `cursor` is an offset into `code` in UTF-16 code units. `ServerBroadcast` gains `CompleteBroadcast { type: "complete"; reqId: number; matches: readonly string[]; start: number; end: number }` and `InspectBroadcast { type: "inspect"; reqId: number; text: string | null }`. `start` and `end` are UTF-16 offsets into the op's `code`. `PROTOCOL_VERSION` is 5, and its comment adds `5: \`complete\` and \`inspect\``. The file comment's list of ops whose answer only the sender gets names both.
2. The server closes the connection on a `complete` or `inspect` whose `reqId` or `cursor` isn't an integer or whose `code` isn't a string, as it does for other malformed ops.

Server

3. While the kernel is `idle` and not restarting, a `complete` op sends the kernel a `complete` request with a new `req_id` of the server's and the op's `code` and `cursor`. The kernel's `complete_reply` reaches only the client that sent the op, as `{ type: "complete", reqId, matches, start, end }` with the op's `reqId`. `inspect` works the same way and answers `{ type: "inspect", reqId, text }`. Two clients that send the same `reqId` each get their own answer. No cell runs and nothing is broadcast.
4. While the kernel is `busy`, `starting`, `stopped` or `dead`, or restarting, the sender gets the empty answer at once and the kernel gets no request.
5. A request the kernel was sent but can no longer answer, because it exited, restarted or stopped after the idle timeout, gets the empty answer once. A reply that comes after that is dropped. `globals` keeps its behaviour.

Kernel

6. Completing after a `.` on an exact pandas DataFrame also offers each column label that is an exact `str`, an identifier and not a keyword. For a frame with columns `petal_length`, `petal_width`, `sepal`, `two words`, `class` and `3`, `df.pe` gives exactly `["petal_length", "petal_width"]`, and `df.` gives `sepal` and `groupby` but not `two words`, `class` or `3`. An instance of a DataFrame subclass gets no columns.
7. Help keeps a parameter's or return annotation only when it is an exact `str`, a class whose metaclass is exactly `type`, or `None`, and leaves any other out, so no annotation's repr runs. A string annotation shows as written, without quotes. On Python 3.14+ annotations are read with `annotation_format=annotationlib.Format.STRING`, so none is evaluated.
   - On every version, a cell `from __future__ import annotations` then `def f(x: Later, y: int = 1) -> Later: 'Doc.'` gives `f(x: Later, y: int = 1) -> Later\n\nDoc.`.
   - With `Loud` a class whose `__repr__` prints, `def h(x: Loud(), y: int, w: list[int] = 1) -> Loud(): pass` gives `h(x, y: int, w=1)` below 3.14 and `h(x: Loud(), y: int, w: list[int] = 1) -> Loud()` on 3.14+. Nothing is printed on either.
8. On 3.14+, `def f(x: print('RAN') = 1): 'Doc.'` gives `f(x: print('RAN') = 1)\n\nDoc.` and prints nothing, and `def g(x: Missing): 'Doc.'` gives `g(x: Missing)\n\nDoc.`. Any exception while a signature is read leaves the help with its title and docstring, as a `TypeError` already does.
9. Help for an object whose class is named `_ArrayFunctionDispatcher` and comes from a `numpy` module, and whose instance `__dict__` holds a plain function as `__wrapped__`, describes that function. The dict is read with `object.__getattribute__`, as `attr_names` reads it. `np.sum`'s help starts with `sum(a, axis=None` and its second paragraph starts with `Sum of array elements over a given axis.` `np.linspace`'s starts with `linspace(start, stop, num=50`.
10. A global whose name is not a string doesn't break completion. With `{2024: 1}` in the globals, `value_` still completes to `value_one`. The inbox note's fix is already in `complete`, so this holds with no change.

Web: completion

11. A code cell's editor asks for completions as a key is typed when the text before the caret on its line ends in `.` and zero or more word characters. Ctrl-Space, CodeMirror's own key, asks anywhere. A request is a `complete` op with a new `reqId`, the editor's whole text as `code` and the caret's offset as `cursor`. Typing elsewhere asks nothing. Markdown editors never ask.
12. The answer whose `reqId` is the request's is shown as a list below the caret, of its `matches` in order. Taking one replaces `start` to `end` with it. Typing more word characters filters the list without a new request. An empty answer shows no list, and an answer to an older request is ignored. ↑ and ↓ move through the list, Enter or a click takes the chosen match, and Escape closes it. Tab still moves to the next cell and ⇧↵ still runs the cell.
13. The list is drawn as `Menu` draws its popover: `--bg` background, a 1px solid `--border`, `--radius-float`, `--shadow-float`, `--fg` text in `--font-code` at `--size-code`. The chosen match is `--fg` on `--bg-accent`. Matches have no icons.

Web: help

14. The minibuffer lists `Show help` with keys `⌘I` when a code cell has focus. It is the last of the cell's commands: after `Compare output versions` when that is listed, and before `Promote latest scratch entry` and `Restore from file history…`. It is never listed for a markdown cell or with no cell focused. ⌘I in a code cell's editor or outputs runs it, so CodeMirror's own `Mod-i` never runs in a code cell.
15. `Show help` focuses the cell's editor and sends an `inspect` op with a new `reqId`, the editor's whole text and the caret's offset. When the answer to that op comes and the editor's text and caret haven't changed since, a help popover opens below the caret showing the answer's `text` as is. A null `text` shows `No help for the name at the caret. Run the cell that defines it, then ask again once no cell is running.`
16. The help closes on Escape, with focus left in the editor. It also closes on any change to the editor's text or caret and when focus moves to another cell. A click inside it leaves it open. While it is open it has `role="tooltip"` and an `id`, and the editor's `.cm-content` has `aria-describedby` set to that `id`.
17. The help popover has the looks of AC 13 apart from the chosen match. It keeps the text's line breaks, wraps long lines, is at most `--help-width` wide and `--help-height` tall, and scrolls past that.

Docs

18. `DESIGN.md` gains `--help-width` (640px) and `--help-height` (260px) in Space and shape, a Cell anatomy entry for the completion list and help as AC 11 to 17 describe them, and Keys rows for `⌘I` and `Ctrl Space`. `tokens.css` has both tokens. `CLAUDE.md`'s Editing entry replaces "Completion is out, as no wireframe has it." with the decision in Files to touch. The kernel's file comment states the column rule and the annotation rule.

Acceptance scene

19. A scene on iris.nb.py runs cell 2, types `df.pe` on a new line of cell 3 and is offered exactly `petal_length` and `petal_width`. ⌘I with the caret in `groupby` shows help that starts with `DataFrame.groupby(self, by=None` and contains `Group DataFrame using a mapper or by a Series of columns.`

Checks

20. `tools/boxed.sh bun run shots` exits 0 and prints `82 shots, 0 problems`. `bun test`, `python -m unittest discover kernel` and `bun run typecheck` pass.

## Files to touch
`packages/protocol/src/client.ts`: the two ops and two broadcasts of AC 1, added to `ClientOp` and `ServerBroadcast`. Doc comments: each op runs no cell, only its sender gets the answer, and the answer is empty at once unless the kernel is idle. Bump `PROTOCOL_VERSION` to 5 and update the file comment's line 5.

`packages/server/src/session/ops.ts`: `complete` and `inspect` cases that check `Number.isInteger(reqId)`, `typeof code === "string"` and `Number.isInteger(cursor)`.

`packages/server/src/session/session.ts`:
- Replace `askedGlobals` and `globalsRequests` with one map from the kernel's `req_id` to the asking client and the empty answer to send it, plus one counter. `globals` uses it with `{ type: "globals", globals: [] }`.
- `applyOp`: `complete` and `inspect` cases. If `this.restarting` or `kernelState !== "idle"`, send the empty answer. Else record the request and send the kernel request.
- `check`: return null for both.
- `onKernelMessage`: `complete_reply` and `inspect_reply` take their entry from the map and send the sender its answer with the reply's fields, as `globals_reply` does.
- `kernelGone`: send every waiting entry its empty answer and clear the map.
- Extend the Globals paragraph of the file comment to the three asks.

`kernel/kernel.py`:
- `complete`: after a `.`, when `type(obj) is library_class("pandas", "DataFrame")`, add the column labels of AC 6 to `attr_names(obj)`.
- `describe`: the numpy dispatcher case of AC 9, before the fallback to `describe(type(obj))`.
- `signature`: on 3.14+ call `inspect.signature(func, follow_wrapped=False, annotation_format=annotationlib.Format.STRING)`. Catch `Exception`. Replace a string annotation with a stand-in whose repr is its text, as `HiddenDefault` stands in for a default. Drop other annotations that AC 7 doesn't keep, the return annotation included.
- File comment: completion adds an exact DataFrame's columns that are names, and help shows annotations only as AC 7 says.

`packages/web/src/assist.ts`, new. File comment: completion and help from the live kernel for a code cell's editor, and why completion opens only after a `.`. Named exports:
- `completionSource(store, send)`: the CodeMirror `CompletionSource` of AC 11 and 12. It returns null without asking unless `context.explicit` or the text before the caret matches `/\.\w*$/`. It sends the op and resolves with `{ from: start, to: end, options, validFor: /^\w*$/ }` from the answer in `store.completion` with its `reqId`, or null for no matches or an aborted query.
- `askHelp(store, send, code, cursor)`: sends the `inspect` op and resolves with the answer's text, or the AC 15 message for null.
- `showHelp(view, store, send)`: asks at the caret, then opens the help if the text and caret are unchanged.
- `assist(store, send)`: the `Extension` for code editors. It holds `autocompletion({ override: [completionSource(store, send)], icons: false })`, a state field for the open help shown through `showTooltip`, an Escape binding that closes an open help and otherwise passes, and the `aria-describedby` content attribute.
- One counter gives `reqId`s to both kinds of request.

`packages/web/src/editor.tsx`: code editors add `assist(store, send)` to their extensions. Mention it in the file comment.

`packages/web/src/store.ts`: `completion: Signal<CompleteBroadcast | null>` and `help: Signal<InspectBroadcast | null>`, each the latest answer of its kind, set in `applyBroadcast`.

`packages/web/src/commands.ts`: `Page` gains `help(cellId)`. `commands` adds `{ label: "Show help", keys: "⌘I", run: () => page.help(cell.id) }` for a code cell after `Compare output versions`.

`packages/web/src/status.tsx`: `page.help` finds the cell's `.cm-editor` with `EditorView.findFromDOM`, as `sourceOfCell` does, focuses its view and calls `showHelp`.

`packages/web/src/app.css`: styles for `.cell-code .cm-tooltip-autocomplete` and its chosen option, and for `.cell-code .help`, from tokens only. CodeMirror's base theme sets its own colors, so the selectors must win over it.

`packages/web/src/ui/tokens.css`: `--help-width: 640px` and `--help-height: 260px`.

`packages/web/package.json`: `"@codemirror/autocomplete": "^6.20.4"` under dependencies. Run `bun install` so `bun.lock` lists it for `@nb/web`.

`DESIGN.md`:
- Space and shape: "Help: at most 640px wide (`--help-width`) and 260px tall (`--help-height`), and scrolls past that."
- Cell anatomy: "Completion and help: popovers below the caret of a code cell, drawn as `Menu` is. The chosen completion has `--bg-accent`. Help shows the kernel's text as is: the signature, a blank line, then the docstring."
- Keys: `⌘I` with "Show help for the name at the caret in a code cell", and `Ctrl Space` with "Complete the name at the caret in a code cell. A `.` opens completion too".

`CLAUDE.md`, Editing entry. Replace "Completion is out, as no wireframe has it." with: "Completion and help come from the live kernel, as only it knows a frame's columns. Completion opens after a `.` or on Ctrl-Space, as Enter takes a match. Help is ⌘I, as Tab moves between cells. Both answer nothing while a cell runs, as the kernel reads requests only between runs."

Tests: `kernel/test_kernel.py`, `packages/protocol/test/messages.test.ts`, `packages/server/test/globals.test.ts`, `packages/server/test/registry.test.ts`, `packages/web/test/assist.test.ts` (new), `packages/web/test/store.test.ts`, `packages/web/test/commands.test.ts` and `packages/web/test/scenes.ts`, as below.

## Test plan
`packages/protocol/test/messages.test.ts`
- AC 1: `clientOps` gains `complete: [{ type: "complete", reqId: 1, code: "df.pe", cursor: 5 }]` and `inspect: [{ type: "inspect", reqId: 2, code: "df.groupby", cursor: 5 }]`. `broadcasts` gains `complete` with `{ reqId: 1, matches: ["petal_length", "petal_width"], start: 3, end: 5 }` and `{ reqId: 3, matches: [], start: 0, end: 0 }`, and `inspect` with `text: "f(x)\n\nDoc."` and `text: null`. The `Samples` type makes the typecheck fail without them. New test `the protocol version counts complete and inspect`: `PROTOCOL_VERSION` is 5.

`packages/server/test/registry.test.ts`
- AC 2: `a message that isn't an operation closes that connection and changes nothing` adds `{"type":"complete","reqId":1,"code":"x"}`, `{"type":"complete","reqId":"1","code":"x","cursor":1}`, `{"type":"complete","reqId":1.5,"code":"x","cursor":1}`, `{"type":"inspect","reqId":1,"code":1,"cursor":0}` and `{"type":"inspect","reqId":1,"code":"x","cursor":0.5}`.

`packages/server/test/globals.test.ts`. The header comment covers the three asks. `FakeKernel.asked` takes the request type it lists.
- AC 3: `complete and inspect ask the kernel, and only the client that asked gets the answer`. a sends `complete` with `reqId: 7, code: "df.pe", cursor: 5`. The kernel got one `complete` with a string `req_id`, that code and that cursor, and a got nothing yet. The kernel replies `matches: ["petal_length"], start: 3, end: 5`. a got exactly `[{ type: "complete", reqId: 7, matches: ["petal_length"], start: 3, end: 5 }]` and b got nothing. The same for `inspect` with `text: "f(x)"`.
- AC 3: `two clients that use the same reqId each get their own answer`. a and b both send `complete` with `reqId: 1`. The two kernel `req_id`s differ. Replies in reverse order reach the right client each.
- AC 3: `asking runs no cell`, extended: after a `complete` and an `inspect`, the kernel got only those two types and a got no `runStarted`.
- AC 4: `while the kernel can't answer, the answer is empty at once`. With a cell running, `complete` with `code: "abc", cursor: 9` gives a `{ type: "complete", reqId, matches: [], start: 3, end: 3 }` at once, and `inspect` gives `text: null`. The kernel got neither. The same after `kernel.exit()`.
- AC 5: `a request that the kernel can't answer any more, as it died or restarted, gets an empty answer`, extended to a `complete` and an `inspect` sent beside the `globals`. Each gets its empty answer once, and the late replies add nothing.

`kernel/test_kernel.py`, class `CompleteAndInspect`
- AC 6: `test_complete_offers_a_frames_columns`, skipped without pandas. It builds the frame of AC 6 and `class Sub(pd.DataFrame): pass` with `sub = Sub({'petal': [1]})`. `df.pe` gives `["petal_length", "petal_width"]`. `df.` includes `sepal` and `groupby` and none of `two words`, `class` and `3`. `sub.pe` gives `[]`.
- AC 7: `test_inspect_shows_string_annotations_as_written` asserts the first example of AC 7.
- AC 7: `test_inspect_runs_no_annotations_repr` defines `Loud` and `h` as in AC 7 and asserts the text for the running version. After shutdown, stdout is empty.
- AC 7: `test_inspect_never_runs_the_repr_of_a_default` passes unchanged, so `m: int` still shows as `int`.
- AC 8: `test_inspect_evaluates_no_lazy_annotation`, with `@unittest.skipUnless(sys.version_info >= (3, 14), "only Python 3.14+ evaluates annotations lazily")`. `f` and `g` give the texts of AC 8, and stdout is empty after shutdown.
- AC 9: `test_inspect_describes_a_numpy_function_by_what_it_wraps`, skipped without numpy. `np.sum` and `np.linspace` give texts that start as AC 9 says, and the second paragraph of `np.sum`'s text starts with `Sum of array elements over a given axis.`
- AC 10: `test_names_that_are_no_strings_are_left_out`, unchanged, still passes.

`packages/web/test/assist.test.ts`, new. Each test makes a store with `createStore()`, a `send` that records ops, and a `CompletionContext` over an `EditorState`.
- AC 11: `completion asks only after a dot, or when asked`. Doc `x = valu` at its end, not explicit: the source returns null and sends nothing. The same doc explicit sends `{ type: "complete", reqId, code: "x = valu", cursor: 8 }`. Doc `df.pe` not explicit sends `code: "df.pe", cursor: 5`. Doc `x = df.` sends `cursor: 7`.
- AC 11: `offsets are UTF-16 units`. Doc `"😀"; df.pe` at its end sends `cursor: 11`. The answer `start: 9, end: 11` gives `from: 9, to: 11`.
- AC 12: `the answer to its own request becomes the options`. After a request for `df.pe`, an applied `complete` with another `reqId` leaves the promise pending. The one with its `reqId`, `matches: ["petal_length", "petal_width"], start: 3, end: 5`, resolves it to `from: 3`, `to: 5` and options labelled `petal_length` then `petal_width`. `validFor` accepts `pet` and rejects `pe.`.
- AC 12: `no matches show no list`. The answer `matches: []` resolves to null.
- AC 15: `help asks at the caret and gives the kernel's text`. `askHelp(store, send, "df.groupby", 5)` sends `{ type: "inspect", reqId, code: "df.groupby", cursor: 5 }`, and the answer `text: "f(x)\n\nDoc."` resolves it to that text. An answer with `text: null` resolves a second request to the AC 15 message. Its `reqId` differs from the first.

`packages/web/test/store.test.ts`
- AC 12 and 15: `complete and inspect answers are kept for the editor that asked`. Applying a `complete` sets `store.completion` to that message and leaves the cells, runs and `rejected` as they were. Applying an `inspect` sets `store.help`. Add both types to the test's list of broadcasts if it keys one per type.

`packages/web/test/commands.test.ts`. The `Page` stub gains `help`, which records the ids it gets.
- AC 14: `a cell in the middle gets every cell command, in order`. For c3, `Show help ⌘I` comes after `Move cell down ⌘⇧↓`. With `pin` and `compare`, it comes after `Compare output versions ⌘⇧H`.
- AC 14: `a markdown cell gets the commands that fit it` and `without a cell, only the commands that need none`: neither lists `Show help`.
- AC 14: `each command sends its op`. `Show help` for c3 sends nothing and calls `help("c3")`.
- AC 14 and 18: `every key the minibuffer shows is in DESIGN.md` now reads `⌘I` from the commands for c3, so it fails until the Keys section lists it.
- AC 14: `keys read as the minibuffer shows them` adds Meta+`i` on mac reads `⌘I`, and Ctrl+`i` elsewhere reads `⌘I`.

`packages/web/test/scenes.ts`. New scene `kernel-completion`, in both themes, after `code-editing` in `SCENES`. Function `completeFromKernel`:
1. AC 19: add `KEEP_SOCKET`, reopen iris.nb.py and evaluate `KEEP_SENT`. `sendOps` a `run` of c2. Wait until the mode line shows `● 1 fresh` and `idle`.
2. AC 11: click cell c3's line past its end, press Enter and type `df.pe`.
3. AC 11, 12 and 19: within 2 s, `.cell-code .cm-tooltip-autocomplete [role=option]` texts are exactly `petal_length` and `petal_width`. At least one `complete` op is in `window.sent`. Each has a number `reqId`, a `code` that is `df.groupby("species").mean()\ndf.` followed by `""`, `p` or `pe`, and a `cursor` equal to its code's length. That shows that `df` before the dot asked nothing.
4. AC 13: `expectStyle` on `.cell-code .cm-tooltip-autocomplete`: `background-color: var(--bg)`, `border: 1px solid var(--border)`, `border-radius: var(--radius-float)`, `box-shadow: var(--shadow-float)`. On its chosen option: `background-color: var(--bg-accent)`, `color: var(--fg)`, `font-family: var(--font-code)`, `font-size: var(--size-code)`. No `.cm-completionIcon` is in the list.
5. AC 12: press Enter. The list is gone and cell c3's lines are `df.groupby("species").mean()` and `df.petal_length`.
6. AC 14, 15 and 19: press ArrowUp, Home and ArrowRight five times, then ⌘I with `pressChord(view, "i")`. `window.sent` ends with `{ type: "inspect", reqId, code: 'df.groupby("species").mean()\ndf.petal_length', cursor: 5 }`. Within 2 s, `.cell-code .help` text starts with `DataFrame.groupby(self, by=None` and contains `Group DataFrame using a mapper or by a Series of columns.`
7. AC 16: the help's `role` is `tooltip`, and cell c3's `.cm-content` has `aria-describedby` equal to the help's `id`. Click inside the help: it stays.
8. AC 17: `expectStyle` on `.cell-code .help`: the four popover properties of step 4, `color: var(--fg)`, `font-family: var(--font-code)`, `font-size: var(--size-code)`, `white-space: pre-wrap`, `max-width: var(--help-width)`, `max-height: var(--help-height)`, `overflow-y: auto`. Its `scrollHeight` exceeds its `clientHeight`, as pandas' docstring is long.
9. AC 16: press Escape. `.help` is gone and cell c3's `.cm-content` has focus. Press ⌘I: help shows again. Press ArrowRight: it is gone. Press ⌘I, then Tab: it is gone and focus is in cell c4.
10. AC 15: put the caret back in cell c3, press End to go after `()` on line 1, and press ⌘I. `.help` reads exactly the AC 15 message.
11. AC 14 and 15: press Escape, Home and ArrowRight five times, then ⌘K. The options include `Show help`, with `⌘I` as its last span. Type `help` and press Enter. `.help` again starts with `DataFrame.groupby(self, by=None`. The shot is taken with it open.

Changed scenes:
- `minibuffer`, AC 14: for cell 2 the labels gain `Show help` after `Compare output versions`, and the last spans gain `⌘I` after `⌘⇧H`.
- `column-commands`, AC 14: the labels at line 1745 gain `Show help` after `Compare output versions`.
- Any other scene whose list of a code cell's commands changes takes `Show help` in the same place.

AC 18: `CLAUDE.md`'s Editing entry and the kernel's file comment are checked by reading the diff. The tokens are checked by step 8, as an undefined token fails `expectStyle`.

AC 20: run `tools/boxed.sh bun run shots` and see `82 shots, 0 problems`. Open both `kernel-completion-*.png`: cell c3 shows `df.petal_length` and the help under its first line, in both themes. Also run `bun test`, `python -m unittest discover kernel` and `bun run typecheck`.

## Out of scope
Narrower readings:
- Completion opens by itself only after a `.`, not on every name typed. Enter takes a match, so a list on every name would take Enter at the ends of lines. Other names complete on Ctrl-Space. macOS may keep Ctrl-Space for switching input sources, and then only a `.` opens the list there.
- Completion has no minibuffer entry and no ⌘ key. It is part of typing, as undo is, and the minibuffer takes focus away from the caret.
- Columns come only from an exact DataFrame and only as attributes. No `df["pe` completion, no Series index labels, no dict keys.
- Completion and help answer empty while a cell runs. They don't wait as `globals` does, because a list that opened when a long run ended would be stale.
- The ops carry the editor's text, not a cell id, because the server's copy can lag behind the editor's.
- Help keeps `self` for a method looked up on an instance, as `C.grow(self, by=...)` does now.
- Below 3.14, help leaves out annotations such as `list[int]` and `int | None` unless the module has `from __future__ import annotations`. Showing them safely needs a walk of their arguments.
- Help for a column, as `df.petal_length`, gives the no-help message.

Left alone:
- A CLI command for completion or help. Rule 10 holds: `nb vars --json` lists a frame's columns, and `help(name)` in a cell prints the docstring.
- Help on hover, signature hints while typing inside a call, Tab to complete as in Jupyter, and scrolling a long help with keys. The mouse wheel scrolls it, and `help(name)` in a scratch entry prints all of it.
- Other ways `inspect.signature` can reach user code, such as a function whose `__signature__` attribute is a callable. No note asks for them.
- Completion and help don't count as activity for `idle-timeout-minutes`.
- Each `complete` op clears `store.rejected`, as every op does. An edit is sent with the same key, so the notice already goes.
- Checking ⌘I in Firefox and Safari. Firefox uses it for Page Info and Safari for Email This Page. Only Chrome runs the scenes, and `browser-shortcuts` covers the three browsers.
- Screen reader announcements beyond `aria-describedby`. That belongs to `keyboard-a11y`.
- The kernel protocol in `packages/protocol/src/kernel.ts`, which already has both requests and replies.
- The note at kernel.py:690,697 needs no change. `complete` already drops names that aren't strings, and `test_names_that_are_no_strings_are_left_out` covers it.
- Notes tagged with other slugs, `BACKLOG.md` and `IDEAS.md`.

## Dependencies
`@codemirror/autocomplete` becomes a direct dependency of `packages/web` for the completion list and its keys. It is already installed, at 6.20.4 in `bun.lock`, as a dependency of `@codemirror/lang-python`, so no new package is downloaded. CLAUDE.md's `@codemirror/*` row already covers it. Writing our own list, filtering and ARIA would be clearly worse.
