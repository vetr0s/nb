"""nb kernel: one Python process per notebook, standard library only.

The server spawns it as `<project>/.venv/bin/python kernel.py` with a pipe on
fd 3. Both directions carry newline-delimited JSON on that pipe, never on
stdout, so user prints cannot corrupt the protocol. Message types are defined
in packages/protocol. Interrupt is SIGINT; restart is a respawn.

SIGINT raises KeyboardInterrupt only while user code runs (the cell, its
value's reprs, figure rendering), so the kernel's own bookkeeping and the
closing `done` can't be cut short. One that lands between two such stretches
of a run is held and raised at the start of the next. While idle, before a
run's first stretch or after its last, it has no effect on any run. One that
lands while the main thread is writing a message is held until the line is
written, so the pipe never carries half a message.
A SIGINT before the handler is installed ends the process. So the kernel sends
`ready` after that, and the server sends no code earlier. Each run sends
`started` once SIGINT can interrupt it, just before its code runs. The server
holds an interrupt until then, as an earlier SIGINT would be lost.

A run reads no requests. So fd 3 raises SIGIO when it has news, and a run whose
server hung up ends the process at once, as the SIGKILL of a stop would. A
thread would make each fork in a cell warn. Idle, the kernel reads EOF and
exits normally, so a cell's atexit handlers still run.
SIGIO cuts a blocked system call short, as SIGINT does, so a cell that waits on
a socket or a subprocess ends too. Python retries its own calls after the
handler. A C extension that retries one itself runs on until it returns.

Streams: each run starts with the kernel's own sys.stdout and sys.stderr. Their
writes are queued and neighbours of one stream are sent as one `stream`
message: before any other message, on `flush()`, at STREAM_LIMIT characters,
or by a thread after STREAM_DELAY seconds. stdin is empty, so `input()` raises
EOFError.

A cell's signal handler can raise at almost any point of a send on the main
thread. So everything stays queued until it is written, each change to the
queue is one step, and the next send goes on where the last one stopped. The
flusher thread lives only while text waits and is ended before a fork, because
Python warns about a fork in a process with threads.

Every request gets an answer: `execute` always ends with `done`, `complete`,
`inspect` and `globals` always get their `*_reply` (empty when anything goes
wrong), and a line that is not a valid request (including one without a string
`exec_id` or `req_id`) gets an `error` with `exec_id: null`. Completion,
inspection and the list of globals never run user code.
Completion after a `.` on an exact pandas DataFrame also offers each column
label that is an exact str, an identifier and not a keyword. Help shows an
annotation only if it is an exact str, shown as written, a class whose
metaclass is exactly `type`, or None, as any other's repr is user code. On
Python 3.14+ annotations are read as text, so none is evaluated.

Imports: Python puts the folder of this file first on sys.path. Before the
first request the kernel replaces it with the starting directory, which is the
project folder, so cells can import the project's modules. Every standard
module the kernel needs is loaded by then, so a project file of the same name
(`queue.py`) can't break it. A cell that imports such a name gets the standard
module. With PYTHONSAFEPATH set, Python adds no folder and neither does nb.

File reads: while a cell runs, every file it opens for reading through
`open`, `io.open` (and so pathlib) or a pandas `read_*` function is recorded
by absolute path, and the list goes out in `done` as `reads`. Only paths that
exist are kept, so URLs, SQL and inline text passed to pandas are ignored.
Reads made while a module imports in the same thread (config, fonts, time
zones), files under the Python installation (sys.prefix and friends, and their
real paths) and /proc, /sys and /dev are not data and are left out. Of the
`+` modes only `r+` reads, as `w+` and `x+` start empty and `a+` at the end.
The files it opens for writing through `open`, moves onto with `os.rename` or
`os.replace`, or writes with pandas' `to_parquet` or `to_hdf`, which skip
`open`, go out as `writes` by the same rules, if there are any, so a cell's
own write doesn't make it stale. The kernel's own blobs and pins are not.
pandas is wrapped when a cell imports it; the kernel never imports it.
The files of the modules that a cell's own `import` statements name, and of
the submodules a `from` import names, go out as `imports` by the same rules,
whether this run loaded them or an earlier one did. Each time a .py loads, by
any import or a reload, its inode, size and mtime are taken just before and
kept for the kernel's life. A file that differs at the run's end, or is gone,
is also in `old_imports`: the cell ran code that the file no longer has.

Variables: after each run (before `done`) a `vars` message lists the globals
that are new or whose type, identity or summary changed, for the inline hints.
It also lists every name the cell's top-level `=` statements bound, if they all
ran, so a cell that rebinds a name to the same object still gets its hint.
Names starting with `_`, modules, functions and classes are left out.
Summaries are short and never call user code: a shape and dtype for numpy
arrays and pandas objects, `len N` for built-in containers, a clipped repr
for built-in scalars and strings, and nothing for other objects. A reported
global that was deleted, or can no longer be shown, is listed in `removed`.
A `globals` request lists the globals but the names and kinds left out above,
each by its type, with the shape of an exact numpy array or pandas DataFrame,
and a DataFrame's columns and dtypes. A column label that isn't a plain
built-in value is shown by its type, so no repr runs.

Rich output: a cell's value is sent as every representation it offers
(`_repr_html_`, `_repr_svg_`, `_repr_png_`, CSV of a pandas DataFrame's first
rows and columns with the frame's shape, and always text/plain), and matplotlib
figures still open at the end of a run are sent as PNG `display` messages and
closed. matplotlib uses the Agg backend. A frame's CSV keeps only the rows that
fit in CSV_BYTES, and writes a missing value as NaN. If it holds only part of
the frame, it says how many rows it kept, and a hash of all of the frame follows
if that is quick to make (HASH_CELLS). Numbers are hashed by pandas' own hashing,
which a frame that pandas has imported can reach, and other values by their text,
so only if each is a scalar, a date or an object with the default repr, or a
list or tuple of those (quick_text).
Binary data, and text over TEXT_INLINE_LIMIT bytes, is written to the blob
directory (`$NB_BLOB_DIR`, default `.nb/blobs` under the starting directory)
as `<sha256>`, and the message carries the hash.

Pins: an `execute` with a `pin` writes a file once the run has ended as `ok`.
The extension says what goes into it: the last figure, the SVG or PNG of the
cell's value, or the CSV of all of its DataFrame. The figure is drawn again for
it, and what that prints is dropped, as drawing it for the page has printed it.
The path starts at the starting directory. A file that can't be written
doesn't fail the run: `done` then says why in `pin_error`.
"""

import _thread
import ast
import base64
import builtins
import contextlib
import datetime
import fcntl
import functools
import hashlib
import importlib.machinery
import inspect
import io
import itertools
import json
import keyword
import linecache
import os
import queue
import re
import select
import signal
import sys
import tempfile
import threading
import traceback
import types
import warnings
from os import replace  # by name, so the kernel's own blobs and pins aren't recorded as the cell's writes
from time import sleep  # by name, so a cell that patches time.sleep can't reach end_flusher

