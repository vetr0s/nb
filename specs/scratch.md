# Scratch

## Goal
Code that someone runs from a terminal shows up in the notebook without becoming part of it. The server can run code that is in no cell. It keeps that code as a scratch entry, and the page lists the entries in a collapsed Scratch section after the last cell. One key turns an entry into a real cell at the end of the notebook, which is saved to the file. `nb attach` is the next backlog item, and it sends its code with the operation added here.

BACKLOG.md's Inbox has no note tagged `[scratch]`.

## Acceptance criteria

Server and protocol

1. The operation `{ type: "scratch", source }` runs `source` in the notebook's live kernel, after the runs already queued, with the cells' variables. The messages about its run have the entry's id as their `cellId`. It adds no cell, changes no cell's freshness and leaves the file as it is.
2. Each `scratch` operation adds an entry. Every client then gets `{ type: "scratch", entries }`, which holds all entries, oldest first. An entry is `{ id, source, at }`, with `at` in unix milliseconds. A client that joins later gets the same message just before `joined`, and none if there are no entries.
3. A kernel restart and an outside edit of the file keep the entries.
4. While the kernel is `dead`, a `scratch` operation is rejected with the message that `run` gets, and adds no entry.
5. The operation `{ type: "promote", entryId }` makes the entry's source a new code cell at the end of the notebook, also in a notebook without cells. Every client gets `cellInserted`, then `scratch` without the entry. The cell is saved to the file. Promoting runs nothing.
6. To promote an entry that is gone is rejected, to the sender only, and changes nothing.
7. A `scratch` without a string `source`, or a `promote` without a string `entryId`, closes the connection as other malformed operations do.

Page

8. With no entries, the page has no Scratch section. With some, the section comes 28px below the last cell, under a 1px dashed `--border` line. It is collapsed, and its one line reads `Scratch · 2 from nb attach`, with the number of entries.
9. Enter on that line, or a click, opens the section. It shows one row per entry, oldest first: the local time as `14:32`, the code with its line breaks, and a quiet button `promote ↑`. Time and code are in `--font-code` at `--size-code`. The time is in `--fg-dim`.
10. Tab reaches each `promote ↑`, and Enter on it promotes that entry. The new cell appears above the section and has focus. With entries left, the section stays open and its number drops. With none left, it is gone.
11. In a 420px wide window, an entry with a 200-letter word makes nothing scroll sideways, and `promote ↑` stays on one line.

## Files to touch
`packages/protocol/src/client.ts`:
- Add `ScratchEntry`, `ScratchOp`, `PromoteOp` and `ScratchBroadcast`, and add the last three to their unions.
- The comment on `ScratchOp` says that a run dropped from the queue is reported as a `rejected` `run` of the entry's id, as for a cell.
- Add `scratch` to the order in the comment on `SnapshotBroadcast`, after `install`.
- `PROTOCOL_VERSION` stays 2. A server that lacks an operation closes the connection, so no client waits on it.

`packages/protocol/src/index.ts`: export the new types, as it lists each by name.

`packages/server/src/session/ops.ts`: cases for both operations (AC 7).

`packages/server/src/session/session.ts`:
- A private list of entries. `join` sends it before `joined` if it isn't empty.
- `applyOp`, `scratch`: add an entry with an id from `newId()`, broadcast the list, then queue a run with that id as its `cellId` and `pump()`. The hash is the `cellHash` of a code cell with that source and no attributes, so `output-history` can later find the run. The queue, recording and interrupts need no change, and a replay already skips ids that aren't cells.
- `applyOp`, `promote`: append `newCell("code", source)`, broadcast `cellInserted` after the cell that was last, or after `null`. Then drop the entry and broadcast the list. The order matters to the page (AC 10).
- `check`: `scratch` shares the dead-kernel test of `run`. An unknown `entryId` gets `This scratch entry is gone. It was probably promoted in another window. Look for it among the cells.`
- A short Scratch paragraph in the file comment.

`packages/web/src/store.ts`: a signal `scratch`, set by the `scratch` broadcast. A `snapshot` leaves it alone.

`packages/web/src/scratch.tsx`: new. `Scratch({ entries, send })` is a native `<details class="scratch">` with a `<summary>`. It is collapsed by default, works by keyboard, and needs no state. Each row is a component of its own:
- `<time>`, `<code>` and `Button variant="quiet"`. The time comes from `toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })`.
- When a row that holds focus goes away, focus goes to the last `.cell`. Do it in the cleanup of a `useLayoutEffect`, which Preact runs before it removes the row. By then `cellInserted` has rendered the new cell. `useFocus` doesn't fit, as it gives focus back to an earlier element.

`packages/web/src/app.tsx`: a prop `send: (op: ClientOp) => void`. Render `Scratch` after the cells if there are entries.

`packages/web/src/main.tsx`: keep the socket that `connect` returns, and pass a `send` that writes an op to it as JSON.

`packages/web/src/app.css`: the section's styles. Use `--space-28` above the line, `--space-12` below it and `--space-8` between rows. The wireframe's 13px and 12.5px become `--size-code`, as DESIGN.md has neither. The summary has weight 500, and its count has weight 400 in `--fg-dim`. The focused summary has the 1.5px `--accent` outline. In a row, aligned by baseline, `<code>` takes the free space with `flex: 1`, `min-width: 0` and `white-space: pre-wrap`.

