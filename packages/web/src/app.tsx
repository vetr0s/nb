import type { Store } from "./store.ts";
import { ModeLine } from "./ui/mode-line.tsx";

export function App({ store }: { readonly store: Store }) {
  const closed = store.closed.value;
  const busy = store.path.value === null && closed === null; // until a snapshot, or why none will come
  return (
    <div class="shell">
      <main class="document" aria-busy={busy ? "true" : "false"}>
        {closed !== null && <p role="alert">{closed}</p>}
        {store.cells.value.map((cell) =>
          cell.kind === "code" ? (
            <pre key={cell.id} class="cell cell-code" tabIndex={0}>
              {cell.source}
            </pre>
          ) : (
            <div key={cell.id} class="cell cell-prose">
              {cell.source}
            </div>
          ),
        )}
      </main>
      <ModeLine left={["nb"]} />
    </div>
  );
}
