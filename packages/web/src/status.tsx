// The bottom of the page: the mode line, and below it the echo area, which holds one
// message per line. What they say comes from plain functions of the store.
import type { ComponentChildren } from "preact";
import type { Signal } from "@preact/signals";
import type { Store } from "./store.ts";
import { ModeLine } from "./ui/mode-line.tsx";
import { Toast } from "./ui/toast.tsx";

export type Theme = "operandi" | "vivendi";

interface StatusProps {
  readonly store: Store;
  /** The project's folder, as the page's URL has it. */
  readonly project: string;
  readonly theme: Signal<Theme>;
}

export function Status({ store, project, theme }: StatusProps) {
  const messages = notices(store);
  return (
    <>
      <ModeLine left={leftSegments(store, project)} right={rightSegments(store, theme.value)} />
      {messages.length > 0 && (
        <div class="echo-area">
          {messages.map((message) => (
            <Toast key={message}>{message}</Toast>
          ))}
        </div>
      )}
    </>
  );
}

/** nb, the notebook's path, how many code cells that have run are in each state of freshness, and how many are pinned. */
export function leftSegments(store: Store, project: string): ComponentChildren[] {
  const path = store.path.value;
  if (path === null) return ["nb"];
  const folder = project.replace(/\/+$/, "").split("/").at(-1);
  const states = [...store.runs.value.keys()].map((id) => store.freshness.value.get(id) ?? "fresh");
  const counts = [["●", "fresh"], ["◆", "stale"], ["◆", "order"]].flatMap(([marker, state]) => {
    const count = states.filter((s) => s === state).length;
    return count === 0 ? [] : [`${marker} ${count} ${state}`];
  });
  const pinned = store.cells.value.filter(({ kind, attrs }) => kind === "code" && attrs.some(({ key }) => key === "pin"));
  const stale = pinned.filter(({ id }) => store.pins.value.get(id) === "stale").length;
  const pins = `⌖ ${pinned.length} ${pinned.length === 1 ? "pin" : "pins"}${stale === 0 ? "" : ` · ${stale} stale`}`;
  return ["nb", `${folder}/${path}`, ...(counts.length === 0 ? [] : [counts.join(" ")]), ...(pinned.length === 0 ? [] : [pins])];
}

/** Whether an outside editor is followed, the environment, the kernel's state and the theme. */
export function rightSegments(store: Store, theme: Theme): ComponentChildren[] {
  const segments: ComponentChildren[] = [];
  if (store.version.value > 0) segments.push(<>⌁<span class="following"> following editor</span></>);
  const env = store.env.value;
  if (env !== null) segments.push(`${env.tool} · py${env.python}`);
  const kernel = store.kernel.value;
  // Without a connection, the state is unknown.
  if (kernel !== null && store.closed.value === null) segments.push(kernel.state === "busy" ? <Busy /> : kernel.state);
  segments.push(theme === "vivendi" ? "☾ vivendi" : "☀ operandi");
  return segments;
}

function Busy() {
  return (
    <>
      <span class="spinner" aria-hidden="true" /> busy
    </>
  );
}

/** The messages for the echo area, each once: the kernel's, a failed save's, a refused operation's, then those about cells. */
export function notices(store: Store): string[] {
  const { state, message } = store.kernel.value ?? {};
  const ofRunning = state === "busy" ? message : undefined;
  const cells = new Map<string, number[]>(); // the numbers of the code cells that each text is about
  let number = 0;
  for (const { id, kind } of store.cells.value) {
    if (kind === "code") number++;
    const run = store.runs.value.get(id);
    const ofRun = run !== undefined && run.finished === undefined ? ofRunning : run?.finished?.unrecorded;
    for (const text of [ofRun, run?.finished?.pinError, store.conflicts.value.get(id)]) {
      if (text === undefined) continue;
      const numbers = cells.get(text) ?? [];
      cells.set(text, kind === "code" ? [...numbers, number] : numbers);
    }
  }
  const ofCells = [...cells].map(([text, numbers]) =>
    numbers.length === 0 ? text : `${numbers.length > 1 ? "cells" : "cell"} ${numbers.join(", ")} · ${text}`,
  );
  const others = [message, store.saveError.value, store.rejected.value?.message].flatMap((text) => text ?? []);
  return [...new Set(others.filter((text) => !cells.has(text))), ...ofCells];
}