# Sources are named by run, not by cell: cells move, and a function defined in
# an earlier run must still show the source of that run.
RUN_PREFIX = "<run-"
# This file, as its frames name it, so tracebacks can leave them out.
KERNEL_FILE = inspect.currentframe().f_code.co_filename
TEXT_INLINE_LIMIT = 256 * 1024
# A frame's CSV has at most its first rows and columns, and FRAME_SHAPE tells the page whether it has more. As in packages/protocol.
CSV_ROWS, CSV_COLUMNS, CSV_BYTES = 1000, 100, 256 * 1024
FRAME_SHAPE, CSV_KEPT, FRAME_HASH = "application/vnd.nb.shape", "application/vnd.nb.csv-rows", "application/vnd.nb.frame-hash"
# A cut frame is hashed only if that is quick, under 0.3 s at each cap here: a value that isn't a number takes a
# str(), up to 150 times a number's time for a Timestamp, and a column 1,000 times. HASH_CHARS caps their text.
HASH_CELLS, HASH_COLUMNS, HASH_TEXTS, HASH_CHARS = 1_000_000, 1_000, 100_000, 16_000_000
# Types whose str() is quick, as is the default repr. Only those, alone or in a list or tuple, get a frame hashed.
PLAIN =(str, int, float, complex, type(None), datetime.date, datetime.time, datetime.timedelta)
NUMBERS = "biufcmM"  # the dtype kinds that pandas hashes as numbers
# A memory address, as `nb check` leaves it out. Without its `\b`, which makes a search of HASH_CHARS 40 times slower.
ADDRESS = re.compile(r"at 0x[0-9a-f]+")
SUMMARY_LIMIT = 60
STREAM_DELAY = 0.05  # seconds a write may wait for others to join its message
STREAM_LIMIT = 64 * 1024  # characters that are sent without waiting
# Standard modules that Python imports only to format certain errors or to parse non-ASCII names.
LATE_MODULES = ("_colorize", "difflib", "importlib.resources.readers", "unicodedata")


class Channel:
    """The fd 3 pipe: one JSON object per line in each direction."""

    def __init__(self):
        # fd 3 may be a socket, which cannot be opened "r+", so read and write separately.
        # Invalid UTF-8 becomes U+FFFD and then fails as invalid JSON, not a crash.
        self.rx = os.fdopen(3, "r", encoding="utf-8", errors="replace")
        self.tx = os.dup(3)
        # Threads must not interleave lines. Reentrant, because a signal handler
        # or a __del__ can print in the middle of a send.
        self.lock = threading.RLock()
        # True while the main thread sends or queues, so SIGINT waits for it to end.
        self.main_sending = False
        # What to send next, in order: ((exec_id, name), text), or (None, (line, sent))
        # where `sent` lists how many bytes of the line each write took.
        self.queue = []
        self.queued_text = 0  # characters of stream text in the queue
        self.text_limit = STREAM_LIMIT
        self.draining = False
        self.flusher = None  # while a flusher thread waits: the queue whose put ends its wait
        self.wrap_forks()
        os.register_at_fork(before=self.before_fork, after_in_parent=self.lock.release,
                            after_in_child=self.after_fork_in_child)

    def send(self, msg):
        """Send a message, after the stream text queued before it."""
        self.hold(self.queue_and_drain, encode_line(msg))

    def flush(self):
        self.hold(self.drain)

    def watch_hangup(self):
        """Have fd 3 raise SIGIO in this process when a request or a hang-up arrives."""
        fcntl.fcntl(3, fcntl.F_SETOWN, os.getpid())
        fcntl.fcntl(3, fcntl.F_SETFL, fcntl.fcntl(3, fcntl.F_GETFL) | os.O_ASYNC)

    def hung_up(self):
        """True once the server's end of fd 3 is closed, even with requests left unread."""
        poll = select.poll()  # one per call, as a signal handler may call this inside another call
        poll.register(3, select.POLLIN)
        return any(events & select.POLLHUP for _, events in poll.poll(0))

    def hold(self, action, *args):
        """Call `action` under the lock. A SIGINT waits until it is over."""
        main = threading.get_ident() == threading.main_thread().ident
        outer = self.main_sending
        try:
            if main:
                self.main_sending = True
            with self.lock:
                return action(*args)
        finally:
            if main:
                self.main_sending = outer

    # ── call these through hold ──────────────────────────────────────────────

    def queue_and_drain(self, line):
        self.queue.append((None, (line, [])))
        self.drain()

    def queue_text(self, kernel, name, text):
        """Queue stream text for the current run. False when no cell is running:
        read under the lock, so no text can follow its run's `done`."""
        exec_id = kernel.exec_id
        if exec_id is None:
            return False
        if self.flusher is None and self.text_limit:
            self.start_flusher()  # before the append, so no text is left waiting without it
        self.queue.append(((exec_id, name), text))
        self.queued_text += len(text)
        if self.flusher is None or self.queued_text >= self.text_limit:
            self.drain()
        return True

    def drain(self):
        if self.draining:
            return  # called from a signal handler: the drain it interrupted sends the rest
        try:
            self.draining = True
            # Held, as SIGIO comes each time the server makes room, and would cut a long write into thousands.
            signal.pthread_sigmask(signal.SIG_BLOCK, [signal.SIGIO])
            while self.queue:
                stream, item = self.queue[0]
                if stream is not None:
                    texts = [text for _, text in itertools.takewhile(lambda entry: entry[0] == stream, self.queue)]
                    exec_id, name = stream
                    line = encode_line({"type": "stream", "exec_id": exec_id, "name": name, "text": "".join(texts)})
                    self.queue[:len(texts)] = [(None, (line, []))]
                    continue
                line, sent = item
                while sum(sent) < len(line):
                    # extend and map run in C, so no handler can raise between a write and its count.
                    sent.extend(map(os.write, [self.tx], [line[sum(sent):]]))
                del self.queue[0]
            self.queued_text = 0
        finally:
            self.draining = False  # first, as a cell's signal handler may raise in the calls below
            if threading.get_ident() == threading.main_thread().ident:  # the flusher blocks every signal
                signal.pthread_sigmask(signal.SIG_UNBLOCK, [signal.SIGIO])

    def start_flusher(self):
        hurry = queue.SimpleQueue()  # its put is safe in a signal handler
        try:
            # Not a threading.Thread: a cell that lists or joins every thread must not see it.
            _thread.start_new_thread(self.flush_soon, (hurry,))
            self.flusher = hurry
        except RuntimeError as e:
            # No thread left on this system: the text is sent at once instead.
            if e.__traceback__.tb_next is not None:
                raise  # it came from the cell's signal handler

    # ── flusher thread and forks ─────────────────────────────────────────────

    def flush_soon(self, hurry):
        """Send queued text soon after it is written, while the cell still runs."""
        signal.pthread_sigmask(signal.SIG_BLOCK, signal.valid_signals())  # they are for the main thread
        with contextlib.suppress(queue.Empty):
            hurry.get(timeout=STREAM_DELAY)
        with self.lock:
            self.flusher = None
            try:
                self.drain()
            except OSError:
                self.text_limit = 0  # the server is gone: the cell's next write fails and ends the run

    def wrap_forks(self):
        """Make os.fork and os.forkpty call end_flusher first. An at-fork hook can't
        wait for it: Python drops what a signal handler raises in a hook."""
        for name in ("fork", "forkpty"):
            # Each next() calls end_flusher, then the real function. A Python wrapper
            # would add a frame, and Python's fork warning would name it, not the cell.
            calls = itertools.starmap(getattr(os, name), iter(self.end_flusher, None))
            setattr(os, name, functools.partial(next, calls))

    def end_flusher(self):
        """Let the flusher send its text now and end. Returns the arguments for the fork."""
        flusher = self.flusher
        if flusher is not None:
            flusher.put(None)
            for _ in range(100):  # not forever: a handler that forks may have interrupted a send
                if self.flusher is not flusher:
                    break
                sleep(0.001)
        # shortcut: a guess at how long the thread takes to exit, join it once Python 3.13 is the minimum.
        sleep(0.001)
        return ()

    def before_fork(self):
        self.flush()
        self.lock.acquire()

    def after_fork_in_child(self):
        self.queue.clear()  # the parent sends these
        self.flusher = None  # threads aren't copied
        self.text_limit = 0  # send each write at once: a child can end without a flush
        self.lock.release()


