# Show outputs after a server restart

## Goal

A notebook opened in a new server shows no outputs today. SQLite still holds every run, but `Session.runOf` starts
empty, so a reload after `nb server stop`, a crash or a reboot looks like a notebook that never ran. After this change, a
new session fills `runOf` from SQLite. Each code cell shows the latest run of its current hash, as the run before the
restart left it. The new kernel never held that state, so each restored output is marked `◆ order`, as after a kernel
restart or crash. A client joining that session gets the restored runs through the existing replay. The web app, `nb attach`
and every other client need no change.

## Acceptance criteria

1. A notebook `# %%\nx = 1\n\n# %%\nprint(x)\n` has both cells run. Then the server restarts, which means the registry is
   closed and a new one is made. A client that joins the reopened notebook gets `runStarted`, outputs and `runFinished` with
   status `ok` for c1 and for c2. c2's output is the stdout text `1\n`. The same join brings
   `{ type: "freshness", cells: [{ cellId: "c1", state: "order" }, { cellId: "c2", state: "order" }] }`.
2. A restored cell shows the run with the highest seq among this notebook's finished runs of the cell's current hash.
   An older run of the same hash is not shown. Neither is a run of another notebook that has the same hash. A code cell
   whose current hash has no run in SQLite shows nothing and stays fresh.
3. The latest run is restored whatever its status. A run that was still going when the last server died was marked
   `interrupted` by `closeStale`. It replays with status `interrupted` and the outputs it recorded.
4. A restored run replays as `runStarted`, then its outputs from SQLite, then `runFinished` with `reads: []`. The replay has
   no `vars` message and no `yours`. `runStarted.source` is the run's stored code. For a run recorded before migration 2,
   which has no code stored, it is the cell's current source.
5. Two code cells with the same hash both show that hash's latest run. Each one's `runStarted`, `output` and `runFinished`
   messages carry its own `cellId`.
6. A blank code cell gets no restored run and no chip, as all blank cells share one hash.
7. Freshness after the reopen follows the rule for runs after a lost kernel. A cell run after the reopen is fresh, and the
   restored cells above it do not mark it. A restored cell below that run stays `order`. Editing a restored cell marks it
   `stale`.
8. Say a cell's shown run is a restored one. It is removed by a delete, an outside save or a file-history restore, after a
   cell below it ran in the new session. The cell below stays fresh. If the removed cell instead ran in the new session,
   the cells below it are marked `order`, as they are today. This settles the second `[restore-outputs]` Inbox note.
   `leftState` at session.ts:1402 already checks `run.seq > this.kernelLostAt`, so restored runs only need a
   `kernelLostAt` at or above their seqs.
9. In the web app, a notebook opened in a session that has not run anything shows the outputs restored from SQLite, with a
   `◆ order` chip on each restored cell. The mode line counts them as `order`. No variable hints show.

## Files to touch

`packages/server/src/session/runs.ts`: add one `RunStore` method that returns the latest finished run of each hash in a
notebook: `seq`, `hash`, `status` and `source`. Finished means `status != 'running'`, as `history` reads it. The
`runs_by_cell` index covers the query.

`packages/server/src/session/session.ts`:
- In the constructor, after `closeStale` so that a dead server's `running` rows read as `interrupted`, look up the
  latest run of each code cell's hash. Skip blank cells. Put one `runOf` entry per cell, with that cell's own id in its
  `finished` message. Then set `clock` and `kernelLostAt` to the highest restored seq, as `kernelGone` does, and call
  `updateFreshness` so that the first join sends the `order` states.
- Narrow `runOf`'s value type to `Pick<StartedRun, "seq" | "hash" | "code" | "vars" | "finished">`. That is all its readers
  use: replay, `shownRuns`, `leftState`, `updateFreshness`, `pump` and the `vars` case. A restored entry then carries
  only what SQLite stored, with no fake `execId`, `since` or `pin`.
- Add two lines to the file comment's join paragraph at lines 7 to 13. A new session starts with each code cell's latest
  run of its hash from SQLite, and those runs show `order`, as no kernel of this session made them.

`packages/server/src/session/freshness.ts`: in the header comment, add the server restart to what `kernelLostAt` covers,
which today lists restarted, crashed or stopped when idle. No code change.

`CLAUDE.md`: extend the Freshness entry in the Decisions log. A server restart also marks outputs `order`. On open, each
code cell that isn't blank shows its hash's latest run, and cells of one hash share it. Keep it to about one line, as the
file is over its length cap.

`packages/server/test/registry.test.ts`, `packages/server/test/replay.test.ts`, `packages/server/test/freshness.test.ts`:
the tests below.

`packages/web/test/scenes.ts`: the `restored-outputs` scene below, added to `SCENES` after `follow-mode`.

## Test plan

1. `packages/server/test/registry.test.ts`, test `a notebook opened after a server restart shows each cell's last output,
   marked order`. It uses real Python, like the other tests there. It opens `demo.nb.py`, runs c1 and c2, and waits for
   both `runFinished`. Then it calls `await sessions.close()` and sets `sessions = new SessionRegistry()`, as the pin-state
   test at line 678 does. It opens the notebook again and joins a `FakeClient`. Before `joined`, the client must have
   `runStarted` and `runFinished` with status `ok` for c1 and for c2, and `{ kind: "stream", name: "stdout", text: "1\n" }`
   as c2's output. It must also have the freshness message from criterion 1, and no `vars` message.

