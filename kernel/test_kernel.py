import ast
import collections
import itertools
import json
import os
import re
import signal
import socket
import hashlib
import importlib.util
import struct
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from pathlib import Path

KERNEL = Path(__file__).with_name("kernel.py")


class StdlibOnly(unittest.TestCase):
    def test_imports_are_stdlib(self):
        tree = ast.parse(KERNEL.read_text())
        names = {a.name for n in ast.walk(tree) if isinstance(n, ast.Import) for a in n.names}
        names |= {n.module for n in ast.walk(tree) if isinstance(n, ast.ImportFrom) and n.module}
        roots = {name.split(".")[0] for name in names}
        self.assertEqual(roots - sys.stdlib_module_names, set())


class KernelTest(unittest.TestCase):
    """Drives a real kernel process over fd 3, as the server does."""

    command = [sys.executable, str(KERNEL)]
    cwd = None
    env = {}

    def setUp(self):
        blobs = tempfile.TemporaryDirectory()
        self.addCleanup(blobs.cleanup)
        self.blob_dir = Path(blobs.name) / ".nb" / "blobs"
        ours, theirs = socket.socketpair()
        self.proc = subprocess.Popen(
            self.command,
            pass_fds=(3,),
            preexec_fn=lambda: os.dup2(theirs.fileno(), 3),
            stdin=subprocess.PIPE,  # never written to: a read of it blocks, as at a terminal
            stdout=subprocess.PIPE,
            cwd=self.cwd,
            env={**os.environ, "NB_BLOB_DIR": str(self.blob_dir), **self.env},
        )
        theirs.close()
        ours.settimeout(10)
        self.chan = ours
        self.lines = ours.makefile("r", encoding="utf-8")
        self.addCleanup(self.close)
        self.assertEqual(self.recv(), {"type": "ready"})

    def close(self):
        if self.proc.poll() is None:
            self.proc.kill()
            self.proc.wait()
        self.proc.stdin.close()
        self.proc.stdout.close()
        self.lines.close()
        self.chan.close()

    def send(self, msg):
        self.send_raw(json.dumps(msg))

    def send_raw(self, line):
        self.chan.sendall((line + "\n").encode())

    def recv(self):
        line = self.lines.readline()
        self.assertTrue(line, "kernel closed the channel")
        return json.loads(line)

    def begin(self, code, exec_id="e1", **request):
        """Request a run and wait for its `started`."""
        self.send({"type": "execute", "exec_id": exec_id, "code": code, **request})
        self.assertEqual(self.recv(), {"type": "started", "exec_id": exec_id})

    def execute(self, code, exec_id="e1", **request):
        """Run code and return every message after its `started`, up to and including its `done`."""
        self.begin(code, exec_id, **request)
        msgs = []
        while True:
            msg = self.recv()
            msgs.append(msg)
            if msg["type"] == "done":
                return msgs

    def printed(self, msgs):
        """The run's output as (name, text), with neighbours of one stream joined,
        so a flush that happens to fall between two writes changes nothing."""
        streams = [(m["name"], m["text"]) for m in msgs if m["type"] == "stream"]
        return [(name, "".join(text for _, text in group))
                for name, group in itertools.groupby(streams, key=lambda s: s[0])]

    def shutdown(self):
        self.send({"type": "shutdown"})
        self.assertEqual(self.proc.wait(timeout=5), 0)

    def allow_cold_import(self):
        """Wait longer for each message, as a first `import pandas` can take over 10 s on a busy machine."""
        self.chan.settimeout(60)


class Execute(KernelTest):
    def test_namespace_persists_between_runs(self):
        self.execute("x = 40")
        msgs = self.execute("x + 2", exec_id="e2")
        self.assertEqual(msgs, [
            {"type": "result", "exec_id": "e2", "data": [{"mime": "text/plain", "text": "42"}]},
            {"type": "done", "exec_id": "e2", "status": "ok", "reads": []},
        ])
        self.shutdown()

    def test_statement_only_cell_has_no_result(self):
        self.assertEqual(self.execute("y = 1\n"), [
            {"type": "vars", "exec_id": "e1", "vars": [{"name": "y", "type": "int", "summary": "1"}]},
            {"type": "done", "exec_id": "e1", "status": "ok", "reads": []},
        ])

    def test_none_result_is_not_sent(self):
        self.assertEqual([m["type"] for m in self.execute("None")], ["done"])

    def test_empty_cell(self):
        self.assertEqual([m["type"] for m in self.execute("")], ["done"])

    def test_stdout_and_stderr_become_stream(self):
        msgs = self.execute("import sys\nprint('hi')\nprint('oops', file=sys.stderr)\n'end'")
        streams = [m for m in msgs if m["type"] == "stream"]
        self.assertEqual("".join(m["text"] for m in streams if m["name"] == "stdout"), "hi\n")
        self.assertEqual("".join(m["text"] for m in streams if m["name"] == "stderr"), "oops\n")
        self.assertTrue(all(m["exec_id"] == "e1" for m in streams))
        self.assertEqual(msgs[-2]["type"], "result")
        self.assertEqual(msgs[-2]["data"][0]["text"], "'end'")
        # Nothing the cell printed reached the real stdout.
        self.shutdown()
        self.assertEqual(self.proc.stdout.read(), b"")

    def test_last_expression_after_statements(self):
        msgs = self.execute("a = [1, 2]\nfor i in range(3):\n    a.append(i)\nlen(a)")
        self.assertEqual(msgs[0]["data"], [{"mime": "text/plain", "text": "5"}])

    def test_exception_becomes_error_then_done(self):
        msgs = self.execute("def f():\n    return 1 / 0\n\nf()")
        self.assertEqual([m["type"] for m in msgs], ["error", "done"])
        err = msgs[0]
        self.assertEqual((err["exec_id"], err["ename"], err["evalue"]), ("e1", "ZeroDivisionError", "division by zero"))
        text = "".join(err["traceback"])
        self.assertIn("return 1 / 0", text)  # the cell's source line is shown
        self.assertNotIn("kernel.py", text)  # the kernel's own frames are cut off
        self.assertEqual(msgs[1]["status"], "error")

    def traceback(self, code):
        return "".join(next(m for m in self.execute(code) if m["type"] == "error")["traceback"])

    def test_tracebacks_count_lines_as_python_does(self):
        for code in (
            "s = 'a\N{LINE SEPARATOR}b'\nx = 1\n1 / 0",
            "x = 1\n\f\n1 / 0",
            "s = 'a\x0b\x0c\x1c\x1d\x1e\x85\N{PARAGRAPH SEPARATOR}b'\nx = 1\n1 / 0",
            "x = 1\r\ny = 2\r\n1 / 0\r\n",
            "x = 1\ry = 2\r1 / 0\r",
            "x = 1\r\ny = 2\r1 / 0",
        ):
            with self.subTest(code=code):
                self.assertIn(", line 3, in <module>\n    1 / 0\n", self.traceback(code))

    def test_a_missing_final_newline_does_not_change_the_traceback(self):
        without, with_newline = self.traceback("x = 1\n1 / 0"), self.traceback("x = 1\n1 / 0\n")
        self.assertIn('"<run-1>", line 2, in <module>\n    1 / 0\n', without)
        self.assertEqual(without.replace("<run-1>", "<run-2>"), with_newline)
        if sys.version_info >= (3, 11):  # the first version with markers
            self.assertIn("\n    1 / 0\n    ~~^~~\n", without)

    def test_state_before_the_error_is_kept(self):
        self.execute("z = 1\nraise ValueError('bad')")
        self.assertEqual(self.execute("z")[0]["data"][0]["text"], "1")

    def test_syntax_error(self):
        msgs = self.execute("def (")
        self.assertEqual(msgs[0]["ename"], "SyntaxError")
        self.assertNotIn("kernel.py", "".join(msgs[0]["traceback"]))
        self.assertEqual(msgs[1]["status"], "error")

    def test_sys_exit_does_not_end_the_kernel(self):
        msgs = self.execute("import sys\nsys.exit(3)")
        self.assertEqual((msgs[0]["ename"], msgs[1]["status"]), ("SystemExit", "error"))
        self.assertEqual(self.execute("1")[0]["data"][0]["text"], "1")

    def test_keyboard_interrupt_is_reported_as_interrupted(self):
        msgs = self.execute("raise KeyboardInterrupt")
        self.assertEqual((msgs[0]["ename"], msgs[1]["status"]), ("KeyboardInterrupt", "interrupted"))

    def test_cells_run_in_a_real_main_module(self):
        msgs = self.execute("import pickle\nclass A:\n    pass\ntype(pickle.loads(pickle.dumps(A()))).__name__")
        self.assertEqual(msgs[0]["data"][0]["text"], "'A'")
        msgs = self.execute("import __main__\nhasattr(__main__, 'A'), hasattr(__main__, 'Kernel')")
        self.assertEqual(msgs[0]["data"][0]["text"], "(True, False)")
        msgs = self.execute("import typing\nclass B:\n    x: A\ntyping.get_type_hints(B)['x'] is A")
        self.assertEqual(msgs[0]["data"][0]["text"], "True")

    def test_exception_with_broken_str(self):
        msgs = self.execute("class E(Exception):\n    def __str__(self):\n        raise RuntimeError('x')\nraise E()")
        self.assertEqual([m["type"] for m in msgs], ["error", "done"])
        self.assertEqual((msgs[0]["ename"], msgs[0]["evalue"]), ("E", "<str() failed: RuntimeError>"))
        self.assertEqual(self.execute("1")[0]["data"][0]["text"], "1")

    def test_broken_repr(self):
        msgs = self.execute("class B:\n    def __repr__(self):\n        raise RuntimeError('no')\nB()")
        self.assertEqual(msgs[0]["type"], "result")
        self.assertIn("repr failed", msgs[0]["data"][0]["text"])


