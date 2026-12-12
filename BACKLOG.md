# Backlog

The loop builds this list (docs/LOOP.md). It takes the first open item whose deps
are done. Each item names its acceptance criterion, and `docs/brief.md` has the
spec details.

An item the loop may build starts with its slug, and `deps:` lists slugs. `(spec)`
means a planner writes `specs/<slug>.md` first, and `(owner)` means the owner has to
accept the result before it merges. The loop skips items without a slug.

## Bugs

The loop adds the bugs it finds here, and builds them before anything else. What it
finds that is not a bug goes to `IDEAS.md`.

- [x] `symlinked-prefix-reads` **Library files are reported as data under a symlinked
  Python.** `ReadTracker.__init__` in kernel/kernel.py builds its ignored folders from
  `os.path.abspath` of `sys.prefix` and the other prefixes. With Homebrew's Python 3.15
  the prefix is a symlink (`/opt/homebrew/opt/...`), and library files open under its
  real path (`/opt/homebrew/Cellar/...`). They end up in `done.reads`, so the server
  watches them as input files and a Python upgrade can mark cells stale. Ignore both the
  path as given and the real path of each prefix. deps: none. Accept: A kernel unittest
  where a prefix is a symlink to the folder that holds a library file: opening the file
  by its real path and by the symlinked path both leave `done.reads` empty, and a data
  file outside is still reported.
  `test_reads_during_an_import_and_inside_python_are_left_out` passes with a Python
  whose `sys.prefix` is a symlink.
- [x] `traceback-cell-names` **Tracebacks name the wrong cell.** `Kernel.run` in
  kernel/kernel.py names each run's source `<cell-N>`, where N counts the runs of this
  kernel. `nb run` and `--cell` count code cells. From the second run on, the two
  differ: the traceback of a 3-cell notebook says `<cell-6>`, then nb says "Cell 3
  failed". In a longer notebook, `<cell-6>` points at another cell. Name the source
  `<run-N>` instead, so it can't be read as a cell number. Positions in the notebook
  change as cells are added and moved, so don't put them in the name. Keep one name per
  run, so `linecache` still shows the right source for a function defined in an earlier
  run. Update `CELL_PREFIX`, which `cell_traceback` uses, and the tests that expect
  `<cell-`. deps: none. Accept: A test runs a notebook with a failing cell twice in one
  kernel. Neither traceback contains `<cell-`, each still shows the failing source line,
  and a function defined in an earlier run shows the source of that run after its cell
  was edited and run again.
- [x] `run-end-signals` **nb run ended by SIGTERM or SIGHUP leaves its cell running.**
  `runCell` in packages/cli/src/run.ts sends `cancel` only on SIGINT. Closing the
  terminal (SIGHUP) or `kill` (SIGTERM) ends the process without it. On the server, a
  closed socket only removes the client, so the running cell goes on. An endless cell
  then blocks every later `nb run` of that notebook, whose ctrl-c can't stop it, as it
  is another client's run. Handle SIGTERM and SIGHUP like ctrl-c: the first one sends
  `cancel` and ends the run with exit code 1, and a second one ends the process. After a
  SIGHUP the terminal may be gone, so a failed write must not keep the process alive or
  skip the `cancel`. Don't make the server end the runs of every client that leaves, as
  reloading a tab would then kill its long run. deps: none. Accept: For each of SIGTERM
  and SIGHUP, a test in packages/cli/test/run.test.ts starts `nb run` on an endless
  cell, sends the signal once the cell has started, and sees the command exit with code
  1. A following `nb run --cell N` of another cell then finishes with exit code 0 and
  still has the variables set before the signal.
- [x] `project-imports` **Cells can't import the project's own modules.**
  packages/server/src/kernel/process.ts starts `python kernel.py`, so Python puts the
  folder of kernel.py first on `sys.path` and never the project folder. A cell that
  imports `helper.py` from the project folder fails with ModuleNotFoundError, and nb
  then offers to install a package of that name. A cell can also import nb's own files
  from the kernel folder, which is the state folder for the compiled CLI. In
  kernel/kernel.py, once the kernel's own imports are done, replace that first entry
  with the absolute path of the starting directory, which is the project folder. Do it
  before any cell runs, and not through PYTHONPATH, as a project file named like a
  standard module, such as `queue.py`, must not break the kernel's own imports. Check
  for standard modules that the kernel would import only later, after the change. If
  Python was told not to add the script's folder (`PYTHONSAFEPATH`), don't remove
  another entry. deps: none. Accept: Kernel unittests, with a starting directory other
  than the kernel's folder: a cell imports a module from the starting directory, the
  folder of kernel.py is not on `sys.path`, and a kernel started in a directory that
  holds a `queue.py` and a `json.py` that raise still runs a cell that prints.
- [x] `private-temp-file` **Saving a private notebook exposes its text for a moment.**
  `NotebookFile.write` in packages/server/src/session/file.ts creates the temp file with
  the default permissions, usually 0644, writes the whole text, and only then copies the
  notebook's mode with `chmod`. If the folder is open to others, the text of a 0600
  notebook is readable by other users during every save, and stays so if the server is
  killed there. Read the notebook's mode before the temp file is created, and create it
  with permissions no wider than that, e.g. 0600. Set the final mode with `chmod` as
  now. A notebook that was deleted and is written back still gets the default mode.
  deps: none. Accept: A test saves a 0600 notebook and shows that the temp file has no
  permission bits for group or others from its creation until the rename, e.g. by
  watching the folder during the save of a large text, and that it fails on the old
  order. Tests also show that a 0600 and a 0644 notebook keep their modes, and that a
  deleted notebook is written back with the default mode.
- [x] `record-failure-crash` **A database error during a run crashes the whole server.**
  In packages/server/src/session/session.ts, `output`, `finish` and `onKernelExit` write
  to SQLite from the kernel's message and exit listeners, where nothing catches an
  error. A failed write, e.g. on a full disk, ends the server, so every open notebook
  loses its kernel and its variables. Catch the error where an output or the end of a
  run is recorded. Still broadcast the output and `runFinished`, tell the clients once
  per run that it was not recorded and what to do, and go on with the queue. After a
  kernel death, still end the active run and report `dead`. Keep the output index right,
  so later outputs of the run can be stored. A restart already catches a failed `finish`
  and reports it in its message: keep that report, and that the kernel is still
  replaced. `closeStale` ends the unrecorded run in the database later. deps: none.
  Accept: Session tests with triggers that raise "disk is full", one on `INSERT INTO
  outputs` and one on `UPDATE runs`. With each, a run's outputs and its `runFinished`
  still reach the clients, along with a message that says it was not recorded and what
  to do, and the next queued cell runs. With each, a kernel that dies during a run ends
  that run with `error` and is reported `dead`. No error leaves the kernel's listeners,
  and the existing restart tests pass.