def encode_line(msg):
    return (json.dumps(msg) + "\n").encode()


class StreamWriter(io.TextIOBase):
    """Stands in for sys.stdout/stderr and turns writes into `stream` messages."""

    def __init__(self, kernel, name):
        self.kernel = kernel
        self.name = name

    @property
    def encoding(self):
        return "utf-8"

    def writable(self):
        return True

    def write(self, text):
        if not isinstance(text, str):
            raise TypeError(f"write() argument must be str, not {type(text).__name__}")
        # Not by rebinding sys.stdout and sys.stderr, as a log handler keeps the one it was made with.
        dropped = self.kernel.drawing_pin and threading.get_ident() == threading.main_thread().ident
        if text and not dropped:
            if not self.kernel.chan.hold(self.kernel.chan.queue_text, self.kernel, self.name, text):
                # Output from a background thread after its run ended: keep it off the pipe.
                getattr(sys, f"__{self.name}__").write(text)
            self.kernel.raise_held_interrupt()
        return len(text)

    def flush(self):
        self.kernel.chan.flush()
        self.kernel.raise_held_interrupt()


class BlobStore:
    """Content-addressed files: each blob is written once, as `<dir>/<sha256>`."""

    def __init__(self, path):
        self.path = path

    def put(self, data):
        digest = hashlib.sha256(data).hexdigest()
        target = os.path.join(self.path, digest)
        try:
            os.utime(target)  # `nb gc` spares new files, as the server may not have recorded this one yet
        except OSError:
            # `.nb` gets its own step: makedirs applies the mode only to the last folder.
            os.makedirs(os.path.dirname(self.path), mode=0o700, exist_ok=True)
            os.makedirs(self.path, exist_ok=True)
            # Write a temp file and rename it, so a reader never sees half a blob.
            fd, tmp = tempfile.mkstemp(dir=self.path, prefix=".tmp-")
            try:
                with os.fdopen(fd, "wb") as f:
                    f.write(data)
                replace(tmp, target)
            except BaseException:
                os.unlink(tmp)
                raise
        return digest


# pandas readers whose first argument is not a file path.
PANDAS_NOT_FILES = {"read_sql", "read_sql_query", "read_sql_table", "read_clipboard", "read_gbq"}
# DataFrame and Series writers that write from native code, not through `open`: pyarrow and PyTables.
PANDAS_NATIVE_WRITERS = ("to_parquet", "to_hdf")
# Keyword names pandas readers and writers use for their path argument.
PANDAS_PATH_KWARGS = ("filepath_or_buffer", "path_or_buf", "path_or_buffer", "path", "io")


# The kernel's own wrappers, so help shows what each wraps. A user's function can copy any mark set on one.
WRAPPERS = set()


class ReadTracker:
    """Records the files a running cell reads and writes, for `done.reads` and `done.writes`."""

    def __init__(self, kernel):
        self.kernel = kernel
        self.paths = {}  # an ordered set
        self.writes = {}
        self.imports = {}
        self.looks = {}  # module file -> its `look` just before its last load, for the kernel's life
        self.importing = threading.local()  # `depth`: `import` statements in progress in this thread
        prefixes = {sys.prefix, sys.base_prefix, sys.exec_prefix, sys.base_exec_prefix}
        # Both forms: Homebrew's prefix is a symlink, and its library files open by their real path.
        installed = tuple(os.path.join(form(p), "") for p in prefixes if p
                          for form in (os.path.abspath, os.path.realpath))
        # Kernel interfaces libraries read for CPU counts and the like: never data.
        self.ignored = installed + ("/proc/", "/sys/", "/dev/")

    def install(self):
        real_open = io.open

        @functools.wraps(real_open)
        def tracked_open(file, mode="r", *args, **kwargs):
            handle = real_open(file, mode, *args, **kwargs)
            if isinstance(mode, str) and "r" in mode:
                self.record(file)
            if isinstance(mode, str) and any(c in mode for c in "wax+"):
                self.record(file, self.writes)
            return handle

        # pathlib calls io.open, cells call the builtin; they are the same function.
        builtins.open = io.open = tracked_open
        # pathlib and shutil.move call these too.
        os.rename, os.replace = self.wrap_move(os.rename), self.wrap_move(os.replace)
        WRAPPERS.update((tracked_open, os.rename, os.replace))

        real_import = builtins.__import__

        def tracked_import(name, globals=None, locals=None, fromlist=(), level=0):
            depth = getattr(self.importing, "depth", 0)
            self.importing.depth = depth + 1
            try:
                module = real_import(name, globals, locals, fromlist, level)
            finally:
                self.importing.depth = depth
            if level == 0 and name.partition(".")[0] == "pandas":
                self.wrap_pandas()
            if level == 0 and depth == 0 and globals is self.kernel.ns:  # a cell's own statement
                self.record_import(name, fromlist)
            return module

        builtins.__import__ = tracked_import
        # Every load of a .py runs this: an `import` at any depth, `importlib.import_module`, a reload.
        real_exec_module = importlib.machinery.SourceFileLoader.exec_module

        @functools.wraps(real_exec_module)
        def tracked_exec_module(loader, module):
            path = os.path.abspath(loader.path)
            before = look(path)
            real_exec_module(loader, module)
            if not path.startswith(self.ignored):
                self.looks[path] = before

        importlib.machinery.SourceFileLoader.exec_module = tracked_exec_module
        WRAPPERS.add(tracked_exec_module)

    def wrap_move(self, move):
        @functools.wraps(move)
        def tracked_move(src, dst, **kwargs):
            move(src, dst, **kwargs)
            if kwargs.get("dst_dir_fd") is None:  # else `dst` doesn't start at the working folder
                self.record(dst, self.writes)

        return tracked_move

    def wrap_pandas(self):
        """Wrap pandas' top-level read_* functions and its native writers, once
        each. Safe to call again, e.g. while pandas is still importing itself."""
        try:
            pd = sys.modules.get("pandas")
            if pd is None:
                return
            for name, func in list(vars(pd).items()):
                if name.startswith("read_") and name not in PANDAS_NOT_FILES:
                    self.wrap_pandas_function(pd, name, func, args_before=0, paths=self.paths)
            for owner in (getattr(pd, "DataFrame", None), getattr(pd, "Series", None)):
                for name in PANDAS_NATIVE_WRITERS:
                    self.wrap_pandas_function(owner, name, getattr(owner, name, None), args_before=1, paths=self.writes)
        except Exception:
            pass  # tracking must never break a cell or an import

    def wrap_pandas_function(self, owner, name, func, args_before, paths):
        """Make `owner.name` record its path argument, which follows `args_before` others, in `paths`."""
        if not callable(func) or func in WRAPPERS:
            return

        @functools.wraps(func)
        def tracked(*args, **kwargs):
            result = func(*args, **kwargs)
            given = args[args_before:]
            source = given[0] if given else next((kwargs[k] for k in PANDAS_PATH_KWARGS if k in kwargs), None)
            if source is not None:
                self.record(source, paths, expand=True)
            return result

        WRAPPERS.add(tracked)
        setattr(owner, name, tracked)

    def record(self, file, paths=None, expand=False):
        """Remember a path read during a run, or written if `paths` is `writes`.
        `expand` expands a leading ~, as pandas does and `open` doesn't.
        Anything else (a file descriptor, a buffer, a URL, a path that doesn't
        exist, a read during an import in the same thread or under the Python
        installation, a read from a thread after the run ended) is ignored."""
        if self.kernel.exec_id is None or getattr(self.importing, "depth", 0) or isinstance(file, int):
            return
        try:
            path = os.fspath(file)
            if isinstance(path, bytes):
                path = os.fsdecode(path)
            path = os.path.abspath(os.path.expanduser(path) if expand else path)
            if os.path.exists(path) and not path.startswith(self.ignored):
                (self.paths if paths is None else paths)[path] = None
        except Exception:
            pass

    def record_import(self, name, fromlist):
        """Remember the files of `name` and of each `fromlist` entry that is a submodule, and how each looked if no load
        of it was seen. Only sys.modules and module dicts are read, so no user code runs."""
        try:
            for module in (name, *(f"{name}.{entry}" for entry in fromlist or () if isinstance(entry, str))):
                path = vars(sys.modules[module]).get("__file__") if module in sys.modules else None
                if isinstance(path, str) and os.path.abspath(path) in self.looks:  # kept even once the file is gone
                    self.imports[os.path.abspath(path)] = None
                elif isinstance(path, str):
                    self.record(path, self.imports)
            for path in self.imports:
                self.looks.setdefault(path, look(path))
        except Exception:
            pass  # tracking must never break an import

    def take(self):
        """The paths read, written and imported since the last call, and those imported whose file changed or went since
        the kernel first imported it. A written file renamed since, as a pin's temporary file is, is left out."""
        reads, writes = list(self.paths), [p for p in self.writes if os.path.exists(p)]
        imports = list(self.imports)
        old = [p for p in imports if look(p) != self.looks.get(p)]
        self.paths.clear()
        self.writes.clear()
        self.imports.clear()
        return reads, writes, imports, old