class Streams(KernelTest):
    def test_many_writes_become_few_messages(self):
        msgs = self.execute("for i in range(5000): print(i)")
        self.assertEqual(self.printed(msgs), [("stdout", "".join(f"{i}\n" for i in range(5000)))])
        self.assertLess(len(msgs), 100)

    def test_order_between_stdout_and_stderr_is_kept(self):
        msgs = self.execute("import sys\nfor i in range(50):\n    print(i)\n    print(-i, file=sys.stderr)")
        self.assertEqual(self.printed(msgs), [
            pair for i in range(50) for pair in (("stdout", f"{i}\n"), ("stderr", f"{-i}\n"))])

    def test_output_comes_before_the_result_error_vars_and_done(self):
        for code, expected in [
            ("print('a')\nprint('b')\n1", ["result", "done"]),
            ("print('a')\nprint('b')\n1 / 0", ["error", "done"]),
            ("print('a')\nprint('b')\nx = 1", ["vars", "done"]),
            ("print('a')\nprint('b')", ["done"]),
        ]:
            msgs = self.execute(code)
            self.assertEqual(self.printed(msgs), [("stdout", "a\nb\n")])
            self.assertEqual([m["type"] for m in msgs[-len(expected):]], expected)
            self.assertEqual({m["type"] for m in msgs[:-len(expected)]}, {"stream"})

    def test_an_explicit_flush_sends_at_once(self):
        msgs = self.execute("print('a', flush=True)\nprint('b', flush=True)")
        self.assertEqual([m["text"] for m in msgs if m["type"] == "stream"][-1], "b\n")
        self.assertGreaterEqual(len(msgs), 3)

    def test_a_large_output_is_split(self):
        msgs = self.execute("for _ in range(100): print('x' * 9999)")
        self.assertEqual(self.printed(msgs), [("stdout", ("x" * 9999 + "\n") * 100)])
        self.assertLess(max(len(m["text"]) for m in msgs if m["type"] == "stream"), 100_000)

    def test_an_interrupt_loses_no_output(self):
        self.begin("i = 0\nwhile True:\n    print(i)\n    i += 1")
        msgs = [self.recv()]
        self.proc.send_signal(signal.SIGINT)
        while msgs[-1]["type"] != "done":
            msgs.append(self.recv())
        self.assertEqual(msgs[-1]["status"], "interrupted")
        [(_, text)] = self.printed(msgs)
        lines = text.split("\n")[:-1]
        self.assertEqual(lines, [str(i) for i in range(len(lines))])
        self.assertEqual([m["type"] for m in msgs if m["type"] != "stream"], ["error", "vars", "done"])

    def test_a_thread_that_outlives_its_run_never_prints_into_it(self):
        self.send({"type": "execute", "exec_id": "e1", "code": (
            "import threading, time\n"
            "def spam():\n"
            "    for _ in range(2000): print('t')\n"
            "    time.sleep(0.2)\n"
            "    print('late')\n"
            "threading.Thread(target=spam).start()")})
        self.send({"type": "execute", "exec_id": "e2", "code": "time.sleep(0.5)"})
        msgs = [self.recv()]
        while msgs[-1]["type"] != "done" or msgs[-1]["exec_id"] != "e2":
            msgs.append(self.recv())
        first_done = next(i for i, m in enumerate(msgs) if m["type"] == "done")
        self.assertEqual({m["exec_id"] for m in msgs[:first_done + 1]}, {"e1"})
        self.assertEqual({m["exec_id"] for m in msgs[first_done + 1:]}, {"e2"})

    def test_a_signal_handler_can_print_while_the_cell_prints(self):
        msgs = self.execute(
            "import signal\n"
            "_ = signal.signal(signal.SIGALRM, lambda *a: print('tick', flush=True))\n"
            "_ = signal.setitimer(signal.ITIMER_REAL, 0.001, 0.001)\n"
            "for _ in range(50_000): print('x')\n"
            "_ = signal.setitimer(signal.ITIMER_REAL, 0)")
        self.assertEqual(msgs[-1]["status"], "ok", msgs[-2])
        [(_, text)] = self.printed(msgs)
        self.assertEqual(text.count("x"), 50_000)
        self.assertIn("tick", text)

    def test_a_signal_handler_that_raises_loses_and_repeats_no_output(self):
        # Each round stops a print loop after a different delay, then prints how many prints returned.
        msgs = self.execute(
            "import signal\n"
            "class Stop(Exception): pass\n"
            "def stop(*_): raise Stop\n"
            "_ = signal.signal(signal.SIGALRM, stop)\n"
            "for round in range(600):\n"
            "    size, every = [(1, 1), (1, 50), (20_000, 1000)][round % 3]\n"
            "    n = 0\n"
            "    try:\n"
            "        _ = signal.setitimer(signal.ITIMER_REAL, 0.0005 + round * 0.00001)\n"
            "        while True:\n"
            "            print(str(n) * size, flush=n % every == 0)\n"
            "            n += 1\n"
            "    except Stop:\n"
            "        print(f'|{size} {n}|', end='')")
        self.assertEqual(msgs[-1]["status"], "ok", msgs[-2])
        [(_, text)] = self.printed(msgs)
        parts = text.split("|")
        self.assertEqual(len(parts), 1201)
        for output, returned in zip(parts[::2], parts[1::2]):
            size, n = map(int, returned.split())
            complete = "".join(str(i) * size + "\n" for i in range(n))
            # The print that was stopped may have written nothing, its text, or its newline too.
            self.assertTrue(output in (complete, complete + str(n) * size, complete + str(n) * size + "\n"),
                            f"{n} prints returned, but {output.count(chr(10))} lines arrived")

    def test_a_forked_child_prints_once_and_in_order(self):
        msgs = self.execute(
            "import os\n"
            "print('before')\n"
            "if os.fork() == 0:\n"
            "    print('child')\n"
            "    os._exit(0)\n"
            "_ = os.wait()\n"
            "print('after')")
        self.assertEqual(self.printed(msgs), [("stdout", "before\nchild\nafter\n")])  # and no warning on stderr

    def test_forks_never_warn_about_the_kernels_own_thread(self):
        # The pauses end around the moment the text printed before them is sent.
        msgs = self.execute(
            "import os, time, warnings\n"
            "warnings.simplefilter('always')\n"
            "for i in range(60):\n"
            "    print(i)\n"
            "    time.sleep(0.04 + i * 0.0003)\n"
            "    if os.fork() == 0: os._exit(0)\n"
            "    _ = os.wait()")
        self.assertEqual(self.printed(msgs), [("stdout", "".join(f"{i}\n" for i in range(60)))])

    def test_a_signal_handler_can_raise_while_the_cell_forks(self):
        # Python drops what a handler raises inside an at-fork hook, so the kernel must not wait in one.
        msgs = self.execute(
            "import os, signal, time\n"
            "class Stop(Exception): pass\n"
            "def stop(*_): raise Stop\n"
            "_ = signal.signal(signal.SIGALRM, stop)\n"
            "parent, stopped = os.getpid(), 0\n"
            "for round in range(100):\n"
            "    print('x')\n"
            "    try:\n"
            "        _ = signal.setitimer(signal.ITIMER_REAL, 0.0001 + round * 0.00001)\n"
            "        if os.fork() == 0: os._exit(0)\n"
            "        time.sleep(0.05)\n"
            "    except Stop: stopped += 1\n"
            "    finally:\n"
            "        if os.getpid() != parent: os._exit(0)\n"
            "stopped")
        self.assertEqual(self.printed(msgs), [("stdout", "x\n" * 100)])
        self.assertEqual(msgs[-3]["data"][0]["text"], "100")

    def test_a_fork_in_a_cell_with_threads_still_warns_at_its_own_line(self):
        if sys.version_info < (3, 12):
            self.skipTest("Python 3.12 added the warning")
        msgs = self.execute(
            "import os, threading\n"
            "end = threading.Event()\n"
            "threading.Thread(target=end.wait).start()\n"
            "if os.fork() == 0: os._exit(0)\n"
            "end.set()")
        [(name, text)] = self.printed(msgs)
        self.assertEqual(name, "stderr")
        self.assertTrue(text.startswith("<run-1>:4: DeprecationWarning"), text)

    def test_output_still_arrives_during_the_run_after_a_fork(self):
        self.begin(
            "import os\n"
            "print('before')\n"
            "if os.fork() == 0: os._exit(0)\n"
            "_ = os.wait()\n"
            "print('after')\n"
            "while True: pass")
        text = ""
        while text != "before\nafter\n":
            text += self.recv()["text"]

    def test_a_cell_can_print_when_no_thread_can_start(self):
        msgs = self.execute(
            "import threading\n"
            "_ = threading.stack_size(1 << 50)\n"
            "try: threading.Thread(target=print).start()\n"
            "except RuntimeError: print('no threads')")
        self.assertEqual(self.printed(msgs), [("stdout", "no threads\n")])
        self.assertEqual(msgs[-1]["status"], "ok")

    def test_the_kernel_adds_no_thread_a_cell_could_wait_for(self):
        msgs = self.execute("import threading\nprint('x')\nlen(threading.enumerate())")
        self.assertEqual(msgs[-2]["data"][0]["text"], "1")

    def test_a_printing_cell_ends_when_the_server_is_gone(self):
        self.execute("import os\nos.dup2(os.open(os.devnull, os.O_WRONLY), 2)")  # hide the kernel's last traceback
        self.begin("import time\nwhile True:\n    print('tick')\n    time.sleep(0.05)", "e2")
        self.recv()
        self.lines.close()
        self.chan.close()
        self.proc.wait(timeout=5)

    def leave_mid_run(self, code, blocked=False):
        """Close the server's end while `code` runs, or once it is `blocked` in a system call,
        and give the kernel 5 s to end."""
        self.begin(f"print('blocking', flush=True)\n{code}" if blocked else code)
        if blocked:
            self.assertEqual(self.recv()["text"], "blocking\n")
            time.sleep(0.3)  # for the cell to enter the call
        self.lines.close()
        self.chan.close()
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.fail("the kernel outlived the server")

    def test_a_busy_cell_ends_when_the_server_is_gone(self):
        self.leave_mid_run("while True: pass")

    def test_a_sleeping_cell_ends_when_the_server_is_gone(self):
        self.leave_mid_run("import time\ntime.sleep(60)")

    def test_a_cell_blocked_in_recv_ends_when_the_server_is_gone(self):
        self.leave_mid_run("import socket\na, b = socket.socketpair()\na.recv(1)", blocked=True)

    def test_a_cell_waiting_for_a_subprocess_ends_when_the_server_is_gone(self):
        # cat ends once the kernel is gone and its stdin closes, so no process is left behind.
        self.leave_mid_run("import subprocess\nsubprocess.Popen(['cat'], stdin=subprocess.PIPE).wait()", blocked=True)

    def test_an_idle_kernel_still_ends_normally_when_the_server_is_gone(self):
        # Python flushes files and runs atexit handlers only at a normal exit.
        with tempfile.TemporaryDirectory() as folder:
            mark = Path(folder) / "mark"
            self.execute(f"import atexit\n_ = atexit.register(open({str(mark)!r}, 'w').close)")
            self.lines.close()
            self.chan.close()
            self.assertEqual(self.proc.wait(timeout=5), 0)
            self.assertTrue(mark.exists())

    def test_rebinding_the_streams_lasts_for_one_run(self):
        msgs = self.execute("import io, sys\nsys.stdout = io.StringIO()\nsys.stderr = None\nprint('kept by the cell')")
        self.assertEqual([m["type"] for m in msgs], ["done"])
        msgs = self.execute("print('out')\nprint('err', file=sys.stderr)", "e2")
        self.assertEqual(self.printed(msgs), [("stdout", "out\n"), ("stderr", "err\n")])

    def test_a_figure_warning_survives_a_rebound_stderr(self):
        # A stand-in for pyplot whose only figure can't be drawn.
        msgs = self.execute(
            "import sys, types\n"
            "fake = types.ModuleType('matplotlib.pyplot')\n"
            "fake.get_fignums = lambda: [1]\n"
            "sys.modules['matplotlib.pyplot'] = fake\n"
            "sys.stderr = None")
        self.assertEqual([name for name, _ in self.printed(msgs)], ["stderr"])
        self.assertIn("Figure 1 could not be rendered", msgs[0]["text"])
        self.assertEqual(msgs[-1]["status"], "ok")

    def test_every_run_shows_its_warnings(self):
        cell = "import warnings\nwarnings.warn('old')"
        for run, code in enumerate([cell, cell, "x = 1\nwarnings.warn('old')"], start=1):
            with self.subTest(run=run):
                self.assertEqual(self.printed(self.execute(code)), [
                    ("stderr", f"<run-{run}>:2: UserWarning: old\n  warnings.warn('old')\n")])

    def test_every_run_shows_a_warning_on_a_line_of_the_kernel(self):
        # A stand-in for pyplot whose only figure blames its caller, the kernel, for a warning.
        cell = (
            "import sys, types, warnings\n"
            "class Figure:\n"
            "    def savefig(self, *args, **kwargs): warnings.warn('drawn', stacklevel=2)\n"
            "fake = types.ModuleType('matplotlib.pyplot')\n"
            "fake.get_fignums, fake.figure, fake.close = lambda: [1], lambda number: Figure(), lambda number: None\n"
            "sys.modules['matplotlib.pyplot'] = fake")
        for run in (1, 2):
            with self.subTest(run=run):
                shown = [(name, len(re.findall(r"kernel\.py:\d+: UserWarning: drawn\n", text)))
                         for name, text in self.printed(self.execute(cell))]
                self.assertEqual(shown, [("stderr", 1)])

    def test_a_warning_repeated_in_one_run_shows_once(self):
        msgs = self.execute("import warnings\nfor _ in range(3): warnings.warn('old')")
        [(name, text)] = self.printed(msgs)
        self.assertEqual((name, text.count("UserWarning: old")), ("stderr", 1))

    def test_the_filters_a_cell_sets_hold_in_later_runs(self):
        self.execute("import warnings\nwarnings.simplefilter('ignore')")
        self.assertEqual(self.printed(self.execute("warnings.warn('old')")), [])

    def test_every_run_shows_its_warnings_after_a_cell_drops_the_warnings_module(self):
        self.execute("import sys\ndel sys.modules['warnings']")
        for run in (2, 3):
            with self.subTest(run=run):
                self.assertEqual(self.printed(self.execute("import warnings\nwarnings.warn('old')")), [
                    ("stderr", f"<run-{run}>:2: UserWarning: old\n  warnings.warn('old')\n")])

    def test_input_raises_eof_error(self):
        msgs = self.execute("input('Name? ')")
        self.assertEqual(self.printed(msgs), [("stdout", "Name? ")])
        self.assertEqual((msgs[-2]["ename"], msgs[-1]["status"]), ("EOFError", "error"))

    def test_a_child_process_gets_the_empty_stdin_too(self):
        msgs = self.execute(
            "import subprocess, sys\n"
            "subprocess.run([sys.executable, '-c', 'import sys; print(repr(sys.stdin.read()))'], stdout=-1).stdout")
        self.assertEqual(msgs[0]["data"][0]["text"], repr(b"''\n"))


