"""nb kernel: one Python process per notebook, standard library only.

The server spawns it as `<project>/.venv/bin/python kernel.py` with a pipe on
fd 3. Both directions carry newline-delimited JSON on that pipe, never on
stdout, so user prints cannot corrupt the protocol. Message types are defined
in packages/protocol. Interrupt is SIGINT; restart is a respawn.
"""

import json
import os


def main():
    # fd 3 may be a socket, which cannot be opened "r+", so read and write separately.
    rx = os.fdopen(3, "r")
    tx = os.fdopen(os.dup(3), "w", buffering=1)
    for line in rx:
        msg = json.loads(line)
        if msg.get("type") == "shutdown":
            return
        tx.write(json.dumps({
            "type": "error",
            "exec_id": None,
            "ename": "ProtocolError",
            "evalue": f"unknown message type {msg.get('type')!r}",
            "traceback": [],
        }) + "\n")


if __name__ == "__main__":
    main()
