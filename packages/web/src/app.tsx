import { Fragment } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { useSignal, type Signal } from "@preact/signals";
import type { CellId, ClientOp, ProjectListing, ProjectSetting, ProjectSettings } from "@nb/protocol";
import { Editor } from "./editor.tsx";
import { History } from "./history.tsx";
import { Outputs, type Read } from "./outputs.tsx";
import { ProseCell } from "./prose-cell.tsx";
import { Scratch } from "./scratch.tsx";
import { Sidebar } from "./sidebar.tsx";
import { Status } from "./status.tsx";
import type { Store } from "./store.ts";
import type { Theme } from "./theme.ts";
import { Chip } from "./ui/chip.tsx";

interface AppProps {
  readonly store: Store;
  readonly send: (op: ClientOp) => void;
  readonly read: Read;
  readonly project: string;
  readonly theme: Signal<Theme>;
  readonly list: () => Promise<ProjectListing>;
  readonly saveSetting: (key: ProjectSetting, value: string) => Promise<ProjectSettings>;
}

/** A cell's open history view, and how to leave the notebook as it was once it closes. */
interface OpenHistory {
  readonly cellId: CellId;
  /** What had focus when it opened. */
  readonly opener: Element | null;
  readonly scrollTop: number;
}

export function App({ store, send, read, project, theme, list, saveSetting }: AppProps) {
  const sidebar = useSignal(false); // read only by those it changes, so ⌘B draws no cell again
  const closed = store.closed.value;
  const busy = store.path.value === null && closed === null; // until a snapshot, or why none will come
  const column = useRef<HTMLElement>(null);
  const [history, setHistory] = useState<OpenHistory | null>(null);
  const shownHistory = useRef<OpenHistory | null>(null);
  const compare = (cellId: CellId): void => {
    send({ type: "history", cellId });
    setHistory({ cellId, opener: document.activeElement, scrollTop: column.current?.scrollTop ?? 0 });
  };
  // Read before Preact reorders the cells. Where the browser lacks moveBefore, moving a cell takes its focus.
  const focused = document.activeElement;
  useLayoutEffect(() => {
    if (focused instanceof HTMLElement && focused.isConnected && document.activeElement === document.body) focused.focus();
  });
  // The notebook was hidden while the history was open, which loses its scroll.
  useLayoutEffect(() => {
    const was = shownHistory.current;
    shownHistory.current = history;
    if (history !== null || was === null) return;
    column.current!.scrollTop = was.scrollTop;
    const editor = `.cell-code[data-cell="${CSS.escape(was.cellId)}"] .cm-content`;
    const back = was.opener instanceof HTMLElement && was.opener.isConnected ? was.opener : column.current!.querySelector<HTMLElement>(editor);
    back?.focus({ preventScroll: true });
  }, [history]);
  return (
    <div class="shell">
      <div class="workspace">
        <Sidebar open={sidebar} store={store} list={list} theme={theme} saveSetting={saveSetting} />
        <main
          ref={column}
          class="document"
          aria-busy={busy ? "true" : "false"}
          hidden={history !== null}
          inert={history !== null}
          // Chrome shows only the caret of an editor that Tab reaches. Done on focus, this would move text under a click.
          onKeyUp={({ key, target, ctrlKey, altKey, metaKey }) => {
            // With a modifier, it is the keyup of a browser shortcut such as Ctrl+Tab.
            if (key === "Tab" && !ctrlKey && !altKey && !metaKey) (target as Element).closest(".cell")?.scrollIntoView({ block: "nearest" });
          }}
        >
          {closed !== null && <p role="alert">{closed}</p>}
          {store.cells.value.map((cell) =>
            cell.kind === "code" ? (
              <Fragment key={cell.id}>
                <div class="cell cell-code" data-cell={cell.id}>
                  <Freshness cellId={cell.id} store={store} />
                  <Editor cell={cell} store={store} send={send} />
                </div>
                <Outputs cellId={cell.id} store={store} send={send} read={read} compare={() => compare(cell.id)} />
              </Fragment>
            ) : (
              <ProseCell key={cell.id} cell={cell} store={store} send={send} />
            ),
          )}
          {store.scratch.value.length > 0 && <Scratch store={store} send={send} />}
        </main>
        {history !== null && <History cellId={history.cellId} store={store} send={send} read={read} onClose={() => setHistory(null)} />}
      </div>
      <Status store={store} send={send} project={project} theme={theme} sidebar={sidebar} history={history?.cellId ?? null} compare={compare} />
    </div>
  );
}

/** A code cell's `◆ stale` or `◆ order` chip. It reads the signal itself, so a change redraws the chip and not App's cells. */
function Freshness({ cellId, store }: { readonly cellId: CellId; readonly store: Store }) {
  const state = store.freshness.value.get(cellId);
  return state === undefined ? null : <Chip status={state}>{state}</Chip>;
}