def look(path):
    """How a file is now, as a change to it changes this. None if it is gone."""
    try:
        stat = os.stat(path)
        return stat.st_ino, stat.st_size, stat.st_mtime_ns
    except OSError:
        return None


class PinError(Exception):
    """Why a pinned file was not written, and what to do."""


class Kernel:
    def __init__(self, chan, blobs):
        self.chan = chan
        self.blobs = blobs
        self.folder = os.getcwd()  # where pins start, as a cell can change its folder
        # Cells run in a real __main__ module, so pickle, typing and
        # `import __main__` see the cell's names, not the kernel's.
        main = types.ModuleType("__main__")
        main.__builtins__ = builtins
        sys.modules["__main__"] = main
        self.ns = main.__dict__
        self.exec_id = None
        self.runs = 0
        # name -> (id, type, summary) as last reported in `vars`.
        self.reported = {}
        self.assigned = set()  # names the run's top-level `=` statements bound, reported whatever their key
        self.reads = ReadTracker(self)
        self.stdout = StreamWriter(self, "stdout")
        self.stderr = StreamWriter(self, "stderr")
        self.interruptible = False  # True only while user code runs
        self.held_interrupt = False  # a SIGINT that arrived mid-write or outside user code
        self.drawing_pin = False  # True while what the main thread prints is dropped

    # ── interrupts ───────────────────────────────────────────────────────────

    def on_sigint(self, signum, frame):
        if self.chan.main_sending or not self.interruptible:
            self.held_interrupt = True
            return
        raise KeyboardInterrupt

    def raise_held_interrupt(self):
        """Raise a held SIGINT, once no write is in progress and user code runs."""
        if self.chan.main_sending:
            return  # a signal handler's print inside another write, which raises it
        if self.held_interrupt and self.interruptible and threading.current_thread() is threading.main_thread():
            self.held_interrupt = False
            raise KeyboardInterrupt

    @contextlib.contextmanager
    def user_code(self, first=False):
        """Mark a stretch of user code as interruptible. A SIGINT held since the
        run's last stretch is raised here. One held before its `first` is dropped."""
        try:
            self.interruptible = True
            if first:
                self.held_interrupt = False  # after the line above, so no SIGINT is held in between
            self.raise_held_interrupt()
            yield
        finally:
            self.interruptible = False

    def end_if_orphaned(self, *_):
        """End the process mid-run once the server is gone, as nothing could stop the run."""
        if self.exec_id is not None and self.chan.hung_up():
            os._exit(1)

    def serve(self):
        self.reads.install()
        signal.signal(signal.SIGINT, self.on_sigint)
        signal.signal(signal.SIGIO, self.end_if_orphaned)
        self.chan.watch_hangup()  # after the handler, as SIGIO ends a process by default on Linux
        self.chan.send({"type": "ready"})
        for line in self.chan.rx:
            if not line.strip():
                continue
            msg = self.read(line)
            if msg is None:
                continue
            kind = msg.get("type")
            if kind == "shutdown":
                return
            try:
                self.dispatch(kind, msg)
            except KeyboardInterrupt:
                # Only possible in the few instructions after user code ends;
                # the run already got its done, and the kernel keeps its state.
                self.interruptible = False

    def dispatch(self, kind, msg):
        if kind == "execute":
            self.execute(msg)
        elif kind == "complete":
            self.complete(msg)
        elif kind == "inspect":
            self.inspect(msg)
        elif kind == "globals":
            self.list_globals(msg)
        else:
            self.protocol_error(f"unknown message type {kind!r}")

    def read(self, line):
        """Decode one request line, or report it and return None."""
        try:
            msg = json.loads(line)
        except ValueError as e:
            self.protocol_error(f"invalid JSON: {e}")
            return None
        if not isinstance(msg, dict):
            self.protocol_error(f"expected a JSON object, got {type(msg).__name__}")
            return None
        return msg

    def protocol_error(self, evalue):
        self.chan.send({"type": "error", "exec_id": None, "ename": "ProtocolError",
                        "evalue": evalue, "traceback": []})

    # ── execute ──────────────────────────────────────────────────────────────

    def execute(self, msg):
        exec_id, code = msg.get("exec_id"), msg.get("code")
        if not isinstance(exec_id, str):
            self.protocol_error("execute needs a string exec_id")
            return
        if not isinstance(code, str):
            # The run has an id, so it still gets its error and done.
            self.chan.send({"type": "error", "exec_id": exec_id, "ename": "ProtocolError",
                            "evalue": "execute needs a string code", "traceback": []})
            self.chan.send({"type": "done", "exec_id": exec_id, "status": "error", "reads": []})
            return
        self.exec_id = exec_id
        self.end_if_orphaned()  # its SIGIO may have come while the kernel was idle
        sys.stdout, sys.stderr = self.stdout, self.stderr  # an earlier cell may have rebound them
        self.reads.take()  # start the run with empty lists
        self.reads.wrap_pandas()  # in case pandas came in without an import statement
        self.assigned = set()
        status, pin, pin_error, value, reprs = "ok", msg.get("pin"), None, None, []
        try:
            try:
                with self.user_code(first=True):
                    self.chan.send({"type": "started", "exec_id": exec_id})
                    self.raise_held_interrupt()  # the server may answer before the send is over
                    value = self.run(code)
                if value is not None:
                    with self.user_code():  # reprs are user code too
                        reprs = self.mime_bundle(value)
                        data = [self.output(mime, content) for mime, content in reprs]
                    self.chan.send({"type": "result", "exec_id": exec_id, "data": data})
            except KeyboardInterrupt as e:
                status = "interrupted"
                self.send_error(exec_id, e)
            except BaseException as e:  # SystemExit too: a cell must not end the kernel.
                status = "error"
                self.send_error(exec_id, e)
            if status != "ok":
                pin = None
            # Figures are sent even after an error. Rendering one can be slow,
            # so an interrupt can land here too.
            try:
                figure = self.send_figures(exec_id, pin)
            except PinError as e:
                pin, pin_error = None, str(e)
            except KeyboardInterrupt as e:
                status, pin = "interrupted", None
                self.send_error(exec_id, e)
            try:
                self.send_vars(exec_id)
                if pin:
                    self.write_pin(pin, figure, value, dict(reprs))
            except PinError as e:
                pin_error = str(e)
            except KeyboardInterrupt as e:
                status = "interrupted"
                self.send_error(exec_id, e)
        finally:
            self.interruptible = False
            flush_streams()
            self.exec_id = None
            reads, writes, imports, old_imports = self.reads.take()
            done = {"type": "done", "exec_id": exec_id, "status": status, "reads": reads}
            if writes:
                done["writes"] = writes
            if imports:
                done["imports"] = imports
            if old_imports:
                done["old_imports"] = old_imports
            if pin_error is not None and status == "ok":
                done["pin_error"] = pin_error
            self.chan.send(done)

    def run(self, code):
        """Run a cell in the shared namespace. Returns the last expression's value, else None."""
        self.runs += 1
        # Python forgets which warnings it has shown when the filters change. This counts as a change.
        # Without module=, it fails once a cell has taken warnings out of sys.modules.
        with warnings.catch_warnings(module=warnings):
            pass
        filename = f"{RUN_PREFIX}{self.runs}>"
        # Register the source so tracebacks can show the failing line. Split it as linecache
        # splits a file: str.splitlines also splits at characters that don't end a line in Python.
        ended = code if code.endswith(("\n", "\r")) else code + "\n"
        linecache.cache[filename] = (len(code), None, io.StringIO(ended, newline=None).readlines(), filename)
        tree = ast.parse(code, filename, "exec")
        last = None
        if tree.body and isinstance(tree.body[-1], ast.Expr):
            last = ast.Expression(tree.body.pop().value)
        exec(compile(tree, filename, "exec"), self.ns)
        self.assigned = assigned_names(tree)  # only once they all ran, so none shows a value it didn't set
        if last is not None:
            return eval(compile(last, filename, "eval"), self.ns)
        return None

    def send_error(self, exec_id, exc):
        try:
            tb = cell_traceback(exc)
        except Exception:  # user code, as in safe_str
            tb = []
        self.chan.send({"type": "error", "exec_id": exec_id, "ename": type(exc).__name__,
                        "evalue": safe_str(exc), "traceback": tb})

    # ── rich output ──────────────────────────────────────────────────────────
    # Repr methods are user code: one that raises or returns the wrong type is
    # skipped, and text/plain is always there to fall back on.

    def mime_bundle(self, value):
        """Every representation of a value as (mime, text or bytes), richest first, text/plain last."""
        data = []
        for mime, method in (("text/html", "_repr_html_"), ("image/svg+xml", "_repr_svg_")):
            text = call_repr(value, method)
            if isinstance(text, str):
                data.append((mime, text))
        png = call_repr(value, "_repr_png_")
        if isinstance(png, str):  # IPython allows base64 text
            try:
                png = base64.b64decode(png, validate=True)
            except ValueError:
                png = None
        if isinstance(png, bytes):
            data.append(("image/png", png))
        if is_dataframe(value):
            try:
                data += frame_data(value)
            except Exception:
                pass
        data.append(("text/plain", safe_repr(value)))
        return data

    def output(self, mime, content):
        """Text inline. Bytes, and text too big for a message, as a blob."""
        raw = as_bytes(content)
        if isinstance(content, bytes) or len(raw) > TEXT_INLINE_LIMIT:
            return {"mime": mime, "blob": self.blobs.put(raw)}
        return {"mime": mime, "text": content}

    def send_figures(self, exec_id, pin):
        """Send each open matplotlib figure as a PNG and close it. Only if the
        cell imported pyplot: the kernel never imports matplotlib itself.
        Every figure is closed even when an interrupt stops the sending.
        Returns the last one as `pin` wants it, or None without one."""
        plt = sys.modules.get("matplotlib.pyplot")
        if plt is None:
            return None
        try:
            numbers = plt.get_fignums()
        except Exception:
            return None
        try:
            for number in numbers:
                try:
                    fig = plt.figure(number)
                    buf = io.BytesIO()
                    with self.user_code():  # drawing can run user artists, and be slow
                        fig.savefig(buf, format="png", bbox_inches="tight")
                    blob = self.blobs.put(buf.getvalue())
                    self.chan.send({"type": "display", "exec_id": exec_id,
                                    "data": [{"mime": "image/png", "blob": blob}]})
                except Exception as e:
                    # The cell's code ran fine, so this is a warning on stderr, not an error.
                    self.stderr.write(f"Figure {number} could not be rendered: {type(e).__name__}: {e}\n")
            if pin and numbers and pin_format(pin) in FIGURE_FORMATS:
                return self.draw_pin(plt, numbers[-1], pin)
            return None
        finally:
            for number in numbers:
                try:
                    plt.close(number)
                except Exception:
                    pass

    # ── pins ─────────────────────────────────────────────────────────────────

    def draw_pin(self, plt, number, pin):
        """A figure as a pinned file holds it, in bytes."""
        buf, old_size = io.BytesIO(), None
        try:
            self.drawing_pin = True
            fig = plt.figure(number)
            try:
                with self.user_code():
                    trim = "tight"
                    if "size" in pin:
                        # A little more, as matplotlib rounds down and 0.57 * 200 is 113.99999999999999.
                        inches = [pin["size"][side] / fig.dpi * (1 + 1e-12) for side in ("width", "height")]
                        old_size = fig.get_size_inches()
                        fig.set_size_inches(*inches)
                        trim = fig.bbox_inches  # all of it, also where the user's settings say "tight"
                    fig.savefig(buf, format=pin_format(pin), dpi=fig.dpi * pin["scale"], bbox_inches=trim)
            finally:
                if old_size is not None:
                    fig.set_size_inches(*old_size)
        except Exception as e:
            raise unwritten(pin, e, safe_str(e))
        finally:
            self.drawing_pin = False
        return buf.getvalue()

    def write_pin(self, pin, figure, value, reprs):
        """Replace the pinned file with the figure's bytes, or else with all of the value's CSV or one of its `reprs`."""
        kind = pin_format(pin)
        content = reprs.get(PIN_MIMES.get(kind)) if figure is None else figure
        if figure is None and kind == "csv" and is_dataframe(value):
            try:
                with self.user_code():  # all of a long frame can take a while
                    csv = value.to_csv()
            except Exception as e:
                raise unwritten(pin, e, safe_str(e))
            content = csv if isinstance(csv, str) else None
        if content is None:
            why, fix = ("doesn't end in a DataFrame", "End it in one") if kind == "csv" \
                else ("shows no figure", "Show one")
            raise PinError(f"{pin['path']} was not written, because the cell {why}. {fix}, or change its pin.")
        try:
            replace_file(os.path.join(self.folder, pin["path"]), as_bytes(content))
        except (OSError, ValueError) as e:  # a path with a NUL is a ValueError
            # The text of an OSError would name the temporary file.
            raise unwritten(pin, e, getattr(e, "strerror", None) or safe_str(e))

    # ── vars ─────────────────────────────────────────────────────────────────

    def send_vars(self, exec_id):
        """Report globals that are new, changed, assigned by the run or gone since the last report."""
        changed, shown = [], set()
        for name, value in list(self.ns.items()):
            if not isinstance(name, str) or name.startswith("_") or is_a(value, HIDDEN_VARS):
                continue
            try:
                info = {"name": name, "type": TYPE_QUALNAME.__get__(type(value)), "summary": summarize(value)}
            except Exception:
                continue
            shown.add(name)
            key = (id(value), info["type"], info["summary"])
            if self.reported.get(name) != key or name in self.assigned:
                self.reported[name] = key
                changed.append(info)
        removed = [name for name in self.reported if name not in shown]
        for name in removed:
            del self.reported[name]
        if changed or removed:
            self.chan.send({"type": "vars", "exec_id": exec_id, "vars": changed, **({"removed": removed} if removed else {})})

    def list_globals(self, msg):
        """Reply with each global the hints would show, by its type, and the shape and columns of arrays and frames."""
        req_id = self.req_id(msg)
        if req_id is None:
            return
        found = []
        for name, value in list(self.ns.items()):
            if not isinstance(name, str) or name.startswith("_") or is_a(value, HIDDEN_VARS):
                continue
            info = {"name": name, "type": TYPE_QUALNAME.__get__(type(value))}
            with contextlib.suppress(Exception):  # a frame pandas can't describe is still listed by its type
                info.update(layout(value))
            found.append(info)
        self.chan.send({"type": "globals_reply", "req_id": req_id, "globals": found})

    # ── complete and inspect ─────────────────────────────────────────────────
    # A failure here sends an empty reply, so the server can always pair a
    # request with its answer by req_id.

    def complete(self, msg):
        req_id = self.req_id(msg)
        if req_id is None:
            return
        code, cursor = msg.get("code"), msg.get("cursor")
        offsets = utf16_offsets(code if isinstance(code, str) else "")
        at = min(max(cursor, 0), offsets[-1]) if isinstance(cursor, int) else 0
        reply = {"type": "complete_reply", "req_id": req_id, "matches": [], "start": at, "end": at}
        try:
            code, cursor = request_text(msg)
            token = code[token_start(code, cursor):cursor]
            if not token:
                raise ValueError("nothing to complete")
            prefix, dot, partial = token.rpartition(".")
            obj = self.lookup(prefix) if dot else None
            names = [*attr_names(obj), *column_names(obj)] if dot else self.global_names()
            hide_private = not partial.startswith("_")
            names = [n for n in names if isinstance(n, str)]  # user code can put any key in a namespace
            matches = sorted({n for n in names if n.startswith(partial) and not (hide_private and n.startswith("_"))})
            reply.update(matches=matches, start=offsets[cursor - len(partial)], end=offsets[cursor])
        except Exception:
            pass
        self.chan.send(reply)

    def global_names(self):
        return [*self.ns, *dir(builtins), *keyword.kwlist]

    def inspect(self, msg):
        req_id = self.req_id(msg)
        if req_id is None:
            return
        reply = {"type": "inspect_reply", "req_id": req_id, "text": None}
        try:
            code, cursor = request_text(msg)
            name = code[token_start(code, cursor):token_end(code, cursor)]
            reply["text"] = describe(self.lookup(name))
        except Exception:
            pass
        self.chan.send(reply)

    def req_id(self, msg):
        """The request's req_id, or None after reporting it missing (no reply could be paired)."""
        req_id = msg.get("req_id")
        if not isinstance(req_id, str):
            self.protocol_error(f"{msg.get('type')} needs a string req_id")
            return None
        return req_id

    def lookup(self, dotted):
        """Resolve `a.b.c` without running user code: no eval, and static attribute
        lookup so properties and __getattr__ hooks are not called."""
        head, *rest = dotted.split(".")
        if head in self.ns:
            obj = self.ns[head]
        else:
            obj = inspect.getattr_static(builtins, head)
        for part in rest:
            obj = inspect.getattr_static(obj, part)
        return obj


