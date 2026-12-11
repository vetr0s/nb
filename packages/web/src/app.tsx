import type { Signal } from "@preact/signals";
import { Status, type Theme } from "./status.tsx";
import type { Store } from "./store.ts";

interface AppProps {
  readonly store: Store;
  readonly project: string;
  readonly theme: Signal<Theme>;
}

export function App({ store, project, theme }: AppProps) {
  const closed = store.closed.value;
  const busy = store.path.value === null && closed === null; // until a snapshot, or why none will come
  return (
    <div class="shell">
      <main class="document" aria-busy={busy ? "true" : "false"}>
        {closed !== null && <p role="alert">{closed}</p>}
      </main>
      <Status store={store} project={project} theme={theme} />
    </div>
  );
}