- [x] `traceback-source-lines` **Tracebacks show the wrong source line.** `Kernel.run`
  in kernel/kernel.py registers a cell's source in `linecache.cache` as
  `code.splitlines(True)`. `str.splitlines` also splits at form feed, U+2028 and other
  characters that Python does not count as line ends. Every later line then shifts, so
  the traceback gives the right line number with another line's text. The cell `s =
  'a<U+2028>b'`, `x = 1`, `1 / 0` reports line 3 but shows `x = 1`. A form feed on its
  own line does the same. The last line also lacks a newline when the code has none, and
  Python 3.12 then draws the `~~^~~` markers one column too far right. `session.ts`
  passes a client's source on unchanged, so the kernel can get such code. Split only at
  `\n`, `\r\n` and `\r`, and end the last line with a newline, as `linecache` does for
  files. Change only the lines registered in `linecache`, not the code that is parsed
  and run. deps: none. Accept: Kernel unittests run cells that end in `1 / 0` after a
  string holding U+2028 and after a line holding only a form feed. Each traceback shows
  `1 / 0` as the source of the failing line. Cells with `\r\n` and `\r` line ends show
  it too. A test sends `x = 1\n1 / 0` with and without a final newline, and the two
  tracebacks are the same apart from the `<run-N>` name, including the marker columns on
  Python 3.12.
- [x] `interrupt-while-starting` **Interrupting a cell while Python starts kills the
  kernel.** `KernelProcess.interrupt` in packages/server/src/kernel/process.ts sends
  SIGINT at once, but kernel/kernel.py installs its handler only in `Kernel.serve`,
  after Python has started and its imports are done. `pump` in
  packages/server/src/session/session.ts marks a run active and sends `execute` without
  waiting for that. An `interrupt` or `cancel` in this window, after the first start or
  any restart, ends the process with SIGINT. The cell never ran, yet its run ends as
  `error` with "KernelDied: The kernel stopped (SIGINT) while this cell ran.", and the
  kernel is reported `dead`. Such an interrupt should end the run as `interrupted` and
  leave the kernel alive and usable. Hold it on the server until the kernel can take it.
  If that needs a new kernel message, such as one that says it is ready, add it to
  packages/protocol first. Installing the handler earlier in kernel.py is not enough, as
  Python's own startup comes before it. The interrupt must not get lost either:
  `on_sigint` ignores a SIGINT while no user code runs, so one sent after the handler is
  installed but before the cell's code starts would let an endless cell run on. A held
  interrupt applies only to the run it was meant for: drop it when that run ends or the
  kernel restarts. An interrupt of an idle kernel still does nothing, and a restart must
  still kill a kernel that never becomes ready. deps none. deps: none. Accept: Session
  tests use a real kernel whose start is delayed, e.g. through a `kernelPath` script
  that sleeps before it runs kernel.py. For each of `interrupt` and `cancel`, sent right
  after `runStarted` of an endless cell and before the kernel is ready, the run ends
  with `interrupted`, no `KernelDied` output is sent, the kernel is never reported
  `dead`, and a following cell runs with status `ok` in the same process. The same holds
  right after a restart. A test also covers an interrupt sent after the SIGINT handler
  is installed but before the cell's code starts, and the endless cell still ends as
  `interrupted`. These tests fail on the old code where it kills the kernel, and the
  existing interrupt and restart tests pass.
- [x] `private-nb-folder` **Other users can read the stored outputs of a private
  notebook.** `openDb` in packages/server/src/db/db.ts creates `.nb` with `mkdirSync`
  and no mode, and SQLite creates `nb.db` with the default permissions. With the usual
  umask of 022 the folder is 0755 and the database is 0644. If the project folder is
  open to others, they can read the outputs of a 0600 notebook, as text outputs are
  stored in the database. `BlobStore.put` in packages/server/src/blobs/store.ts and
  `BlobStore.put` in kernel/kernel.py also create the folder with default permissions
  when it is missing, e.g. after `.nb` was deleted while a kernel runs. Create `.nb`
  with mode 0700 in all three places, as the state folder already is. In Python,
  `os.makedirs` applies its mode only to the last folder, so `.nb` itself needs its own
  step there. Leave the mode of a `.nb` that already exists alone, as its owner may have
  opened it on purpose. Log that choice in the Storage entry of CLAUDE.md. deps: none.
  Accept: Tests with umask 022 and a 0755 project folder that has no `.nb`: after
  `openDb(dbPath(project))`, after a `put` by the server's `BlobStore`, and after a
  `put` by the kernel's `BlobStore`, each starting without the folder, `.nb` has mode
  0700. Each test fails on the old code. Another test shows that an existing `.nb` with
  mode 0755 keeps its mode and its database still opens.
- [x] `save-keeps-group` **Saving a notebook gives its group permissions to another
  group.** `NotebookFile.write` in packages/server/src/session/file.ts replaces the
  notebook with a new temp file. It copies the permission bits with `chmod` but never
  the group. The new file gets the default group, which is the folder's group on macOS
  and usually the user's primary group on Linux. After one save of a 0640 notebook that
  has another group, the default group can read it and the intended group no longer can.
  Take the group from the same `stat` that gives the final mode. If the temp file's
  group differs, set it with `handle.chown` before the `chmod`, so the new group never
  gets the old group's permissions, and leave the owner as it is. If the group can't be
  set, the save must still succeed. In that case give the group only the permissions
  that others also have, so 0640 becomes 0600 and 0644 stays 0644. A notebook that was
  already deleted before the save still gets the default group and mode. deps: none.
  Accept: Tests in packages/server/test/file.test.ts. One gives a 0640 notebook a group
  of the current user that differs from the group of a new file in that folder, saves
  it, and sees the same group and mode 0640. It fails on the old code, and is skipped
  only if the user has no such second group. Others make the temp file's group differ
  from the notebook's and `FileHandle.chown` fail with EPERM, by patching the prototype
  as packages/server/test/fixtures/on-sync.ts does if needed. The save then returns
  true, the new text is in the file, a 0640 notebook ends as 0600, and a 0644 one stays
  0644. The existing permission tests pass.
- [x] `run-unrecorded-notice` **nb run doesn't say that a run was not recorded.** When a
  write to SQLite fails during a run, `record` in packages/server/src/session/session.ts
  tells the clients in a `kernel` message. `runCell` in packages/cli/src/run.ts ignores
  `kernel` messages, so `nb run` prints the outputs, writes nothing to stderr and exits
  0, though outputs or the end of the run are missing from `.nb/nb.db`. If only the end
  of the run fails, the notice is also sent too late: on `done` and in `restart`,
  `finish` broadcasts `runFinished` before `recordEnd` runs, and `runCell` stops reading
  at `runFinished`. Add an optional field to `RunFinishedBroadcast` in
  packages/protocol/src/client.ts that carries the run's `unrecorded` text. Record the
  end of a run before `runFinished` is sent, as `onKernelExit` already does, so the
  field also covers a failed end. Keep the `kernel` messages as they are for other
  clients. In `runCell`, print the text of the command's own run once on stderr,
  starting with `nb: `, also when the cell failed or was interrupted. An output that
  could not be printed must still end the command as it does now. Keep the exit code
  tied to the cell's status: a cell that succeeded still exits 0 and the cells after it
  still run, as its outputs were printed and the kernel holds its variables. Log that
  choice in CLAUDE.md. deps: none. Accept: Tests in packages/cli/test/run.test.ts with a
  trigger that raises "disk is full", one on `INSERT ON outputs` and one on `UPDATE ON
  runs`. With each, `nb run` on a notebook with one printing cell prints the cell's
  output on stdout, prints the notice with "disk is full" and what to do exactly once on
  stderr, and exits 0. With each, a failing cell still prints its traceback and the
  notice, and exits 1. Without a trigger, stderr stays empty. Session tests show that
  `runFinished` carries the text with each trigger after a normal end, a restart and a
  kernel death, and has no such field when the run was recorded. The existing session
  and replay tests pass.
- [x] `interrupt-between-outputs` **An interrupt between two outputs of a run is lost.**
  `Kernel.on_sigint` in kernel/kernel.py returns without a trace when `interruptible` is
  False, and `Kernel.user_code` clears `held_interrupt` each time it is entered. One run
  has several stretches of user code: the cell, its value's reprs, and one `savefig` per
  figure. A SIGINT that lands between them is dropped, for example while the `result`,
  `error` or `display` message is sent or a figure's blob is written. The server sends
  SIGINT once per interrupt, so the next slow figure is drawn to the end and the run
  ends as `ok`. Reproduced with a fake pyplot whose `savefig` sleeps and a SIGINT raised
  as the `result` or the first `display` is written: every figure was still drawn and
  `done` said `ok`. Hold a SIGINT that arrives after the run's first stretch of user
  code has begun, and raise KeyboardInterrupt at the start of that run's next stretch,
  where `user_code` still resets `interruptible`. The kernel's own sends and bookkeeping
  must still not be cut short. If no user code is left in the run, the SIGINT has no
  effect. One that arrives while idle, before the run's first stretch, or after its last
  must never interrupt a later run. Update the comment at the top of kernel.py, which
  says such a SIGINT is ignored. deps: none. Accept: Kernel unittests with a fake
  `matplotlib.pyplot` whose `savefig` records its call and then sleeps, and a wrapped
  `os.write` that raises SIGINT once, right after it writes a chosen message. With the
  SIGINT on `result` and one open figure, `savefig` does no work, the result is still
  sent, a KeyboardInterrupt `error` follows and `done` has status `interrupted`. With
  the SIGINT on the first `display` and two open figures, the second figure is not
  drawn, both are closed and `done` has status `interrupted`. Both tests fail on the old
  code. With the SIGINT on `result` and no figures, the run ends as `ok` and the next
  run is not interrupted. The existing interrupt tests pass, including those for a
  SIGINT while idle and while `ready` is sent.
- [x] `deleted-nb-folder` **A notebook can't be used after its .nb folder is deleted,
  and the error gives advice that can't work.** `start` in
  packages/server/src/session/registry.ts opens the database once, and the session keeps
  that connection until the server stops. If `.nb` is deleted while the notebook is
  open, the connection still points at the deleted file. Two reviewers reproduced this
  on macOS with `nb run a.nb.py`, `rm -rf .nb`, `nb run a.nb.py`: the second run exits 1
  with "The notebook's outputs could not be read from .nb/nb.db: disk I/O error. Fix
  this, then open the notebook again." That text comes from `Session.replay` in
  packages/server/src/session/session.ts. Opening the notebook again can't help, as the
  registry returns the same session with the same connection. `Session.pump` has the
  same problem: it says to fix the error and run the cell again. On systems where SQLite
  keeps writing to a deleted file, which is likely on Linux but was not tested, runs
  would seem to be recorded and then be lost. Remember which file the connection opened,
  by device and inode. Before `replay` reads outputs and before `pump` records a new
  run, check that the database path still leads to that file. If it is missing or is
  another file, refuse with a message that says `.nb/nb.db` was deleted or replaced
  while the notebook was open, and to run "nb server stop" and then open the notebook
  again. The message also says that this stops all kernels, so their variables are lost.
  Don't reopen the database inside a live session: run numbers would start over, and the
  session's earlier runs could then show the outputs of other runs. A `:memory:`
  database has no file and skips the check. Keep the present messages for all other
  database errors. Log the choice in the Storage entry of CLAUDE.md. deps none. deps:
  none. Accept: Session tests with a database file in a temp project. After a cell has
  run and `.nb` is deleted, `join` throws the new message, which names `.nb/nb.db` and
  "nb server stop" and doesn't contain "disk I/O error". A client that was already
  connected and asks for a run gets a `rejected` with the same cause and advice, and the
  kernel gets no `execute`. Both also hold when `.nb` was deleted and a new database was
  made at the same path. A test in packages/cli/test/run.test.ts runs a notebook,
  deletes `.nb` and runs it again: it exits 1 with the new message on stderr. After the
  server is stopped and started again, `nb run` exits 0 and the run is in the new
  `.nb/nb.db`. These tests fail on the old code. The existing tests for "disk is full"
  and for `:memory:` databases pass.
- [x] `run-notice-own-line` **nb run glues its own messages to a cell's unfinished
  line.** `print` in packages/cli/src/run.ts writes a cell's stream text as it is, and
  nothing remembers whether that text ended in a newline. nb's own stderr lines that
  follow are then glued to it. `sys.stderr.write('warn')` followed by the not-recorded
  notice in `runCell` gives `warnnb: Cell 1: The cell's run was not fully recorded…`, so
  a search for `^nb: ` misses it. `print('50%', end='')` does the same where stdout and
  stderr go to one place, such as a terminal. The line `nb: Cell N was interrupted…` in
  `runCommand` has the same fault when a cell catches the interrupt and ends without a
  newline. So does the `nb: ` error line in packages/cli/src/main.ts when the server
  stops during a run. Remember for stdout and for stderr whether the last text written
  ended in a newline. If either did not, write one newline to stderr before nb's own
  next line, and then treat both as ended. Keep this across cells, as an earlier cell
  can leave the line open. Cover all three places. Don't change the cell's own text, add
  nothing to stdout, and add no newline when nb prints no line of its own. A newline or
  notice that can't be written must not change the exit code, as now. The pipe test 'a
  notice' in packages/cli/test/run.test.ts prints 65,536 characters without a newline
  and counts the bytes, so its expected length grows by one. deps run-unrecorded-notice.
  deps: none. Accept: Tests in packages/cli/test/run.test.ts. With the `UPDATE ON runs`
  trigger, a cell that runs `sys.stderr.write('warn')` gives exactly `warn\n` and then
  the notice on stderr, and exits 0. With the same trigger and stdout and stderr in one
  pipe, `print('50%', end='')` gives `50%\n` and then the notice. A cell that catches
  KeyboardInterrupt and writes `saved` to stderr without a newline gives `saved\n` and
  then `nb: Cell 1 was interrupted. No cell after it was run.\n` after SIGINT, and exits
  1. When the server stops during a run whose cell has written `warn` to stderr without
  a newline, the `nb: ` error starts on its own line. Without a trigger, `print('50%',
  end='')` gives exactly `50%` on stdout and nothing on stderr. Text that ends in a
  newline gets no blank line after it. The other tests in the file pass, with the 'a
  notice' length raised by one.
- [x] `open-elsewhere-advice` **nb run can't follow the advice for a notebook that is
  open in another project.** `SessionRegistry.open` in
  packages/server/src/session/registry.ts refuses a notebook that is open under another
  project folder with "… is already open in the project X. Open it from there." `nb run`
  can't do that. It takes no project, ignores the current folder, and gets the project
  from `projectOf` in packages/cli/src/run.ts, which picks the nearest folder with a
  `pyproject.toml` or `.nb/nb.db`. That folder can change while the notebook is open. A
  reviewer reproduced it in a folder without a `pyproject.toml`: `nb run top.nb.py`, `nb
  run sub/in.nb.py`, `rm -rf .nb`, `nb run sub/in.nb.py`. The last command exits 1 with
  this message. From reading the code, adding a `pyproject.toml` to `sub` while the
  notebook is open has the same effect. Only a server stop closes a session, so every
  later `nb run` of that notebook fails and the message never says what helps. Keep the
  refusal, as the notebook's outputs are in the other project's `.nb`. Keep the cause
  and the advice to open it from there, which a browser can follow. Add that running "nb
  server stop" first lets the notebook open in the project that was asked for, and name
  that project. Also say that this stops all kernels, so their variables are lost. Don't
  change `projectOf` or move live sessions between projects. deps: none. Accept: The
  test 'a notebook open in one project is refused in another that also contains it' in
  packages/server/test/registry.test.ts also checks that the `openFailed` message names
  both project folders and "nb server stop", and says that all kernels stop. A test in
  packages/cli/test/run.test.ts runs a notebook in a subfolder of a project, adds a
  `pyproject.toml` to that subfolder and runs the notebook again: it exits 1 with
  nothing on stdout and the new message on stderr. After `nb server stop`, the same `nb
  run` exits 0 and prints the cell's output. The message checks fail on the old code.
- [x] `replaced-db-leftover-wal` **Following nb's advice after nb.db was replaced
  silently loses the restored data.** When `.nb/nb.db` is replaced while a notebook is
  open, `DB_GONE` in packages/server/src/session/session.ts says to run "nb server stop"
  and open the notebook again. If only `nb.db` was replaced, for example by moving a
  backup over it, the old `nb.db-wal` and `nb.db-shm` are still next to it. SQLite
  applies that old WAL to the new file at the next open. Reproduced on macOS with
  `openDb` and `RunStore`: 60 runs were written, then a database with 1 run was renamed
  over `nb.db`. `closeStale` threw "disk I/O error" and both files stayed. The next
  `openDb` showed the 60 old runs and not the restored one. Closing the old connection
  doesn't remove the files either. With both files deleted after the close and before
  the next open, the restored run was there. Add this to the `DB_GONE` advice: if
  another nb.db was put in its place, then after "nb server stop" and before opening the
  notebook, delete `.nb/nb.db-wal` and `.nb/nb.db-shm`, unless they came with the new
  file. Every message that uses `DB_GONE` gets it. nb must not delete these files
  itself, as another session may already use the new database, and they may belong to
  it. Their presence proves nothing either: on macOS they also stay after a normal
  close. A file overwritten in place keeps its inode and isn't detected, which is out of
  scope here. Extend the Storage entry of CLAUDE.md with the reason. deps: none. Accept:
  A test in packages/server/test/replay.test.ts with a database file in a temp project.
  A session records 60 runs, then a database that holds one run with another cell hash
  is renamed over `nb.db`, with the old `-wal` and `-shm` left in place. `join` throws a
  message that names "nb server stop", `nb.db-wal` and `nb.db-shm`, and a client that
  asks for a run gets a `rejected` with the same advice. Both files still exist at that
  point, so nb deleted neither. The test then follows the advice: it closes the
  session's database connection, deletes the two files and calls `openDb`, which shows
  exactly the one restored run. The message checks fail on the old code. The existing
  tests for a deleted `.nb` pass with the new text.