class CompleteAndInspect(KernelTest):
    def test_complete_names_and_attributes(self):
        self.execute("import os\nvalue_one = 1\nvalue_two = 2")
        self.send({"type": "complete", "req_id": "c1", "code": "x = value_", "cursor": 10})
        reply = self.recv()
        self.assertEqual((reply["type"], reply["req_id"], reply["start"], reply["end"]), ("complete_reply", "c1", 4, 10))
        self.assertEqual(sorted(reply["matches"]), ["value_one", "value_two"])
        self.send({"type": "complete", "req_id": "c2", "code": "os.pa", "cursor": 5})
        reply = self.recv()
        self.assertEqual((reply["start"], reply["end"]), (3, 5))
        self.assertIn("path", reply["matches"])

    def test_matches_are_bare_names(self):
        # Matches replace code[start, end), so no "(" or trailing space is added.
        self.execute("s = 'text'")
        for req_id, code, expected in [("c5", "pri", "print"), ("c6", "whi", "while"), ("c7", "s.up", "upper")]:
            self.send({"type": "complete", "req_id": req_id, "code": code, "cursor": len(code)})
            self.assertEqual(self.recv()["matches"], [expected])

    def test_names_that_are_no_strings_are_left_out(self):
        self.execute("class C: pass\nc = C()\nc.__dict__[2024] = c.alpha = 1\nglobals()[2024] = value_one = 1")
        for req_id, code, expected in [("n1", "value_", "value_one"), ("n2", "c.al", "alpha")]:
            self.send({"type": "complete", "req_id": req_id, "code": code, "cursor": len(code)})
            self.assertEqual(self.recv()["matches"], [expected])

    @unittest.skipUnless(importlib.util.find_spec("pandas"), "pandas is not installed")
    def test_complete_offers_a_frames_columns(self):
        self.allow_cold_import()
        self.execute(
            "import pandas as pd\n"
            "df = pd.DataFrame({c: [1] for c in ['petal_length', 'petal_width', 'sepal', 'two words', 'class', 3]})\n"
            "class Sub(pd.DataFrame): pass\n"
            "sub = Sub({'petal': [1]})"
        )
        self.send({"type": "complete", "req_id": "f1", "code": "df.pe", "cursor": 5})
        self.assertEqual(self.recv()["matches"], ["petal_length", "petal_width"])
        self.send({"type": "complete", "req_id": "f2", "code": "df.", "cursor": 3})
        matches = self.recv()["matches"]
        self.assertTrue({"sepal", "groupby"} <= set(matches), matches)
        self.assertFalse({"two words", "class", "3"} & set(matches), matches)
        self.send({"type": "complete", "req_id": "f3", "code": "sub.pe", "cursor": 6})
        self.assertEqual(self.recv()["matches"], [])

    def test_private_names_only_when_asked(self):
        self.execute("class C:\n    _hidden = 1\n    shown = 2\nc = C()")
        self.send({"type": "complete", "req_id": "c8", "code": "c.", "cursor": 2})
        self.assertEqual(self.recv()["matches"], ["shown"])
        self.send({"type": "complete", "req_id": "c9", "code": "c._h", "cursor": 4})
        self.assertEqual(self.recv()["matches"], ["_hidden"])

    def test_complete_never_runs_code(self):
        self.execute("class P:\n    @property\n    def boom(self):\n        print('ran')\n        return 'x'\np = P()")
        self.send({"type": "complete", "req_id": "c10", "code": "p.boom.up", "cursor": 9})
        self.assertEqual(self.recv()["type"], "complete_reply")
        self.shutdown()
        self.assertEqual(self.proc.stdout.read(), b"")  # the getter never ran

    def test_hooks_never_run_during_complete_or_inspect(self):
        self.execute(
            "class G:\n"
            "    'A gadget.'\n"
            "    def __init__(self, size):\n        self.size = size\n"
            "    def __getattr__(self, n):\n        print('RAN getattr', n)\n        return 1\n"
            "    def __dir__(self):\n        print('RAN dir')\n        return ['zz']\n"
            "g = G(3)"
        )
        self.send({"type": "inspect", "req_id": "i5", "code": "g", "cursor": 1})
        self.assertEqual(self.recv()["text"], "G(size)\n\nA gadget.")
        self.send({"type": "complete", "req_id": "c11", "code": "g.si", "cursor": 4})
        self.assertEqual(self.recv()["matches"], ["size"])
        self.send({"type": "inspect", "req_id": "i6", "code": "g.nothing", "cursor": 4})
        self.assertIsNone(self.recv()["text"])
        self.shutdown()
        self.assertEqual(self.proc.stdout.read(), b"")  # no hook ran

    def test_inspect_gives_signature_and_doc(self):
        self.execute("def area(w, h):\n    'Area of a rectangle.'\n    return w * h")
        self.send({"type": "inspect", "req_id": "i1", "code": "area(2, 3)", "cursor": 2})
        self.assertEqual(self.recv(), {"type": "inspect_reply", "req_id": "i1", "text": "area(w, h)\n\nArea of a rectangle."})

    def test_failures_send_empty_replies(self):
        # Unknown name, bad cursor, missing code: each still answers by req_id.
        self.send({"type": "inspect", "req_id": "i2", "code": "nope", "cursor": 2})
        self.assertEqual(self.recv(), {"type": "inspect_reply", "req_id": "i2", "text": None})
        self.send({"type": "inspect", "req_id": "i3", "code": "x", "cursor": 99})
        self.assertEqual(self.recv(), {"type": "inspect_reply", "req_id": "i3", "text": None})
        self.send({"type": "complete", "req_id": "c3", "cursor": 0})
        self.assertEqual(self.recv(), {"type": "complete_reply", "req_id": "c3", "matches": [], "start": 0, "end": 0})
        self.send({"type": "complete", "req_id": "c4", "code": "x = ", "cursor": 4})
        self.assertEqual(self.recv(), {"type": "complete_reply", "req_id": "c4", "matches": [], "start": 4, "end": 4})

    def test_empty_replies_stay_inside_the_code(self):
        # The last cursor is between the two units of the emoji.
        for code, cursor, at in [("x", 99, 1), ("x", -3, 0), (None, 5, 0), ("😀", 99, 2), ("😀", 1, 1)]:
            self.send({"type": "complete", "req_id": "c12", "code": code, "cursor": cursor})
            self.assertEqual(self.recv(), {"type": "complete_reply", "req_id": "c12", "matches": [], "start": at, "end": at})

    def test_offsets_count_utf16_units(self):
        # 😀 and 𠀀 are two units each, as in a JavaScript string, and 世 is one.
        self.execute("value_one = 1\n𠀀_one = 1\ndef area(w): pass")
        for code, cursor, expected in [
            ("'😀'; value_ + 1", 12, (["value_one"], 6, 12)),
            ("'😀'; value_", 12, (["value_one"], 6, 12)),
            ("'世'; value_", 11, (["value_one"], 5, 11)),
            ("x = 𠀀_", 7, (["𠀀_one"], 4, 7)),
        ]:
            self.send({"type": "complete", "req_id": "c13", "code": code, "cursor": cursor})
            reply = self.recv()
            self.assertEqual((reply["matches"], reply["start"], reply["end"]), expected)
        self.send({"type": "inspect", "req_id": "i7", "code": "'😀';area(w)", "cursor": 9})
        self.assertEqual(self.recv()["text"], "area(w)")

    def test_inspect_never_runs_the_repr_of_a_default(self):
        self.execute(
            "class Loud:\n    def __repr__(self):\n        print('RAN repr')\n        return 'loud'\n"
            "class LoudInt(Loud, int): pass\n"
            "class LoudList(Loud, list): pass\n"
            "def f(a, b=1, c='x', d=None, e=(8, 6), g=[], h=Loud(), *, i=LoudInt(), j=LoudList(), k=[Loud()], m: int=Loud()): pass\n"
            "class C:\n    def __init__(self, size=Loud()): pass\n"
            "    def grow(self, by=Loud()): pass\n"
            "c = C()"
        )
        for code, expected in [
            ("f", "f(a, b=1, c='x', d=None, e=(8, 6), g=[], h=..., *, i=..., j=..., k=..., m: int = ...)"),
            ("C", "C(size=...)"),
            ("c.grow", "C.grow(self, by=...)"),
        ]:
            self.send({"type": "inspect", "req_id": "i8", "code": code, "cursor": len(code)})
            self.assertEqual(self.recv()["text"], expected)
        self.shutdown()
        self.assertEqual(self.proc.stdout.read(), b"")  # no repr ran

    def test_inspect_shows_string_annotations_as_written(self):
        self.execute("from __future__ import annotations\ndef f(x: Later, y: int = 1) -> Later:\n    'Doc.'")
        self.send({"type": "inspect", "req_id": "a1", "code": "f", "cursor": 1})
        self.assertEqual(self.recv()["text"], "f(x: Later, y: int = 1) -> Later\n\nDoc.")

    def test_inspect_runs_no_annotations_repr(self):
        self.execute(
            "class Loud:\n    def __repr__(self):\n        print('RAN repr')\n        return 'Loud()'\n"
            "class LoudStr(str):\n    __hash__ = str.__hash__\n    def __eq__(self, other):\n        print('RAN eq')\n        return False\n"
            "class Odd: pass\nOdd.__module__ = LoudStr('m')\n"
            "def h(x: Loud(), y: int, w: list[int] = 1, z: Odd = 2) -> Loud(): pass"
        )
        self.send({"type": "inspect", "req_id": "a2", "code": "h", "cursor": 1})
        lazy = sys.version_info >= (3, 14)
        expected = "h(x: Loud(), y: int, w: list[int] = 1, z: Odd = 2) -> Loud()" if lazy else "h(x, y: int, w=1, z=2)"
        self.assertEqual(self.recv()["text"], expected)
        self.shutdown()
        self.assertEqual(self.proc.stdout.read(), b"")  # no repr ran

    @unittest.skipUnless(sys.version_info >= (3, 14), "only Python 3.14+ evaluates annotations lazily")
    def test_inspect_evaluates_no_lazy_annotation(self):
        self.execute("def f(x: print('RAN') = 1):\n    'Doc.'\ndef g(x: Missing):\n    'Doc.'")
        for code, expected in [("f", "f(x: print('RAN') = 1)\n\nDoc."), ("g", "g(x: Missing)\n\nDoc.")]:
            self.send({"type": "inspect", "req_id": "a3", "code": code, "cursor": 1})
            self.assertEqual(self.recv()["text"], expected)
        self.shutdown()
        self.assertEqual(self.proc.stdout.read(), b"")  # no annotation ran

    @unittest.skipUnless(importlib.util.find_spec("numpy"), "numpy is not installed")
    def test_inspect_describes_a_numpy_function_by_what_it_wraps(self):
        self.allow_cold_import()
        self.execute("import numpy as np")
        self.send({"type": "inspect", "req_id": "a4", "code": "np.sum", "cursor": 6})
        text = self.recv()["text"]
        self.assertTrue(text.startswith("sum(a, axis=None"), text)
        self.assertTrue(text.split("\n\n")[1].startswith("Sum of array elements over a given axis."), text)
        self.send({"type": "inspect", "req_id": "a5", "code": "np.linspace", "cursor": 11})
        text = self.recv()["text"]
        self.assertTrue(text.startswith("linspace(start, stop, num=50"), text)

    def test_inspect_never_runs_code(self):
        self.execute("class P:\n    @property\n    def boom(self):\n        print('ran')\n        return 1\np = P()")
        self.send({"type": "inspect", "req_id": "i4", "code": "p.boom()", "cursor": 3})
        reply = self.recv()
        self.assertEqual(reply["type"], "inspect_reply")
        self.assertIsNotNone(reply["text"])
        self.shutdown()
        self.assertEqual(self.proc.stdout.read(), b"")  # the getter never ran


class ProtocolErrors(KernelTest):
    def expect_protocol_error(self, evalue_start):
        reply = self.recv()
        self.assertEqual((reply["type"], reply["exec_id"], reply["ename"]), ("error", None, "ProtocolError"))
        self.assertTrue(reply["evalue"].startswith(evalue_start), reply["evalue"])
        self.assertEqual(reply["traceback"], [])

    def test_unknown_message_gets_error(self):
        self.send({"type": "bogus"})
        # Same shape as ErrorMessage in packages/protocol/src/kernel.ts.
        self.assertEqual(self.recv(), {"type": "error", "exec_id": None, "ename": "ProtocolError",
                                       "evalue": "unknown message type 'bogus'", "traceback": []})
        self.shutdown()

    def test_malformed_lines_get_errors_and_the_kernel_keeps_going(self):
        self.send_raw("{not json")
        self.expect_protocol_error("invalid JSON")
        self.send_raw("[1, 2]")
        self.expect_protocol_error("expected a JSON object")
        self.send({"type": "execute", "code": "1"})
        self.expect_protocol_error("execute needs a string exec_id")
        self.send({"type": "execute", "exec_id": "e9"})
        self.assertEqual(self.recv(), {"type": "error", "exec_id": "e9", "ename": "ProtocolError",
                                       "evalue": "execute needs a string code", "traceback": []})
        self.assertEqual(self.recv(), {"type": "done", "exec_id": "e9", "status": "error", "reads": []})
        self.send({"type": "complete", "code": "pri", "cursor": 3})
        self.expect_protocol_error("complete needs a string req_id")
        self.send({"type": "inspect", "req_id": 7, "code": "x", "cursor": 0})
        self.expect_protocol_error("inspect needs a string req_id")
        self.chan.sendall(b"\xff\xfe\n")
        self.expect_protocol_error("invalid JSON")
        self.send_raw("")  # blank lines are ignored
        self.assertEqual(self.execute("2")[0]["data"][0]["text"], "2")
        self.shutdown()



PNG = b"\x89PNG\r\n\x1a\nfake"

# A stand-in for a pandas DataFrame, as the kernel never imports pandas. `DataFrame(3)` has 3 rows of one column.
# `rendered` holds the shape of each frame whose CSV was made. Its slices are a `Frame` also in a subclass.
FRAME = """
class DataFrame:
    __module__ = "pandas.core.frame"

    def __init__(self, rows, columns=1):
        self.shape = (rows, columns)

    @property
    def iloc(self):
        return Rows(self.shape)

    def _repr_html_(self):
        return "<table></table>"

    def to_csv(self, na_rep=""):
        rendered.append(self.shape)
        return "a\\n" + "".join(f"{i}\\n" for i in range(self.shape[0]))

    def __repr__(self):
        return "df"

class Rows:
    def __init__(self, shape):
        self.shape = shape

    def __getitem__(self, at):
        return Frame(*(len(range(n)[part] if isinstance(part, slice) else part) for n, part in zip(self.shape, at)))

Frame, rendered = DataFrame, []
"""


def frame_csv(rows):
    """What FRAME's `to_csv` gives for this many rows."""
    return "a\n" + "".join(f"{i}\n" for i in range(rows))


# FRAME's frames, but each row is `width` digits long. Its slices are long too.
LONG_ROWS = """
class DataFrame(Frame):
    __module__ = "pandas.core.frame"

    def to_csv(self, na_rep=""):
        rendered.append(self.shape)
        return "a\\n" + "".join(f"{{i:0{width}}}\\n" for i in range(self.shape[0]))

Frame = DataFrame
"""


def long_rows(width):
    return FRAME + LONG_ROWS.format(width=width)


# A stand-in for pandas' hashing, which the kernel finds once a cell imported pandas. A hash is the shape and whether with
# the index, as `hashed` holds. Columns are numbers unless DataFrame.kind is "O": then each value shows a new address.
FAKE_HASHING = """
import itertools, sys, types

class Kind:
    def __init__(self, kind):
        self.kind = kind

class Hashes(bytes):
    def to_numpy(self):
        return self

addresses = itertools.count()
class Values:
    def __init__(self, count):
        self.count = count

    def ravel(self):
        return [f"<O object at 0x{next(addresses):x}>" for _ in range(self.count)]

hashed = []
def hash_pandas_object(frame, index):
    hashed.append((frame.shape, index))
    return Hashes(repr((frame.shape, index)).encode())

sys.modules["pandas.util"] = types.SimpleNamespace(hash_pandas_object=hash_pandas_object)
DataFrame.kind, DataFrame.index = "i", types.SimpleNamespace(dtype=Kind("i"))
DataFrame.dtypes = property(lambda self: [Kind(self.kind)] * self.shape[1])
DataFrame.columns = property(lambda self: ("a",) * self.shape[1])
DataFrame.to_numpy = lambda self: Values(self.shape[0] * self.shape[1])
"""