def request_text(msg):
    """The request's code, and its cursor as an index into it."""
    code, cursor = msg.get("code"), msg.get("cursor")
    if not isinstance(code, str) or not isinstance(cursor, int):
        raise ValueError("bad code or cursor")
    return code, utf16_offsets(code).index(cursor)  # ValueError outside the code or inside a character


def utf16_offsets(code):
    """The offset in UTF-16 code units of each index into `code`, its end included."""
    return [0, *itertools.accumulate(2 if ord(c) > 0xFFFF else 1 for c in code)]


def is_name_char(c):
    return c.isalnum() or c in "_."


def token_start(code, cursor):
    i = cursor
    while i > 0 and is_name_char(code[i - 1]):
        i -= 1
    return i


def token_end(code, cursor):
    i = cursor
    while i < len(code) and (code[i].isalnum() or code[i] == "_"):
        i += 1
    return i


# Static reads of type internals: these never reach user-defined hooks.
TYPE_MRO = type.__dict__["__mro__"]
TYPE_DICT = type.__dict__["__dict__"]
TYPE_QUALNAME = type.__dict__["__qualname__"]
TYPE_NAME = type.__dict__["__name__"]
TYPE_MODULE = type.__dict__["__module__"]
FUNCTIONS = (types.FunctionType, types.BuiltinFunctionType, types.MethodType)


