// The sidebar that ⌘B shows on the left of the document, and hides again. It is hidden on every page
// load. Files lists the project's files, marks the open notebook, and shows this notebook's pins.
// Packages lists `[project] dependencies` from pyproject.toml with the version in .venv, adds a package,
// which installs it, and removes one from the list. The page can't read the disk, so both tabs come
// from one listing that the server sends each time the sidebar is shown, and again after a package
// change. Chips and the pins list follow the store, but the file list doesn't follow the disk. Its
// looks are in app.css.
import type { Signal } from "@preact/signals";
import { useEffect, useRef, useState } from "preact/hooks";
import { getAttr } from "@nb/format";
import { FILE_LIMIT, type PinState, type ProjectDependency, type ProjectListing } from "@nb/protocol";
import type { Command } from "./commands.ts";
import type { Store } from "./store.ts";
import { Button, IconButton } from "./ui/button.tsx";
import { Chip } from "./ui/chip.tsx";
import { Field } from "./ui/field.tsx";
import { useFocus } from "./ui/use-focus.ts";

type Tab = "files" | "packages";
type PackageChange = "add" | "remove";

export interface SidebarProps {
  readonly open: Signal<boolean>;
  readonly store: Store;
  readonly list: () => Promise<ProjectListing>;
  /** Resolves once the server made the change, else throws why it didn't. */
  readonly change: (change: PackageChange, requirement: string) => Promise<void>;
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
export function Sidebar({ open, store, list, change }: SidebarProps) {
  const [tab, setTab] = useState<Tab>("files");
  return open.value ? <Panel tab={tab} onTab={setTab} store={store} list={list} change={change} /> : null;
}

interface PanelProps extends Omit<SidebarProps, "open"> {
  readonly tab: Tab;
  readonly onTab: (tab: Tab) => void;
}

/** True from mount to unmount, so that an answer that comes later is dropped. */
function useShown(): { readonly current: boolean } {
  const shown = useRef(true);
  useEffect(
    () => () => {
      shown.current = false;
    },
    [],
  );
  return shown;
}

/** Asks for the listing when it is shown, and shows only the tab buttons until the answer. */
function Panel({ tab, onTab, store, list, change }: PanelProps) {
  const aside = useRef<HTMLElement>(null);
  const pressed = useRef<HTMLButtonElement>(null);
  const [reply, setReply] = useState<ProjectListing | Error | null>(null);
  const shown = useShown();
  useFocus(pressed, aside);
  const relist = (): Promise<void> => {
    const keep = (answer: ProjectListing | Error): void => {
      if (shown.current) setReply(answer);
    };
    return list().then(keep, keep);
  };
  useEffect(() => void relist(), []);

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
        <Packages dependencies={reply.dependencies} change={change} relist={relist} />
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

interface PackagesProps {
  readonly dependencies: readonly ProjectDependency[];
  readonly change: SidebarProps["change"];
  /** Asks for the listing again, and resolves once it is shown. */
  readonly relist: () => Promise<void>;
}

/** One change runs at a time. Its answer is dropped once the tab is gone, though the server finishes it. */
function Packages({ dependencies, change, relist }: PackagesProps) {
  const add = useRef<HTMLDivElement>(null);
  const shown = useShown();
  const [text, setText] = useState("");
  const [running, setRunning] = useState<{ readonly change: PackageChange; readonly requirement: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const focusField = (): void => add.current?.querySelector("input")?.focus();
  // A pressed button is disabled while its change runs, so focus falls to <body>, where Tab leaves the sidebar.
  const dropped = (): boolean => document.activeElement === document.body;
  const run = async (kind: PackageChange, requirement: string): Promise<void> => {
    if (running !== null || requirement === "") return;
    setError(null);
    setRunning({ change: kind, requirement });
    try {
      await change(kind, requirement);
    } catch (err) {
      if (shown.current) {
        setError((err as Error).message);
        setRunning(null);
        if (dropped()) focusField();
      }
      return;
    }
    if (!shown.current) return;
    if (kind === "add") setText("");
    if (kind === "remove" || dropped()) focusField();
    await relist();
    if (shown.current) setRunning(null);
  };
  const addText = (): void => void run("add", text.trim());
  return (
    <>
      {dependencies.length === 0 ? (
        <p class="sidebar-note">pyproject.toml lists no dependencies. Add the packages this notebook needs to [project] dependencies.</p>
      ) : (
        <ul class="sidebar-packages">
          {dependencies.map(({ requirement, version }) => (
            <li>
              <span class="sidebar-package">{requirement}</span>
              {version === null ? <Chip status="stale">missing</Chip> : <span class="sidebar-version">{version}</span>}
              <IconButton label={`Remove ${requirement}`} disabled={running !== null} onClick={() => void run("remove", requirement)}>
                remove
              </IconButton>
            </li>
          ))}
        </ul>
      )}
      <div ref={add} class="sidebar-add">
        <Field label="Add a package" value={text} placeholder="seaborn or pandas>=2" onInput={setText} onEnter={addText} />
        <Button variant="outline" disabled={running !== null} onClick={addText}>
          Add
        </Button>
      </div>
      {running?.change === "add" && (
        <p class="sidebar-status" role="status">
          Installing {running.requirement}…
        </p>
      )}
      {error !== null && (
        <p class="sidebar-error" role="alert">
          {error}
        </p>
      )}
      {dependencies.length > 0 && (
        <p class="sidebar-note">
          From [project] dependencies in pyproject.toml. Add installs a package into .venv and lists it. Remove takes it off the list and leaves it installed.
        </p>
      )}
    </>
  );
}