- [x] `db-gone-during-run` **When .nb is deleted during a run, the notice gives advice
  that can't work.** The session checks `dbGone` only in `Session.replay` and
  `Session.pump` in packages/server/src/session/session.ts, so not while a cell runs. If
  `.nb/nb.db` is deleted or replaced during a run, `Session.record` reports the raw
  SQLite error. Reproduced on macOS with a session whose `.nb` was deleted between
  `runStarted` and `done`: the `kernel` message and `runFinished.unrecorded` say "The
  cell's run was not fully recorded: disk I/O error. Fix this, then run the cell again
  to record it." Running it again can't help, as the session refuses every later run
  until the server restarts. With a restart instead of `done`, the text is "The end of
  the stopped cell's run could not be recorded: disk I/O error. Fix this before you run
  cells.", which has the same fault. Where SQLite goes on writing to a deleted file,
  which is likely on Linux but was not tested, no write fails and the run is lost
  without a notice. Check `dbGone` when a write in `record` fails, and also when a run
  ends, even if every write seemed to succeed. If it is true, set `unrecorded` to a text
  that says the run was not recorded and gives the `DB_GONE` cause and advice. Do this
  for a normal end, a restart and a kernel crash. Clients are still told once per run in
  the `kernel` message, the run still ends with its own status, and `nb run` still exits
  0 for a cell that succeeded. If a run already has a notice for another database error
  when the file is found gone at its end, the new text replaces it. Keep the present
  texts for all other database errors. A `:memory:` database still skips the check.
  Change "not during one" in the Storage entry of CLAUDE.md, and the comment at the top
  of session.ts if it no longer fits. deps deleted-nb-folder. deps: none. Accept:
  Session tests with a database file in a temp project that delete `.nb` after
  `runStarted`. When the run then ends with `done` and no output, `runFinished` has
  status `ok`, and its `unrecorded` and the final `idle` message name `.nb/nb.db` and
  "nb server stop". The same holds when an output arrives between the deletion and
  `done`, and the notice is then sent once while the kernel is busy. With a restart
  instead of `done`, `runFinished` has status `interrupted`, and its `unrecorded` and
  the message at the end of the restart have the same cause and advice. With a kernel
  crash, so does the `dead` message. None of these texts contains "disk I/O error", "run
  the cell again to record it" or "Fix this before you run cells". A test in
  packages/cli/test/run.test.ts runs a single cell that deletes `.nb` with
  `shutil.rmtree` and prints: `nb run` exits 0, prints the output and gives the new
  notice on stderr. These tests fail on the old code and pass on macOS and on Linux in
  CI. The existing tests for "disk is full" pass unchanged.