The tests for criteria 2 to 7 go in a new `describe("outputs restored after a server restart")` in
`packages/server/test/replay.test.ts`. A second `setup(db)` on the same database stands in for the restarted server.
Let `setup` take the notebook text when a test needs another one. Each test compares that second session's
`replay(...)` output to a whole expected list.

2. `each code cell shows its hash's latest run, marked order`. It runs c1 printing `old`, then c1 printing `new`, then c2.
   The reopened replay is c1's run 2 with `new`, then c2's run 3, each with no `vars`. Then comes the freshness message with
   both cells `order`.
   `a run of another notebook or of other code is not shown`. It records runs through `RunStore.start` with
   `cellHash(...)`. One is under `other.nb.py` with c1's hash and a higher seq. One is under `demo.nb.py` with the hash of
   `x = 2\n`. It reopens with c2 changed to `print(x + 1)\n`. The replay holds only c1's own run. c2 has no run and is not
   in the freshness message.
3. `a run left running by a dead server replays as interrupted`. It starts a run of c1, prints `one`, and never sends
   `done`. A second session on that database replays c1 with its `one` output and
   `{ type: "runFinished", cellId: "c1", seq: 1, status: "interrupted", reads: [] }`.
4. `a run recorded without its code carries the cell's source`. It calls `RunStore.start("demo.nb.py", cellHash(c1), 0)`
   with no source and finishes the run `ok`. The reopened replay's `runStarted` for c1 has `source: "x = 1\n"`.
   Test 2 covers the stored-source case, the empty `reads` and the missing `vars`.
5. `two cells of one text both show its latest run, each under its own id`. The notebook is `# %%\nprint(1)\n\n# %%\nprint(1)\n`.
   It runs c2 only. The reopened replay has `runStarted`, output and `runFinished` for c1 and then for c2, all with the same
   seq. Each message carries its own `cellId`.
6. `a blank code cell shows no restored run`. The notebook is `# %%\n\n# %%\nx = 1\n`. It runs c1 and c2. The reopened
   replay holds only c2's run, and the freshness message lists only c2.
7. `a run after the reopen is judged as after a lost kernel`. In one reopened session it runs c2, and c2 turns fresh while
   c1 stays `order`. In another reopened session it runs c1, and c1 turns fresh while c2 stays `order`.
   `editing a restored cell marks it stale`. After the reopen, it edits c1 to `x = 2\n`. The client is told c1 is `stale`.
8. `packages/server/test/freshness.test.ts`, inside `describe("a code cell removed above a run")`, two new tests for each
   of the three `removals`. The notebook is `# %%\nb = 2\n\n# %%\na = 1\n` on a followed file. Both cells run, then a second
   session on the same database and file stands in for the restart.
   - `that last ran before the server restarted, by ${how}, leaves a later run fresh`. It runs c2 in the new session and
     sees it fresh. It removes c1 and checks that c2 is still fresh. An outside save of `# %%\na = 1\n` removes c1, and so
     does a restore of a `file_history` row with that text.
   - `that ran after the server restarted, by ${how}, marks the run order`. It runs c1, then c2, in the new session. It
     removes c1 and checks that c2 is `order`.
9. `packages/web/test/scenes.ts`, scene `restored-outputs`, steps `showRestoredOutputs`. The scenes share one server, so a
   notebook path that no session has opened stands in for the restart. It opens `before.nb.py` with `followNotebook(1)`,
   sends a run of c2 and c3, and waits for `OUTPUT_TEXTS` to read `["1", "2"]`. It then sets
   `UPDATE runs SET notebook = 'restored.nb.py'` through `new Database(join(project, ".nb", "nb.db"))`, as `showUnrecorded`
   does. It opens `restored.nb.py` with the same text. It asserts that `OUTPUT_TEXTS` reads `["1", "2"]` and that `CHIPS`
   is `[["c2", "◆ order"], ["c3", "◆ order"]]`. It asserts the mode line is `"nb", "iris/restored.nb.py",
   "● 1 fresh ◆ 2 order", "uv · py3.12", "idle"` and that `document.querySelectorAll(".var-hint").length` is `0`. The shot
   shows both restored outputs with their chips in each theme.

## Out of scope

- Read-only joins of a notebook that has no session stay as they are. `nb status`, `nb out` and the live side of `nb check`
  still show its cells as never run, so the CLI entry in CLAUDE.md stays true. Once a client opens the notebook, those
  commands see the restored runs through the normal replay. Making `withoutSession` read SQLite is its own change.
- Runs are restored only when a session starts. A cell added later by an outside save, a file-history restore or an
  insert does not pick up a run of its hash from SQLite.
- Only runs of the same hash count. A cell edited since its last run shows nothing. Its lineage's last output is not shown
  as `stale`, though `history` can still reach it.
- Telling which of two same-hash cells made a run. The schema has no column for a cell's place, so both show it.
- Variable hints, input-file watches and the `unrecorded` and `pinError` notices are not restored. Variables went with the
  old kernel. SQLite stores no reads and no notices. A restored cell is already `order`, so a missed input change can't
  make it look fresh.
- No toast, kernel message or new chip says the outputs came from an earlier server. `◆ order` already says their state
  is gone.
- No change to the protocol, the web app's source, the CLI or the schema.
- `kernelLostAt` and `leftState` already behave as the second `[restore-outputs]` Inbox note asks, since
  `delete-lost-run-order` merged. This change only adds the tests in criterion 8.
- `BACKLOG.md` and `IDEAS.md`, which the loop updates.

## Dependencies

None.
