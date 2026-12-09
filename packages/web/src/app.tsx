import type { Store } from "./store.ts";

export function App({ store }: { readonly store: Store }) {
  const closed = store.closed.value;
  const busy = store.path.value === null && closed === null; // until a snapshot, or why none will come
  return (
    <div class="shell">
      <main class="document" aria-busy={busy ? "true" : "false"}>
        {closed !== null && <p role="alert">{closed}</p>}
      </main>
      <footer class="mode-line">nb</footer>
    </div>
  );
}
