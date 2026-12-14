// The sidebar that ⌘B shows on the left of the document, and hides again. It is hidden on every page
// load. Files shows the project's files as a tree, marks the open notebook, and shows this notebook's
// pins. Packages lists `[project] dependencies` from pyproject.toml. The page can't read the disk, so
// both come from one listing that the server sends each time the sidebar is shown. Chips and the pins
// list follow the store, but the file list doesn't follow the disk. Its looks are in app.css.
// The tree is built from the listing's paths. Folders start closed on each load. The keys are VS Code's.
// Only a `.nb.py` opens, in this tab. Settings shows the theme, which the browser keeps, and `[tool.nb]`,
// which ↵ in a field writes through the server. The listing carries `[tool.nb]` too.
import { Fragment } from "preact";
import type { Signal } from "@preact/signals";
import { useEffect, useRef, useState } from "preact/hooks";
import { getAttr } from "@nb/format";
import { FILE_LIMIT, type PinState, type ProjectListing, type ProjectSetting, type ProjectSettings } from "@nb/protocol";
import type { Command } from "./commands.ts";
import type { Store } from "./store.ts";
import { chooseTheme, type Theme } from "./theme.ts";
import { Button } from "./ui/button.tsx";
import { Chip } from "./ui/chip.tsx";
import { Field } from "./ui/field.tsx";
import { useFocus } from "./ui/use-focus.ts";

type Tab = "files" | "packages" | "settings";

export interface SidebarProps {
  readonly open: Signal<boolean>;
  readonly store: Store;
  readonly list: () => Promise<ProjectListing>;
  readonly theme: Signal<Theme>;
  readonly saveSetting: (key: ProjectSetting, value: string) => Promise<ProjectSettings>;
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

/**
 * Each pinned path whose pins have a state, and each folder above one: stale if any pin of it or below it
 * is, else synced. The others are left out.
 */
export function pinnedPaths(pins: readonly { path: string; state: PinState | undefined }[]): Map<string, PinState> {
  const paths = new Map<string, PinState>();
  for (const { path, state } of pins) {
    if (state === undefined) continue;
    const names = path.split("/");
    for (let i = 1; i <= names.length; i++) {
      const above = names.slice(0, i).join("/");
      if (paths.get(above) !== "stale") paths.set(above, state);
    }
  }
  return paths;
}

/** A row of the Files tree. `path` has no trailing `/`, `depth` counts from 0, and `expanded` is undefined for a file. */
export interface TreeRow {
  readonly path: string;
  readonly name: string;
  readonly depth: number;
  readonly expanded: boolean | undefined;
}

/** The open folders' paths, and the path of the last row that had focus. */
export interface TreeState {
  readonly expanded: ReadonlySet<string>;
  readonly active: string | null;
}

/**
 * The rows of the tree of `files`: before each file, a row for each of its folders that the file before
 * didn't have. A row is kept only while every folder above it is in `expanded`. It relies on the listing
 * keeping a folder's files together, which its depth-first walk does.
 */
export function treeRows(files: readonly string[], expanded: ReadonlySet<string>): TreeRow[] {
  const rows: TreeRow[] = [];
  let folders: readonly string[] = [];
  for (const file of files) {
    const names = file.split("/");
    const depth = names.length - 1;
    let same = 0;
    while (same < depth && names[same] === folders[same]) same++;
    let open = 0;
    while (open < depth && expanded.has(names.slice(0, open + 1).join("/"))) open++;
    for (let i = same; i < depth && i <= open; i++) {
      const path = names.slice(0, i + 1).join("/");
      rows.push({ path, name: names[i] ?? "", depth: i, expanded: expanded.has(path) });
    }
    if (open === depth) rows.push({ path: file, name: names[depth] ?? "", depth, expanded: undefined });
    folders = names.slice(0, depth);
  }
  return rows;
}

export type TreeMove = { readonly focus: number } | { readonly toggle: string } | { readonly open: string };

/** What `key` does on row `at`, as in VS Code's explorer, or null for nothing. */
export function treeMove(rows: readonly TreeRow[], at: number, key: string): TreeMove | null {
  const row = rows[at];
  if (row === undefined) return null;
  switch (key) {
    case "ArrowDown":
      return at + 1 < rows.length ? { focus: at + 1 } : null;
    case "ArrowUp":
      return at > 0 ? { focus: at - 1 } : null;
    case "ArrowRight":
      // An open folder always holds a row, as the listing has only files.
      return row.expanded === undefined ? null : row.expanded ? { focus: at + 1 } : { toggle: row.path };
    case "ArrowLeft": {
      if (row.expanded === true) return { toggle: row.path };
      const parent = rows.findLastIndex(({ depth }, i) => i < at && depth === row.depth - 1);
      return parent === -1 ? null : { focus: parent };
    }
    case "Enter":
      return row.expanded !== undefined ? { toggle: row.path } : row.path.endsWith(".nb.py") ? { open: row.path } : null;
  }
  return null;
}

/** Nothing while hidden, so ⌘B draws no cell again. The tab and the tree outlive a hide, until the page reloads. */
export function Sidebar({ open, ...props }: SidebarProps) {
  const [tab, setTab] = useState<Tab>("files");
  const [tree, setTree] = useState<TreeState>({ expanded: new Set(), active: null });
  return open.value ? <Panel tab={tab} onTab={setTab} tree={tree} onTree={setTree} {...props} /> : null;
}

interface PanelProps extends Omit<SidebarProps, "open"> {
  readonly tab: Tab;
  readonly onTab: (tab: Tab) => void;
  readonly tree: TreeState;
  readonly onTree: (change: (tree: TreeState) => TreeState) => void;
}

/** Asks for the listing when it is shown, and shows only the tab buttons until the answer. */
function Panel({ tab, onTab, tree, onTree, store, list, theme, saveSetting }: PanelProps) {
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
    <aside ref={aside} class="sidebar" aria-label="Files, packages and settings">
      <div class="sidebar-tabs">
        {tabButton("files", "Files")}
        {tabButton("packages", "Packages")}
        {tabButton("settings", "Settings")}
      </div>
      {reply instanceof Error ? (
        <p class="sidebar-error" role="alert">
          {reply.message}
        </p>
      ) : reply === null ? null : tab === "files" ? (
        <Files listing={reply} store={store} tree={tree} onTree={onTree} />
      ) : tab === "packages" ? (
        <Packages dependencies={reply.dependencies} />
      ) : (
        <Settings
          settings={reply.settings}
          theme={theme}
          saveSetting={saveSetting}
          onSaved={(settings) => setReply((reply) => (reply === null || reply instanceof Error ? reply : { ...reply, settings }))}
        />
      )}
    </aside>
  );
}