def is_a(obj, kinds):
    # isinstance can consult a user-defined __class__; type() can't.
    return issubclass(type(obj), kinds)


def attr_names(obj):
    """Attribute names from the instance dict and the class hierarchy, without
    calling a user __dir__ or __getattr__ (same reads as inspect.getattr_static)."""
    names = set()
    try:
        names.update(object.__getattribute__(obj, "__dict__"))
    except Exception:
        pass
    classes = TYPE_MRO.__get__(obj) if is_a(obj, type) else ()
    for klass in (*classes, *TYPE_MRO.__get__(type(obj))):
        names.update(TYPE_DICT.__get__(klass))
    return names


def column_names(obj):
    """The column labels of an exact pandas DataFrame that can follow a `.`, else none."""
    if type(obj) is not library_class("pandas", "DataFrame"):
        return []
    return [label for label in obj.columns if type(label) is str and label.isidentifier() and not keyword.iskeyword(label)]


def describe(obj):
    """Signature and docstring for the inspect reply, read without running user
    code. A plain instance is described by its class."""
    if is_a(obj, type):
        title = TYPE_QUALNAME.__get__(obj)
        title += signature(inspect.getattr_static(obj, "__init__", None), drop_self=True)
        doc = TYPE_DICT.__get__(obj).get("__doc__")
    elif is_a(obj, FUNCTIONS):
        title = obj.__qualname__ + signature(obj)
        doc = obj.__doc__
    elif is_a(obj, types.ModuleType):
        attrs = object.__getattribute__(obj, "__dict__")
        title = attrs.get("__name__", "module")
        doc = attrs.get("__doc__")
    elif (wrapped := numpy_wrapped(obj)) is not None:
        return describe(wrapped)
    else:
        return describe(type(obj))
    doc = inspect.cleandoc(doc) if isinstance(doc, str) else ""
    return f"{title}\n\n{doc}" if doc else title