- [x] `second-notebook-old-wal` **Opening a second notebook after nb.db was replaced
  silently loses the restored data.** `start` in packages/server/src/session/registry.ts
  calls `openDb(dbPath(project))` for each notebook and never asks the project's open
  sessions whether their database file is still there. Only `Session.replay` and
  `Session.pump` in packages/server/src/session/session.ts check `dbGone`, and only for
  their own session. A new session remembers the file it finds, so its own check passes.
  If notebook A is open and a backup is moved over `.nb/nb.db`, the old `nb.db-wal` is
  still next to it. Opening notebook B of the same project then makes SQLite apply that
  old WAL to the restored file. Three reviewers reproduced this on macOS, two of them
  with the real CLI: `nb run b.nb.py` exits 0 with no warning, and the `DB_GONE` advice
  appears only at the next `nb run a.nb.py`. Following it is then too late, as the
  database holds A's old runs and not the restored ones. If only `nb.db` is deleted, `nb
  run b.nb.py` fails with the bare text "nb: disk I/O error". The advice from
  `replaced-db-leftover-wal` doesn't help here, as nothing shows it before B is opened.
  Let a session also remember its `nb.db-wal` by device and inode when it opens the
  database. The session's connection keeps that file open, so its inode can't be reused
  meanwhile. Right before `openDb`, with no await in between, check every session of the
  same project that has already opened its database. Refuse the open if `nb.db` is
  missing or is another file for that session, and the `nb.db-wal` at the path is still
  the one it remembers. Don't wait for sessions that are still starting, as two that
  start together could wait for each other. The message gives the `DB_GONE` cause and
  advice, worded for a notebook that was not open itself. The kernel started for the
  refused notebook is shut down, as for other errors there. Keep allowing the open when
  the whole `.nb` was deleted, or when the new file came with its own `nb.db-wal`, as
  the old WAL can't be applied then. nb still deletes neither `nb.db-wal` nor
  `nb.db-shm`. A file overwritten in place keeps its inode and stays out of scope. A
  `:memory:` database skips the check. Extend the Storage entry of CLAUDE.md with the
  rule. deps: none. Accept: Tests in packages/server/test/registry.test.ts with two
  notebooks in one project. Notebook A is opened and records several runs, then a closed
  database that holds one run with another cell hash is renamed over `.nb/nb.db`, with
  the old `-wal` and `-shm` left in place. Opening B fails with a message that names
  `.nb/nb.db`, "nb server stop", `nb.db-wal` and `nb.db-shm`. Both files still exist
  after that, and the bytes of `nb.db` are unchanged. The test then follows the advice:
  it closes the registry, deletes the two files and calls `openDb`, which shows exactly
  the one restored run. When only `nb.db` is deleted, opening B fails with the same
  cause and advice, the message doesn't contain "disk I/O error", and no new `nb.db` is
  created. When the whole `.nb` is deleted, B opens and its run is recorded in the new
  `.nb/nb.db`. When `.nb` is replaced by a folder whose `nb.db` came with its own
  `nb.db-wal`, B opens and the runs in that WAL are kept. A test in
  packages/cli/test/run.test.ts runs a.nb.py, renames a backup over `.nb/nb.db` and runs
  b.nb.py: it exits 1 with nothing on stdout and the message on stderr. The tests for a
  replaced and for a deleted `nb.db` fail on the old code.
- [x] `wal-or-shm-deleted` **When only nb.db-wal or nb.db-shm is deleted, nb gives
  advice that can't work.** `rememberFile` in packages/server/src/db/db.ts remembers
  only `nb.db` by device and inode. If `.nb/nb.db-wal` or `.nb/nb.db-shm` is deleted or
  replaced while a notebook is open, `nb.db` is unchanged and `dbGone` stays false.
  `Session.record`, `Session.replay` and `Session.pump` in
  packages/server/src/session/session.ts then report the raw SQLite error. A reviewer
  reproduced this on macOS with `nb run` and a cell that unlinks one of the two files.
  The notice says "The cell's run was not fully recorded: disk I/O error. Fix this, then
  run the cell again to record it." The next `nb run` fails with "The notebook's outputs
  could not be read from .nb/nb.db: disk I/O error. Fix this, then open the notebook
  again." Neither can help, as the session keeps the same connection until the server
  stops. Only "nb server stop" helped. With the WAL deleted, a run recorded earlier was
  also missing after the restart. Where SQLite goes on using a deleted file, which is
  likely on Linux but was not tested, no write fails and nothing is reported. Build this
  after `second-notebook-old-wal`, which makes a session remember its `nb.db-wal`, and
  reuse that. Remember `nb.db-shm` in the same way once `openDb` has returned. Skip a
  file that doesn't exist at that point, as the database may not be in WAL mode. Only
  `stat` these files and never open them, as closing one can drop SQLite's locks. Make
  the check at all places that now call `dbGone`: before `replay` reads outputs, before
  `pump` records a run, when a write in `record` fails, and when a run ends. If `nb.db`
  itself is missing or another file, keep the present `DB_GONE` texts. Otherwise the
  message names the lost file, says it was deleted or replaced while the notebook was
  open, and says to run "nb server stop" and then open the notebook again. It also says
  that this stops all kernels, so their variables are lost, and that recent runs may be
  missing from the database. It leaves out the `DB_GONE` advice about deleting old
  files, as no other `nb.db` was put in place. For a run that was active, say that it
  may not have been recorded, as its writes may have reached the database. Don't reopen
  the database inside a live session, and don't delete or recreate either file. A run
  still ends with its own status, and `nb run` still exits 0 for a cell that succeeded.
  A client can still join to edit if there are no outputs to read. A `:memory:` database
  skips the check, and a folder nb can't look into still doesn't stop runs. Keep the
  present texts for all other database errors. Recovering runs that were only in a
  deleted WAL is out of scope, and so is opening a second notebook in this state. Extend
  the Storage entry of CLAUDE.md and the comment at the top of session.ts. deps: none.
  Accept: Tests in packages/server/test/replay.test.ts with a database file in a temp
  project, each run once for `nb.db-wal` and once for `nb.db-shm`. After a cell has run
  and only that file is deleted, `join` throws a message that names the file and "nb
  server stop". A connected client that asks for a run gets a `rejected` with the same
  cause and advice, and the kernel gets no `execute`. When the file is deleted between
  `runStarted` and `done`, `runFinished` has status `ok`, and its `unrecorded` and the
  final `idle` message have the same cause and advice. The same holds when an output
  arrives between the deletion and `done`. With a restart instead of `done`,
  `runFinished` has status `interrupted` and the same cause and advice. None of these
  texts contains "disk I/O error" or "Fix this". When the whole `.nb` is deleted, the
  texts are still the present `DB_GONE` ones. nb has not recreated the deleted file when
  the messages are sent. A test in packages/cli/test/run.test.ts runs a single cell that
  unlinks `.nb/nb.db-wal` and prints: `nb run` exits 0, prints the output and gives the
  new notice on stderr. The next `nb run` exits 1 with the same cause and advice. After
  the server is stopped and started again, and with the unlink removed from the cell,
  `nb run` exits 0 without a notice and the run is in `.nb/nb.db`. The message checks
  fail on the old code, and all tests pass on macOS and on Linux in CI. The existing
  tests for "disk is full", for `:memory:` databases and for a folder closed to nb pass
  unchanged.
- [x] `second-notebook-old-shm` **Opening a second notebook next to an old nb.db-shm
  loses restored runs.** `Session.checkLeftoverWal` in
  packages/server/src/session/session.ts refuses to open another notebook of the project
  only if `nb.db` is gone or replaced and the session's own `nb.db-wal` is still at its
  path. It ignores `nb.db-shm`, the index of the WAL. If `nb.db` and `nb.db-wal` were
  both replaced, or `nb.db` was replaced and the old WAL deleted, but the old
  `nb.db-shm` is still there, `start` in packages/server/src/session/registry.ts goes on
  to `openDb`. SQLite then reads the new database through the old index. Reproduced on
  macOS with `openDb` and `RunStore`, with the first connection still open. The new
  database had 4 runs in its own WAL. When the first connection had recorded 1 run, the
  second `openDb` gave no error and showed only 1 of the 4 runs. After it was closed,
  the other 3 were still missing with the `-shm` deleted, so they were lost for good.
  When the first connection had recorded 5 runs, `openDb` threw a bare "disk I/O error".
  It threw the same error when `nb.db` was replaced by a checkpointed database and the
  old WAL was deleted. With the old `-shm` deleted too, all 4 runs were there in every
  case. They were also there when no second open was made, the first connection was
  closed, and the `-shm` was deleted before the next open. So refusing the open and
  giving the present advice is enough. Let a session also remember its `nb.db-shm` with
  `rememberFile`, next to the file that `followLinks` finds, as it does for the WAL. If
  `wal-or-shm-deleted` was built first, reuse what it remembers. Refuse the open if
  `nb.db` is gone or replaced for that session and either the remembered `nb.db-wal` or
  the remembered `nb.db-shm` is still at its path. Keep the present message, as it
  already names both files and says to keep those that came with the new one. Rename
  `checkLeftoverWal` and correct its comment, as it no longer covers only the WAL. Only
  `stat` the file and never open it, as closing it can drop SQLite's locks. nb still
  deletes neither file. Keep allowing the open when neither remembered file is at its
  path, for example when the whole `.nb` was deleted or replaced. A case where `nb.db`
  itself is unchanged belongs to `wal-or-shm-deleted` and is out of scope. In the
  Storage entry of CLAUDE.md, correct the sentences that say the open is refused only
  while the old `nb.db-wal` is there, and allowed once that WAL is gone or replaced.
  deps: none. Accept: Tests in the "opening a second notebook" group of
  packages/server/test/registry.test.ts, which runs for a plain and for a linked
  `nb.db`. Notebook A is open and has recorded its runs. In the first test, a database
  with 4 runs in its own WAL is renamed over `nb.db` and `nb.db-wal`, with the old
  `nb.db-shm` left in place. Opening B fails with exactly the present refusal message,
  which doesn't contain "disk I/O error". The bytes of `nb.db` and `nb.db-wal` are
  unchanged and `nb.db-shm` still exists. The test then follows the advice: it closes
  the registry, deletes only `nb.db-shm` and calls `openDb`, which shows exactly the 4
  restored runs. In the second test, a closed database with one run is renamed over
  `nb.db` and the old `nb.db-wal` is deleted, with the old `nb.db-shm` left in place.
  Opening B fails with the same message, and after the registry is closed and
  `nb.db-shm` is deleted, `openDb` shows exactly the one restored run. Both tests fail
  on the old code on macOS and pass on macOS and on Linux in CI. The existing tests
  where the whole `.nb` is deleted, or is replaced by one with its own `nb.db-wal`,
  still open B and pass unchanged.
- [x] `second-notebook-lost-wal` **Opening a second notebook after only nb.db-wal or
  nb.db-shm was deleted fails with a bare error or loses runs.**
  `Session.checkLeftovers` in packages/server/src/session/session.ts throws only if
  `dbGone()` is true. If `.nb/nb.db-wal` or `.nb/nb.db-shm` is deleted or replaced while
  notebook A is open and `nb.db` is unchanged, `start` in
  packages/server/src/session/registry.ts goes on to `openDb` for notebook B. A's
  connection still uses the lost file, so the two connections no longer share one WAL
  and one index. Confirmed on macOS with two sessions: for both files the check lets the
  open go on, and opening B then throws a bare "disk I/O error". With the WAL deleted,
  the failed open also makes a new `nb.db-wal`. `nb run b.nb.py` prints only "nb: disk
  I/O error" each time until the server stops. A reviewer also reproduced lost data with
  Homebrew's SQLite, standing in for Linux. A recorded 20 runs, the WAL was checkpointed
  and deleted, B opened and recorded 5 runs without a notice, and B closed before A.
  Afterwards the database held 5 of A's runs and none of B's. Build this after
  `wal-or-shm-deleted`, which adds `walFiles` and the text in `dbLost`, and reuse both.
  Also refuse the open if `nb.db` is unchanged for an open session of the same project
  and any of its `walFiles` is gone. The message starts with "The notebook was not
  opened, because", names the lost file and the notebook that was open, and then gives
  the advice that `dbLost` gives for a lost file: run "nb server stop", this stops all
  kernels, and recent runs may be missing. It leaves out the advice about deleting old
  files, as no other `nb.db` was put in place. Make this new check only for a session
  whose database connection is still open. SQLite itself can delete both files when the
  last connection closes, and the registry keeps closed sessions in `started`, so a
  notebook that still starts while the server stops must not be told that a file was
  lost. Keep the present check for a replaced or deleted `nb.db` as it is, also for
  closed sessions. Keep allowing the open if `nb.db` and both other files are gone or
  replaced. Keep the check right before `openDb` with no await between them. Only `stat`
  the files and never open, delete or recreate them. A file that was moved away and back
  or got a hard link, which no inode shows, is out of scope. So is recovering runs that
  were only in a deleted WAL. Rename `checkLeftovers` if the name no longer fits,
  correct its comment and the one in registry.ts, and extend the Storage entry of
  CLAUDE.md. deps: none. Accept: Tests in the "opening a second notebook" group of
  packages/server/test/registry.test.ts, which runs for a plain and for a linked
  `nb.db`, each run once for `nb.db-wal` and once for `nb.db-shm`. After demo.nb.py has
  recorded its runs and only that file is deleted, opening b.nb.py gives an `openFailed`
  whose whole message names the lost file, demo.nb.py and "nb server stop", and contains
  neither "disk I/O error" nor the advice to delete files. The deleted file has not been
  made again, the bytes of `nb.db` are unchanged, and the kernel started for b.nb.py has
  ended. The same message comes when the file is replaced by another one instead of
  deleted, and the replacement's bytes are unchanged. A notebook of another project
  still opens. A test closes the only open session normally, so its connection is
  closed, makes sure that `nb.db-wal` and `nb.db-shm` are gone, and shows that a
  notebook that is still starting is not refused for a lost file. A test in
  packages/cli/test/run.test.ts runs a.nb.py, deletes `.nb/nb.db-wal` and runs b.nb.py:
  `nb run` exits 1 with the same cause and advice on stderr. After the server is
  stopped, `nb run b.nb.py` exits 0 without a notice and its run is in `.nb/nb.db`. The
  refusal tests fail on the old code, and all tests pass on macOS and on Linux in CI.
  The existing tests of the group, such as those where `nb.db` is replaced, the whole
  `.nb` is deleted, or the server stops during the open, pass unchanged.
- [x] `report-terminal-text` **Reports print progress updates and colour codes as raw
  text.** `renderReport` in packages/cli/src/export.ts passes stream text to
  `format.text` unchanged after `joinStreams`. Progress bars such as tqdm write `\r`
  updates even when not on a terminal, and coloured logs write ANSI escapes. In an md
  report the file holds raw `ESC[31m` and `\r` bytes. In an html report, the HTML parser
  turns each lone `\r` into a newline, so every progress frame shows on its own line,
  and ESC shows as a stray character. `nb run` is unaffected because a terminal reads
  these codes. After joining the streams, apply each `\r` as a terminal would: on each
  line keep only the text after the last `\r`, treat `\r\n` as a plain line end, and do
  not let a `\r` at the end of a line erase it. Strip ANSI CSI sequences, SGR colours
  included. Do this once for both formats, before escaping. deps: none. Accept: A
  renderReport test in packages/cli/test gives a cell the stream outputs
  `progress\r50%\r100%\n`, split across two stream messages, then
  `\u001b[31mred\u001b[0m\n` and `a\r\nb\n`. For both html and md, the report contains
  `100%`, `red`, `a` and `b`, and contains no `50%`, no `\u001b` and no `\r`.
- [x] `report-blank-stream` **Reports show an empty block for stream text that leaves
  nothing visible.** `show` in `renderReport` (packages/cli/src/export.ts:78) always
  wraps a stream in `format.text` after `asTerminal` and `chomp`, even when the result
  is blank. tqdm with `leave=False` ends with `\r<spaces>\r`, so its whole stream
  becomes a line of spaces. A lone `\u001b[0m` becomes an empty string. Either one gives
  an empty fenced block in md and an empty `<pre>` in html, where a terminal shows
  nothing. In `show`, return `undefined` for a stream whose text after `asTerminal` is
  only whitespace, so the cell gets no part for it. deps: none. Accept: A renderReport
  test with hideCode true gives one cell the stream outputs `\r 50%\r 100%\r \r` and
  `\u001b[0m`, and a second cell the stream `ok\n`. For md the report contains exactly
  one "```" fence pair, which holds `ok`. For html it contains exactly one `<pre>`,
  which holds `ok`.
- [x] `repeated-cell-warnings` **A Python warning shows only on a cell's first run in a
  kernel.** `Kernel.run` in kernel/kernel.py executes every cell in the one namespace
  `self.ns`. Python records each warning it has shown in that namespace's
  `__warningregistry__`, keyed by text, category and line number, and nothing ever
  clears it. So running a cell again with `warnings.warn('old')` shows nothing, and a
  different cell that gives the same warning on the same line number also shows nothing.
  The same holds for library warnings attributed to the cell's line. `nb check` then
  compares a fresh kernel, which shows the warning, with a live run that lost it. It
  reports a different output, and its advice to run `nb run` again can't help. Every run
  should show its warnings as a first run does: drop the registry at the start of each
  run with `self.ns.pop("__warningregistry__", None)`. Within one run, Python's
  once-per-location rule and any filters the user set stay as they are. deps: none.
  Accept: Tests in kernel/test_kernel.py drive a real kernel. Running `import warnings`
  and `warnings.warn('old')` twice sends the stderr `UserWarning` both times, and a
  different cell with the same warning on the same line number sends it too. In one run,
  a loop that gives the same warning three times still sends it once. After a cell runs
  `warnings.simplefilter('ignore')`, a later run sends no warning. The first two
  assertions fail without the fix.
- [x] `repeated-module-warnings` **A warning on a module's line shows only once per
  kernel.** `Kernel.run` in kernel/kernel.py drops `__warningregistry__` only from the
  cells' namespace `self.ns`. Python keeps one such registry in the globals of every
  module that a warning is attributed to, and nothing clears the others. So a warning on
  a module's own line shows only in its first run in a kernel. Reproduced with a project
  module whose function calls `warnings.warn('own line')`, with `np.mean([])`, and with
  `plt.title('漢')`, whose warning is attributed to kernel.py as the figure is drawn
  after the cell. `nb check` compares a fresh kernel, which shows the warning, with a
  live run that lost it. It reports a different output, and its advice to run `nb run`
  again can't help. Every run should show these warnings as a first run does. At the
  start of each run, change the version of the warning filters, which makes Python empty
  each registry at its next use. An empty `with warnings.catch_warnings(): pass` does
  that and leaves the filters as they were. Checked on Python 3.12, 3.14 and 3.15. It
  also replaces the `pop` of the cells' registry. Dropping the registry from the modules
  in `sys.modules` isn't enough, as it misses kernel.py, which the kernel takes out of
  there. Update the decisions log in CLAUDE.md, which says that only the cells' warnings
  are forgotten. Within one run, Python's once-per-location rule and any filters the
  user set stay as they are. Two things are out of scope: the file and line that a
  warning names, and warnings given while a module is imported, as a later run doesn't
  import it again. deps repeated-cell-warnings. deps: none. Accept: Tests in
  kernel/test_kernel.py drive a real kernel. A project folder has a `helper.py` whose
  function `f` calls `warnings.warn('own line')`. Running a cell that imports it and
  calls `helper.f()` twice sends the stderr `UserWarning: own line` in both runs, and a
  cell that calls it three times in a loop sends it once. A warning attributed to
  kernel.py is sent in both of two runs of a cell. A stand-in `matplotlib.pyplot` whose
  figure's `savefig` calls `warnings.warn('drawn', stacklevel=2)` gives one. After a
  cell runs `warnings.simplefilter('ignore')`, a later run of `helper.f()` sends no
  warning. The existing tests of cells' warnings still pass. The two-run assertions fail
  without the fix.
- [x] `attach-blank-lines` **A blank line inside a block cuts code short in nb attach.**
  `Entry.add` in packages/cli/src/attach.ts ends an entry with a block at the first
  empty line. The loop in `attachCommand` then runs that entry at once, without looking
  at the next line. Code pasted or piped from a file often has blank lines inside a
  function or class. A class with a blank line between two methods is split: the first
  part runs as a cut-off class, the second fails with `IndentationError: unexpected
  indent`, and code after it runs against the wrong class. Over a pipe the command still
  exits 0. The file comment says that cells can be pasted from a file. An empty line in
  a block should end the entry only if the next line doesn't continue the block. After
  such a line, hold the entry and wait up to 100 ms for the next line that isn't blank.
  If that line is indented, or starts with `elif`, `else`, `except` or `finally`, add it
  to the held entry and go on reading. If it is any other line, or a cell marker, run
  the held entry and start a new one with that line. If no line comes in that time or
  the input ends, run the held entry, so that someone who types, or a program that
  writes to the pipe and waits for the output, still gets an answer. Do the same in a
  terminal, where ctrl-c during the wait drops the held code. Code without a block, and
  a cell marker outside strings and brackets, end an entry as they do now. Keep the
  blank lines in the source that is sent. Update the file comment and the comment on
  `Entry.add`. Out of scope: history, arrow keys and a paste mode. deps: none. Accept:
  Tests in packages/cli/test/attach.test.ts drive the real command over a pipe. Piping
  `class A:`, a method `f`, a blank line, a method `g` that returns 2, a blank line and
  `print(A().g())` in one write prints `2`, with nothing on stderr and exit code 0, and
  Scratch holds two entries, the whole class and the `print`. `if False:`, ` print(1)`,
  two blank lines, ` print(2)`, a blank line, `else:`, ` print(3)` prints only `3` from
  one entry. A block, a blank line and a cell marker followed by an indented line stay
  two entries. With the input left open, a `for` block and a blank line run without any
  further input. The first two fail without the fix, and the existing tests still pass.
- [x] `pin-default-path-taken` **The pin dialog's default path can be another cell's
  pin.** `firstPath` in packages/web/src/pin.tsx names the file only after the cell's
  current position among the code cells, such as `figures/cell-2.svg`. It doesn't look
  at what other cells are pinned to, and `pinProblem` on the server doesn't either. Pin
  cell 2 with the default, insert a code cell above it, then pin the new cell 2 with the
  default: both cells write `figures/cell-2.svg`, and each run overwrites the other's
  output without a word. The default should be a name that no other cell of the notebook
  is pinned to. Count up from the cell's own number until `cell-N` is free in that
  folder. A name is taken whatever the extension of the pin, as the format buttons
  change only the extension. A path that the user types is left alone, even if another
  cell has it. Pins of other notebooks are out of scope, as the page doesn't know them.
  deps: none. Accept: Tests of the default path: in a notebook whose third code cell is
  pinned to `figures/cell-2.svg`, the second cell's default is neither that path nor any
  other cell's pin. The same holds if that pin is `figures/cell-2.png`, and for
  `tables/cell-2.csv` with a table. With no pins taken, the second cell still gets
  `figures/cell-2.svg`.
- [x] `html-links-leave-output` **A click on a link in an HTML output replaces the
  output.** The frame in `Html` (packages/web/src/outputs.tsx:154) has
  `sandbox="allow-scripts"`, and a sandboxed frame may always navigate itself. The click
  handler that `pageStart` adds (outputs.tsx:228) handles only `#` links. Any other link
  loads its target inside the frame and destroys the output. A relative link goes to
  `http://nb.invalid/` and leaves Chrome's error box. A site that refuses framing does
  the same. Ordinary outputs have such links, such as the OpenStreetMap attribution on a
  folium map and pandas `to_html(render_links=True)`. A `target="_blank"` link does
  nothing, which the decisions log allows, as HTML may not open tabs. Links within the
  page must keep working as they do now. A click on a link to another page must leave
  the output in place and do nothing, which matches the logged decision. Whether such
  links should open a tab through `allow-popups` is for the owner to decide and is out
  of scope. deps: none. Accept: A scene in packages/web/test/scenes.ts shows an HTML
  output that holds a relative link, a link to `https://example.com/` and a
  `target="_blank"` link, plus a script that posts a message to the page every 100 ms.
  After the scene clicks each link, that frame's script is still posting, and the
  frame's height is unchanged. The existing `#end` link scene still scrolls to its
  target.
- [x] `shortcut-non-latin-layout` **⌘K and ⌘⇧P do nothing on a non-Latin keyboard
  layout.** `keysOf` in packages/web/src/commands.ts:56 builds the shortcut from
  `event.key` only. On a Russian, Greek or other non-Latin layout, ⌘K arrives with key
  `л` and code `KeyK`, so `keysOf` returns `⌘Л` and status.tsx:61 never opens the
  minibuffer. The same goes for ⌘⇧P. A probe scene confirmed it: Meta with key `л` and
  code `KeyK` opened nothing. The minibuffer is how every action is reached, so these
  users lose most of the app's keyboard access. Add `code` to `KeyLike`. When `key` is
  one character that is not a Latin letter and `code` is `Key<A-Z>`, use the letter from
  `code`, as CodeMirror does. Latin layouts keep reading `key`, so Dvorak and AZERTY
  still follow the printed letter. deps: none. Accept: In
  packages/web/test/commands.test.ts, `keysOf` with key `л`, code `KeyK` and metaKey
  true on mac returns `⌘K`, and with key `з`, code `KeyP`, metaKey and shiftKey it
  returns `⌘⇧P`. The existing cases still pass, and a key of `k` with code `KeyJ`, as on
  a Latin layout like Dvorak, still returns `⌘K`.
- [x] `sidebar-unwritten-pin-chip` **The sidebar shows a pin that never ran as pinned.**
  In packages/web/src/sidebar.tsx, `pinsOf` (line 41) sets `stale:
  store.pins.value.get(cell.id) === "stale"`. A pin that nb never tried to write has no
  entry in `store.pins`, as `PinsBroadcast` in packages/protocol/src/client.ts leaves it
  out, so `stale` comes out false. `Files` (line 115) then gives that path a `synced`
  chip that reads `pinned`. A user who adds `pin="data/iris.csv"` to a cell that has
  never run sees their input file marked as kept in sync by nb, though nb never wrote
  it. `PinChip` in pin.tsx:43 shows nothing in the same case. Carry the pin's state, or
  the lack of one, through `pinsOf` and `pinnedPaths`. Show no chip on a file row whose
  pins have no state. Show `stale` if any pin of the path is stale, else `pinned` if any
  is synced. The Pins list below keeps listing every pinned cell. deps: none. Accept: A
  test in packages/web/test renders `Files` for a store with a code cell
  `pin="data/iris.csv"` and a listing that holds `data/iris.csv`. With an empty
  `store.pins` the row has no chip. With `synced` for that cell it shows `pinned`, and
  with `stale` it shows `stale`.
- [x] `flaky-two-starts` **A CLI server test fails at random.** "two starts at once
  beside a recorded server that never answers end with one new server" in
  packages/cli/test/server.test.ts:210 failed CI on #169 after 13.2 s, in a change that
  touched no CLI code. A flaky test can block any item in its last round. Find the race
  and fix its cause, in the test or in the CLI. deps: none. Accept: The test passes 50
  runs in a row, with the rest of the suite running beside it.
- [x] `hint-same-value` **Report the names a run assigns even when their value is
  unchanged.** `send_vars` in kernel/kernel.py:726 reports a global only when its `(id,
  type, summary)` key differs from `self.reported`. The server keeps vars per cell and
  deletes them with the cell (session.ts:741 on delete, session.ts:983 on vars). So when
  a run rebinds a name to the object the kernel already reported, that cell gets no
  hint. Small ints and interned strings are always the same object. Three ordinary ways
  to hit it: c2 runs `x = 1` after c1 ran `x = 1`; a user deletes a cell and retypes it;
  a user moves `x = 1` from one cell into a new one. The new cell shows no hint even
  after the old cell is gone. The fix: `run` already parses the cell with `ast.parse`
  (kernel.py:595). Collect the names that the tree's top-level `Assign`/`AnnAssign`
  targets bind, tuple and starred targets included. `send_vars` then reports those names
  in `vars` whatever their key. Every other name keeps the changed-only rule. deps:
  none. Accept: A kernel unittest runs `x = 1` as exec A and then `x = 1` as exec B, and
  B's `vars` message lists `x`. A server session test runs a cell with `x = 1`, deletes
  it, inserts and runs a new cell with `x = 1`, and the new cell's broadcast `vars`
  holds `x`.
- [x] `hint-paren-unpack` **Show hints for parenthesized and bracketed unpacking
  targets.** `hintLines` in packages/web/src/hints.ts:16 collects only the
  `VariableName` nodes directly under an `AssignStatement`. In `(a, b) = t` and `[a, b]
  = t` the names sit inside a `TupleExpression` or `ArrayExpression`, so neither name
  gets a hint, even though the kernel reports both. I checked this with `hintLines`: `a,
  b = t` and `a, *rest = xs` get hints, and `(a, b) = t` and `[a, b] = t` get none. The
  fix: also collect the `VariableName`s nested in `TupleExpression` and
  `ArrayExpression` targets that end before the last `AssignOp`. Nesting such as `(a,
  (b, c)) = t` counts too. deps: none. Accept: hints.test.ts cases: `(a, b) = t`, `[a,
  b] = t` and `(a,\n b) = t` each give line 1 a hint for both `a` and `b`, and `x = (a,
  b)` gives no hint for `a` or `b`.
- [x] `column-plot-binding` **A column's plot code overwrites fig with an Axes.**
  `histogram` and `scatter` in packages/web/src/columns.tsx:58-64 write `fig =
  <frame>....plot.hist()` and `fig = <frame>.plot.scatter(...)`. Both pandas calls
  return a matplotlib Axes, not a Figure. Running the inserted cell rebinds any `fig`
  the user already has, such as one from `fig, ax = plt.subplots()`, so a later
  `fig.savefig(...)` fails. The var hint also reads `fig · Axes`. The binding exists
  only so the kernel doesn't print the Axes repr, since kernel.py:597 shows the value of
  a last expression. Bind the result to `_` instead. send_vars in kernel.py:730 already
  hides names that start with `_`, so the cell shows its figure, adds no hint, and
  leaves user names alone. Update the expected strings in
  packages/web/test/columns.test.ts and the scene. deps: none. Accept: columns.test.ts
  expects `_ = df["petal_length"].plot.hist()` and `_ =
  df.plot.scatter(x="petal_length", y="petal_width")`, and no histogram or scatter
  output contains `fig`. A kernel unittest runs `fig = 1`, then a cell `_ = object()`,
  and the vars report doesn't name `_` and doesn't change `fig`.
- [ ] `pandas-tilde-paths` **Record pandas reads and writes of paths that start with
  ~.** `wrap_pandas_function` in kernel/kernel.py passes the path argument straight to
  `record`, which runs `os.path.abspath` without `os.path.expanduser`. So
  `pd.read_parquet('~/d.parquet')` and `df.to_parquet('~/d.parquet')` resolve to
  `<cwd>/~/d.parquet`. That path doesn't exist, so `record` drops it. pandas 3 expands
  `~` itself (`pandas.io.common.stringify_path` calls `_expand_user`, as
  `pandas.io.parquet._get_path_or_handle` shows in 3.1.2), and pyarrow opens the file in
  native code, so the `open` wrapper never sees it either. The result is that a cell
  reading a parquet, feather or HDF file through `~` is never marked stale when that
  file changes, and its writes are missing from `writes`. Readers that go through
  Python's `open`, such as `read_csv`, are unaffected. Fix: in the `tracked` closure,
  expand `~` in a str or PathLike source with `os.path.expanduser(os.fspath(...))`
  before `record`. Buffers and other objects pass through unchanged. deps: none. Accept:
  In kernel/test_kernel.py, using `fake_pandas` with HOME pointing at a temp folder that
  holds `d.parquet`, a cell running `pd.read_parquet('~/d.parquet')` reports that file's
  absolute path in `reads`, and `pd.DataFrame().to_parquet('~/out.parquet')` reports
  `<HOME>/out.parquet` in `writes`.

## Phase 0: Scaffold

- [x] **Workspace skeleton.** Bun workspace, five packages, kernel, root tsconfig.
  Accept: `bun install`, `bun test`, `python -m unittest discover kernel`,
  `bun run typecheck`, `bun run build:cli` and `bun run dev` all succeed.
- [x] **Design tokens.** `packages/web/src/ui/tokens.css` holds every DESIGN.md token
  for both themes, and the theme follows `prefers-color-scheme`.
- [x] **Token-gated server.** Binds 127.0.0.1 and rejects requests without the bearer token.
  Accept: `packages/server/test/auth.test.ts` passes.
- [x] **Docs.** `docs/wireframes/`, `docs/brief.md`, README, this file, `examples/iris/`.

## Phase 1: Format (`packages/format`)

- [x] **Cell model.** `Cell` type: kind (code, md), source, marker attributes as an
  ordered list preserving unknown keys and original spelling. deps: none.
  Accept: types exported and used by the parser tests.
- [x] **Marker parse.** Parse `# %%` [`[md]`] then `key=value` pairs (quoted or bare) and
  bare flags. Known keys: `pin`, `name`, `hide`, `skip`. deps: cell model.
  Accept: table tests cover each form, quoting, unknown keys and malformed markers.
- [x] **Parse file.** Split text into cells; text before the first marker becomes a
  leading cell; markdown cells strip the `# ` prefix. deps: marker parse.
  Accept: tests for leading text, empty cells, trailing newline variants, CRLF.
- [x] **Serialize.** Inverse of parse. deps: parse file.
  Accept: `serialize(parse(t)) === t` for every fixture nb writes, and a property
  test over generated notebooks.
- [x] **Jupytext markdown alias.** Accept `# %% [markdown]` as an alias for `[md]`
  (docs/brief.md, file format). A cell keeps the spelling it was read with;
  new cells use `[md]`. deps: marker parse; serialize for the round-trip part.
  Accept: marker tests for `[markdown]` with and without attributes, and a
  Jupytext-style fixture that round-trips byte for byte. Closes #10.
- [x] **Plain .py.** A file with no markers loads as one code cell and round-trips.
  deps: parse file. Accept: test.
- [x] **Cell matching.** Match new cells to old ones: exact content-hash pass, then the
  rest by position and similarity. Report each as kept, edited (old hash to new hash),
  added or removed. deps: parse file.
  Accept: tests for reorder, edit in place, insert, delete, duplicate cells.
- [x] **Export to py.** Drop markers, optionally keep markdown as comments, drop `skip`
  cells. deps: serialize. Accept: tests, and the output of `examples/iris` runs with python.

## Phase 2: Core

- [x] **Protocol types.** Kernel messages (`execute`, `complete`, `inspect`, `shutdown`,
  `stream`, `display`, `result`, `error`, `done`, `vars`) and client operations
  (edit, insert, move, delete, run) plus server broadcasts. deps: none.
  Accept: types in `packages/protocol`, a test that sample messages type-check and round-trip JSON.
- [x] **Kernel execute.** `execute {exec_id, code}` runs in a persistent namespace;
  stdout and stderr become `stream`; the last expression becomes `result`; exceptions
  become `error`; every run ends with `done`. deps: protocol types.
  Accept: unittest drives the kernel over fd 3.
- [x] **Kernel rich output.** matplotlib figures (Agg) at cell end, `_repr_html_`,
  `_repr_png_`, `_repr_svg_`, DataFrames as HTML plus CSV. Binary output is written
  to `.nb/blobs/<sha256>` and the message carries the hash. deps: kernel execute.
  Accept: unittest with a fake object for each repr; matplotlib test skipped when absent.
- [x] **Kernel vars.** After each run send `vars {name, type, summary}` for new or changed
  globals, with short summaries (shape, len, dtype). deps: kernel execute. Accept: unittest.
- [x] **Kernel file reads.** Wrap `open` and pandas `read_*`, report paths read in `done`.
  deps: kernel execute. Accept: unittest.
- [x] **Interrupt and restart.** SIGINT raises KeyboardInterrupt in the running cell and
  the kernel keeps its state; restart respawns. deps: kernel execute. Accept: test.
- [x] **SQLite and migrations.** `.nb/nb.db` in WAL mode; numbered migrations in
  `packages/server/src/db/migrations/`; runner records the applied version.
  deps: none. Accept: test applies all migrations to a fresh db and is idempotent.
- [x] **Schema v1.** `runs`, `outputs`, `lineage`, `file_history`, `pins`. deps: migrations.
  Accept: migration test and a round-trip insert per table.
- [x] **Blob store.** Write and read `.nb/blobs/<sha256>`; same content stored once.
  deps: none. Accept: test.
- [x] **Sessions.** One session per open notebook owns the document, watcher, kernel and
  clients. Clients send operations; the server applies them, last edit wins, and
  broadcasts. deps: protocol types, parse file, kernel execute. Accept: test with two fake clients.
- [x] **Atomic save and watcher.** Write temp file then rename. The watcher ignores writes
  whose hash matches the server's last write. deps: sessions. Accept: test.
- [x] **Follow mode.** On external change: reparse, match, broadcast, re-run only changed
  cells, mark cells below. deps: watcher, cell matching. Accept: test.
- [x] **Freshness.** Run sequence numbers; `stale` when a cell's hash differs from its
  output's hash; `order` when a cell above changed or re-ran after it. deps: schema v1, sessions.
  Accept: table tests of the rules.
- [x] **Input-file staleness.** Watch paths reported in `done`; a change marks the cell and
  cells below stale and never runs them. deps: kernel file reads, freshness. Accept: test.
- [x] **Auth complete.** Token also accepted as a query parameter for the first page load,
  `Origin` checked on WebSocket upgrade, `~/.local/state/nb/server.json` holds port,
  token and pid. deps: none. Accept: tests for bad Origin and missing token on WS.
- [x] `environments` **Environments.** Create `.venv` with uv when present, else
  `python -m venv` + pip; spawn the kernel as `.venv/bin/python kernel.py` with
  `NB_BLOB_DIR` set to the project's absolute `.nb/blobs`. deps: none.
  Accept: test with uv mocked out, and a test that a blob the kernel writes is
  served by hash (#57).
- [x] `session-registry` **Session registry and WebSocket.** Map a notebook path to its
  one session and connect the WS endpoint to `join`/`apply`; a second `Session` for a
  path would close the first one's live runs. Add `Session.close()`. deps: environments.
  Accept: test that opening a notebook twice over WS reuses the session (#79).
- [x] `origin-check` **Origin on HTTP.** Cookies are shared by every 127.0.0.1 port, so
  another local app's page can call the API. Check `Origin` on every non-GET `/api`
  request. deps: none. Accept: test that a foreign-origin POST is refused (#108).
- [x] `save-safety` **Save conflicts and durable saves.** An outside edit just before a
  server save is overwritten: compare the disk hash with the known hash before writing
  and report a conflict (#89). Two `check()` calls can overlap and report older text
  after newer: keep one in flight plus a dirty flag (#88). fsync the temp file and
  folder around the rename, and resolve a symlinked notebook so saving keeps the link
  (#85). deps: none. Accept: a test for each.
- [x] `kernel-restart` **Restart failures.** `void this.restart()` has no catch, and a
  restart that can't find Python briefly reports `idle`: report `dead` with what to do,
  and `idle` only once the new process started (#81, #82). A `restart()` after
  `shutdown()` began leaks a process: make `restart()` and `send()` no-ops once closed
  (#68). deps: none. Accept: a test for each.
- [x] `kernel-io` **Kernel streams and stdin.** Buffer `stream` messages per run and
  flush before `result`, `error` and `done`, since one per `write()` floods the pipe
  (#31). A cell that rebinds `sys.stdout` loses every later cell's prints: reinstall
  the writers per run (#28). `input()` blocks forever: give it an empty stdin so it
  raises EOFError (#33). deps: none. Accept: a test for each, with stream order kept.
- [x] `replay-sqlite` **Replay from SQLite.** `Session.lastRun` keeps the latest outputs in
  memory and replays stale `vars` after a restart. Rebuild the replay from SQLite and
  drop old vars after a restart or crash. deps: session-registry. Accept: test (#83).
- [x] `idle-shutdown` **Idle shutdown.** Kernels stop after the `[tool.nb]` idle timeout;
  outputs stay and clients are told in-memory state was lost. deps: session-registry.
  Accept: test with a short timeout.
- [x] `missing-module` **Missing module install.** `ModuleNotFoundError` offers an install
  using the alias map (sklearn, cv2, PIL, yaml). deps: environments. Accept: test of
  the alias map and message.

## Phase 3: CLI

- [x] `server-cmd` **`nb server start|stop|status`.** Uses `server.json`; `start` is
  idempotent. deps: session-registry. Accept: manual run plus test of status output.
- [x] `nb-run` **`nb run <file> [--cell N]`.** Headless run that prints text outputs and
  updates the cache and pins. deps: session-registry. Accept: runs `examples/iris`
  and exits 0.
- [x] `nb-add` **`nb add <pkg...>`.** Installs into the project env. deps: environments.
  Accept: test with uv mocked out.
- [x] `nb-export` **`nb export <file> --to html|py|md [--hide-code]`.** deps: none.
  Accept: snapshot tests for each format.
- [x] `nb-ls` **`nb ls`.** Lists known projects from `~/.local/state/nb/index.db`.
  deps: server-cmd. Accept: test.
- [x] `nb-new` **`nb new [name]`.** Scratch project in `~/nb-scratch/` with numpy, pandas,
  matplotlib. deps: environments. Accept: test with uv mocked out.
- [x] `audit-core` **Audit the server, kernel and CLI.** Use them together as a user
  would, on a copy of `examples/iris`: run, edit, restart, interrupt, export, two clients
  at once, a full disk, a killed server. Read the code as a whole for dead paths, doubled
  logic and rules in CLAUDE.md that it breaks. Fix what is small and clearly wrong, report
  the rest as follow-ups, and prune CLAUDE.md to 170 lines. deps: idle-shutdown,
  missing-module, server-cmd, nb-run, nb-add, nb-export, nb-ls, nb-new. Accept: each fix
  has a test, and what was tried is in the final message.

## Phase 4: Web

Every item here adds or updates its scenes in `packages/web/test/scenes.ts`.

- [x] `fonts` **Self-hosted fonts.** Inter and JetBrains Mono served from the app, no CDN.
  Take the woff2 files and licenses from the `@fontsource-variable` npm tarballs and
  commit them; don't add the packages. deps: none. Accept: a scene shows both fonts.
- [x] `ws-client` (spec) **WS client.** Connects with the token, applies broadcasts to
  signals (add `@preact/signals`). `bun run shots` starts a real server with a fixture
  notebook. deps: session-registry. Accept: test of applying each broadcast.
- [x] `ui-primitives` (spec) **UI primitives.** `Button`, `IconButton`, `Chip`, `Menu`,
  `Minibuffer`, `ModeLine`, `Dialog`, `Toast` in `src/ui/`, tokens only. deps: fonts.
  Accept: one scene shows them all.
- [x] `document-column` (spec) (owner) **Document column.** Cells render in order, 28px apart, per
  DESIGN.md cell anatomy. deps: ws-client, fonts. Accept: scene matches `v2Notebook`.
- [x] `editor-protocol` **Completion and inspect details.** State that `cursor`/`start`/`end`
  are UTF-16 code units and convert in the kernel (#30). Clamp `start`/`end` in empty
  replies to the code (#32). Format inspect defaults without running user reprs (#34).
  deps: none. Accept: a test for each, one with an astral character before the cursor.
- [x] `cell-hash-cache` **Cache cell hashes.** `updateFreshness` re-hashes every cell on
  every op, so on each keystroke. Keep the hash on the cell and update it on change.
  deps: none. Accept: test (#100).
- [x] `code-editing` (spec) **Code editing.** CodeMirror 6 with Modus syntax colors (add
  `@codemirror/*`). deps: document-column, editor-protocol, cell-hash-cache.
  Accept: a scene types into a cell and the server has the edit.
- [x] `markdown-cells` **Markdown cells.** Render in place with `marked`, editable on click.
  deps: document-column, code-editing. Accept: scenes for both states.
- [x] `outputs` (spec) **Outputs and toolbar.** Text, images, tables; quiet toolbar always
  visible. deps: document-column, ui-primitives. Accept: a scene for each output kind.
- [x] `sandboxed-html` **Sandboxed HTML.** HTML outputs in an iframe with `sandbox` and no
  same-origin access. deps: outputs. Accept: an output script cannot read the token.
- [x] `mode-line` (spec) **Mode line.** Segments: nb, path, freshness, editor, env, kernel,
  theme. deps: ui-primitives, ws-client. Accept: scene matches `v2Notebook`.
- [x] `minibuffer` (spec) **Minibuffer.** ⌘K palette with every action and its shortcut.
  deps: ui-primitives, document-column. Accept: scene matches `v2Minibuffer`.
- [x] `theme-toggle` **Theme toggle.** ⌘⇧T switches theme and remembers it per browser.
  deps: minibuffer, mode-line. Accept: a scene toggles it.
- [x] `sidebar` (spec) **Sidebar.** Hidden until ⌘B; tabs Files and Packages.
  deps: minibuffer. Accept: a scene for each tab.
- [x] `follow-ui` (spec) **Follow mode UI.** External edits appear live with stale and order
  chips. deps: document-column, ui-primitives. Accept: a scene edits the file on disk.
- [x] `var-hints` **Inline var hints.** `--fg-dim` hint after the first assignment line.
  deps: code-editing. Accept: scene.
- [x] `column-actions` **Column actions.** Table column menu inserts a code cell (core
  rule 5). deps: outputs. Accept: a scene inserts one.
- [x] `long-run-notice` **Long-run notification.** Browser Notification when a long run
  finishes. deps: ws-client. Accept: test.
- [x] `nb-open` **`nb` (no args).** Starts the server if needed and opens the web UI for the
  current folder. deps: server-cmd, document-column. Accept: test of the URL it opens.
- [ ] `audit-web` **Audit the web app.** Work through `docs/brief.md` in the real app in
  both themes, by mouse and by keyboard alone, with a long notebook, long output and two
  windows. Compare every screen with `docs/wireframes/` and with the others. Fix what is
  small and clearly wrong, report the rest as follow-ups, and prune CLAUDE.md to 170 lines.
  deps: code-editing, markdown-cells, outputs, sandboxed-html, mode-line, minibuffer,
  theme-toggle, sidebar, follow-ui. Accept: each fix has a test or a scene, and what was
  tried is in the final message.

## Phase 5: Batteries v1

- [x] `pins` (spec) **Pins.** `pin="path"` rewrites the file after every run, including
  `nb run`; pin dialog shows the marker change. deps: nb-run, outputs.
  Accept: test of the rewrite, and a scene matches `v2Pins`.
- [x] `lineage-links` **Lineage links.** Store an `old_hash → new_hash` row in `lineage` when
  `reload` matches an edited cell, and for client `edit`s, so output history follows a
  cell. deps: none. Accept: test (#94).
- [x] `output-history` (spec) **Output history UI.** Step through and compare past outputs,
  restore the code that produced one. deps: lineage-links, outputs, code-editing.
  Accept: scene matches `v2History`.
- [x] `file-history` **File history.** Every autosave kept in SQLite; restore from the
  palette or `nb history`. deps: minibuffer, server-cmd. Accept: test of a restore.
- [x] `nb-check` **`nb check`.** Run top to bottom in a fresh kernel and compare output
  hashes with the live session. deps: nb-run. Accept: test.
- [x] `scratch` (spec) **Scratch.** Code from `nb attach` lands in a collapsed Scratch
  section; one key promotes an entry to a real cell. deps: document-column.
  Accept: test of promoting, and a scene.
- [x] `nb-attach` **`nb attach <file>`.** REPL on the live kernel; entries land in Scratch.
  deps: server-cmd, scratch. Accept: test that drives it over a pipe.
- [x] `nb-gc` **`nb gc` and pruning.** Keep the last N versions per lineage (`[tool.nb]`,
  default 20). Collect blobs no `output_data` row references and stale `.tmp-*` files
  left by a crashed writer (#75). deps: server-cmd, lineage-links. Accept: test.

## Hardening

- [x] `input-watch` **Input watching.** Watches start at `done`, so a change during a first
  run is missed: compare mtimes with the run start (#103). Refresh the watch set when a
  cell goes away, and ignore `set` after `close` (#104). Watch realpaths and re-arm when
  a folder is replaced (#105). Log the ignored-folders rule (#106). macOS drops events
  made just after a watch starts, as `NotebookFile` handles. deps: none.
  Accept: a test for each.
- [x] `kernel-reads` **Kernel read tracking.** `ReadTracker.importing` is shared by all
  threads, so a background import hides the cell's reads: keep it per thread (#62).
  Decide whether `+` modes on an existing file count as reads (#63). deps: none.
  Accept: a test for each.
- [ ] `format-edges` **Format edge cases.** A leading BOM hides the first marker: strip it,
  record it next to `eol`, write it back (#25). A blank `#\r\n` markdown line in a
  mixed-ending file is written back as `# #\r\n` (#42). Keep Jupytext titles and
  `[...]`/`{...}` options as raw text so those cells stay markdown (#46), and so
  `# %% skip setup` doesn't set `skip` (#47). deps: none. Accept: a test for each.
- [ ] `test-cleanup` **Tests that can't fail or can flake.** Force a check during a save in
  the back-to-back test (#90). Wait for the event in the follow-mode watcher test (#96).
  Use `test.skipIf` for the root-only blob test (#76). Pre-create the temp file in the
  `server.json` permissions test (#111). deps: none. Accept: each test fails when the
  code it covers is broken.
- [ ] `db-checks` **Database checks.** `PRAGMA journal_mode = WAL` can fail silently: read
  the mode back and say what to do (#39). `foreign_key_check` blames a migration for
  older violations: compare with those before the step (#72). deps: none.
  Accept: a test for each.
- [ ] `restart-freshness` **Freshness after a restart.** Outputs from a lost kernel still
  show `fresh`. Decide whether a restart or crash marks them `order`; record it in
  freshness.ts. deps: kernel-restart. Accept: test (#101).
- [ ] `csv-cap` **Cap DataFrame CSV.** `to_csv()` renders the whole frame on every display.
  Cap it or produce it lazily on export. deps: nb-export. Accept: test (#55).
- [ ] `matching-cost` **Bound matching cost.** `matchCells` scores every unpaired old/new
  pair. Benchmark a 300-cell all-edited notebook; if slow, limit pass 2 to a window.
  deps: none. Accept: benchmark or test (#51).

## Later

- [ ] Full-text search across projects (SQLite FTS5).
- [ ] `nb out <file> <cell> > fig.png` and `nb cp <cell>`.
- [ ] Data file previews in the Files tab with "load in new cell".
- [ ] Precise downstream marking from `ast` name analysis.

## Inbox

Review notes. The loop handles a note with the item it is tagged with. It sorts the
`[standalone]` ones into Bugs and `IDEAS.md`. Keep this section last.

- [restart-freshness] session.ts `Session.stopIdleKernel` also loses the kernel and leaves its
  outputs `fresh`. → Give an idle stop the same freshness as a restart or crash, with a test.
- [test-cleanup] packages/format/test/export.test.ts:108 The exported-iris test starts Python with pandas and matplotlib twice within Bun's default 5 s limit, and times out on a busy machine. → Give it a longer timeout.
- [test-cleanup] kernel/test_kernel.py:50 The 10 s socket timeout also covers a cell's first `import pandas`. The `FileReads` test that runs `import pandas as pd` and `pd.read_csv('b.csv')` timed out once here on uv 3.12, then passed on the next run. The cause is probably a cold import. → Give the tests that import pandas a longer timeout.
- [test-cleanup] kernel/kernel.py:446 No test notices if `user_code` stops resetting `interruptible` when it raises a held SIGINT. I moved the raise out of the `try` and all 103 kernel tests still passed. With a SIGINT on `result` and another inside `plt.close`, that broken version left both figures open, while the current code closes them. → Add a kernel test with a fake pyplot whose `close` raises SIGINT after a held one stopped the drawing. Assert that every figure is closed, only one `error` is sent and the next run ends as `ok`.
- [audit-web] CLAUDE.md:1 CLAUDE.md is now 262 lines, against its own ~170 limit. → Prune it during the audit as planned.
- [audit-web] packages/web/src/ui/ui.css:187 At 420px with `⌁ following editor`, `uv · py3.12` and `busy`, `nb` is cut to 7px in Operandi and the path can't be seen. With `venv · py3.12` both vanish, and the Operandi theme segment ends 7px past the content edge. → Let another segment give way or shorten in a narrow window, so that `nb` and a bit of the path stay.
- [audit-web] packages/web/src/ui/ui.css:198 `⌁ following editor` stays on after one outside save and takes 130px that never shrinks. At 520px the freshness text is cut mid-word. At 420px with a busy kernel only the `n` of `nb` shows, and path and freshness are gone. With a `venv` environment nothing on the left shows, and `☀ operandi` ends 7px past the content edge. The `mode-line-narrow` scene follows no editor, so it misses this. → Shorten or drop the editor label in a narrow window, and make that scene follow an editor.
- [audit-web] packages/web/src/ui/mode-line.tsx:16 A cut path loses its end, which is the notebook's file name, and nothing shows the full path. A deep path at 1280px ended in `analysis-of-the-iri…`. → Cut the folders first, or put the full path in a `title`.
- [audit-web] packages/web/src/app.css:29 The sticky alert can hide the focused cell completely. With the connection lost, I put a one-line cell at y 56.9–102.5, behind the alert at y 56–104. Shift-Tab then focused that cell and nothing scrolled. The alert also floats 56px down with cells above and below it, because Chrome counts the scroller's padding in `top: 0`. → Move the alert out of the scroller, or pin it to the window's top and set a matching `scroll-padding-top` on `.document`.
- [audit-web] packages/web/src/app.css:31 The "Lost the connection" alert sticks 56px below the top of the window, not at the top, because `.document`'s top padding offsets `top: 0`. Code shows above and below it and is cut off at its edges (`connection-lost-*.png`). AC 11 still holds. → Stick it to the window's top edge, or show it outside the scrolling column.
- [audit-web] packages/web/src/code-cell.tsx:79 Any `keyup` of Tab scrolls to the focused cell, even with Ctrl held. A simulated Ctrl+Tab keyup moved a page that was scrolled to its end from `scrollTop` 3691 to 28. I did not check in a real browser that switching back to the tab sends that keyup. → Ignore the keyup when Ctrl, Alt or Meta is held.
- [audit-web] packages/web/src/app.css:20 When a notice appears in the echo area, `.document` shrinks and can hide the line being typed. With a failed save, the focused cell spanned y 713–759 and the mode line moved up to y 726. The next key brings the line back. → Keep the focused editor's caret in view when the echo area grows.
- [audit-web] packages/web/src/code-cell.tsx:55 Opening time grows with the square of the cell count, as all editors mount at once. 400 three-line cells took about 0.7 s, 800 took 2.6 s and 1000 took 5 to 7 s. Typing stayed smooth. → Find what makes each mount slower than the last, or mount the editors off screen later.
- [audit-web] packages/web/src/app.css:77 The focus ring on the Scratch line has square corners and no offset, so it touches the triangle and the last letter (seen in a 1280px shot). `Button` has a 4px radius and a 1.5px offset. → Give the summary `--radius-control` and the same `outline-offset`.
- [test-cleanup] packages/web/test/scenes.ts:404 `document-column` checks `.cm-editor.cm-focused` once without waiting. The engineer saw this fail a shots run with "not in the page", and says CodeMirror adds the class on a short timer. I did not reproduce it. → Wait for `.cm-editor.cm-focused` before that loop's `expectStyle`.
- [test-cleanup] packages/cli/src/attach.ts:100 No test notices if the last entry is interrupted and the exit code is still 0: `await run(); return 0;` passes all the attach tests. Two other breaks also pass: line 59 returning true after refused code, and `keep` keeping every message. → Send SIGINT during a piped entry that only the end of the input completes, and expect exit code 1. For line 59, send SIGTERM while a terminal's code is queued.
- [audit-web] packages/web/src/scratch.tsx:36 An entry can now also go away because its run was dropped from the queue, but `Entry`'s cleanup assumes that it was promoted. If its `promote ↑` has focus, focus moves into the notebook's last cell, where the next key would edit it. I read this in the code and did not run it. → Move focus to that cell only for an entry that was promoted, and fix the comment.
- [test-cleanup] packages/web/test/scenes.ts:405 The unwaited `.cm-editor.cm-focused` check failed `document-column-operandi` in 2 of 6 shots runs here, the first on unchanged code. → Wait for the class, as the existing note says.
- [csv-cap] packages/web/src/outputs.tsx:118 A very wide frame shows no values, as only whole rows in the first 256 KiB are drawn. I ran a 100×20,000 float frame: 20,000 headers, no rows, and a 1.3 s freeze. A 2×60,000 frame showed only `… more rows`, without a header. → When capping the CSV, limit its columns too, or show the frame's plain text if no whole row fits.
- [audit-web] packages/web/src/ui/ui.css:309 `.dialog-command` doesn't wrap, so at 340px a pin with a size shows `writes: # %% pin="figures/cell-3.svg" pin` and the rest is cut off (shots/pin-states-*.png). Typing a size then seems to change nothing, though DESIGN.md says the dialog always shows the file change. → Let the line wrap.
- [test-cleanup] packages/server/src/session/session.ts:977 No test notices if the condition becomes `if (true)`, which makes a synced pin's chip go stale during every re-run. The comment above it says this must not happen. → Re-run a fresh, synced cell and expect no `pins` broadcast.
- [test-cleanup] kernel/kernel.py:687 No test notices if `draw_pin` draws outside `user_code()`, where Ctrl-C can't stop it. The present test raises KeyboardInterrupt from a fake `savefig` instead of sending a signal. A real SIGINT does work today: I tried it. → Send SIGINT while the pin is drawn, and expect `interrupted` and the old file.
- [test-cleanup] packages/web/test/scenes.ts:825 `outputs-images-operandi` failed once in five shots runs, as the button still said `copied` when the 2 s wait ended → Wait longer for the label to change back.
- [audit-web] packages/web/src/outputs.tsx:147 With only `allow-scripts`, a link in an HTML output replaces the output inside its frame, and `target=_blank` links and downloads do nothing. I inferred this from the sandbox rules and did not reproduce it. → Decide whether to add `allow-popups allow-popups-to-escape-sandbox` with a `<base target="_blank">`.
- [audit-web] packages/web/src/outputs.tsx:155 In Vivendi, HTML that sets a background but no text color, such as pandas Styler's `highlight_max`, would show white text on yellow. Inferred, not reproduced. → Decide whether HTML outputs follow the theme or always sit on a white page.
- [audit-web] packages/web/src/outputs.tsx:147 A normal link to another site should open inside the frame, in place of the output, and many sites refuse to be framed. Opening tabs is left out on purpose, but losing the output isn't mentioned (from reading the code, not tried). → Decide what a click on an outside link does.
- [audit-web] packages/web/src/outputs.tsx:147 The Inbox note "Decide what a click on an outside link does" is settled by this item → delete it. The `allow-popups` note at the same line remains for the owner.
- [audit-web] packages/web/src/commands.ts:56 `keysOf` reads `event.key`, so on a non-Latin layout ⌘K would read as `⌘Л` and match nothing. I inferred this from the code and did not reproduce it. → For letters, fall back to `event.code` (`KeyK`, `KeyP`), as CodeMirror does with key codes.
- [audit-web] packages/web/src/status.tsx:101 `focusedCell` also counts focus inside `.outputs`. So ⇧↵ on a button in a cell's outputs, such as copy or `Install <package>`, would run the cell instead of pressing the button. I inferred this from the code and did not try it. → Decide whether ⇧↵ should run the cell only from its editor, and test it on an output's button.
- [audit-web] packages/web/src/ui/ui.css:182 The self-hosted font subsets lack ⌘ (U+2318), ⇧ (U+21E7) and ↵ (U+21B5). In `.minibuffer-option-keys` they are drawn in Menlo. In `.echo-hints` they come from Lucida Grande and SF. I checked this with CSS.getPlatformFontsForNode. In the 1280px shots, ⇧ in `⇧↵` and `⌘⇧P` is about half the height of the P, and other systems will show other fallbacks. → Choose one fallback for these three glyphs that matches the code font, or subset them in, and check them with `expectFont`.
- [audit-web] packages/web/src/status.tsx:64 ⇧↵ pressed on a focused output button such as `copy` runs the cell and does not press the button. Reproduced: focusing cell 2's `copy` and pressing Shift+Enter sent `{type:"run",cellIds:["c3"]}`. AC 2 allows it, since the outputs count as the cell. → Decide whether ⇧↵ on a button should press the button, and if so, run commands by key only from the editor.
- [audit-web] packages/web/src/outputs.tsx:33 A run of a cell started by another client, or after an outside save, replaces its outputs. If focus was on one of their buttons (`copy`, `pin…`), it falls to `body`. `leaveOutputs` only covers runs this client sends. I inferred this from the reviewer's reproduction and did not run it. → When the outputs that hold focus are replaced, move focus to the cell's editor, and add a scene step that runs the cell from a second socket.
- [audit-web] packages/web/src/outputs.tsx:33 When another client or an outside save runs a cell, its outputs are replaced. If focus was on one of their buttons, it falls to `body`. `leaveOutputs` only covers runs this client sends. The engineer reported this and I did not reproduce it. → When outputs that hold focus are replaced, move focus to the cell's editor, and add a scene step that runs the cell from a second socket.
- [audit-web] packages/web/src/prose-cell.tsx:20 The caret goes to the same screen height in the source, which is taller than the rendered text. In a cell of 30 one-line paragraphs, a click on paragraph 24 puts the caret in paragraph 16. → Map the clicked block to its source line, e.g. from the `raw` lengths of marked's tokens, and scroll so that this line stays under the pointer.
- [test-cleanup] packages/web/test/scenes.ts:352 `document-column-operandi` failed once on unchanged code with ".cm-editor.cm-focused: not in the page". `expectStyle` doesn't wait, and CodeMirror seems to add that class shortly after focus. The line is older than this change. → Wait for `.cm-focused` before checking its style.
- [audit-web] packages/web/src/prose-cell.tsx:18 The caret goes to the click's place on the screen, but the source and the rendered text have different heights. In long cells this drifts: in a cell of 20 paragraphs, a click on paragraph 14 opened at 12. With headings, lists and tables, it opened 3 to 5 sections away. → Map the clicked block to its source line, for example from the lengths of `marked`'s tokens, and keep that line under the pointer.
- [audit-web] packages/web/src/prose-cell.tsx:45 Esc focuses the cell without `preventScroll`, so a tall cell whose top is in view jumps. The page went from scroll 0 to 124 in a scene. → Focus it with `preventScroll`, and scroll only if the place being edited has left the window.
- [test-cleanup] BACKLOG.md Inbox: the two `[test-cleanup]` notes on `scenes.ts:352` and `scenes.ts:404` ask for the wait this change adds to `document-column`. → Delete both notes when this merges. Don't do the work again.
- [test-cleanup] BACKLOG.md Inbox: the two `[test-cleanup]` notes on `scenes.ts:404` and `scenes.ts:405` ask for the `.cm-focused` wait this change adds at `scenes.ts:409`. → Delete both notes when this merges. Don't do the work again.
- [test-cleanup] BACKLOG.md:1019 and BACKLOG.md:1022 These two notes ask for the `.cm-focused` wait. This change adds it at `scenes.ts:409`, and the merge kept it. → Delete both notes when this merges. Don't do the work again.
- [audit-web] BACKLOG.md:1032 The note that `keysOf` reads only `event.key` is settled by `shortcut-non-latin-layout` → delete it.
- [audit-web] packages/web/src/theme.ts:29 ⌘⇧T is "reopen closed tab" in Chrome, Safari and Firefox, and Chrome reserves it, so in a normal tab the page probably never receives it. I inferred this and did not try it in a real browser. → Try ⌘⇧T in a real Chrome tab, and if the browser takes it, choose another shortcut and update DESIGN.md, the brief and the wireframe to match.
- [audit-web] packages/web/src/theme.ts:30 Chrome and Safari use ⌘⇧T (Ctrl+Shift+T elsewhere) to reopen a closed tab. Chromium lists that shortcut as reserved, so a real browser window probably never passes it to the page. The `theme-toggle` scene sends its keys through CDP `Input.dispatchKeyEvent`, which skips the browser's own shortcuts, so it cannot catch this. I did not try it in a real window. → Press ⌘⇧T in a normal Chrome and Safari window. If the page never sees it, pick another key and update DESIGN.md, docs/brief.md and v2Minibuffer to match.
- [audit-web] packages/server/src/files.ts:11 A single unreadable subfolder fails the whole listing. Examples are a root-owned `pgdata/` or a folder with mode 000. Files and Packages then both show only the error, though the dependencies could still be read. AC 8 asks for this, so it is not a bug in this change. → Decide whether an unreadable subfolder should be skipped or noted, so the rest still lists.
- [audit-web] packages/web/src/app.css:99 Typing the first key in a fresh cell adds the chip's margin above that cell. The cell being typed in drops about 23px (probe: `.cell-code[data-cell=c2]` top went from 184.8 to 208.0). Running it moves it back up. Chrome's scroll anchoring does not offset a shift below its anchor, and it does not run at scrollTop 0. An outside save shifts every cell that newly gets a chip in the same way. → Decide whether to reserve room for the chip in every code cell's gap, or to accept the shift and log it in the decisions log.
- [audit-web] packages/web/src/app.css:99 The bigger top margin only applies when the cell comes after a `.cell` or `.outputs`. When the notebook is closed and the first code cell is stale or out of order, `p[role="alert"]` sits right above it. The chip then rises about 8px into the sticky alert, which covers part of it. → Give `[role="alert"] + .cell-code:has(> .chip)` the same room above, or check that case in a scene with the closed alert.
- [audit-web] packages/web/src/app.css:99 The cell you are typing in drops 22px on your first keystroke, because its new `◆ stale` chip adds that margin above it. v2Notebook also puts the chip in the flow, so this matches the wireframe. Nobody has checked how it feels in a long notebook scrolled to that cell. → Try it in the audit with a scrolled notebook. If the jump is jarring, decide whether the chip should take room only when the cell isn't focused, or keep its space at all times.
- [audit-web] packages/web/src/app.css:99 The first key typed in a fresh cell adds the chip's margin, so the cell and its caret move down about 23px. A run then moves it back up. An outside save does the same to every cell below the change. Reproduced at 1280px with the page scrolled to the top: c3's top moved 23.19px after one key. v2Notebook also gives only chipped cells a chip row, so this matches the wireframe. → Decide whether to keep the chip row's space on cells that ran, or log the shift as accepted.
- [audit-web] packages/web/src/app.tsx:98 A screen reader announces the chip as plain "order" or "stale" before the editor. Nothing ties the chip to the cell, and the bare word means little. I did not test this with a screen reader. → Give the chip a full label such as "out of order", or link it to the editor with aria-describedby.
- [audit-web] packages/web/src/outputs.tsx:361 Each column of a table with menus is a Tab stop, so tabbing through a notebook passes every header of every frame (a 40-column frame adds 40 stops). → Give the header row one Tab stop and move between columns with the arrow keys.
- [audit-web] CLAUDE.md:178 v2Minibuffer shows `ACTING ON · cell 2 · column petal_length` with `Plot histogram of petal_length` and `Plot petal_length against…`. This change leaves those actions out of the minibuffer, and the CLAUDE.md decision entry says so. The UI rule says every action is reachable from the minibuffer. → List the column actions in the minibuffer when focus is on a column's button, or confirm the departure in the audit.
- [audit-web] packages/web/src/ui/minibuffer.tsx:68 v2Minibuffer draws `Plot` in bold in both column actions. No option bolds anything, and DESIGN.md doesn't say why the wireframe does. → Decide what the bold means, such as the matched text or the verb, and either do it or log it as a departure.
- [audit-web] packages/web/test/shots.ts:85 Shots load the app only through Vite's dev proxy, so no browser check covers the page the nb server serves. → Load at least one scene from the nb server's own page with a built `packages/web/dist`.
- [audit-web] CLAUDE.md:1 the file is 236 lines against its ~170 target → prune it as that item already plans.
- [test-cleanup] packages/web/test/shots.ts:60 `while (view.url.includes("token=") || view.loading)` has no deadline. A token page that never moves on hangs the shots run instead of failing it. → Bound the wait and fail with a message naming the scene.
- [test-cleanup] packages/server/test/inputs.test.ts "a replaced folder is watched again once a run starts" I removed the re-arm line from `check` and this test still passes on macOS, where a folder watch follows the path. It can fail only on Linux CI (ubuntu-latest). → Make it fail on both platforms, or say in the test that only Linux can catch it.
