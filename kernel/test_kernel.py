import ast
import json
import os
import socket
import subprocess
import sys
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

    def setUp(self):
        ours, theirs = socket.socketpair()
        self.proc = subprocess.Popen(
            [sys.executable, str(KERNEL)],
            pass_fds=(3,),
            preexec_fn=lambda: os.dup2(theirs.fileno(), 3),
            stdout=subprocess.PIPE,
        )
        theirs.close()
        ours.settimeout(10)
        self.chan = ours
        self.lines = ours.makefile("r", encoding="utf-8")
        self.addCleanup(self.close)

    def close(self):
        if self.proc.poll() is None:
            self.proc.kill()
            self.proc.wait()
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

    def execute(self, code, exec_id="e1"):
        """Run code and return every message up to and including its `done`."""
        self.send({"type": "execute", "exec_id": exec_id, "code": code})
        msgs = []
        while True:
            msg = self.recv()
            msgs.append(msg)
            if msg["type"] == "done":
                return msgs

    def shutdown(self):
        self.send({"type": "shutdown"})
        self.assertEqual(self.proc.wait(timeout=5), 0)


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


if __name__ == "__main__":
    unittest.main()