def numpy_wrapped(obj):
    """The plain function that numpy's dispatcher wraps, as for `np.sum`, else None."""
    klass = type(obj)
    module = TYPE_MODULE.__get__(klass)
    if TYPE_NAME.__get__(klass) != "_ArrayFunctionDispatcher" or type(module) is not str or module.split(".")[0] != "numpy":
        return None
    wrapped = object.__getattribute__(obj, "__dict__").get("__wrapped__")
    return wrapped if type(wrapped) is types.FunctionType else None


annotationlib = sys.modules.get("annotationlib")  # on 3.14+, where inspect imported it


def signature(func, drop_self=False):
    """`(a, b)` for a function, or "" when it can't be read statically."""
    if is_a(func, types.MethodType):
        func, drop_self = func.__func__, True
    if type(func) is types.FunctionType and func in WRAPPERS:  # a function's hash and == are its id: no user code
        func = func.__wrapped__
    if not is_a(func, (types.FunctionType, types.BuiltinFunctionType)):
        return ""
    try:
        if annotationlib:
            func = sealed(func) if is_a(func, types.FunctionType) else func
            sig = inspect.signature(func, follow_wrapped=False, annotation_format=annotationlib.Format.STRING)
        else:
            sig = inspect.signature(func, follow_wrapped=False)
        parameters = [p.replace(default=p.default if p.default is p.empty or has_plain_repr(p.default) else AsWritten("..."),
                                annotation=shown_annotation(p.annotation))
                      for p in sig.parameters.values()]
        return str(sig.replace(parameters=parameters[1:] if drop_self else parameters,
                               return_annotation=shown_annotation(sig.return_annotation)))
    except Exception:
        return ""


def sealed(func):
    """A copy of a function for inspect whose `__annotate__` reaches no globals, builtins or closure, as Python's STRING
    format calls the real one with the real globals first (gh-138764), which runs the annotations."""
    shadow = types.FunctionType(func.__code__, {}, func.__name__, func.__defaults__, func.__closure__)
    shadow.__kwdefaults__ = func.__kwdefaults__
    vars(shadow).update(vars(func))  # a __signature__ still counts
    annotate = func.__annotate__
    if type(annotate) is types.FunctionType:
        cells = tuple(types.CellType() for _ in annotate.__code__.co_freevars) or None
        shadow.__annotate__ = types.FunctionType(annotate.__code__, {"__builtins__": {}}, closure=cells)
    return shadow


def shown_annotation(annotation):
    """A string as written, None or a class of metaclass `type` whose `__module__` is a str as is, and else nothing, as
    its repr, or the `==` and `+` that inspect applies to the module, is user code."""
    if type(annotation) is str:
        return AsWritten(annotation)
    plain_class = type(annotation) is type and type(TYPE_MODULE.__get__(annotation)) is str
    return annotation if annotation is None or plain_class else inspect.Parameter.empty


class AsWritten:
    """Stands in a signature for a value by its text: `...` for a default whose repr could run user code."""

    def __init__(self, text):
        self.text = text

    def __repr__(self):
        return self.text


def has_plain_repr(value):
    """Whether a value is an exact built-in scalar, or a list or tuple of them."""
    klass = type(value)
    items = value if klass is list or klass is tuple else (value,)
    return all(any(type(item) is t for t in SCALARS) for item in items)


HIDDEN_VARS = (types.ModuleType, types.FunctionType, types.BuiltinFunctionType, type)
SCALARS = (bool, int, float, complex, str, bytes, type(None))
CONTAINERS = (list, tuple, dict, set, frozenset, bytearray, range)


def assigned_names(tree):
    """The names a module's top-level `=` statements bind, unpacked targets included."""
    targets, names = [], set()
    for node in tree.body:
        if isinstance(node, ast.Assign):
            targets += node.targets
        elif isinstance(node, ast.AnnAssign) and node.value is not None:  # `x: int` binds nothing
            targets.append(node.target)
    while targets:
        target = targets.pop()
        if isinstance(target, ast.Name):
            names.add(target.id)
        elif isinstance(target, (ast.Tuple, ast.List)):
            targets += target.elts
        elif isinstance(target, ast.Starred):
            targets.append(target.value)
    return names


def summarize(value):
    """A short summary for the inline hint, without calling user code: only
    exact built-in, numpy and pandas types are looked into, compared by
    identity with the real classes (a user class can fake a name)."""
    klass = type(value)
    # `is`, not `in`: a user metaclass could define __eq__.
    if any(klass is t for t in SCALARS):
        if klass is str or klass is bytes:
            value = value[:SUMMARY_LIMIT]  # don't repr a huge string just to clip it
        return clip(repr(value))
    if any(klass is t for t in CONTAINERS):
        return f"len {len(value)}"
    if klass is library_class("numpy", "ndarray"):
        return f"{shape_text(value.shape)} {value.dtype}"
    if klass is library_class("pandas", "DataFrame"):
        return shape_text(value.shape)
    if klass is library_class("pandas", "Series"):
        return f"{len(value)} {value.dtype}"
    return ""


def layout(value):
    """The shape of an exact numpy array or pandas DataFrame, and a DataFrame's columns with their dtypes. Else empty."""
    klass = type(value)
    if klass is library_class("numpy", "ndarray"):
        return {"shape": list(value.shape)}
    if klass is library_class("pandas", "DataFrame"):
        columns = [{"name": label_text(label), "dtype": str(dtype)} for label, dtype in value.dtypes.items()]
        return {"shape": list(value.shape), "columns": columns}
    return {}


DATE_LABELS = ("Timestamp", "Timedelta", "Period")


def label_text(label):
    """A column label as text. One that isn't a plain built-in value, a pandas date or an exact tuple of those is named
    by its type, as its str is user code."""
    klass = type(label)
    if klass is str:
        return label
    if has_plain_repr(label):
        return repr(label)
    if is_date(label):
        return str(label)
    # `klass is tuple` first: iterating a subclass could run its __iter__.
    if klass is tuple and all(is_date(item) or any(type(item) is t for t in SCALARS) for item in label):
        items = [str(item) if is_date(item) else repr(item) for item in label]
        return f"({', '.join(items)}{',' if len(items) == 1 else ''})"
    return f"<{TYPE_QUALNAME.__get__(klass)}>"


def is_date(value):
    """Whether a value is pandas' NaT, or an exact pandas Timestamp, Timedelta or Period."""
    return value is library_class("pandas", "NaT") or any(type(value) is library_class("pandas", name) for name in DATE_LABELS)


def library_class(module, name):
    """A class from a library the cell already imported, else None. Never imports."""
    lib = sys.modules.get(module)
    return getattr(lib, name, None) if lib is not None else None


def shape_text(shape):
    return "×".join(str(n) for n in shape)


def clip(text):
    return text if len(text) <= SUMMARY_LIMIT else text[:SUMMARY_LIMIT - 1] + "…"


def call_repr(value, method):
    """Call a `_repr_*_` method if the value's class has one; None on any failure."""
    try:
        func = getattr(value, method, None)
        return func() if callable(func) else None
    except Exception:
        return None


def is_dataframe(value):
    """A pandas DataFrame, checked by type name so pandas is never imported."""
    klass = type(value)
    module = getattr(klass, "__module__", None)
    return klass.__name__ == "DataFrame" and isinstance(module, str) and module.split(".")[0] == "pandas"