class RichOutput(KernelTest):
    def result(self, code):
        msgs = self.execute(code)
        self.assertEqual(msgs[-1]["status"], "ok", msgs)
        results = [m for m in msgs if m["type"] == "result"]
        self.assertEqual(len(results), 1, msgs)
        return results[0]["data"]

    def blob(self, digest):
        data = (self.blob_dir / digest).read_bytes()
        self.assertEqual(hashlib.sha256(data).hexdigest(), digest)
        return data

    def test_html_repr(self):
        data = self.result(
            "class T:\n"
            "    def _repr_html_(self): return '<b>hi</b>'\n"
            "    def __repr__(self): return 'T()'\n"
            "T()")
        self.assertEqual(data, [{"mime": "text/html", "text": "<b>hi</b>"}, {"mime": "text/plain", "text": "T()"}])

    def test_svg_repr(self):
        data = self.result(
            "class S:\n"
            "    def _repr_svg_(self): return '<svg/>'\n"
            "    def __repr__(self): return 'S()'\n"
            "S()")
        self.assertEqual(data, [{"mime": "image/svg+xml", "text": "<svg/>"}, {"mime": "text/plain", "text": "S()"}])

    def test_png_repr_is_a_blob(self):
        data = self.result(
            "class P:\n"
            f"    def _repr_png_(self): return {PNG!r}\n"
            "    def __repr__(self): return 'P()'\n"
            "P()")
        self.assertEqual([d["mime"] for d in data], ["image/png", "text/plain"])
        self.assertNotIn("text", data[0])
        self.assertEqual(self.blob(data[0]["blob"]), PNG)

    def test_png_repr_as_base64_text(self):
        import base64
        data = self.result(
            "class P:\n"
            f"    def _repr_png_(self): return {base64.b64encode(PNG).decode()!r}\n"
            "P()")
        self.assertEqual(self.blob(data[0]["blob"]), PNG)

    def test_same_blob_is_stored_once(self):
        code = f"class P:\n    def _repr_png_(self): return {PNG!r}\nP()"
        first = self.result(code)[0]["blob"]
        second = self.result(code)[0]["blob"]
        self.assertEqual(first, second)
        self.assertEqual(os.listdir(self.blob_dir), [first])  # no temp files left either

    def test_a_blob_shown_again_counts_as_new_so_that_nb_gc_leaves_it(self):
        code = f"class P:\n    def _repr_png_(self): return {PNG!r}\nP()"
        path = self.blob_dir / self.result(code)[0]["blob"]
        os.utime(path, (0, 0))
        self.result(code)
        self.assertGreater(path.stat().st_mtime, time.time() - 60)

    def test_a_missing_nb_folder_is_created_for_its_owner_only(self):
        nb = self.blob_dir.parent
        nb.parent.chmod(0o755)
        self.assertFalse(nb.exists())
        self.execute("import os\nos.umask(0o022)")  # a stricter one would hide the problem
        self.result(f"class P:\n    def _repr_png_(self): return {PNG!r}\nP()")
        self.assertEqual(oct(nb.stat().st_mode & 0o777), "0o700")

    def test_all_reprs_richest_first(self):
        data = self.result(
            "class A:\n"
            "    def _repr_html_(self): return '<i>a</i>'\n"
            "    def _repr_svg_(self): return '<svg/>'\n"
            f"    def _repr_png_(self): return {PNG!r}\n"
            "A()")
        self.assertEqual([d["mime"] for d in data], ["text/html", "image/svg+xml", "image/png", "text/plain"])

    def test_broken_or_wrong_reprs_are_skipped(self):
        data = self.result(
            "class B:\n"
            "    def _repr_html_(self): raise ValueError('no')\n"
            "    def _repr_svg_(self): return 42\n"
            "    def _repr_png_(self): return 'not base64!'\n"
            "    def __repr__(self): return 'B()'\n"
            "B()")
        self.assertEqual(data, [{"mime": "text/plain", "text": "B()"}])

    def test_a_class_is_not_asked_for_its_instances_reprs(self):
        data = self.result("class C:\n    def _repr_html_(self): return '<b/>'\nC")
        self.assertEqual([d["mime"] for d in data], ["text/plain"])

    def test_large_text_goes_to_a_blob(self):
        data = self.result(f"class H:\n    def _repr_html_(self): return 'x' * {300 * 1024}\nH()")
        self.assertEqual(data[0]["mime"], "text/html")
        self.assertEqual(self.blob(data[0]["blob"]), b"x" * (300 * 1024))

    def test_dataframe_gives_html_and_csv(self):
        data = self.result(FRAME + "DataFrame(2)")
        self.assertEqual(data, [
            {"mime": "text/html", "text": "<table></table>"},
            {"mime": "text/csv", "text": "a\n0\n1\n"},
            {"mime": "application/vnd.nb.shape", "text": "2×1"},
            {"mime": "text/plain", "text": "df"},
        ])

    def test_a_long_dataframe_gives_only_the_csv_of_its_first_rows_and_its_shape(self):
        for rows, sent in ((1000, 1000), (1001, 1000), (5000, 1000)):
            with self.subTest(rows=rows):
                self.assertEqual(self.result(FRAME + f"DataFrame({rows})")[1:3], [
                    {"mime": "text/csv", "text": frame_csv(sent)},
                    {"mime": "application/vnd.nb.shape", "text": f"{rows}×1"},
                ])
                self.assertEqual(self.result("max(rendered)")[0]["text"], f"({sent}, 1)")

    def test_a_wide_dataframe_gives_only_the_csv_of_its_first_100_columns_and_its_shape(self):
        for columns, sent in ((100, 100), (101, 100), (20_000, 100)):
            with self.subTest(columns=columns):
                data = self.result(FRAME + f"DataFrame(2, {columns})")
                self.assertEqual([d["mime"] for d in data], ["text/html", "text/csv", "application/vnd.nb.shape", "text/plain"])
                self.assertEqual(data[2]["text"], f"2×{columns}")
                self.assertEqual(self.result("max(rendered)")[0]["text"], f"(2, {sent})")

    def test_a_frame_of_long_rows_gives_only_the_rows_within_256_kib_and_how_many_those_are(self):
        # 870 rows of 301 bytes and the header's 2 fit in 256 KiB, and a 871st doesn't.
        for rows, sent in ((5000, 870), (900, 870), (871, 870), (870, 870)):
            with self.subTest(rows=rows):
                data = self.result(long_rows(300) + f"DataFrame({rows})")
                csv = "a\n" + "".join(f"{i:0300}\n" for i in range(sent))
                self.assertLessEqual(len(csv), 256 * 1024)
                self.assertEqual(data[1:3], [{"mime": "text/csv", "text": csv}, {"mime": "application/vnd.nb.shape", "text": f"{rows}×1"}])
                kept = [{"mime": "application/vnd.nb.csv-rows", "text": "870"}] if sent < rows else []
                self.assertEqual(data[3:-1], kept)
                self.assertEqual(self.result("max(rendered)")[0]["text"], f"({sent}, 1)")  # no more is ever written

    def test_a_frame_whose_rows_grow_long_gives_rows_within_256_kib_and_writes_the_long_ones_once(self):
        data = self.result(FRAME + textwrap.dedent("""
            class DataFrame(Frame):
                __module__ = "pandas.core.frame"

                def to_csv(self, na_rep=""):
                    rendered.append(self.shape)
                    return "a\\n" + "".join(("y" * 3000 if i >= 100 else "y") + "\\n" for i in range(self.shape[0]))

            Frame = DataFrame
            DataFrame(1000)
        """))
        kept = int(data[3]["text"])
        self.assertEqual(data[1]["text"], "a\n" + "".join(("y" * 3000 if i >= 100 else "y") + "\n" for i in range(kept)))
        self.assertLessEqual(len(data[1]["text"]), 256 * 1024)
        self.assertGreater(kept, 0)
        self.assertEqual(self.result("[n for n, _ in rendered if n > 200]")[0]["text"], "[1000]")

    def test_a_frame_whose_first_row_is_over_256_kib_gives_its_header_alone(self):
        data = self.result(long_rows(300_000) + "DataFrame(5000)")
        self.assertEqual(data[1:4], [
            {"mime": "text/csv", "text": "a\n"},
            {"mime": "application/vnd.nb.shape", "text": "5000×1"},
            {"mime": "application/vnd.nb.csv-rows", "text": "0"},
        ])
        self.assertEqual(self.result("max(rendered)")[0]["text"], "(1, 1)")

    def test_a_long_first_row_keeps_the_short_rows_after_it_that_fit(self):
        # Its first row alone says no second one fits.
        for width in (140_000, 200_000):
            with self.subTest(width=width):
                data = self.result(FRAME + textwrap.dedent(f"""
                    class DataFrame(Frame):
                        __module__ = "pandas.core.frame"

                        def to_csv(self, na_rep=""):
                            return "a\\n" + "".join(("x" * {width} if i == 0 else "y" * 40) + "\\n" for i in range(self.shape[0]))

                    Frame = DataFrame
                    DataFrame(1000)
                """))
                csv = "a\n" + "x" * width + "\n" + ("y" * 40 + "\n") * 999
                self.assertLessEqual(len(csv), 256 * 1024)
                self.assertEqual(data[1:-1], [{"mime": "text/csv", "text": csv}, {"mime": "application/vnd.nb.shape", "text": "1000×1"}])

    def test_a_missing_value_is_written_as_nan(self):
        data = self.result(FRAME + textwrap.dedent("""
            class DataFrame(Frame):
                __module__ = "pandas.core.frame"

                def to_csv(self, na_rep=""):
                    return f",f,s\\n0,{na_rep},\\n"

            Frame = DataFrame
            DataFrame(1)
        """))
        self.assertEqual(data[1], {"mime": "text/csv", "text": ",f,s\n0,NaN,\n"})

    def test_a_cut_frame_gives_a_hash_of_all_of_its_numbers_as_pandas_hashes_them_and_of_its_column_names(self):
        self.execute(FRAME + FAKE_HASHING)
        for shape, cut in (("2", False), ("1000", False), ("1001", True), ("2, 100", False), ("2, 101", True)):
            with self.subTest(shape=shape):
                data = self.result(f"hashed.clear()\nDataFrame({shape})")
                if not cut:
                    self.assertNotIn("application/vnd.nb.frame-hash", [d["mime"] for d in data])
                    continue
                rows, columns = (int(n) for n in f"{shape}, 1".split(",")[:2])
                digest = hashlib.sha256("\0".join(("a",) * columns).encode() + repr(((rows, columns), True)).encode()).hexdigest()
                self.assertEqual(data[-2], {"mime": "application/vnd.nb.frame-hash", "text": digest})
                # All of the frame with its index, not its CSV's part.
                self.assertEqual(self.result("hashed")[0]["text"], repr([((rows, columns), True)]))
        data = self.result(long_rows(300) + FAKE_HASHING + "DataFrame(900)")  # cut by its bytes alone
        self.assertEqual([d["mime"] for d in data][2:-1],
                         ["application/vnd.nb.shape", "application/vnd.nb.csv-rows", "application/vnd.nb.frame-hash"])

    def test_a_cut_frame_hashes_values_that_are_not_numbers_by_their_text_without_addresses(self):
        self.execute(FRAME + FAKE_HASHING + "DataFrame.kind = 'O'")
        first, second = (self.result("DataFrame(1001)")[-2] for _ in range(2))
        texts = "\0".join(["<O object at 0x>"] * 1001 + ["a"])
        digest = hashlib.sha256(texts.encode() + repr(((1001, 0), True)).encode()).hexdigest()
        self.assertEqual(first, {"mime": "application/vnd.nb.frame-hash", "text": digest})
        self.assertEqual(second, first)  # though each value showed another address

    def test_a_frame_that_would_take_long_to_hash_gets_no_hash(self):
        self.execute(FRAME + FAKE_HASHING)
        for kind, shape, hashes in (
            ("i", "1000, 1000", True), ("i", "1001, 1000", False),  # its cells
            ("i", "2, 1000", True), ("i", "2, 1001", False),  # its columns
            ("O", "100_000", True), ("O", "100_001", False),  # its values that aren't numbers
            ("O", "50_000, 2", True), ("O", "50_001, 2", False),
        ):
            with self.subTest(kind=kind, shape=shape):
                data = self.result(f"hashed.clear()\nDataFrame.kind = {kind!r}\nDataFrame({shape})")
                self.assertEqual("application/vnd.nb.frame-hash" in [d["mime"] for d in data], hashes)
                self.assertEqual(self.result("len(hashed)")[0]["text"], str(int(hashes)))  # none is begun

    def test_a_frame_gets_no_hash_without_pandas(self):
        data = self.result(FRAME + FAKE_HASHING + "del sys.modules['pandas.util']\nDataFrame(5000)")
        self.assertNotIn("application/vnd.nb.frame-hash", [d["mime"] for d in data])

    def test_other_classes_named_dataframe_get_no_csv(self):
        data = self.result("class DataFrame:\n    def to_csv(self): return 'x'\nDataFrame()")
        self.assertEqual([d["mime"] for d in data], ["text/plain"])
        data = self.result("class DataFrame:\n    __module__ = None\n    def to_csv(self): return 'x'\nDataFrame()")
        self.assertEqual([d["mime"] for d in data], ["text/plain"])

    @unittest.skipUnless(importlib.util.find_spec("pandas"), "pandas is not installed")
    def test_real_dataframe(self):
        self.allow_cold_import()
        data = self.result("import pandas as pd\npd.DataFrame({'a': [1, 2]})")
        self.assertEqual([d["mime"] for d in data], ["text/html", "text/csv", "application/vnd.nb.shape", "text/plain"])
        self.assertEqual([d["text"] for d in data[1:3]], [",a\n0,1\n1,2\n", "2×1"])
        data = self.result("pd.DataFrame({'a': range(5000)})")
        self.assertEqual([d["text"] for d in data[1:3]], [",a\n" + "".join(f"{i},{i}\n" for i in range(1000)), "5000×1"])
        data = self.result("pd.DataFrame([range(101)])")
        self.assertEqual([d["text"] for d in data[1:3]], ["," + ",".join(map(str, range(100))) + "\n0," + ",".join(map(str, range(100))) + "\n", "1×101"])
        # A line per level of its columns, and one for the index's name, so the shape and not the lines tells its rows.
        data = self.result("df = pd.DataFrame([[i, i] for i in range(1000)], columns=pd.MultiIndex.from_tuples([('a', 'x'), ('a', 'y')]))\n"
                           "df.index.name = 'i'\ndf")
        self.assertEqual([d["text"] for d in data[1:3]], [",a,a\n,x,y\ni,,\n" + "".join(f"{i},{i},{i}\n" for i in range(1000)), "1000×2"])

    @unittest.skipUnless(importlib.util.find_spec("pandas"), "pandas is not installed")
    def test_real_dataframe_edges(self):
        self.allow_cold_import()
        data = self.result("import pandas as pd\npd.DataFrame({'f': [1.5, None], 's': ['', None], 't': pd.to_datetime(['2020-01-01', None])})")
        self.assertEqual(data[1]["text"], ",f,s,t\n0,1.5,,2020-01-01\n1,NaN,NaN,NaN\n")
        data = self.result("pd.DataFrame({'s': ['y' * 3000] * 2000})")
        self.assertEqual([d["mime"] for d in data][1:-1], ["text/csv", "application/vnd.nb.shape", "application/vnd.nb.csv-rows", "application/vnd.nb.frame-hash"])
        self.assertEqual(data[3]["text"], "87")
        self.assertLessEqual(len(data[1]["text"].encode()), 256 * 1024)
        self.assertEqual(data[1]["text"].count("\n"), 1 + 87)

        def digest(code):
            return {d["mime"]: d["text"] for d in self.result(code)}.get("application/vnd.nb.frame-hash")

        same = digest("df = pd.DataFrame({'a': range(5000), 'b': [[i] for i in range(5000)]})\ndf")  # lists, which pandas can't hash
        self.assertEqual(digest("pd.DataFrame({'a': range(5000), 'b': [[i] for i in range(5000)]})"), same)
        self.assertNotEqual(digest("df.loc[4000, 'a'] = -1\ndf"), same)
        frame = digest("df = pd.DataFrame({'a': range(5000), 's': [str(i) for i in range(5000)]})\ndf")
        self.assertEqual(digest("df.copy()"), frame)
        self.assertNotEqual(digest("df.loc[4000, 's'] = 'x'\ndf"), frame)
        wide = digest("df = pd.DataFrame([range(150)])\ndf")
        self.assertNotEqual(digest("df.rename(columns={149: 'last'})"), wide)
        self.assertIsNone(digest("pd.DataFrame({'a': range(1000)})"))

    @unittest.skipUnless(importlib.util.find_spec("pandas"), "pandas is not installed")
    def test_real_dataframe_hash_limits(self):
        self.allow_cold_import()

        def digest(code):
            return {d["mime"]: d["text"] for d in self.result(code)}.get("application/vnd.nb.frame-hash")

        self.execute("import pandas as pd\nclass O: pass")
        objects = digest("pd.DataFrame({'o': [O() for _ in range(1001)]})")
        self.assertIsNotNone(objects)
        self.assertEqual(digest("pd.DataFrame({'o': [O() for _ in range(1001)]})"), objects)  # though their addresses differ
        for code, hashes in (
            ("pd.DataFrame({'a': range(1_000_000)})", True),
            ("pd.DataFrame({'a': range(1_000_001)})", False),
            ("pd.DataFrame({'s': ['y'] * 100_000})", True),
            ("pd.DataFrame({'s': ['y'] * 100_001})", False),
            ("pd.DataFrame({'a': range(100_000)}, index=[str(i) for i in range(100_000)])", True),
            ("pd.DataFrame({'a': range(100_001)}, index=[str(i) for i in range(100_001)])", False),
            ("pd.DataFrame({'s': ['y' * 159] * 100_000})", True),  # 16M characters of text, with the column's name
            ("pd.DataFrame({'s': ['y' * 160] * 100_000})", False),
            ("pd.DataFrame({'l': [[0] * 100] * 999 + [[0] * 50] * 2})", True),  # 100k items in its lists
            ("pd.DataFrame({'l': [[0] * 100] * 999 + [[0] * 50, [0] * 51]})", False),
            ("pd.DataFrame({'d': [{'k': 0}] * 1001})", False),
            ("pd.DataFrame({'l': [[{'k': 0}]] * 1001})", False),
            ("pd.DataFrame({'a': range(2002)}, index=pd.MultiIndex.from_product([range(1001), ['x', 'y']]))", True),
        ):
            with self.subTest(code=code):
                self.assertEqual(digest(code) is not None, hashes)
        self.execute("rng = __import__('numpy').random.default_rng(0)\n"
                     "embeddings = pd.DataFrame({'id': range(20_000), 'emb': list(rng.random((20_000, 768)))})")
        started = time.monotonic()
        self.assertIsNone(digest("embeddings"))
        self.assertLess(time.monotonic() - started, 1)  # each array's str() took 3 ms, so a minute in all
        self.execute("big = pd.DataFrame({'s': [str(i) for i in range(2_000_000)], 'f': 0.5})")
        started = time.monotonic()
        self.assertIsNone(digest("big"))
        self.assertLess(time.monotonic() - started, 1)  # a hash of all of it took seconds, as its whole CSV had (#55)

    def test_no_figures_without_pyplot(self):
        msgs = self.execute("x = 1")
        self.assertEqual([m["type"] for m in msgs], ["vars", "done"])
        self.assertFalse(self.blob_dir.exists())


