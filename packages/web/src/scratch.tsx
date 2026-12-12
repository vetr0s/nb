// The Scratch section: code that was run without being in a cell. Each entry has a
// button that makes it one. The server adds and removes the entries.
import { useLayoutEffect, useRef } from "preact/hooks";
import type { ClientOp, ScratchEntry } from "@nb/protocol";
import type { Store } from "./store.ts";
import { Button } from "./ui/button.tsx";

interface ScratchProps {
  readonly store: Store;
  readonly send: (op: ClientOp) => void;
}

export function Scratch({ store, send }: ScratchProps) {
  const entries = store.scratch.value;
  return (
    <details class="scratch">
      <summary>
        Scratch <span>· {entries.length} from nb attach</span>
      </summary>
      {entries.map((entry) => (
        <Entry key={entry.id} entry={entry} store={store} send={send} />
      ))}
    </details>
  );
}

interface EntryProps {
  readonly entry: ScratchEntry;
  readonly store: Store;
  readonly send: (op: ClientOp) => void;
}

function Entry({ entry: { id, source, at }, store, send }: EntryProps) {
  const row = useRef<HTMLDivElement>(null);
  useLayoutEffect(
    () => () => {
      // Any window's promote inserts the entry's code as the last cell just before it removes the entry.
      // Without that cell, its run was dropped from the queue, and the next key shouldn't edit a cell.
      if (store.cells.peek().at(-1)?.source !== source || !row.current?.contains(document.activeElement)) return;
      const cell = [...document.querySelectorAll(".cell")].at(-1);
      cell?.querySelector<HTMLElement>(".cm-content")?.focus();
      cell?.scrollIntoView({ block: "nearest" }); // the focus shows only the caret
    },
    [],
  );
  return (
    <div ref={row} class="scratch-entry">
      <time>{new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}</time>
      <code>{source}</code>
      <Button variant="quiet" onClick={() => send({ type: "promote", entryId: id })}>
        promote ↑
      </Button>
    </div>
  );
}
