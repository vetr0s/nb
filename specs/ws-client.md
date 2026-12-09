# WS client

## Goal
The web app connects to the nb server and keeps the notebook's state in Preact signals. The views that come next, starting with the document column and the mode line, render from these signals. The page opens `/ws` with the `project` and `path` from its own URL and applies every broadcast to a store. When the notebook can't be opened or the connection drops, the page says so. In dev, `bun run dev` prints a link that carries the token. Vite proxies that page load, `/ws` and `/api/` to the server, so the page gets its cookie and talks to the server from one origin (#110). `bun run shots` starts a real server on a copy of `examples/iris`, so scenes show a connected page. Two Inbox gaps close in the same change. The client ignores run messages it can't place, and drops output when a snapshot turns its cell into markdown. An edit made against text the file has since replaced is no longer silently lost. Snapshots gain a `version`, edits echo it, and the server puts a late edit in a new cell below with a `conflict`, as a merge does.

## Acceptance criteria

Store: `packages/web/src/store.ts`. `createStore()` returns the signals `path`, `cells`, `runs`, `vars`, `freshness`, `kernel`, `conflicts`, `saveError`, `installs`, `rejected` and `closed`, plus a plain `version` number. `applyBroadcast(store, message)` applies one broadcast. Values keep the broadcast objects as received.

1. `snapshot` `{ path: "demo.nb.py", version: 2, cells: [c1 code, c2 md] }` on a new store sets `path` to `"demo.nb.py"`, `cells` to those two cells in order, and `version` to 2.
2. `cellEdited` `{ cellId: "c1", source: "x = 2\n" }` replaces c1's source. Other cells stay as they were.
3. `cellInserted` with `after: "c1"` puts the cell right after c1. With `after: null` the cell goes first.
4. `cellMoved` with `after: null` moves the cell first. With `after: "c1"` it moves right after c1.
5. `cellDeleted` removes the cell and its entries in `runs`, `vars`, `freshness` and `conflicts`.
6. `runStarted` for code cell c1 with seq 7 sets `runs` for c1 to `{ seq: 7, outputs: [] }`. It replaces any earlier run of c1.
7. `output` for c1 with seq 7 appends its `output` to that run, in arrival order.
8. `runFinished` for c1 with seq 7 sets that run's `finished` to the broadcast. `status`, `reads` and `unrecorded` are kept.
9. `vars` for c1, which has a run, sets `vars` for c1 to the list.
10. `freshness` sets each listed `stale` or `order` cell and removes each listed `fresh` cell. Unlisted cells keep their state.
11. `kernel` sets `kernel` to the broadcast, `message` included. `idle` and `busy` keep `vars`. `starting`, `stopped` and `dead` empty it.
12. `conflict` sets `conflicts` for the cell to the message.
13. `save` sets `saveError` to `error`. `error: null` clears it.
14. `install` sets `installs` for the package to the latest broadcast for that package.
15. `openFailed` sets `closed` to its message.
16. `rejected` sets `rejected` to the broadcast.
17. `runStarted`, `output`, `vars` and `runFinished` for a cell that is markdown or unknown in the store change nothing.
18. `output` and `runFinished` whose `seq` is not that of the cell's run in the store change nothing. `vars` for a code cell with no run in the store change nothing.
19. A snapshot that turns code cell c1, which has a run and vars, into markdown drops c1's run and vars. A snapshot without c1 drops its run, vars, freshness and conflict.

Connection: `packages/web/src/connection.ts`. `connect(store, page: URL)` opens the socket and returns it.

20. For the page `http://127.0.0.1:<port>/?project=/p&path=a.nb.py&headless=1&x=1`, the socket opens `ws://127.0.0.1:<port>/ws?project=%2Fp&path=a.nb.py`. Only `project` and `path` are passed on.
21. Each message the server sends is parsed and applied to the store, in order.
22. A socket that closes before any `snapshot` or `openFailed` sets `closed` to "Could not connect to the nb server. Start it if it isn't running, then open the link it prints, which carries the token this page needs."
23. A socket that closes after a `snapshot` sets `closed` to "Lost the connection to the nb server. Reload the page to reconnect. If the server restarted, open the new link it prints."
24. After `openFailed`, the close that follows leaves `closed` at the `openFailed` message.

Page: `packages/web/src/main.tsx`, `packages/web/src/app.tsx`.

25. On load the page calls `connect(store, new URL(location.href))`. `.document` has `aria-busy="true"` until the first `snapshot` or `closed` message, and `aria-busy="false"` after.
26. When `closed` is set, `.document` shows it as a `<p role="alert">` in `--err`, in both themes.

Dev token: Inbox note on `main.ts:9`, #110.

27. The server of `bun run dev` prints `Open http://127.0.0.1:5173/?token=<token>&project=<absolute path of examples/iris>&path=iris.nb.py`. The project value is URL-encoded and the token is the one in `server.json`.
28. Vite proxies to `http://127.0.0.1:$NB_PORT`, 7878 unless set. It proxies any page load whose query has `token`, `/ws` with WebSocket upgrades, and `/api/`. A page load of `/?token=<right token>&project=%2Fp` through Vite answers 303 to `/?project=%2Fp` with the `nb_token` cookie.
29. Through Vite, `/ws` and `/api/` keep the page's `Origin`. With the cookie, a WebSocket whose Origin is Vite's own reaches the session. One with another Origin is refused: it never opens and receives no message. `GET /api/health` with the cookie answers 200.

Shots.

30. `bun run shots` copies `examples/iris` into a temp folder, without `.venv` and `.nb`. The copy gets a `.venv/bin/python` that runs `$NB_TEST_PYTHON`, else `python3`. The script starts an nb server on a free port that allows the Vite origin, and opens every scene at `?token=<token>&project=<copy>&path=iris.nb.py`. At the end it stops both servers, closes the sessions and deletes the copy.

Protocol and server: Inbox note on `session.ts:379`.

31. `SnapshotBroadcast.version` counts the snapshots sent for outside changes to the file. A session's first join snapshot has `version: 0`. Each `reload` snapshot adds 1. A client that joins after one reload gets `version: 1`.
32. `EditOp.version` is required. It is the `version` of the last snapshot the client applied. An edit without a numeric `version` closes the connection with code 1008.
33. An edit whose `version` is at least that of the last snapshot in which the file changed the cell's source applies as before: `cellEdited`, and the last edit between clients wins. An outside change to the cell's marker alone does not count as a change.
34. An edit whose `version` is older than that leaves the cell with the file's text. A new cell of the same kind, holding the edit's source and no marker attributes, goes right below it. Every client gets `cellInserted` with `after` set to the edited cell, then `conflict` for the new cell with the merge's message, "The cell above changed in the file before an edit made here was saved. This cell holds the edit. Keep one and delete the other." The saved file holds both cells. Nothing runs.
35. A second edit of the same cell against the same older version goes to that new cell as `cellEdited`. No second copy appears.
36. An edit against an older version whose source equals the cell's current source is a plain edit. It makes no new cell and no conflict.

## Files to touch
`packages/protocol/src/client.ts`: add `version: number` to `SnapshotBroadcast` and `EditOp`, with doc comments that state AC 31 to 34.

`packages/protocol/test/messages.test.ts`: the snapshot and edit samples, and the edit inside the `rejected` sample, gain `version`.

`packages/server/src/session/ops.ts`: `edit` also requires `typeof version === "number"`.

`packages/server/src/session/session.ts`: a `version` counter that `reload` increments before its snapshot. Both snapshot sends carry it. On `DocCell`, a `fileVersion` set by `reload` when the file changed the cell's source, and the copy made for late edits against it, by id. In `applyOp` `edit`, route a late edit to that copy, or make the copy as `reload` does. Share the copy message between the two as one const. Add a sentence on late edits to the Saving part of the file comment.

`packages/server/test/save.test.ts`: the `edit` helper takes a version. New tests below.

`packages/server/test/session.test.ts`, `packages/server/test/follow.test.ts`, `packages/server/test/replay.test.ts`, `packages/server/test/registry.test.ts`: edits gain `version: 0`. The snapshot compared with `toEqual` in session.test.ts gains `version: 0`. The bad-message list in registry.test.ts gains an edit without a version.

`packages/cli/test/run.test.ts`: the fake server's snapshot gains `version: 0`.

`packages/server/src/serve.ts`: `serve` returns the `ServerInfo` it wrote.

`packages/server/src/main.ts`: print the link of AC 27.

`packages/server/package.json`: export `./server` for `src/server.ts` and `./registry` for `src/session/registry.ts`, for shots and the proxy test.

`packages/cli/test/server.test.ts`: test of AC 27.

`packages/web/package.json`: dependencies `@preact/signals` and `@nb/protocol` as `workspace:*`. devDependency `@nb/server` as `workspace:*`.

`bun.lock`: as `bun install` writes it.

`packages/web/vite.config.ts`: export `nbProxy(port)` with the three proxy entries of AC 28. Set neither `changeOrigin` nor `rewriteWsOrigin`, so the server sees the page's Origin. The default config uses `nbProxy(process.env.NB_PORT ?? 7878)`.

`packages/web/src/store.ts`: new. `createStore`, `applyBroadcast`, the `Run` type. The switch on `message.type` ends in `satisfies never`. A snapshot's signal updates go in one `batch`.

`packages/web/src/connection.ts`: new. `connect`.

`packages/web/src/main.tsx`: create the store, connect, render `<App store={store} />`.

`packages/web/src/app.tsx`: `aria-busy` on `.document` and the alert of AC 26.

`packages/web/src/app.css`: the alert's color, `var(--err)`.

`packages/web/test/store.test.ts`, `packages/web/test/connection.test.ts`, `packages/web/test/proxy.test.ts`: new.

`packages/web/test/shots.ts`: AC 30. Probe a free port for Vite first, as `unusedPort` in cli/test/server.test.ts does. Then start the nb server with that origin allowed, then Vite on that port with `strictPort` and `server.proxy: nbProxy(<nb port>)` inline. Update the file comment.

`packages/web/test/scenes.ts`: the scenes listed in the test plan.

`README.md`: under Commands, say that `bun run dev` prints the link to open.

`CLAUDE.md`: in the decisions log, add one line under Security for the dev proxy and the printed link, and one line under Saving for the edit `version` and late-edit copies. Update the Screenshots command line: it runs a real server on a copy of examples/iris and needs `python3`.

## Test plan
AC 1 to 16: `packages/web/test/store.test.ts`. Use one case per broadcast type, in a record keyed by `ServerBroadcast["type"]`, so a new broadcast without a case fails the typecheck. Each case builds a store, applies the broadcasts it needs, and asserts the signal values named in its AC.
- `snapshot sets the path, the cells and the version` (1)
- `cellEdited replaces one cell's source` (2)
- `cellInserted puts the cell after its anchor, or first for null` (3)
- `cellMoved moves the cell after its anchor, or first for null` (4)
- `cellDeleted removes the cell with its run, vars, freshness and conflict` (5)
- `runStarted starts an empty run that replaces the cell's last one` (6)
- `output appends to the run with its seq` (7)
- `runFinished ends the run with its seq and keeps unrecorded` (8)
- `vars sets a cell's variables` (9)
- `freshness sets the listed cells and fresh removes one` (10)
- `kernel keeps its message, and drops all vars unless idle or busy`: one assertion per state (11)
- `conflict sets the cell's message` (12)
- `save sets and clears the error` (13)
- `install keeps the latest broadcast per package` (14)
- `openFailed sets the closed message` (15)
- `rejected keeps the latest rejection` (16)

AC 17: store.test.ts, `run messages for a markdown or unknown cell change nothing`. Apply all four run messages for md cell c2 and for c9, and assert `runs` and `vars` stay empty.

AC 18: store.test.ts, `output and runFinished for a seq the client never saw start change nothing, nor vars for a cell with no run`. Start seq 7 on c1, apply output and runFinished with seq 6, and assert the run is unchanged. Apply vars for c3, which has no run, and assert none are set.

AC 19: store.test.ts, `a snapshot drops the run and vars of a cell it turns into markdown, and everything of a cell it removes`.

AC 20 to 24: `packages/web/test/connection.test.ts`, against a `Bun.serve` WebSocket server on port 0.
- `opens /ws with only the page's project and path`: the server records the upgrade's URL (20)
- `applies each message in order`: the server sends a snapshot and a kernel message, and the store holds both (21)
- `a socket refused before any snapshot says to start the server and open its link`: the server answers 401 instead of upgrading (22)
- `a socket closed after a snapshot says the connection was lost` (23)
- `openFailed's message stays after the server closes the socket` (24)

AC 25 and 26: `packages/web/test/scenes.ts`.
- `shell`: after load, wait until `.document` has `aria-busy="false"`, then throw if `.document [role=alert]` exists. A missing attribute fails the wait. (25)
- `fonts`: the same wait first, then the specimen as now. (25)
- New `open-failed`: navigate to the same page with `path=missing.nb.py`, wait for `.document [role=alert]`, and throw unless its text contains "could not be read" and its computed color equals `--err`. Shot in both themes. (26)

AC 27: `packages/cli/test/server.test.ts`, `the dev server prints a link to the web app with its token and the iris example`. Run `packages/server/src/main.ts` on `unusedPort()`, wait until `findServer` reports it running, send SIGTERM, and assert stdout contains the exact link built from the recorded token and the absolute `examples/iris`.

AC 28 and 29: `packages/web/test/proxy.test.ts`. Start `createServer` on port 0 with a probed Vite origin allowed, then Vite from `packages/web` on that port with `server.proxy: nbProxy(<nb port>)`.
- `through Vite, a token page load sets the cookie and drops the token from the URL`: `fetch` with `redirect: "manual"` gets 303, `location` `/?project=%2Fp`, and a `set-cookie` with `nb_token` (28)
- `through Vite, /ws and /api keep the page's Origin`: with the cookie, a WebSocket with Vite's Origin to `/ws?project=/nonexistent&path=a.nb.py` receives `openFailed`, which proves it passed auth and the Origin check. One with Origin `http://127.0.0.1:1` closes without opening and receives no message. `GET /api/health` answers 200. (29)

AC 30: `bun run shots` exits 0. The `shell` scene passes only if the page reached the real server through the proxy and got a snapshot.

AC 31: `packages/server/test/save.test.ts`, in a new describe `an edit made before its client saw an outside edit`, test `snapshots count outside edits, and a late joiner gets the current version`. A join gives 0. After `reload` the broadcast snapshot has 1, and a new client's join snapshot has 1.

AC 32: `packages/server/test/registry.test.ts`, `a message that isn't an operation closes that connection and changes nothing`, with `'{"type":"edit","cellId":"c1","source":""}'` added to `bad`.

AC 33: save.test.ts, `an edit against the current version, or after a marker-only outside change, is a plain edit`. Reload with a changed source, then edit with version 1, and assert `cellEdited` and no conflict. On a fresh session, reload with only `hide` added to c1's marker, then edit c1 with version 0, and assert `cellEdited` and no conflict. The existing session.test.ts `an edit from one client is broadcast to both, and the last edit wins` still passes with `version: 0`.

AC 34: save.test.ts, `an edit against an older version of the cell goes into a new cell below, with a conflict`. Use `setupFile`, `reload` the file with c2 changed, then edit c2 with version 0. Assert `cellIds()` puts the new id right after c2, c2 has the file's source, the client got `cellInserted` with `after: "c2"` then `conflict` for the new id with "delete the other", the file holds both cells, and `ran` is empty.

AC 35: save.test.ts, `a second edit against the same older version goes into the same new cell`. Two version-0 edits of c2 after the reload give exactly one new cell, which holds the second edit's source, and one `conflict`.

AC 36: save.test.ts, `an edit against an older version with the file's text is a plain edit`. Assert no `cellInserted` and no `conflict`.

## Out of scope
- Rendering cells, outputs, chips, vars hints and the mode line segments. These belong to `document-column`, `mode-line` and `ui-primitives`.
- Showing `rejected`, `save`, `conflict` and `install` messages. The store holds them for the echo area that `ui-primitives` adds.
- Sending ops from the page. `connect` returns the socket. `document-column` builds edits with `store.version`.
- Reconnecting on its own after a lost connection. The page says to reload.
- Late-op detection for `insert`, `move`, `delete` and `run`. An edit of a cell the file removed is still `rejected`, as before. This spec reads the Inbox note as covering `edit` only.
- Clearing a conflict message other than when its cell goes.
- Storing `runStarted.yours`. `long-run-notice` needs it.
- Serving the built web app from the nb server, and the link `nb` opens. Both belong to `nb-open`. `nb server start` prints no web link.
- The `.shell` height bug from the `document-column` Inbox note.
- The dev link names `examples/iris`. This spec reads "print a `?token=` URL" as one fixed link, not a project picker.
- Ticking BACKLOG.md and removing the handled Inbox notes. The loop does that.

## Dependencies
`@preact/signals` in `packages/web`, for the store's signals. The backlog item and `docs/brief.md` name it, and CLAUDE.md's dependency table already lists it, so the table needs no new row. Pick a release whose peer range accepts `preact` 11.3. If none does, stop and report. Do not substitute another package. The `@nb/protocol` and `@nb/server` workspace links are not new packages.
