import { Fragment } from "preact";
import { useLayoutEffect } from "preact/hooks";
import { useSignal, type Signal } from "@preact/signals";
import type { ClientOp, ProjectListing } from "@nb/protocol";
import { Editor } from "./editor.tsx";
import { Outputs, type Read } from "./outputs.tsx";
import { ProseCell } from "./prose-cell.tsx";
import { Scratch } from "./scratch.tsx";
import { Sidebar } from "./sidebar.tsx";
import { Status } from "./status.tsx";
import type { Store } from "./store.ts";
import type { Theme } from "./theme.ts";

interface AppProps {
  readonly store: Store;
  readonly send: (op: ClientOp) => void;
  readonly read: Read;
  readonly project: string;
  readonly theme: Signal<Theme>;
  readonly list: () => Promise<ProjectListing>;
}

export function App({ store, send, read, project, theme, list }: AppProps) {
  const sidebar = useSignal(false); // read only by those it changes, so ⌘B draws no cell again
  const closed = store.closed.value;
  const busy = store.path.value === null && closed === null; // until a snapshot, or why none will come
  // Read before Preact reorders the cells. Where the browser lacks moveBefore, moving a cell takes its focus.
  const focused = document.activeElement;
  useLayoutEffect(() => {
    if (focused instanceof HTMLElement && focused.isConnected && document.activeElement === document.body) focused.focus();
  });
  return (
    <div class="shell">
      <div class="workspace">
        <Sidebar open={sidebar} store={store} list={list} />
        <main
          class="document"
          aria-busy={busy ? "true" : "false"}
          // Chrome shows only the caret of an editor that Tab reaches. Done on focus, this would move text under a click.
          onKeyUp={({ key, target }) => {
            if (key === "Tab") (target as Element).closest(".cell")?.scrollIntoView({ block: "nearest" });
          }}
        >
          {closed !== null && <p role="alert">{closed}</p>}
          {store.cells.value.map((cell) =>
            cell.kind === "code" ? (
              <Fragment key={cell.id}>
                <div class="cell cell-code" data-cell={cell.id}>
                  <Editor cell={cell} store={store} send={send} />
                </div>
                <Outputs cellId={cell.id} store={store} send={send} read={read} />
              </Fragment>
            ) : (
              <ProseCell key={cell.id} cell={cell} store={store} send={send} />
            ),
          )}
          {store.scratch.value.length > 0 && <Scratch entries={store.scratch.value} send={send} />}
        </main>
      </div>
      <Status store={store} send={send} project={project} theme={theme} sidebar={sidebar} />
    </div>
  );
}
