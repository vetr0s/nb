import { Fragment } from "preact";
import { useLayoutEffect } from "preact/hooks";
import type { Signal } from "@preact/signals";
import type { ClientOp } from "@nb/protocol";
import { CodeCell } from "./code-cell.tsx";
import { Outputs, type Read } from "./outputs.tsx";
import { Scratch } from "./scratch.tsx";
import { Status, type Theme } from "./status.tsx";
import type { Store } from "./store.ts";

interface AppProps {
  readonly store: Store;
  readonly send: (op: ClientOp) => void;
  readonly read: Read;
  readonly project: string;
  readonly theme: Signal<Theme>;
}

export function App({ store, send, read, project, theme }: AppProps) {
  const closed = store.closed.value;
  const busy = store.path.value === null && closed === null; // until a snapshot, or why none will come
  // Read before Preact reorders the cells. Where the browser lacks moveBefore, moving a cell takes its focus.
  const focused = document.activeElement;
  useLayoutEffect(() => {
    if (focused instanceof HTMLElement && focused.isConnected && document.activeElement === document.body) focused.focus();
  });
  return (
    <div class="shell">
      <main class="document" aria-busy={busy ? "true" : "false"}>
        {closed !== null && <p role="alert">{closed}</p>}
        {store.cells.value.map((cell) =>
          cell.kind === "code" ? (
            <Fragment key={cell.id}>
              <CodeCell cell={cell} store={store} send={send} />
              <Outputs cellId={cell.id} store={store} send={send} read={read} />
            </Fragment>
          ) : (
            <div key={cell.id} class="cell cell-prose">
              {cell.source}
            </div>
          ),
        )}
        {store.scratch.value.length > 0 && <Scratch entries={store.scratch.value} send={send} />}
      </main>
      <Status store={store} send={send} project={project} theme={theme} />
    </div>
  );
}