@unittest.skipUnless(importlib.util.find_spec("matplotlib"), "matplotlib is not installed")
class Figures(KernelTest):
    def test_open_figures_are_sent_as_png_at_cell_end(self):
        msgs = self.execute(
            "import matplotlib\n"
            "import matplotlib.pyplot as plt\n"
            "plt.plot([1, 2])\n"
            "plt.figure()\n"
            "plt.plot([2, 1])\n"
            "backend = matplotlib.get_backend()")
        displays = [m for m in msgs if m["type"] == "display"]
        self.assertEqual(len(displays), 2, msgs)
        for d in displays:
            [png] = d["data"]
            self.assertEqual(png["mime"], "image/png")
            self.assertTrue((self.blob_dir / png["blob"]).read_bytes().startswith(b"\x89PNG"))
        self.assertEqual(msgs[-1]["status"], "ok")
        # Figures are closed once sent, and the backend is Agg.
        again = self.execute("print(plt.get_fignums(), backend.lower())", exec_id="e2")
        printed = "".join(m["text"] for m in again if m["type"] == "stream")
        self.assertEqual(printed, "[] agg\n")

    def test_figures_are_sent_after_the_result_and_after_an_error(self):
        msgs = self.execute("import matplotlib.pyplot as plt\nplt.plot([1])\n1 + 1")
        self.assertEqual([m["type"] for m in msgs], ["result", "display", "done"])
        msgs = self.execute("plt.plot([1])\n1 / 0", exec_id="e2")
        self.assertEqual([m["type"] for m in msgs], ["error", "display", "done"])

    def test_interrupt_while_rendering_ends_the_run_and_closes_figures(self):
        msgs = self.execute(
            "import matplotlib.pyplot as plt\n"
            "from matplotlib.artist import Artist\n"
            "class Boom(Artist):\n"
            "    def draw(self, renderer): raise KeyboardInterrupt\n"
            "plt.figure().add_artist(Boom())\n"
            "plt.figure()\n"
            "_ = plt.plot([1])")
        self.assertEqual([m["type"] for m in msgs if m["type"] != "stream"], ["error", "done"])
        self.assertEqual(msgs[-2]["ename"], "KeyboardInterrupt")
        self.assertEqual(msgs[-1]["status"], "interrupted")
        again = self.execute("print(plt.get_fignums())", exec_id="e2")
        self.assertEqual("".join(m["text"] for m in again if m["type"] == "stream"), "[]\n")
        self.assertEqual(again[-1]["status"], "ok")


# A stand-in for pyplot. A cell opens a figure with `opened[1] = Figure("one")`, whose file then holds `one svg`.
PYPLOT = """
import sys, types

class Figure:
    dpi = 100
    bbox_inches = "whole"

    def __init__(self, name):
        self.name, self.size = name, (6.4, 4.8)

    def get_size_inches(self):
        return self.size

    def set_size_inches(self, width, height):
        self.size = (width, height)

    def savefig(self, buf, **kwargs):
        saved.append((self.size, kwargs))
        buf.write(f"{self.name} {kwargs['format']}".encode())

class Failing(Figure):
    def savefig(self, buf, **kwargs):
        if kwargs["format"] != "png":
            raise self.name
        super().savefig(buf, **kwargs)

saved, opened = [], {}
plt = types.ModuleType("matplotlib.pyplot")
plt.get_fignums, plt.figure, plt.close = lambda: list(opened), opened.get, opened.pop
sys.modules["matplotlib.pyplot"] = plt
"""