interface FilesProps {
  readonly listing: ProjectListing;
  readonly store: Store;
  readonly tree: TreeState;
  readonly onTree: (change: (tree: TreeState) => TreeState) => void;
}

/** Free of hooks, as its test calls it as a function. */
export function Files({ listing, store, tree, onTree }: FilesProps) {
  const pins = pinsOf(store);
  const pinned = pinnedPaths(pins);
  const rows = treeRows(listing.files, tree.expanded);
  const current = store.path.value;
  const stop = [tree.active, current].find((path) => rows.some((row) => row.path === path)) ?? rows[0]?.path;
  /** Does what `move` says from the tree `list`, and says whether it did anything. */
  const act = (move: TreeMove | null, list: Element): boolean => {
    if (move === null) return false;
    if ("focus" in move) (list.children[move.focus] as HTMLElement | undefined)?.focus();
    else if ("open" in move) {
      if (move.open !== current) openNotebook(move.open);
    } else {
      const folder = move.toggle;
      onTree(({ expanded, active }) => {
        const next = new Set(expanded);
        if (!next.delete(folder)) next.add(folder);
        return { expanded: next, active };
      });
    }
    return true;
  };
  return (
    <>
      <ul
        class="sidebar-files"
        role="tree"
        aria-label="Files"
        onKeyDown={(event) => {
          if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
          const list = event.currentTarget;
          if (act(treeMove(rows, [...list.children].indexOf(event.target as Element), event.key), list)) event.preventDefault();
        }}
      >
        {rows.map((row, at) => {
          const state = row.expanded === true ? undefined : pinned.get(row.path);
          return (
            <li
              key={row.path}
              role="treeitem"
              aria-level={row.depth + 1}
              aria-expanded={row.expanded}
              aria-current={row.path === current ? "true" : undefined}
              tabIndex={row.path === stop ? 0 : -1}
              style={{ "--depth": row.depth }}
              onFocus={() => onTree((tree) => (tree.active === row.path ? tree : { ...tree, active: row.path }))}
              onClick={(event) => act(treeMove(rows, at, "Enter"), event.currentTarget.parentElement as Element)}
            >
              <span>{row.expanded === undefined ? row.name : `${row.name}/`}</span>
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

/** Loads the notebook at `path` in this tab. The token is in the cookie, so the rest of the URL stays. */
function openNotebook(path: string): void {
  const url = new URL(location.href);
  url.searchParams.set("path", path);
  location.assign(url);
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

/** Each `[tool.nb]` key the tab has a field for, in order, with the note under it. Later keys go here. */
const SETTING_NOTES: Readonly<Record<ProjectSetting, string>> = {
  "keep-versions": "Runs of a cell that keep their outputs. Empty: 20.",
  "idle-timeout-minutes": "Minutes before an idle kernel stops. Empty: never.",
};
const THEME_LABELS: Readonly<Record<Theme, string>> = { operandi: "Operandi", vivendi: "Vivendi" };

/** A field's text, as typed or as the server last answered, and why the server refused it, if it did. */
type SettingFields = Readonly<Record<ProjectSetting, { readonly text: string; readonly error: string | null }>>;

interface SettingsProps {
  readonly settings: ProjectSettings;
  readonly theme: Signal<Theme>;
  readonly saveSetting: (key: ProjectSetting, value: string) => Promise<ProjectSettings>;
  /** Gets the settings that a save answered, so the next showing of the tab starts from them. */
  readonly onSaved: (settings: ProjectSettings) => void;
}

function Settings({ settings, theme, saveSetting, onSaved }: SettingsProps) {
  const keys = Object.keys(SETTING_NOTES) as ProjectSetting[];
  const [fields, setFields] = useState(
    () => Object.fromEntries(keys.map((key) => [key, { text: settingText(settings[key]), error: null }])) as SettingFields,
  );
  const change = (key: ProjectSetting, field: Partial<SettingFields[ProjectSetting]>): void =>
    setFields((fields) => ({ ...fields, [key]: { ...fields[key], ...field } }));
  const save = (key: ProjectSetting): void => {
    saveSetting(key, fields[key].text).then(
      (saved) => {
        change(key, { text: settingText(saved[key]), error: null });
        onSaved(saved);
      },
      (err: Error) => change(key, { error: err.message }),
    );
  };
  return (
    <>
      <h2 class="sidebar-heading">Browser</h2>
      <div class="sidebar-theme" role="group" aria-label="Theme">
        {(Object.keys(THEME_LABELS) as Theme[]).map((name) => (
          <Button variant="outline" aria-pressed={theme.value === name} onClick={() => chooseTheme(theme, localStorage, name)}>
            {THEME_LABELS[name]}
          </Button>
        ))}
      </div>
      <p class="sidebar-note">Theme for this browser. A choice here wins over the system's.</p>
      <h2 class="sidebar-heading">Project</h2>
      {keys.map((key) => (
        <Fragment key={key}>
          <Field label={key} value={fields[key].text} onInput={(text) => change(key, { text })} onEnter={() => save(key)} />
          {fields[key].error !== null && (
            <p class="sidebar-error" role="alert">
              {fields[key].error}
            </p>
          )}
          <p class="sidebar-note">{SETTING_NOTES[key]}</p>
        </Fragment>
      ))}
      <p class="sidebar-note">↵ writes the value to [tool.nb] in pyproject.toml. Open notebooks keep the old value until "nb server stop".</p>
    </>
  );
}

function settingText(value: number | null): string {
  return value === null ? "" : String(value);
}
