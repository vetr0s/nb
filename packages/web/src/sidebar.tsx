// The sidebar that ⌘B shows on the left of the document, and hides again. It is hidden on every page
// load. Files lists the project's files, marks the open notebook, and shows this notebook's pins.
// Packages lists `[project] dependencies` from pyproject.toml. The page can't read the disk, so both
// come from one listing that the server sends each time the sidebar is shown. Chips and the pins list
// follow the store, but the file list doesn't follow the disk. Its looks are in app.css.
import type { Signal } from "@preact/signals";
import { useEffect, useRef, useState } from "preact/hooks";
import { getAttr } from "@nb/format";
import { FILE_LIMIT, type PinState, type ProjectListing } from "@nb/protocol";
import type { Command } from "./commands.ts";
import type { Store } from "./store.ts";
import { Button } from "./ui/button.tsx";
import { Chip } from "./ui/chip.tsx";
import { useFocus } from "./ui/use-focus.ts";

type Tab = "files" | "packages";

export interface SidebarProps {
  readonly open: Signal<boolean>;
  readonly store: Store;
  readonly list: () => Promise<ProjectListing>;
}

/** Shows the sidebar if `open` is false, else hides it. */
export function sidebarCommand(open: Signal<boolean>): Command {
  return {
    label: open.value ? "Hide sidebar" : "Show sidebar",
    keys: "⌘B",
    run: () => {
      open.value = !open.value;
    },
  };
}

/** The code cells whose `pin` has a value, in order, numbered among code cells from 1. See `PinsBroadcast` for a pin with no state. */
export function pinsOf(store: Store): { path: string; cell: number; state: PinState | undefined }[] {
  return store.cells.value
    .filter(({ kind }) => kind === "code")
    .flatMap((cell, i) => {
      const path = getAttr(cell, "pin")?.value ?? null;
      return path === null ? [] : [{ path, cell: i + 1, state: store.pins.value.get(cell.id) }];
    });
}

/** Each pinned path whose pins have a state: stale if any of them is, else synced. The others are left out. */
export function pinnedPaths(pins: readonly { path: string; state: PinState | undefined }[]): Map<string, PinState> {
  const paths = new Map<string, PinState>();
  for (const { path, state } of pins) if (state !== undefined && paths.get(path) !== "stale") paths.set(path, state);
  return paths;
}

/** Nothing while hidden, so ⌘B draws no cell again. The tab outlives a hide, until the page reloads. */
export function Sidebar({ open, store, list }: SidebarProps) {
  const [tab, setTab] = useState<Tab>("files");
  return open.value ? <Panel tab={tab} onTab={setTab} store={store} list={list} /> : null;
}

interface PanelProps extends Omit<SidebarProps, "open"> {
  readonly tab: Tab;
  readonly onTab: (tab: Tab) => void;
}

/** Asks for the listing when it is shown, and shows only the tab buttons until the answer. */
function Panel({ tab, onTab, store, list }: PanelProps) {
  const aside = useRef<HTMLElement>(null);
  const pressed = useRef<HTMLButtonElement>(null);
  const [reply, setReply] = useState<ProjectListing | Error | null>(null);
  useFocus(pressed, aside);
  useEffect(() => {
    let shown = true;
    const keep = (answer: ProjectListing | Error): void => {
      if (shown) setReply(answer);
    };
    list().then(keep, keep);
    return () => {
      shown = false;
    };
  }, []);

  const tabButton = (name: Tab, label: string) => (
    <Button variant="outline" ref={name === tab ? pressed : undefined} aria-pressed={name === tab} onClick={() => onTab(name)}>
      {label}
    </Button>
  );
  return (
    <aside ref={aside} class="sidebar" aria-label="Files and packages">
      <div class="sidebar-tabs">
        {tabButton("files", "Files")}
        {tabButton("packages", "Packages")}
      </div>
      {reply instanceof Error ? (
        <p class="sidebar-error" role="alert">
          {reply.message}
        </p>
      ) : reply === null ? null : tab === "files" ? (
        <Files listing={reply} store={store} />
      ) : (
        <Packages dependencies={reply.dependencies} />
      )}
    </aside>
  );
}

export function Files({ listing, store }: { readonly listing: ProjectListing; readonly store: Store }) {
  const pins = pinsOf(store);
  const pinned = pinnedPaths(pins);
  return (
    <>
      <ul class="sidebar-files">
        {listing.files.map((path) => {
          const state = pinned.get(path);
          return (
            <li aria-current={path === store.path.value ? "true" : undefined}>
              <span>{path}</span>
              {state === undefined ? null : <Chip status={state}>{state === "stale" ? "stale" : "pinned"}</Chip>}
            </li>
          );
        })}
      </ul>
      {listing.more && <p class="sidebar-more">Only the first {FILE_LIMIT} files are listed.</p>}
      {pins.length > 0 && (
        <>
          <h2 class="sidebar-heading">Pins · {pins.length}</h2>
          <ul class="sidebar-pins">
            {pins.map(({ path, cell }) => (
              <li>
                {path} ← cell {cell}
              </li>
            ))}
          </ul>
          {pins.some(({ state }) => state === "stale") && (
            <p class="sidebar-note">A stale pin's file doesn't hold what its cell makes now. Run the cell to update it.</p>
          )}
        </>
      )}
    </>
  );
}

function Packages({ dependencies }: { readonly dependencies: readonly string[] }) {
  if (dependencies.length === 0) {
    return <p class="sidebar-note">pyproject.toml lists no dependencies. Add the packages this notebook needs to [project] dependencies.</p>;
  }
  return (
    <>
      <ul class="sidebar-packages">
        {dependencies.map((dependency) => (
          <li>{dependency}</li>
        ))}
      </ul>
      <p class="sidebar-note">From [project] dependencies in pyproject.toml.</p>
    </>
  );
}
