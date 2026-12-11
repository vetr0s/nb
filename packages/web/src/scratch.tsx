// The Scratch section: code that was run without being in a cell. Each entry has a
// button that makes it one. The server adds and removes the entries.
import { useLayoutEffect, useRef } from "preact/hooks";
import type { ClientOp, ScratchEntry } from "@nb/protocol";
import { Button } from "./ui/button.tsx";

interface ScratchProps {
  readonly entries: readonly ScratchEntry[];
  readonly send: (op: ClientOp) => void;
}

export function Scratch({ entries, send }: ScratchProps) {
  return (
    <details class="scratch">
      <summary>
        Scratch <span>· {entries.length} from nb attach</span>
      </summary>
      {entries.map((entry) => (
        <Entry key={entry.id} entry={entry} send={send} />
      ))}
    </details>
  );
}

interface EntryProps {
  readonly entry: ScratchEntry;
  readonly send: (op: ClientOp) => void;
}

function Entry({ entry: { id, source, at }, send }: EntryProps) {
  const row = useRef<HTMLDivElement>(null);
  useLayoutEffect(
    () => () => {
      if (!row.current?.contains(document.activeElement)) return;
      const cell = [...document.querySelectorAll(".cell")].at(-1); // it was promoted, so its cell is the last one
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