`CLAUDE.md`, decisions log: one `**Scratch**` entry dated 2026-12-11, two lines at most. Entries live in the session's memory, as the variables they made do. A promoted cell hasn't run, as nothing but changed cells runs by itself. The file is over its limit already, so shorten another entry by as much.

Tests: `packages/protocol/test/messages.test.ts`, `packages/server/test/session.test.ts`, `packages/server/test/save.test.ts`, `packages/server/test/registry.test.ts`, `packages/web/test/store.test.ts` and `packages/web/test/scenes.ts`.

## Test plan
Write these before the code.

`packages/protocol/test/messages.test.ts`
- AC 1, 2, 5: a sample of each new message. The typecheck fails without them.

`packages/server/test/session.test.ts`, with its real kernel and two clients
- AC 1, 2: `scratch code runs with the cells' variables, and is no cell`. Run c1 (`x = 1`), then clear both clients. Client `a` sends `scratch` with `x + 1\n`. Both get the entries, with one entry of id `c4`, before its `runStarted`, which is `yours` for `a` only. Both get a `result` of `2` and a `runFinished` with status `ok` for `c4`. Neither gets a `freshness` message. `cellIds()` and `text()` are unchanged.
- AC 2, 3: `a client that joins late gets the scratch entries, also after a restart and an outside edit`. A client that joins before any entry gets no `scratch`. Send two, `reload` another text, and restart. The next client to join gets both entries in order as its last message but `joined`, and no run message with their ids.
- AC 4: `a dead kernel refuses scratch code`. After the `os._exit(3)` cell, `a` gets only a `rejected` with the message that a `run` gets there. A late client gets no `scratch`.

`packages/server/test/save.test.ts`, with its fake kernel and a real file
- AC 5, 6: `a promoted entry becomes the last cell, for every client and in the file`. Send entries c4 (`d = 4\n`) and c5 (`e = 5\n`), and clear two joined clients. Promote c4. Both get exactly `cellInserted` after `c3` with the source `d = 4\n`, then `scratch` with only c5. The file becomes `NOTEBOOK` plus `\n# %%\nd = 4\n`. The code sent to the kernel is still only `d = 4\n`. Promote c4 again: the sender gets `rejected`, the other client nothing, and the file stays.
- AC 5: `an entry can be promoted into an empty notebook`. From the text `""`, the `cellInserted` is after `null`.

`packages/server/test/registry.test.ts`
- AC 7: `a message that isn't an operation closes that connection and changes nothing` gains `{"type":"scratch"}`, `{"type":"scratch","source":1}` and `{"type":"promote"}`.

`packages/web/test/store.test.ts`
- AC 2, 3: the case `scratch`, `scratch sets the entries, and a snapshot keeps them`. A second broadcast replaces the first.

`packages/web/test/scenes.ts`, new scene `scratch` (AC 8 to 11), after `unrecorded`. It opens `scratch.nb.py`, one code cell `x = 1`, with `openNotebook`, and adds entries with `sendOps`.
1. AC 8: there is no `.scratch`.
2. AC 8: send one entry, a string of 200 letters. `.scratch > summary` reads `Scratch · 1 from nb attach`, and `.scratch` isn't open. `expectStyle` on `.scratch` gives `border-top: 1px dashed var(--border)`. Its top is 28px below the cell's bottom, within 0.5px.
3. AC 9: click the cell, then press Tab and Enter. `.scratch[open]` is there.
4. AC 11: `resize` to 420. `.document` has no sideways scroll, and the button is one line high. Back to 1280.
5. AC 10: press Tab and Enter. The cells read `x = 1` and the long string. `.cell-code:focus` is the second one. There is no `.scratch`.
6. AC 8, 9: send three entries: `df.head()`, a two-line function, and `x + 1`. The summary reads `Scratch · 3 from nb attach`, and the section is collapsed again. Click it. The three `<code>` texts are in order, and each `<time>` matches `^([01]\d|2[0-3]):[0-5]\d$`. `expectStyle` covers the font, size and color of time and code in AC 9.
7. AC 10: click the first `promote ↑`. The third cell reads `df.head()` and has focus. The summary reads `Scratch · 2 from nb attach`, and `.scratch` is still open.
8. AC 1: the mode line reads `nb`, `iris/scratch.nb.py`, `uv · py3.12`, `idle` and the theme. It has no freshness, as no cell has run. Leave this for the shot.

Run: `tools/boxed.sh bun run shots` exits 0 and prints `18 shots, 0 problems`. Compare `scratch-*.png` with the Scratch section of v2Notebook. `bun run typecheck` and `bun test` pass.

## Out of scope
Narrower readings:
- "Code from `nb attach`" is the operation that it will send. The command, its output in the terminal and the mode line's `terms` segment belong to `nb-attach`. The section always says `from nb attach`, as nothing else adds entries.
- "One key" is Enter on an entry's `promote ↑`. A global shortcut waits for `minibuffer`, which lists every action.
- A promoted cell goes to the end of the notebook, not to the focused cell, and shows no output until it is run.
- Entries are kept in memory. They are gone once the server stops.

Also left alone:
- The output of scratch code in the page. The wireframe shows none.
- Dates on entries, deleting one, editing one, and a limit on how many are kept.
- An entry with a line that reads as a cell marker. Promoting it makes the save fail with a message, as for any edit with such a line.
- Showing `rejected` in the page. The `[code-editing]` note has it.
- The Scratch section in `nb export`. Entries aren't part of the notebook.
- `BACKLOG.md` and `IDEAS.md`. The loop keeps them.

## Dependencies
None.