class Pins(KernelTest):
    """Kernels that start in a project folder of their own."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.cwd = Path(tmp.name).resolve()
        super().setUp()

    def pinned(self, code, path, size=None):
        """Run a cell that is pinned to `path` and return its messages."""
        pin = {"path": path, "scale": 2}
        if size is not None:
            pin["size"] = {"width": size[0], "height": size[1]}
        return self.execute(code, pin=pin)

    def done(self, code, path, size=None):
        """The status of such a run, and why it wrote no file."""
        done = self.pinned(code, path, size)[-1]
        return done["status"], done.get("pin_error")

    def read(self, path):
        return (self.cwd / path).read_bytes()

    def value(self, code):
        return ast.literal_eval(self.execute(code)[0]["data"][-1]["text"])

    def test_a_pin_writes_the_last_figure(self):
        self.execute(PYPLOT)
        msgs = self.pinned("opened.update({1: Figure('one'), 2: Figure('two')})", "new/folder/a.svg")
        self.assertEqual(self.read("new/folder/a.svg"), b"two svg")
        self.assertEqual([m["type"] for m in msgs if m["type"] != "vars"], ["display", "display", "done"])
        self.assertEqual(msgs[-1], {"type": "done", "exec_id": "e1", "status": "ok", "reads": []})
        self.assertEqual(self.value("saved[2:]"),
                         [((6.4, 4.8), {"format": "svg", "dpi": 200, "bbox_inches": "tight"})])
        self.assertEqual(self.value("list(opened)"), [])
        self.pinned("opened[1] = Figure('again')", "new/folder/a.svg")
        self.assertEqual(self.read("new/folder/a.svg"), b"again svg")
        for path in ("B.SVG", "b.png", "b.pdf"):
            self.assertEqual(self.done("opened[1] = Figure('b')", path), ("ok", None))
            self.assertEqual(self.read(path), f"b {path[2:].lower()}".encode())

    def test_a_figure_comes_before_the_value(self):
        self.execute(PYPLOT + "class S:\n    def _repr_svg_(self): return '<svg/>'\n")
        self.pinned("opened[1] = Figure('one')\nS()", "a.svg")
        self.assertEqual(self.read("a.svg"), b"one svg")

    def test_a_pin_writes_a_value(self):
        self.pinned("class S:\n    def _repr_svg_(self): return '<svg>ü</svg>'\nS()", "a.svg")
        self.assertEqual(self.read("a.svg"), "<svg>ü</svg>".encode())
        self.pinned(f"class P:\n    def _repr_png_(self): return {PNG!r}\nP()", "a.png")
        self.assertEqual(self.read("a.png"), PNG)
        csv = frame_csv(100_000)
        self.assertGreater(len(csv), 256 * 1024)
        msgs = self.pinned(FRAME + "DataFrame(100_000)", "a.csv")
        self.assertEqual(self.read("a.csv"), csv.encode())  # all of it, though the page gets only the start
        [result] = [m for m in msgs if m["type"] == "result"]
        self.assertEqual(result["data"][1], {"mime": "text/csv", "text": frame_csv(1000)})
        self.assertEqual(msgs[-1]["reads"], [])

    def test_an_interrupt_while_a_frame_is_written_leaves_the_pin_alone(self):
        (self.cwd / "a.csv").write_bytes(b"old")
        code = FRAME + textwrap.dedent("""
            import signal

            class DataFrame(Frame):
                __module__ = "pandas.core.frame"

                def to_csv(self):
                    signal.raise_signal(signal.SIGINT)  # as ctrl-c does while all of a long frame is written
                    return super().to_csv()

            DataFrame(5000)
        """)
        self.assertEqual(self.done(code, "a.csv"), ("interrupted", None))
        self.assertEqual(self.read("a.csv"), b"old")

    def test_a_pin_with_a_size_gives_the_figure_its_own_back(self):
        self.execute(PYPLOT)
        self.pinned("fig = opened[1] = Figure('one')", "a.svg", (800, 500))
        [page, (size, kwargs)] = self.value("saved")
        self.assertEqual(page, ((6.4, 4.8), {"format": "png", "bbox_inches": "tight"}))
        self.assertEqual([round(inches, 6) for inches in size], [8, 5])
        self.assertEqual(kwargs, {"format": "svg", "dpi": 200, "bbox_inches": "whole"})
        self.assertEqual(self.value("fig.size"), (6.4, 4.8))
        self.assertEqual(self.done("fig = opened[1] = Failing(ValueError())", "a.svg", (800, 500))[0], "ok")
        self.assertEqual(self.value("fig.size"), (6.4, 4.8))

    def test_a_run_that_fails_leaves_the_pin_alone(self):
        self.execute(PYPLOT + textwrap.dedent("""
            import signal

            class Signalled(Figure):
                def savefig(self, buf, **kwargs):
                    if kwargs["format"] != "png":
                        signal.raise_signal(signal.SIGINT)  # as ctrl-c does while the pin is drawn
                    super().savefig(buf, **kwargs)
        """))
        (self.cwd / "a.svg").write_bytes(b"old")
        for code, status in (
            ("opened[1] = Figure('new')\n1 / 0", "error"),
            ("opened[1] = Figure('new')\nraise KeyboardInterrupt", "interrupted"),
            ("opened[1] = Failing(KeyboardInterrupt())", "interrupted"),
            ("1 / 0", "error"),
            ("opened[1] = Signalled('new')", "interrupted"),
        ):
            with self.subTest(code=code):
                self.assertEqual(self.done(code, "a.svg"), (status, None))
                self.assertEqual(self.read("a.svg"), b"old")

    def test_a_pin_is_replaced_in_one_step(self):
        self.execute(PYPLOT + "import os\nos.umask(0o022)\nos.chdir('/')\n")
        target, link = self.cwd / "target.svg", self.cwd / "link.svg"
        target.write_bytes(b"old")
        target.chmod(0o600)
        link.symlink_to("target.svg")
        with open(target, "rb") as reader:
            self.assertEqual(self.done("opened[1] = Figure('new')", "link.svg"), ("ok", None))
            self.assertEqual(reader.read(), b"old")
        self.assertTrue(link.is_symlink())
        self.assertEqual(target.read_bytes(), b"new svg")
        self.assertEqual(oct(target.stat().st_mode & 0o777), "0o644")
        self.assertEqual(sorted(os.listdir(self.cwd)), ["link.svg", "target.svg"])

    def test_a_pin_that_cannot_be_written_says_why(self):
        self.execute(PYPLOT)
        (self.cwd / "old.svg").write_bytes(b"old")
        (self.cwd / "folder.svg").mkdir()
        fix = "Fix this, then run the cell again."
        no_figure = "was not written, because the cell shows no figure. Show one, or change its pin."
        no_table = "was not written, because the cell doesn't end in a DataFrame. End it in one, or change its pin."
        for code, path, error in (
            ("1", "old.svg", f"old.svg {no_figure}"),
            ("", "figures/a.png", f"figures/a.png {no_figure}"),
            ("class S:\n    def _repr_svg_(self): return '<svg/>'\nS()", "a.pdf", f"a.pdf {no_figure}"),
            ("opened[1] = Figure('one')", "tables/a.CSV", f"tables/a.CSV {no_table}"),
            (FRAME + "class DataFrame(Frame):\n    __module__ = 'pandas'\n    def to_csv(self): raise ValueError('no csv')\n"
             "DataFrame(1)", "b.csv", f"b.csv was not written (ValueError: no csv). {fix}"),
            ("opened[1] = Failing(ValueError('no font'))", "old.svg",
             f"old.svg was not written (ValueError: no font). {fix}"),
            ("opened[1] = Figure('one')", "folder.svg",
             f"folder.svg was not written (IsADirectoryError: Is a directory). {fix}"),
        ):
            with self.subTest(path=path, code=code):
                msgs = self.pinned(code, path)
                self.assertEqual((msgs[-1]["status"], msgs[-1].get("pin_error")), ("ok", error))
                self.assertEqual(self.printed(msgs), [])
        # Python words this one differently from version to version.
        status, error = self.done("opened[1] = Figure('one')", "nul\0.svg")
        self.assertEqual((status, error.partition(":")[0]), ("ok", "nul\0.svg was not written (ValueError"))
        self.assertEqual(self.read("old.svg"), b"old")
        self.assertEqual(sorted(os.listdir(self.cwd)), ["folder.svg", "old.svg"])

    def test_what_a_figure_prints_is_not_sent_again_when_it_is_pinned(self):
        self.execute(PYPLOT + textwrap.dedent("""
            import logging, warnings
            logging.basicConfig()  # it keeps the sys.stderr of now

            class Loud(Figure):
                def savefig(self, buf, **kwargs):
                    print('drawn', flush=True)
                    warnings.warn('no glyph', stacklevel=2)
                    logging.warning('no font')
                    if kwargs['format'] == 'svg' and self.name == 'bad':
                        raise ValueError('no svg')
                    super().savefig(buf, **kwargs)
        """))
        for name, error in (("good", None), ("bad", "a.svg was not written (ValueError: no svg). "
                                                    "Fix this, then run the cell again.")):
            code = f"opened[1] = Loud({name!r})"
            for size in (None, (800, 500)):
                with self.subTest(name=name, size=size):
                    page = self.printed(self.execute(code))
                    for text in ("drawn", "no glyph\n", "no font"):
                        self.assertEqual("".join(sent for _, sent in page).count(text), 1, page)
                    msgs = self.pinned(code, "a.svg", size)
                    self.assertEqual(msgs[-1].get("pin_error"), error)
                    self.assertEqual(self.printed(msgs), page)

    def test_what_another_thread_prints_while_a_pin_is_drawn_is_sent(self):
        self.execute(PYPLOT + textwrap.dedent("""
            import threading

            class Slow(Figure):
                def savefig(self, buf, **kwargs):
                    if kwargs['format'] == 'svg':
                        thread = threading.Thread(target=print, args=('thread',))
                        thread.start()
                        thread.join()
                    super().savefig(buf, **kwargs)
        """))
        self.assertEqual(self.printed(self.pinned("opened[1] = Slow('one')", "a.svg")), [("stdout", "thread\n")])

    @unittest.skipUnless(importlib.util.find_spec("matplotlib"), "matplotlib is not installed")
    def test_real_figures(self):
        self.execute("import matplotlib.pyplot as plt\nplt.rcParams['savefig.bbox'] = 'tight'")
        plot = "fig = plt.figure(figsize=(3, 2))\n_ = plt.plot([1, 2])"
        for width, height in ((800, 500), (57, 29), (1, 333)):
            self.assertEqual(self.done(plot, "a.png", (width, height)), ("ok", None))
            self.assertEqual(struct.unpack(">II", self.read("a.png")[16:24]), (2 * width, 2 * height))
            self.assertEqual(self.value("fig.get_size_inches().tolist()"), [3.0, 2.0])
        [display] = [m for m in self.pinned(plot, "a.png") if m["type"] == "display"]
        page = (self.blob_dir / display["data"][0]["blob"]).read_bytes()
        for pinned, shown in zip(struct.unpack(">II", self.read("a.png")[16:24]), struct.unpack(">II", page[16:24])):
            self.assertAlmostEqual(pinned, 2 * shown, delta=4)
        self.assertEqual(self.done(plot, "a.svg", (800, 500)), ("ok", None))
        self.assertIn(b'width="576pt" height="360pt"', self.read("a.svg")[:500])
        self.assertEqual(self.done(plot, "a.pdf"), ("ok", None))
        self.assertTrue(self.read("a.pdf").startswith(b"%PDF"))

    @unittest.skipUnless(importlib.util.find_spec("matplotlib"), "matplotlib is not installed")
    def test_what_a_real_figure_warns_is_not_sent_again_when_it_is_pinned(self):
        self.execute("import matplotlib.pyplot as plt")
        code = "plt.rcParams['font.family'] = ['Nope Font', 'DejaVu Sans']\n_ = plt.title('漢')"
        page = self.printed(self.execute(code))
        for text in ("Nope Font", "missing from"):
            self.assertIn(text, page[0][1])
        for path in ("a.svg", "a.png", "a.pdf"):
            with self.subTest(path=path):
                self.assertEqual(self.printed(self.pinned(code, path)), page)
                self.assertGreater(len(self.read(path)), 0)


class Vars(KernelTest):
    def vars(self, code, exec_id="e1"):
        """The vars reported by one run, as {name: (type, summary)}; {} if none."""
        msgs = self.execute(code, exec_id)
        found = [m for m in msgs if m["type"] == "vars"]
        self.assertLessEqual(len(found), 1, msgs)
        if found:
            self.assertEqual(msgs.index(found[0]), len(msgs) - 2, "vars comes right before done")
            self.assertEqual(found[0]["exec_id"], exec_id)
        return {v["name"]: (v["type"], v["summary"]) for v in (found[0]["vars"] if found else [])}

    def test_new_globals_with_short_summaries(self):
        got = self.vars(
            "n = 42\nf = 1.5\nb = True\nnothing = None\ns = 'hi'\nraw = b'ab'\n"
            "xs = [1, 2, 3]\nd = {'a': 1}\nt = (1,)\nst = {1, 2}\nr = range(10)\n"
            "class Point: pass\np = Point()")
        self.assertEqual(got, {
            "n": ("int", "42"), "f": ("float", "1.5"), "b": ("bool", "True"),
            "nothing": ("NoneType", "None"), "s": ("str", "'hi'"), "raw": ("bytes", "b'ab'"),
            "xs": ("list", "len 3"), "d": ("dict", "len 1"), "t": ("tuple", "len 1"),
            "st": ("set", "len 2"), "r": ("range", "len 10"), "p": ("Point", ""),
        })

    def test_only_new_or_changed_globals_are_reported(self):
        self.vars("a = 1\nb = [1]\nc = 'same'")
        self.assertEqual(self.vars("x = a + 1", "e2"), {"x": ("int", "2")})
        self.assertEqual(self.vars("b.append(2)\nc", "e3"), {"b": ("list", "len 2")})
        self.assertEqual(self.vars("a = 'now a str'", "e4"), {"a": ("str", "'now a str'")})
        self.assertEqual(self.vars("b = [9, 9]", "e5"), {"b": ("list", "len 2")})  # rebound: new object
        msgs = self.execute("a", "e6")
        self.assertNotIn("vars", [m["type"] for m in msgs])

    def test_a_name_a_run_assigns_is_reported_even_with_the_same_value(self):
        self.vars("x = 1")
        self.assertEqual(self.vars("x = 1", "e2"), {"x": ("int", "1")})

    def test_every_name_a_top_level_assignment_binds_is_reported(self):
        code = "a, (b, *c) = 1, (2, 3)\n[d] = [4]\ne: int = 5\nf = g = 6\nh = 7\n_p = 8"
        self.vars(code)
        self.assertEqual(self.vars(code.replace("h = 7\n", ""), "e2"), {
            "a": ("int", "1"), "b": ("int", "2"), "c": ("list", "len 1"), "d": ("int", "4"),
            "e": ("int", "5"), "f": ("int", "6"), "g": ("int", "6"),
        })

    def test_a_starred_name_is_reported_when_its_new_list_has_the_old_address(self):
        self.vars("a, *c = 1, 2")
        # CPython gives the new list the freed one's address, so its key is unchanged.
        self.assertEqual(self.vars("del c\na, *c = 1, 2", "e2"), {"a": ("int", "1"), "c": ("list", "len 1")})

    def test_names_bound_any_other_way_keep_the_changed_only_rule(self):
        self.vars("x = 1\nclass O: pass\no = O()")
        msgs = self.execute("x += 0\nx: int\no.x = 1\nif True:\n    x = 1\nfor x in [1]: pass\n(x := 1)", "e2")
        self.assertNotIn("vars", [m["type"] for m in msgs])

    def test_a_run_that_raises_before_its_last_expression_keeps_the_changed_only_rule(self):
        self.vars("x = 1\ny = 2")
        msgs = self.execute("x = 1\ny = 3\nraise ValueError\nz = 4", "e2")
        self.assertEqual([m["type"] for m in msgs], ["error", "vars", "done"])
        self.assertEqual(msgs[1]["vars"], [{"name": "y", "type": "int", "summary": "3"}])

    def test_assigned_names_are_reported_when_only_the_last_expression_raises(self):
        self.vars("x = 1")
        msgs = self.execute("x = 1\n1 / 0", "e2")
        self.assertEqual([m["type"] for m in msgs], ["error", "vars", "done"])
        self.assertEqual(msgs[1]["vars"], [{"name": "x", "type": "int", "summary": "1"}])

    def test_deleted_globals_are_listed_as_removed_once(self):
        self.vars("a = 1\nb = 2\nc = 3")
        self.assertEqual(self.execute("del a, b", "e2")[0], {"type": "vars", "exec_id": "e2", "vars": [], "removed": ["a", "b"]})
        self.assertNotIn("vars", [m["type"] for m in self.execute("c", "e3")])
        self.assertEqual(self.vars("a = 1", "e4"), {"a": ("int", "1")})  # new again

    def test_a_global_that_can_no_longer_be_shown_is_removed(self):
        self.vars("f = 1\nm = 2\nbig = 3\nkept = 4")
        msgs = self.execute("import sys\ndef f(): pass\nimport os as m\nbig = 10 ** (sys.get_int_max_str_digits() + 1)", "e2")
        self.assertEqual(msgs[0], {"type": "vars", "exec_id": "e2", "vars": [], "removed": ["f", "m", "big"]})

    def test_private_names_modules_functions_and_classes_are_left_out(self):
        got = self.vars("import os\n_hidden = 1\ndef f(): pass\nclass K: pass\ng = len\nshown = 2")
        self.assertEqual(got, {"shown": ("int", "2")})

    def test_a_value_bound_to_underscore_is_not_reported_and_leaves_other_names(self):
        self.vars("fig = 1")
        msgs = self.execute("_ = object()", "e2")
        self.assertNotIn("vars", [m["type"] for m in msgs])
        self.assertEqual(self.execute("fig", "e3")[0]["data"], [{"mime": "text/plain", "text": "1"}])

    def test_long_values_are_clipped(self):
        got = self.vars("s = 'x' * 10_000_000\nn = 10 ** 100")
        self.assertLessEqual(len(got["s"][1]), 60)
        self.assertTrue(got["s"][1].endswith("…"))
        self.assertEqual(len(got["n"][1]), 60)

    def test_summaries_never_run_user_code(self):
        got = self.vars(
            "calls = []\n"
            "class Meta(type):\n"
            "    def __eq__(cls, other): calls.append('eq'); return True\n"
            "    __hash__ = type.__hash__\n"
            "class Sneaky(list, metaclass=Meta):\n"
            "    def __len__(self): calls.append('len'); return 0\n"
            "    def __repr__(self): calls.append('repr'); return 'x'\n"
            "class DataFrame:\n"
            "    __module__ = 'pandas'\n"
            "    @property\n"
            "    def shape(self): calls.append('shape'); return (1, 1)\n"
            "class ndarray:\n"
            "    __module__ = 'numpy'\n"
            "    @property\n"
            "    def shape(self): calls.append('shape'); return (1,)\n"
            "    @property\n"
            "    def dtype(self): calls.append('dtype'); return 'x'\n"
            "try:\n"
            "    import pandas, numpy  # the spoofs must not pass for the real classes\n"
            "except ImportError:\n"
            "    pass\n"
            "sneaky = Sneaky()\n"
            "frame = DataFrame()\n"
            "array = ndarray()")
        self.assertEqual(got["sneaky"], ("Sneaky", ""))
        self.assertEqual(got["frame"], ("DataFrame", ""))
        self.assertEqual(got["array"], ("ndarray", ""))
        msgs = self.execute("calls", "e2")
        self.assertEqual(msgs[0]["data"], [{"mime": "text/plain", "text": "[]"}])

    def test_an_interrupt_while_reporting_vars_ends_the_run_as_interrupted(self):
        # Reach the kernel through its stdout writer and make the next report
        # raise KeyboardInterrupt once, as a SIGINT landing there would.
        msgs = self.execute(
            "import sys\n"
            "_kernel = sys.stdout.kernel\n"
            "def once(exec_id):\n"
            "    del _kernel.send_vars\n"
            "    raise KeyboardInterrupt\n"
            "_kernel.send_vars = once")
        self.assertEqual([m["type"] for m in msgs], ["error", "done"])
        self.assertEqual(msgs[0]["ename"], "KeyboardInterrupt")
        self.assertEqual(msgs[1]["status"], "interrupted")
        # The kernel and its state survive, and reporting works again.
        self.assertEqual(self.vars("x = 1", "e2"), {"x": ("int", "1")})

    def test_vars_are_sent_after_an_error_too(self):
        msgs = self.execute("kept = 1\n1 / 0")
        self.assertEqual([m["type"] for m in msgs], ["error", "vars", "done"])
        self.assertEqual(msgs[1]["vars"], [{"name": "kept", "type": "int", "summary": "1"}])

    def test_a_value_that_cannot_be_summarized_is_skipped(self):
        # repr of an int this long raises ValueError (int max str digits).
        got = self.vars("import sys\nhuge = 10 ** (sys.get_int_max_str_digits() + 1)\nok = 1")
        self.assertEqual(got, {"ok": ("int", "1")})

    def test_a_global_whose_name_is_no_string_does_not_end_the_kernel(self):
        self.assertEqual(self.vars("globals().update({2024: 'sales'})\nok = 1"), {"ok": ("int", "1")})
        self.assertEqual(self.vars("after = 2", "e2"), {"after": ("int", "2")})

    @unittest.skipUnless(importlib.util.find_spec("numpy"), "numpy is not installed")
    def test_numpy_array_shape_and_dtype(self):
        got = self.vars("import numpy as np\na = np.zeros((3, 4))\nv = np.arange(5)")
        self.assertEqual(got["a"], ("ndarray", "3×4 float64"))
        self.assertEqual(got["v"], ("ndarray", "5 int64"))

    @unittest.skipUnless(importlib.util.find_spec("pandas"), "pandas is not installed")
    def test_pandas_shapes(self):
        self.allow_cold_import()
        got = self.vars("import pandas as pd\ndf = pd.DataFrame({'a': [1, 2], 'b': [3.0, 4.0]})\ns = df['b']")
        self.assertEqual(got, {"df": ("DataFrame", "2×2"), "s": ("Series", "2 float64")})


class Globals(KernelTest):
    def globals(self, req_id="g1"):
        self.send({"type": "globals", "req_id": req_id})
        reply = self.recv()
        self.assertEqual((reply["type"], reply["req_id"]), ("globals_reply", req_id))
        return reply["globals"]

    def test_globals_are_listed_with_their_types(self):
        self.assertEqual(self.globals(), [])
        self.execute("n = 1\ns = 'x'\nclass Point: pass\np = Point()\nimport os\n_hidden = 1\ndef f(): pass\ng = len")
        self.assertEqual(self.globals("g2"), [{"name": "n", "type": "int"}, {"name": "s", "type": "str"}, {"name": "p", "type": "Point"}])

    def test_a_global_whose_repr_raises_is_listed_by_its_type(self):
        self.execute("class Bad:\n    def __repr__(self):\n        raise RuntimeError('no')\n    __str__ = __repr__\nbad = Bad()")
        self.assertEqual(self.globals(), [{"name": "bad", "type": "Bad"}])

    def test_listing_runs_no_cell_and_no_user_code(self):
        self.execute(
            "class Loud:\n    def __repr__(self):\n        print('RAN repr')\n        return 'loud'\n"
            "class DataFrame(Loud):\n"
            "    __module__ = 'pandas'\n"
            "    @property\n"
            "    def shape(self): print('RAN shape'); return (1, 1)\n"
            "class ndarray(Loud):\n"
            "    __module__ = 'numpy'\n"
            "    @property\n"
            "    def shape(self): print('RAN shape'); return (1,)\n"
            "try:\n"
            "    import pandas, numpy  # the spoofs must not pass for the real classes\n"
            "except ImportError:\n"
            "    pass\n"
            "loud, frame, array = Loud(), DataFrame(), ndarray()")
        self.assertEqual(self.globals(), [{"name": "loud", "type": "Loud"}, {"name": "frame", "type": "DataFrame"}, {"name": "array", "type": "ndarray"}])
        self.shutdown()
        self.assertEqual(self.proc.stdout.read(), b"")

    def test_a_global_whose_name_is_no_string_is_left_out(self):
        self.execute("globals().update({2024: 'sales'})\nok = 1")
        self.assertEqual(self.globals(), [{"name": "ok", "type": "int"}])

    def test_a_request_without_a_req_id_gets_an_error(self):
        self.send({"type": "globals"})
        reply = self.recv()
        self.assertEqual((reply["type"], reply["exec_id"], reply["evalue"]), ("error", None, "globals needs a string req_id"))
        self.assertEqual(self.globals(), [])

    @unittest.skipUnless(importlib.util.find_spec("numpy"), "numpy is not installed")
    def test_an_array_has_its_shape(self):
        self.execute("import numpy as np\na = np.zeros((3, 4))\nv = np.arange(5)\nz = np.float64(1)")
        self.assertEqual(self.globals(), [
            {"name": "a", "type": "ndarray", "shape": [3, 4]},
            {"name": "v", "type": "ndarray", "shape": [5]},
            {"name": "z", "type": "float64"},
        ])

    @unittest.skipUnless(importlib.util.find_spec("pandas"), "pandas is not installed")
    def test_a_frame_has_its_shape_and_its_columns_with_dtypes(self):
        self.allow_cold_import()
        self.execute(
            "import pandas as pd\n"
            "class Label:\n    def __repr__(self):\n        print('RAN repr')\n        return 'label'\n    __str__ = __repr__\n"
            "df = pd.DataFrame({'a': [1, 2], 'b': [3.0, 4.0]})\n"
            "s = df['b']\n"
            "numbered = pd.DataFrame([[1, 2.5]])\n"
            "odd = pd.DataFrame({('t', 1): [True], Label(): [1]})\n"
            "dates = pd.DataFrame([[1, 2, 3]], columns=[pd.Timestamp('2024-01-01'), pd.Timedelta(days=1), pd.Period('2024-01', 'M')])")
        self.assertEqual(self.globals(), [
            {"name": "df", "type": "DataFrame", "shape": [2, 2], "columns": [{"name": "a", "dtype": "int64"}, {"name": "b", "dtype": "float64"}]},
            {"name": "s", "type": "Series"},
            {"name": "numbered", "type": "DataFrame", "shape": [1, 2], "columns": [{"name": "0", "dtype": "int64"}, {"name": "1", "dtype": "float64"}]},
            {"name": "odd", "type": "DataFrame", "shape": [1, 2], "columns": [{"name": "('t', 1)", "dtype": "bool"}, {"name": "<Label>", "dtype": "int64"}]},
            {"name": "dates", "type": "DataFrame", "shape": [1, 3], "columns": [
                {"name": "2024-01-01 00:00:00", "dtype": "int64"}, {"name": "1 days 00:00:00", "dtype": "int64"}, {"name": "2024-01", "dtype": "int64"},
            ]},
        ])
        self.shutdown()
        self.assertEqual(self.proc.stdout.read(), b"")

    @unittest.skipUnless(importlib.util.find_spec("pandas"), "pandas is not installed")
    def test_a_tuple_label_with_dates_is_written_as_a_tuple(self):
        self.allow_cold_import()
        self.execute(
            "import pandas as pd\n"
            "class Label:\n    def __repr__(self):\n        print('RAN repr')\n        return 'label'\n    __str__ = __repr__\n"
            "raw = pd.DataFrame({'g': ['a', 'b'], 'd': pd.to_datetime(['2024-01-01', '2024-01-02']), 'v': [1, 2], 'w': [3.0, 4.0]})\n"
            "pivot = raw.pivot_table(index='g', columns='d', values=['v', 'w'])\n"
            "single = pd.DataFrame([[1, 2]], columns=pd.MultiIndex.from_tuples([(pd.Period('2024-01', 'M'),), (pd.Timedelta(days=1),)]))\n"
            "odd = pd.DataFrame({('v', pd.Timestamp('2024-01-01'), Label()): [1]})\n"
            "class Pair(tuple):\n    def __iter__(self):\n        print('RAN iter')\n        return tuple.__iter__(self)\n"
            "sub = pd.DataFrame([[1]], columns=pd.Index([Pair(('v', pd.Timestamp('2024-01-01')))], tupleize_cols=False))")
        columns = {g["name"]: [c["name"] for c in g["columns"]] for g in self.globals() if g["name"] != "raw"}
        self.assertEqual(columns, {
            "pivot": [
                "('v', 2024-01-01 00:00:00)", "('v', 2024-01-02 00:00:00)",
                "('w', 2024-01-01 00:00:00)", "('w', 2024-01-02 00:00:00)",
            ],
            "single": ["(2024-01,)", "(1 days 00:00:00,)"],
            "odd": ["<tuple>"],
            "sub": ["<Pair>"],
        })
        self.shutdown()
        self.assertEqual(self.proc.stdout.read(), b"")

    @unittest.skipUnless(importlib.util.find_spec("pandas"), "pandas is not installed")
    def test_a_missing_date_label_is_written_as_nat(self):
        self.allow_cold_import()
        self.execute(
            "import pandas as pd\n"
            "raw = pd.DataFrame({'k': ['a', 'b'], 'd': pd.to_datetime(['2024-01-01', None]), 'v': [1, 2]})\n"
            "bare = raw.pivot_table(index='k', columns='d', values='v', dropna=False)\n"
            "listed = raw.pivot_table(index='k', columns='d', values=['v'], dropna=False)")
        columns = {g["name"]: [c["name"] for c in g["columns"]] for g in self.globals() if g["name"] != "raw"}
        self.assertEqual(columns, {
            "bare": ["2024-01-01 00:00:00", "NaT"],
            "listed": ["('v', 2024-01-01 00:00:00)", "('v', NaT)"],
        })


class FileReads(KernelTest):
    def setUp(self):
        super().setUp()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name).resolve()
        for name in ("a.txt", "b.csv"):
            (self.dir / name).write_text("x,y\n1,2\n")
        self.execute(f"import os\nos.chdir({str(self.dir)!r})", "setup")

    def reads(self, code, exec_id="e1"):
        msgs = self.execute(code, exec_id)
        self.assertEqual(msgs[-1]["type"], "done")
        return msgs[-1]["reads"]

    def path(self, name):
        return str(self.dir / name)

    def test_open_for_reading_is_recorded_by_absolute_path(self):
        reads = self.reads("open('a.txt').read()\nopen('b.csv', 'rb').close()")
        self.assertEqual(reads, [self.path("a.txt"), self.path("b.csv")])

    def test_each_path_once_and_reset_per_run(self):
        self.assertEqual(self.reads("for _ in range(3): open('a.txt').close()"), [self.path("a.txt")])
        self.assertEqual(self.reads("x = 1", "e2"), [])

    def test_writes_fds_and_missing_files_are_not_reads(self):
        reads = self.reads(
            "open('new.txt', 'w').close()\n"
            "open('a.txt', 'a').close()\n"
            "fd = os.open('a.txt', os.O_RDONLY)\n"
            "open(fd).close()\n"
            "try:\n"
            "    open('missing.txt')\n"
            "except FileNotFoundError:\n"
            "    pass")
        self.assertEqual(reads, [])

    def test_files_opened_for_writing_are_writes_and_a_run_without_any_sends_none(self):
        msgs = self.execute(
            "open('new.txt', 'w').close()\n"
            "open('a.txt', 'a').close()\n"
            "open('b.csv', 'r+').close()\n"
            "open('gone.tmp', 'x').close()\n"
            "os.replace('gone.tmp', 'moved.txt')")
        self.assertEqual(msgs[-1]["writes"], [self.path(name) for name in ("new.txt", "a.txt", "b.csv", "moved.txt")])
        self.assertNotIn("writes", self.execute("open('a.txt').close()", "e2")[-1])

    def test_only_plus_modes_with_r_are_reads(self):
        # w+ and x+ start empty and a+ starts at the end, so they read what the cell wrote.
        msgs = self.execute(
            "open('a.txt', 'r+').close()\n"
            "open('b.csv', 'a+').close()\n"
            "open('new.txt', 'w+').close()\n"
            "open('other.txt', 'x+').close()")
        self.assertEqual(msgs[-1]["reads"], [self.path("a.txt")])
        self.assertEqual(msgs[-1]["writes"], [self.path(name) for name in ("a.txt", "b.csv", "new.txt", "other.txt")])

    def test_the_targets_of_renames_and_replaces_are_writes(self):
        msgs = self.execute(
            "import pathlib, shutil\n"
            "for name in 't1', 't2', 't3', 't4': open(name, 'w').close()\n"
            "os.replace('t1', 'a.txt')\n"
            "os.rename(src='t2', dst='renamed.txt')\n"
            "pathlib.Path('t3').replace('replaced.txt')\n"
            "shutil.move('t4', 'moved.txt')")
        self.assertEqual(msgs[-1]["writes"], [self.path(name) for name in ("a.txt", "renamed.txt", "replaced.txt", "moved.txt")])

    def test_an_import_in_another_thread_hides_none_of_the_cells_reads(self):
        (self.dir / "slow.py").write_text("import __main__\n__main__.importing.set()\n__main__.release.wait(5)\n")
        reads = self.reads(
            "import sys, threading\n"
            "sys.path.insert(0, '.')\n"
            "importing, release = threading.Event(), threading.Event()\n"
            "def load():\n"
            "    import slow\n"
            "thread = threading.Thread(target=load)\n"
            "thread.start()\n"
            "importing.wait(5)\n"
            "open('a.txt').close()\n"
            "release.set()\n"
            "thread.join()")
        self.assertEqual(reads, [self.path("a.txt")])

    def test_pathlib_and_bytes_paths(self):
        reads = self.reads("import pathlib\npathlib.Path('a.txt').read_text()\nopen(b'b.csv').close()")
        self.assertEqual(reads, [self.path("a.txt"), self.path("b.csv")])

    def test_reads_in_a_failing_run_are_still_reported(self):
        msgs = self.execute("open('a.txt').close()\n1 / 0")
        self.assertEqual(msgs[-1]["status"], "error")
        self.assertEqual(msgs[-1]["reads"], [self.path("a.txt")])

    def test_open_still_looks_like_open(self):
        msgs = self.execute("open.__name__, open is __import__('io').open")
        self.assertEqual(msgs[0]["data"][-1]["text"], "('open', True)")

    def fake_pandas(self):
        # A stand-in whose readers never open the file, so only the wrapper can record it.
        # Its writers expand ~ and skip `open`, as pandas 3 and pyarrow do.
        self.execute(
            "import sys, types\n"
            "fake = types.ModuleType('pandas')\n"
            "def read_csv(filepath_or_buffer, **kw): return 'frame'\n"
            "def read_parquet(path, **kw): return 'frame'\n"
            "def read_sql(sql, con): return 'frame'\n"
            "fake.read_csv, fake.read_parquet, fake.read_sql = read_csv, read_parquet, read_sql\n"
            "def create(path): os.close(os.open(os.path.expanduser(path), os.O_CREAT | os.O_WRONLY))\n"
            "class DataFrame:\n"
            "    def to_parquet(self, path, **kw): create(path)\n"
            "    def to_hdf(self, path_or_buf, key, **kw): create(path_or_buf)\n"
            "fake.DataFrame = DataFrame\n"
            "sys.modules['pandas'] = fake", "fake")

    def test_pandas_readers_are_recorded(self):
        self.fake_pandas()
        reads = self.reads(
            "import pandas as pd\n"
            "pd.read_csv('b.csv')\n"
            "pd.read_parquet(path='a.txt')\n"
            "pd.read_csv('https://example.com/x.csv')\n"
            "pd.read_sql('a.txt', None)")
        self.assertEqual(reads, [self.path("b.csv"), self.path("a.txt")])

    def test_pandas_writers_that_skip_open_are_recorded(self):
        self.fake_pandas()
        msgs = self.execute(
            "import pandas as pd\n"
            "pd.DataFrame().to_parquet('out.parquet')\n"
            "pd.DataFrame().to_hdf(path_or_buf='out.h5', key='k')")
        self.assertEqual(msgs[-1]["writes"], [self.path("out.parquet"), self.path("out.h5")])

    def test_pandas_paths_that_start_with_a_tilde_are_expanded(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name).resolve()
        for name in ("d.parquet", "e.csv"):
            (home / name).write_text("x")
        self.fake_pandas()
        msgs = self.execute(
            f"os.environ['HOME'] = {str(home)!r}\n"
            "import pathlib\n"
            "import pandas as pd\n"
            "pd.read_parquet('~/d.parquet')\n"
            "pd.read_csv(pathlib.Path('~/e.csv'))\n"
            "with open('a.txt') as f: pd.read_csv(f)\n"
            "pd.DataFrame().to_parquet('~/out.parquet')")
        self.assertEqual(msgs[-1]["status"], "ok", msgs)
        self.assertEqual(msgs[-1]["reads"], [str(home / "d.parquet"), str(home / "e.csv"), self.path("a.txt")])
        self.assertEqual(msgs[-1]["writes"], [str(home / "out.parquet")])

    def test_a_pandas_source_that_os_fspath_rejects_does_not_break_the_cell(self):
        # pandas calls __fspath__ without checking what it returns, so such a read can succeed.
        self.fake_pandas()
        msgs = self.execute(
            "import io\n"
            "import pandas as pd\n"
            "class Buffer:\n"
            "    def __fspath__(self): return io.StringIO('a')\n"
            "class Broken(os.PathLike):\n"
            "    def __fspath__(self): raise ValueError('x')\n"
            "pd.read_csv(Buffer())\n"
            "pd.read_parquet(Broken())")
        self.assertEqual(msgs[-1]["status"], "ok", msgs)
        self.assertEqual(msgs[-1]["reads"], [])

    def test_from_import_and_importlib_get_wrapped_readers(self):
        self.fake_pandas()
        self.assertEqual(self.reads("from pandas import read_csv\nread_csv('b.csv')"), [self.path("b.csv")])
        reads = self.reads("import importlib\nimportlib.import_module('pandas').read_parquet('a.txt')", "e2")
        self.assertEqual(reads, [self.path("a.txt")])

    def test_wrapped_readers_keep_their_name_and_are_wrapped_once(self):
        self.fake_pandas()
        msgs = self.execute("import pandas\nimport pandas\npandas.read_csv.__name__, pandas.read_csv.__wrapped__.__name__")
        self.assertEqual(msgs[0]["data"][-1]["text"], "('read_csv', 'read_csv')")

    def test_help_describes_a_tracked_function_by_what_it_wraps(self):
        self.fake_pandas()
        self.execute(
            "import functools, pandas\n"
            "df = pandas.DataFrame()\n"
            "save = df.to_parquet\n"
            "def area(w, h): pass\n"
            "@functools.wraps(area)\n"
            "def mine(*args, **kwargs): pass", "e2")
        for code, expected in [
            ("pandas.read_csv", "read_csv(filepath_or_buffer, **kw)"),
            ("df.to_parquet", "DataFrame.to_parquet(self, path, **kw)"),
            ("save", "DataFrame.to_parquet(path, **kw)"),
            ("open", "open(file, mode='r', buffering=-1"),
            ("os.replace", "replace(src, dst, *"),
            ("mine", "area(*args, **kwargs)"),  # a user's own __wrapped__ isn't followed
        ]:
            self.send({"type": "inspect", "req_id": "w1", "code": code, "cursor": len(code)})
            text = self.recv()["text"]
            self.assertTrue(text.startswith(expected), text)

    def test_reads_during_an_import_and_inside_python_are_left_out(self):
        (self.dir / "loader.py").write_text("open('a.txt').close()\n")
        reads = self.reads(
            "import sys\n"
            "sys.path.insert(0, '.')\n"
            "import loader\n"
            "import os.path\n"
            "open(os.__file__).close()\n"
            "if os.path.exists('/proc/self/status'): open('/proc/self/status').close()")
        self.assertEqual(reads, [])

    def assert_no_kernel_frames(self, code, ename):
        msgs = self.execute(code, "tb")
        [error] = [m for m in msgs if m["type"] == "error"]
        self.assertEqual(error["ename"], ename)
        self.assertTrue(any("<run-" in line for line in error["traceback"]), error["traceback"])
        self.assertFalse(any("kernel.py" in line for line in error["traceback"]), error["traceback"])

    def test_tracebacks_leave_out_the_wrappers(self):
        self.assert_no_kernel_frames("open('missing.txt')", "FileNotFoundError")
        self.assert_no_kernel_frames("import nonexistent_module_for_nb", "ModuleNotFoundError")
        self.execute(
            "import sys, types\n"
            "fake = types.ModuleType('pandas')\n"
            "def read_csv(path): raise ValueError('bad csv')\n"
            "fake.read_csv = read_csv\n"
            "sys.modules['pandas'] = fake", "fake")
        self.assert_no_kernel_frames("import pandas\npandas.read_csv('b.csv')", "ValueError")
        # Chained exceptions are cleaned too.
        self.assert_no_kernel_frames(
            "try:\n    open('missing.txt')\nexcept OSError as e:\n    raise RuntimeError('wrapped') from e",
            "RuntimeError")

    @unittest.skipUnless(importlib.util.find_spec("pandas"), "pandas is not installed")
    def test_real_pandas_read_csv(self):
        self.allow_cold_import()
        self.assertEqual(self.reads("import pandas as pd\ndf = pd.read_csv('b.csv')"), [self.path("b.csv")])


class SymlinkedPrefix(KernelTest):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name).resolve()
        (self.dir / "real").mkdir()
        self.link = self.dir / "link"
        self.link.symlink_to("real")
        # Set by hand: macOS framework builds of Python resolve a symlinked venv at startup.
        self.command = [sys.executable, "-c", (
            f"import runpy, sys\nsys.prefix = {str(self.link)!r}\n"
            f"runpy.run_path({str(KERNEL)!r}, run_name='__main__')")]
        super().setUp()

    def test_library_files_are_left_out_by_either_path(self):
        library, data = self.dir / "real" / "library.txt", self.dir / "data.txt"
        library.touch()
        data.touch()
        paths = [str(library), str(self.link / "library.txt"), str(data)]
        msgs = self.execute(f"for path in {paths}: open(path).close()")
        self.assertEqual(msgs[-1]["reads"], [str(data)])


class ProjectImports(KernelTest):
    """Kernels that start in a project folder, away from kernel.py."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.cwd = Path(tmp.name).resolve()
        (self.cwd / "helper.py").write_text(
            "import warnings\n"
            "answer = 42\n"
            "def fail():\n"
            "    raise ValueError(answer)\n"
            "def f():\n"
            "    warnings.warn('own line')\n")

    def start(self, **env):
        self.env = env
        super().setUp()

    def paths(self):
        """The kernel's sys.path, and the one Python makes for `python -c` in the same folder."""
        kernel = self.execute("import sys\nsys.path")[0]["data"][0]["text"]
        python = subprocess.run([sys.executable, "-c", "import sys; print(sys.path)"], cwd=self.cwd,
                                env={**os.environ, **self.env}, capture_output=True, text=True, check=True).stdout
        return ast.literal_eval(kernel), ast.literal_eval(python)

    def test_a_cell_imports_a_module_from_the_starting_directory(self):
        self.start()
        msgs = self.execute("import os\nos.chdir('/')\nimport helper\nhelper.answer")
        self.assertEqual(msgs[0].get("data"), [{"mime": "text/plain", "text": "42"}], msgs[0])

    def test_every_run_shows_the_warnings_of_a_module_once(self):
        self.start()
        for cell in ("helper.f()", "helper.f()", "for _ in range(3): helper.f()"):
            with self.subTest(cell=cell):
                shown = [(name, text.count("UserWarning: own line"))
                         for name, text in self.printed(self.execute(f"import helper\n{cell}"))]
                self.assertEqual(shown, [("stderr", 1)])

    def test_the_filters_a_cell_sets_hold_for_the_warnings_of_a_module(self):
        self.start()
        self.execute("import warnings\nwarnings.simplefilter('ignore')")
        self.assertEqual(self.printed(self.execute("import helper\nhelper.f()")), [])

    def test_the_starting_directory_replaces_the_kernels_folder(self):
        self.start()
        kernel, python = self.paths()
        self.assertEqual(kernel, [str(self.cwd), *python[1:]])
        self.assertNotIn(KERNEL.parent.resolve(), [Path(p).resolve() for p in kernel])

    def test_a_safe_path_is_left_alone(self):
        self.start(PYTHONSAFEPATH="1")
        kernel, python = self.paths()
        self.assertEqual(kernel, python)

    def test_files_named_like_standard_modules_never_reach_the_kernel(self):
        for name in sys.stdlib_module_names:
            (self.cwd / f"{name}.py").write_text("open(__file__ + '.ran', 'w').close()\nraise RuntimeError(__name__)\n")
        self.start()
        self.assertEqual(self.execute("print('hi')")[0].get("text"), "hi\n")
        # Python loads some modules only to format an error like one of these.
        for code, ename, shown in (
            ("import helper\nhelper.fail()", "ValueError", "raise ValueError(answer)"),
            ("é = '日本'; é.größe + 1", "AttributeError", "é.größe"),
            ("größe", "NameError", "größe"),
            ("fro x in y: pass", "SyntaxError", "fro x in y"),
            ("import missing_module_for_nb", "ModuleNotFoundError", "import missing_module_for_nb"),
        ):
            error = self.execute(code)[0]
            self.assertEqual(error.get("ename"), ename, error)
            self.assertIn(shown, "".join(error["traceback"]))
        png = self.execute("class P:\n    def _repr_png_(self): return 'aGk='\nP()")[0]
        self.assertEqual([d["mime"] for d in png["data"]], ["image/png", "text/plain"])
        self.send({"type": "inspect", "req_id": "r1", "code": "print", "cursor": 2})
        self.assertIn("print(", self.recv()["text"])
        self.shutdown()
        self.assertEqual([p.name for p in self.cwd.glob("*.ran")], [])

    def done(self, code):
        msgs = self.execute(code)
        self.assertEqual(msgs[-1]["status"], "ok", msgs)
        return msgs

    def test_a_cells_project_imports_are_listed_in_done(self):
        self.start()
        helper = [str(self.cwd / "helper.py")]
        done = self.done("import json, helper\nfrom helper import answer")[-1]
        self.assertEqual(done.get("imports"), helper)
        self.assertEqual(done["reads"], [])
        self.assertNotIn("old_imports", done)
        self.assertEqual(self.done("import helper")[-1].get("imports"), helper)
        self.assertNotIn("imports", self.done("import os")[-1])

    def test_a_module_changed_since_its_import_is_listed_as_old(self):
        self.start()
        self.done("import helper")
        (self.cwd / "helper.py").write_text("answer = 4242\n")
        msgs = self.done("import helper\nhelper.answer")
        self.assertEqual(msgs[0].get("data"), [{"mime": "text/plain", "text": "42"}], msgs[0])
        self.assertEqual(msgs[-1].get("old_imports"), [str(self.cwd / "helper.py")])
        self.assertNotIn("old_imports", self.done("x = 1")[-1])

    def test_a_module_loaded_before_a_cell_names_it_is_old_from_its_load(self):
        (self.cwd / "wrap.py").write_text("import helper\n")
        (self.cwd / "other.py").write_text("answer = 1\n")
        self.start()
        self.done("import wrap\nimport importlib\nimportlib.import_module('other')")
        for name in ("helper", "other"):
            with self.subTest(name=name):
                (self.cwd / f"{name}.py").write_text("answer = 4242\n")
                msgs = self.done(f"import {name}\n{name}.answer")
                self.assertNotEqual(msgs[0].get("data"), [{"mime": "text/plain", "text": "4242"}], msgs[0])
                self.assertEqual(msgs[-1].get("old_imports"), [str(self.cwd / f"{name}.py")])

    def test_a_deleted_module_is_old(self):
        self.start()
        self.done("import helper")
        (self.cwd / "helper.py").unlink()
        done = self.done("import helper\nhelper.answer")[-1]
        self.assertEqual(done.get("imports"), [str(self.cwd / "helper.py")])
        self.assertEqual(done.get("old_imports"), [str(self.cwd / "helper.py")])

    def test_an_import_inside_a_modules_function_is_not_the_cells(self):
        (self.cwd / "helper.py").write_text("def g():\n    import other\n")
        (self.cwd / "other.py").write_text("")
        self.start()
        self.assertEqual(self.done("import helper\nhelper.g()")[-1].get("imports"), [str(self.cwd / "helper.py")])

    def test_a_reloaded_module_is_not_old(self):
        self.start()
        self.done("import helper")
        (self.cwd / "helper.py").write_text("answer = 4242\n")
        self.assertNotIn("old_imports", self.done("import importlib, helper\nimportlib.reload(helper)")[-1])
        msgs = self.done("import helper\nhelper.answer")
        self.assertEqual(msgs[0].get("data"), [{"mime": "text/plain", "text": "4242"}], msgs[0])
        self.assertNotIn("old_imports", msgs[-1])


