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


class Channel(unittest.TestCase):
    def spawn(self):
        ours, theirs = socket.socketpair()
        proc = subprocess.Popen(
            [sys.executable, str(KERNEL)],
            pass_fds=(3,),
            preexec_fn=lambda: os.dup2(theirs.fileno(), 3),
        )
        theirs.close()
        self.addCleanup(ours.close)
        return proc, ours

    def test_unknown_message_gets_error(self):
        proc, chan = self.spawn()
        chan.sendall(b'{"type": "bogus"}\n')
        reply = json.loads(chan.makefile().readline())
        # Same shape as ErrorMessage in packages/protocol/src/kernel.ts.
        self.assertEqual(
            reply,
            {"type": "error", "exec_id": None, "ename": "ProtocolError",
             "evalue": "unknown message type 'bogus'", "traceback": []},
        )
        chan.sendall(b'{"type": "shutdown"}\n')
        self.assertEqual(proc.wait(timeout=5), 0)


if __name__ == "__main__":
    unittest.main()
