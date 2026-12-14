// Which theme the page shows, and what ⌘⇧T and the Settings tab do to it. The `theme-toggle` scene checks the keys and a reload.
import { expect, test } from "bun:test";
import { chooseTheme, pageTheme, themeCommand } from "../src/theme.ts";

/** A browser's storage, empty or with what an earlier page left in it. */
function fakeStorage(): Pick<Storage, "getItem" | "setItem"> {
  const items = new Map<string, string>();
  return { getItem: (key) => items.get(key) ?? null, setItem: (key, value) => void items.set(key, value) };
}

/** A `prefers-color-scheme: dark` query that `prefer` changes. */
function fakeSystem(dark: boolean): EventTarget & { matches: boolean; prefer: (dark: boolean) => void } {
  const media = Object.assign(new EventTarget(), {
    matches: dark,
    prefer: (next: boolean) => {
      media.matches = next;
      media.dispatchEvent(new Event("change"));
    },
  });
  return media;
}

test("without a choice, the theme is the system's and follows it", () => {
  const system = fakeSystem(false);
  const theme = pageTheme(fakeStorage(), system);
  expect(theme.value).toBe("operandi");
  system.prefer(true);
  expect(theme.value).toBe("vivendi");
  system.prefer(false);
  expect(theme.value).toBe("operandi");
  expect(pageTheme(fakeStorage(), fakeSystem(true)).value).toBe("vivendi");
});

test("the command switches to the other theme by ⌘⇧T", () => {
  const storage = fakeStorage();
  const theme = pageTheme(storage, fakeSystem(false));
  const toDark = themeCommand(theme, storage);
  expect([toDark.label, toDark.keys]).toEqual(["Theme: switch to Modus Vivendi", "⌘⇧T"]);
  toDark.run();
  expect(theme.value).toBe("vivendi");
  const toLight = themeCommand(theme, storage);
  expect([toLight.label, toLight.keys]).toEqual(["Theme: switch to Modus Operandi", "⌘⇧T"]);
  toLight.run();
  expect(theme.value).toBe("operandi");
});

test("this browser remembers the choice, over the system's from then on", () => {
  const storage = fakeStorage();
  const system = fakeSystem(false);
  const theme = pageTheme(storage, system);
  themeCommand(theme, storage).run();
  system.prefer(true);
  system.prefer(false);
  expect(theme.value).toBe("vivendi");

  const later = fakeSystem(false);
  const reloaded = pageTheme(storage, later);
  expect(reloaded.value).toBe("vivendi");
  later.prefer(true);
  later.prefer(false);
  expect(reloaded.value).toBe("vivendi");
  // Switching back to the system's theme is a choice too.
  themeCommand(reloaded, storage).run();
  expect(pageTheme(storage, fakeSystem(true)).value).toBe("operandi");
});

test("a choice sets the theme, and this browser keeps it over the system's", () => {
  const storage = fakeStorage();
  const system = fakeSystem(false);
  const theme = pageTheme(storage, system);
  chooseTheme(theme, storage, "vivendi");
  expect(theme.value).toBe("vivendi");
  expect(storage.getItem("nb-theme")).toBe("vivendi");
  system.prefer(true);
  system.prefer(false);
  expect(theme.value).toBe("vivendi");
  chooseTheme(theme, storage, "operandi");
  expect(theme.value).toBe("operandi");
  expect(pageTheme(storage, fakeSystem(true)).value).toBe("operandi");
});

test("a stored value that is no theme is ignored", () => {
  for (const value of ["dark", "", "toString"]) {
    const system = fakeSystem(true);
    const theme = pageTheme({ getItem: () => value }, system);
    expect(theme.value).toBe("vivendi");
    system.prefer(false);
    expect(theme.value).toBe("operandi");
  }
});