def frame_data(frame):
    """A frame's CSV and shape. If the CSV holds only part of the frame, then the rows it kept and a hash of all of it."""
    csv, kept = frame_csv(frame)
    if not isinstance(csv, str):
        return []
    rows, columns = frame.shape
    data = [("text/csv", csv), (FRAME_SHAPE, shape_text(frame.shape))]
    if kept < min(rows, CSV_ROWS):
        data.append((CSV_KEPT, str(kept)))
    if kept < rows or columns > CSV_COLUMNS:
        try:
            digest = frame_hash(frame)
        except Exception:  # a frame that only passes for pandas', or a value whose str fails: nb check compares the CSV
            digest = None
        if digest is not None:
            data.append((FRAME_HASH, digest))
    return data


def frame_csv(frame):
    """The CSV of a frame's first rows and columns, but only of the rows that fit in CSV_BYTES, and how many those are.
    It writes one row, then as many more as the rows it last added say fit, so rows that are all long are never all written.
    shortcut: rows longer or shorter than those before them can be left out though they fit; search if that shows."""
    head = frame.iloc[:CSV_ROWS, :CSV_COLUMNS]
    total = head.shape[0]
    rows, kept, used, csv, growing = min(total, 1), 0, 0, None, True
    while True:
        text = head.iloc[:rows, :].to_csv(na_rep="NaN")
        size = len(as_bytes(text))
        if size <= CSV_BYTES:
            added, more = rows - kept, (CSV_BYTES - size) * (rows - kept) // max(size - used, 1)
            kept, used, csv = rows, size, text
            # One row says little of the next, as a long first value can come before short ones.
            if not growing or rows == total or (more == 0 and added > 1):
                break
            rows = min(rows + max(more, 1), total)
        else:
            growing = False  # so a row that didn't fit is never written again
            rows = max(kept, min(rows * CSV_BYTES // size, rows - 1))
            if rows == kept:
                break
    return (head.iloc[:0, :].to_csv(na_rep="NaN") if csv is None else csv), kept


def frame_hash(frame):
    """A hash of all of a frame's values, index and column names, or None if it would take long to make (HASH_CELLS, quick_text).
    Numbers are hashed as pandas hashes them, and other values as their text without addresses, which `nb check` drops."""
    rows, columns = frame.shape
    if rows * columns > HASH_CELLS or columns > HASH_COLUMNS:
        return None
    kinds = [dtype.kind in NUMBERS for dtype in frame.dtypes]
    numbers = [at for at, number in enumerate(kinds) if number]
    others = [at for at, number in enumerate(kinds) if not number]
    index = frame.index.dtype.kind in NUMBERS
    items = rows * (len(others) + (not index))
    if items > HASH_TEXTS:
        return None
    texts, chars = [], 0
    for value in itertools.chain(frame.iloc[:, others].to_numpy().ravel(), [] if index else frame.index, frame.columns):
        if type(value) in (list, tuple):  # as a MultiIndex's labels are
            items += len(value) - 1  # its items, as it counted as one value
            if items > HASH_TEXTS or not all(map(quick_text, value)):
                return None
            if chars + sum(len(part) for part in value if isinstance(part, str)) > HASH_CHARS:
                return None  # before its repr, which is at least as long as its strings
        elif not quick_text(value):
            return None
        texts.append(str(value))
        chars += len(texts[-1])
        if chars > HASH_CHARS:
            return None
    digest = hashlib.sha256(as_bytes(ADDRESS.sub("at 0x", "\0".join(texts))))
    if numbers or index:
        digest.update(sys.modules["pandas.util"].hash_pandas_object(frame.iloc[:, numbers], index=index).to_numpy())
    return digest.hexdigest()


def quick_text(value):
    """Whether a value's str() is quick: a scalar's, a date's or the default repr. An array's takes up to milliseconds."""
    klass = type(value)
    return isinstance(value, PLAIN) or (klass.__str__ is object.__str__ and klass.__repr__ is object.__repr__)


def safe_repr(value):
    try:
        return repr(value)
    except Exception as e:
        return f"<repr failed: {type(e).__name__}: {e}>"


def as_bytes(content):
    return content.encode("utf-8", "surrogatepass") if isinstance(content, str) else content


FIGURE_FORMATS = ("svg", "png", "pdf")
PIN_MIMES = {"svg": "image/svg+xml", "png": "image/png"}


def pin_format(pin):
    return pin["path"].rpartition(".")[2].lower()


def unwritten(pin, exc, why):
    return PinError(f"{pin['path']} was not written ({type(exc).__name__}: {why}). Fix this, then run the cell again.")


def replace_file(path, data):
    """Write a file in one step, so a reader never sees half of it. A link stays a link."""
    target = os.path.realpath(path)
    folder = os.path.dirname(target)
    os.makedirs(folder, exist_ok=True)
    tmp = os.path.join(folder, f".nb-{os.urandom(8).hex()}.tmp")
    try:
        with open(tmp, "xb") as f:  # not tempfile, which makes it private
            f.write(data)
        replace(tmp, target)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise


def safe_str(exc):
    """The text of an exception, whose __str__ is user code and may fail too."""
    try:
        text = str(exc)
        if not isinstance(text, str):
            raise TypeError("__str__ returned non-string")
        return text
    except Exception as e:
        return f"<str() failed: {type(e).__name__}>"


def cell_traceback(exc):
    """Traceback lines that start in the cell and leave out every frame of the
    kernel itself: the runner above the cell, and wrappers such as the
    tracked `open` that sit between user and library frames."""
    tb = exc.__traceback__
    while tb is not None and not tb.tb_frame.f_code.co_filename.startswith(RUN_PREFIX):
        tb = tb.tb_next
    if tb is None:  # raised before the cell ran, e.g. a SyntaxError
        return traceback.format_exception_only(type(exc), exc)
    report = traceback.TracebackException(type(exc), exc, tb)
    drop_kernel_frames(report, set())
    return list(report.format())


def drop_kernel_frames(report, seen):
    """Remove kernel frames from a TracebackException and the ones chained to it."""
    if report is None or id(report) in seen:
        return
    seen.add(id(report))
    report.stack = traceback.StackSummary.from_list(
        [frame for frame in report.stack if frame.filename != KERNEL_FILE])
    drop_kernel_frames(report.__cause__, seen)
    drop_kernel_frames(report.__context__, seen)
    for inner in getattr(report, "exceptions", None) or ():
        drop_kernel_frames(inner, seen)


def flush_streams():
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.flush()
        except Exception:
            pass


def use_project_path():
    """Let cells import from the starting directory instead of this file's folder."""
    if getattr(sys.flags, "safe_path", False):  # new in Python 3.11
        return  # Python added no folder for this file, so there is none to replace
    for name in LATE_MODULES:
        with contextlib.suppress(ModuleNotFoundError):  # some Python versions lack _colorize
            importlib.import_module(name)
    sys.path[0] = os.getcwd()


def main():
    # Figures render off-screen and are sent at the end of each run.
    os.environ["MPLBACKEND"] = "Agg"
    # Nobody can type into a cell. On fd 0, so child processes get the empty stdin too.
    with open(os.devnull) as null:
        os.dup2(null.fileno(), 0)
    blob_dir = os.path.abspath(os.environ.get("NB_BLOB_DIR") or os.path.join(".nb", "blobs"))
    use_project_path()
    Kernel(Channel(), BlobStore(blob_dir)).serve()


if __name__ == "__main__":
    main()