class Interrupt(KernelTest):
    def start(self, code, exec_id="run"):
        """Start a run and wait until it prints its first output."""
        self.begin(code, exec_id)
        msg = self.recv()
        self.assertEqual(msg["type"], "stream", msg)
        return [msg]

    def finish(self, msgs):
        while msgs[-1]["type"] != "done":
            msgs.append(self.recv())  # recv parses JSON: a torn line would fail here
        return msgs

    def test_sigint_interrupts_the_cell_and_keeps_state(self):
        self.execute("x = 41")
        msgs = self.start("import time\nprint('go')\nwhile True: time.sleep(0.01)")
        self.proc.send_signal(signal.SIGINT)
        msgs = self.finish(msgs)
        errors = [m for m in msgs if m["type"] == "error"]
        self.assertEqual([e["ename"] for e in errors], ["KeyboardInterrupt"])
        self.assertEqual(msgs[-1]["status"], "interrupted")
        self.assertEqual(self.execute("x + 1", "after")[0]["data"], [{"mime": "text/plain", "text": "42"}])

    def test_sigint_interrupts_a_busy_loop(self):
        msgs = self.start("print('go')\nwhile True: pass")
        self.proc.send_signal(signal.SIGINT)
        self.assertEqual(self.finish(msgs)[-1]["status"], "interrupted")

    def test_a_sigint_sent_on_started_always_interrupts_the_run(self):
        for n in range(20):
            self.begin("while True: pass", f"e{n}")
            self.proc.send_signal(signal.SIGINT)
            self.assertEqual([m.get("status") for m in self.finish([self.recv()])], [None, "interrupted"])

    def test_a_sigint_that_lands_while_started_is_sent_interrupts_the_run(self):
        self.execute(
            "import os, signal\n"
            "def write_then_sigint(fd, data, write=os.write):\n"
            "    sent = write(fd, data)\n"
            "    if b'\"started\"' in data: signal.raise_signal(signal.SIGINT)\n"
            "    return sent\n"
            "os.write = write_then_sigint")
        msgs = self.execute("while True: pass", "e2")
        self.assertEqual((msgs[0]["ename"], msgs[-1]["status"]), ("KeyboardInterrupt", "interrupted"))

    def test_a_sigint_that_lands_while_ready_is_sent_is_ignored(self):
        self.close()
        self.command = [sys.executable, "-c", (
            "import os, runpy, signal\n"
            "def write_then_sigint(fd, data, write=os.write):\n"
            "    sent = write(fd, data)\n"
            "    if b'\"ready\"' in data: signal.raise_signal(signal.SIGINT)\n"
            "    return sent\n"
            "os.write = write_then_sigint\n"
            f"runpy.run_path({str(KERNEL)!r}, run_name='__main__')")]
        self.setUp()
        self.assertEqual(self.execute("1 + 1")[-1]["status"], "ok")

    def test_sigint_while_idle_is_ignored(self):
        self.execute("x = 1")
        self.proc.send_signal(signal.SIGINT)
        time.sleep(0.2)
        self.assertIsNone(self.proc.poll(), "the kernel must survive an idle SIGINT")
        msgs = self.execute("x", "after")
        self.assertEqual(msgs[0]["data"], [{"mime": "text/plain", "text": "1"}])

    def sigint_after(self, message, figures, closing=False):
        """Run a cell that leaves fake figures open, with one SIGINT right after `message` is written,
        and if `closing`, another as each figure is closed.
        Returns its messages without `vars`, then the figures drawn and those left open."""
        self.execute(
            "import os, signal, sys, time, types\n"
            "class Figure:\n"
            "    def __init__(self, number): self.number = number\n"
            "    def savefig(self, buf, **kwargs):\n"
            "        drawn.append(self.number)\n"
            "        time.sleep(0.1)\n"
            "drawn, opened, armed = [], {}, []\n"
            "def close(number):\n"
            "    opened.pop(number)\n"
            f"    if {closing}: signal.raise_signal(signal.SIGINT)\n"
            "plt = types.ModuleType('matplotlib.pyplot')\n"
            "plt.get_fignums, plt.figure, plt.close = lambda: list(opened), opened.get, close\n"
            "sys.modules['matplotlib.pyplot'] = plt\n"
            "def write_then_sigint(fd, data, write=os.write):\n"
            "    sent = write(fd, data)\n"
            "    if armed and armed[0] in data:\n"
            "        armed.clear()\n"
            "        signal.raise_signal(signal.SIGINT)\n"
            "    return sent\n"
            "os.write = write_then_sigint")
        msgs = self.execute(
            f"opened.update((n, Figure(n)) for n in range(1, {figures + 1}))\n"
            f"armed.append(b'\"type\": \"{message}\"')\n"
            "'value'", "e2")
        after = self.execute("print(armed, drawn, list(opened))", "e3")
        self.assertEqual(after[-1]["status"], "ok", "a SIGINT must not reach a later run")
        armed, *state = re.findall(r"\[.*?\]", after[0]["text"])
        self.assertEqual(armed, "[]", "the SIGINT was never raised")
        return [m for m in msgs if m["type"] != "vars"], state

    def test_a_sigint_while_the_result_is_sent_stops_the_figure_after_it(self):
        msgs, state = self.sigint_after("result", figures=1)
        self.assertEqual([m["type"] for m in msgs], ["result", "error", "done"])
        self.assertEqual((msgs[1]["ename"], msgs[2]["status"]), ("KeyboardInterrupt", "interrupted"))
        self.assertEqual(state, ["[]", "[]"])

    def test_a_sigint_while_a_figure_is_sent_stops_the_next_one(self):
        msgs, state = self.sigint_after("display", figures=2)
        self.assertEqual([m["type"] for m in msgs], ["result", "display", "error", "done"])
        self.assertEqual((msgs[2]["ename"], msgs[3]["status"]), ("KeyboardInterrupt", "interrupted"))
        self.assertEqual(state, ["[1]", "[]"])

    def test_sigints_while_figures_are_closed_after_one_stopped_the_drawing_leave_none_open(self):
        msgs, state = self.sigint_after("result", figures=2, closing=True)
        self.assertEqual([m["type"] for m in msgs], ["result", "error", "done"])
        self.assertEqual((msgs[1]["ename"], msgs[2]["status"]), ("KeyboardInterrupt", "interrupted"))
        self.assertEqual(state, ["[]", "[]"])

    def test_a_sigint_after_the_last_user_code_of_a_run_has_no_effect(self):
        msgs, _ = self.sigint_after("result", figures=0)
        self.assertEqual([m["type"] for m in msgs], ["result", "done"])
        self.assertEqual(msgs[1]["status"], "ok")

    def test_sigints_during_heavy_printing_never_tear_a_message(self):
        msgs = self.start("print('go')\nwhile True:\n    print('x' * 200)")
        for _ in range(20):
            self.proc.send_signal(signal.SIGINT)
            time.sleep(0.005)
        msgs = self.finish(msgs)
        self.assertEqual(msgs[-1]["status"], "interrupted")
        self.assertEqual(self.execute("1 + 1", "after")[-1]["status"], "ok")

    def test_threads_printing_together_never_interleave_lines(self):
        msgs = self.execute(
            "import threading\n"
            "def spam(n):\n"
            "    for _ in range(300): print(str(n) * 500)\n"
            "threads = [threading.Thread(target=spam, args=(n,)) for n in range(4)]\n"
            "for t in threads: t.start()\n"
            "for t in threads: t.join()")
        # print() writes the text and the newline separately; each write must
        # arrive whole, with no other write inside it.
        text = "".join(m["text"] for m in msgs if m["type"] == "stream")
        writes = re.findall(r"0{500}|1{500}|2{500}|3{500}|\n", text)
        self.assertEqual("".join(writes), text)
        self.assertEqual(collections.Counter(writes), {**{str(n) * 500: 300 for n in range(4)}, "\n": 1200})
        self.assertEqual(msgs[-1]["status"], "ok")


if __name__ == "__main__":
    unittest.main()
