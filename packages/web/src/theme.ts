// The page's theme. It is the system's, and follows it, until ⌘⇧T switches it. This browser then
// keeps the choice in its storage, and the choice wins over the system's theme from then on.
import { signal, type Signal } from "@preact/signals";
import type { Command } from "./commands.ts";

export type Theme = "operandi" | "vivendi";

const KEY = "nb-theme";
const NAMES: Readonly<Record<Theme, string>> = { operandi: "Modus Operandi", vivendi: "Modus Vivendi" };

/** The theme chosen in this browser, else the one that `dark`, a `prefers-color-scheme: dark` query, gives. */
export function pageTheme(storage: Pick<Storage, "getItem">, dark: EventTarget & { readonly matches: boolean }): Signal<Theme> {
  const current = (): Theme => {
    const chosen = storage.getItem(KEY);
    return chosen === "operandi" || chosen === "vivendi" ? chosen : dark.matches ? "vivendi" : "operandi";
  };
  const theme = signal(current());
  dark.addEventListener("change", () => {
    theme.value = current();
  });
  return theme;
}

/** Switches `theme` to the other one and keeps that in `storage`. */
export function themeCommand(theme: Signal<Theme>, storage: Pick<Storage, "setItem">): Command {
  const other: Theme = theme.value === "vivendi" ? "operandi" : "vivendi";
  return {
    label: `Theme: switch to ${NAMES[other]}`,
    keys: "⌘⇧T",
    run: () => {
      theme.value = other;
      storage.setItem(KEY, other);
    },
  };
}
