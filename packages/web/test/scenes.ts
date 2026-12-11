// What `bun run shots` captures. Each web change adds or updates the scenes it affects.
// Every scene opens iris.nb.py from a copy of examples/iris on a real nb server.
// `primitives` goes on to open test/gallery.html, which needs no server.

export interface Scene {
  readonly name: string;
  /** Brings the page into the state to capture: clicks, typing, waits. */
  readonly steps?: (view: Bun.WebView) => Promise<void>;
}

interface PlatformFont {
  readonly familyName: string;
  readonly isCustomFont: boolean;
}

/** Throws unless every glyph in `selector` is drawn by the self-hosted font `family`. */
async function expectFont(view: Bun.WebView, selector: string, family: string): Promise<void> {
  const { root } = await view.cdp<{ root: { nodeId: number } }>("DOM.getDocument");
  const { nodeId } = await view.cdp<{ nodeId: number }>("DOM.querySelector", { nodeId: root.nodeId, selector });
  const { fonts } = await view.cdp<{ fonts: PlatformFont[] }>("CSS.getPlatformFontsForNode", { nodeId });
  // An installed copy of the font has the same name, so only `isCustomFont` shows it came from the app.
  if (fonts.length === 0 || fonts.some((font) => !font.isCustomFont || font.familyName !== family)) {
    throw new Error(`${selector} is drawn in ${JSON.stringify(fonts)}, not the self-hosted ${family}`);
  }
}

/** Waits until `expression` is true in the page. Throws, naming `what`, if it isn't within 10 s. */
async function waitFor(view: Bun.WebView, expression: string, what: string): Promise<void> {
  const deadline = performance.now() + 10_000;
  while (!(await view.evaluate<boolean>(expression))) {
    if (performance.now() > deadline) throw new Error(`gave up waiting for ${what}`);
    await Bun.sleep(50);
  }
}

/** Throws unless `expression` is `expected` in the page within 2 s. */
async function expectValue(view: Bun.WebView, expression: string, expected: unknown): Promise<void> {
  const deadline = performance.now() + 2_000;
  for (;;) {
    const found = await view.evaluate<unknown>(expression);
    if (Bun.deepEquals(found, expected)) return;
    if (performance.now() > deadline) throw new Error(`${expression} is ${JSON.stringify(found)}, not ${JSON.stringify(expected)}`);
    await Bun.sleep(50);
  }
}

/** Throws unless the elements that match `selector` have exactly these texts, in order. */
async function expectTexts(view: Bun.WebView, selector: string, texts: readonly string[]): Promise<void> {
  await expectValue(view, `[...document.querySelectorAll(${JSON.stringify(selector)})].map((element) => element.textContent)`, texts);
}

/** Throws unless `selector` has each of these styles. A probe element turns tokens into computed values. */
async function expectStyle(view: Bun.WebView, selector: string, expected: Readonly<Record<string, string>>): Promise<void> {
  const wrong = await view.evaluate<string[]>(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (element === null) return ["not in the page"];
    const probe = document.body.appendChild(document.createElement("span"));
    // The width of a line that isn't drawn computes to 0.
    probe.style.border = probe.style.outline = "solid";
    const wrong = [];
    for (const [property, value] of Object.entries(${JSON.stringify(expected)})) {
      probe.style.setProperty(property, value);
      const found = getComputedStyle(element).getPropertyValue(property);
      const wanted = getComputedStyle(probe).getPropertyValue(property);
      if (found !== wanted || found === "") wrong.push(property + " is " + found + ", not " + wanted);
    }
    probe.remove();
    return wrong;
  })()`);
  if (wrong.length > 0) throw new Error(`${selector}: ${wrong.join("; ")}`);
}

const ALERT = ".document [role=alert]";

/** Waits until the notebook's snapshot arrived, and throws if the page shows why none did. */
async function connected(view: Bun.WebView): Promise<void> {
  await waitFor(view, `document.querySelector(".document")?.getAttribute("aria-busy") === "false"`, `.document to get aria-busy="false"`);
  const alert = await view.evaluate<string | null>(`document.querySelector(${JSON.stringify(ALERT)})?.textContent ?? null`);
  if (alert !== null) throw new Error(`the page says: ${alert}`);
}

/** Opens a notebook that doesn't exist, and throws unless the page says so in --err. */
async function openFailed(view: Bun.WebView): Promise<void> {
  const url = new URL(view.url);
  url.searchParams.set("path", "missing.nb.py");
  await view.navigate(url.href);
  await waitFor(view, `document.querySelector(${JSON.stringify(ALERT)}) !== null`, "an alert");
  const text = await view.evaluate<string>(`document.querySelector(${JSON.stringify(ALERT)}).textContent`);
  if (!text.includes("could not be read")) throw new Error(`the alert says: ${text}`);
  await expectStyle(view, ALERT, { color: "var(--err)" });
}

// shortcut: a specimen stands in for cells until `document-column` renders real ones.
const SPECIMEN = `
<p>Sepal width by species · 0O 1lI</p>
<pre style="font: var(--size-code) / var(--line-height) var(--font-code)">df.groupby("species")["sepal_width"].mean()  # 0O 1lI</pre>`;

async function showFonts(view: Bun.WebView): Promise<void> {
  await connected(view);
  await view.evaluate(`(() => {
    document.querySelector(".document").innerHTML = ${JSON.stringify(SPECIMEN)};
    document.body.offsetHeight;
    return document.fonts.ready.then(() => true);
  })()`);
  await view.cdp("DOM.enable");
  await view.cdp("CSS.enable");
  await expectFont(view, ".document p", "Inter");
  await expectFont(view, ".document pre", "JetBrains Mono");
  await expectFont(view, ".mode-line", "JetBrains Mono");
}

const COMBOBOX = "input[role=combobox]";
const SELECTED = "[role=option][aria-selected=true] > :first-child";
// The first buttons of their kind in the gallery. They open the dialog, the minibuffer and the menu.
const PIN = ".button-solid";
const COMMANDS = ".button-quiet";
const COLUMN = ".button-quiet[aria-haspopup=menu]";

async function press(view: Bun.WebView, ...keys: readonly Bun.WebView.VirtualKey[]): Promise<void> {
  for (const key of keys) await view.press(key);
}

/** Opens the gallery of primitives, uses each one, and leaves the menu, the minibuffer and the dialog open. */
async function showPrimitives(view: Bun.WebView): Promise<void> {
  await connected(view);
  await expectTexts(view, ".shell > footer.mode-line", ["nb"]);
  // A mode line hides what doesn't fit, so a long notebook could squeeze it to nothing.
  await expectStyle(view, ".shell > footer.mode-line", { "flex-shrink": "0" });

  await view.navigate(new URL("/test/gallery.html", view.url).href);
  await waitFor(view, `document.querySelector(".minibuffer") !== null`, ".minibuffer");
  await view.evaluate("document.fonts.ready.then(() => true)");
  await expectTexts(view, `${COMBOBOX}:focus`, [""]);
  await expectTexts(view, SELECTED, ["Plot histogram of petal_length"]);

  await useButtons(view);
  await useChipsAndToast(view);
  await useMinibuffer(view);
  await useMenu(view);
  await useDialog(view);
}

async function useButtons(view: Bun.WebView): Promise<void> {
  const radius = { "border-radius": "var(--radius-control)" };
  await expectStyle(view, ".button.button-solid", {
    "background-color": "var(--fg)", color: "var(--bg)", border: "1px solid var(--fg)", ...radius,
  });
  await expectStyle(view, ".button.button-outline", {
    "background-color": "transparent", color: "var(--fg)", border: "1px solid var(--border)", ...radius,
  });
  await expectStyle(view, ".button.button-quiet", {
    "background-color": "transparent", color: "var(--fg-dim)", "border-width": "0", "font-size": "var(--size-small)",
  });
  await expectTexts(view, ".button:not(button[type=button])", []);
  await expectTexts(view, `${COLUMN}[aria-expanded=false]`, ["petal_length ▾"]);
  await expectTexts(view, `.button.button-quiet[aria-label="Previous version"]`, ["‹"]);
  await expectTexts(view, `.button.button-quiet[aria-label="Next version"]`, ["›"]);
  // Before the first click of the scene, as focus isn't visible after one.
  for (const button of [".button-solid", ".button-outline", ".button-quiet"]) {
    await view.evaluate(`document.querySelector("${button}").focus()`);
    await expectStyle(view, `${button}:focus-visible`, { outline: "1.5px solid var(--accent)" });
  }
}

async function useChipsAndToast(view: Bun.WebView): Promise<void> {
  const chips = [
    ["stale", "◆", "var(--warn)", "var(--bg-warn)"],
    ["order", "◆", "var(--keyword)", "var(--bg-keyword)"],
    ["synced", "●", "var(--ok)", "var(--bg-ok)"],
    ["running", "●", "var(--accent)", "transparent"],
  ] as const;
  for (const [status, prefix, color, background] of chips) {
    const chip = `span.chip.chip-${status}`;
    await expectTexts(view, chip, [`${prefix} ${status}`]);
    await expectTexts(view, `${chip} > span[aria-hidden=true]`, [prefix]);
    await expectStyle(view, chip, {
      color, "background-color": background, "font-size": "var(--size-small)", "border-radius": "var(--radius-chip)",
    });
  }
  await expectTexts(view, "p.toast[role=status]", ["re-ran 1 cell · 0.6s"]);
  await expectStyle(view, ".toast", { color: "var(--fg)", "font-size": "var(--size-small)", position: "static" });
}

async function useMinibuffer(view: Bun.WebView): Promise<void> {
  const labels = [
    "Plot histogram of petal_length", "Plot petal_length against…", "Pin output to file…",
    "Compare output versions", "Theme: switch to Modus Vivendi", "Follow external editor",
  ];
  const [histogram, against, pin] = labels as [string, string, string];
  const parts = `[...document.querySelector(".minibuffer").children].map((part) => part.localName + "." + part.className)`;
  await expectValue(view, parts, ["div.minibuffer-completions", "footer.mode-line", "div.minibuffer-input"]);
  const listbox = `.minibuffer-completions > p.minibuffer-acting-on + [role=listbox][aria-label="Commands"]`;
  await expectTexts(view, "p.minibuffer-acting-on", ["ACTING ON · cell 2 · column petal_length"]);
  await expectTexts(view, `${listbox} > [role=option] > :first-child`, labels);
  await expectTexts(view, `${listbox} > [role=option] > :last-child`, ["inserts code", "inserts code", "⌘⇧P", "⌘⇧H", "⌘⇧T", "on"]);
  await expectTexts(view, "[role=option][aria-selected=false]", [
    `${against}inserts code`, `${pin}⌘⇧P`, "Compare output versions⌘⇧H", "Theme: switch to Modus Vivendi⌘⇧T", "Follow external editoron",
  ]);
  const hint = `.minibuffer-input > label + ${COMBOBOX}[aria-expanded=true] + span.minibuffer-hint`;
  await expectTexts(view, ".minibuffer-input > label", ["⌘K ›"]);
  await expectTexts(view, hint, ["6 matches · ↑↓ · ↵ run · esc"]);
  const target = (attribute: string): string =>
    `document.getElementById(document.querySelector("${COMBOBOX}").getAttribute("${attribute}"))`;
  await expectValue(view, `${target("aria-controls")}.role`, "listbox");
  await expectValue(view, `${target("aria-activedescendant")}.firstChild.textContent`, histogram);
  await expectStyle(view, ".minibuffer-completions", { "border-top": "1px solid var(--border)" });
  await expectStyle(view, ".minibuffer-input > label", { color: "var(--accent)" });
  await expectStyle(view, COMBOBOX, { "font-family": "var(--font-code)" });
  await expectStyle(view, "[role=option]:nth-child(1)", { "background-color": "var(--bg-accent)" });
  await expectStyle(view, "[role=option]:nth-child(1) > :last-child", { color: "var(--fg)", "font-size": "var(--size-small)" });
  await expectStyle(view, "[role=option]:nth-child(2)", { "background-color": "transparent" });
  await expectStyle(view, "[role=option]:nth-child(2) > :last-child", { color: "var(--fg-dim)", "font-size": "var(--size-small)" });

  const theme = await view.evaluate<string>("document.documentElement.dataset.theme");
  await expectTexts(view, "footer.mode-line > span", [
    "nb", "iris.nb.py", "● 3 fresh ◆ 1 stale", "", "uv · py3.12", "idle", theme === "vivendi" ? "☾ vivendi" : "☀ operandi",
  ]);
  await expectTexts(view, "footer.mode-line > :nth-child(4).mode-line-spacer", [""]);
  await expectValue(view, `(() => {
    const footer = document.querySelector("footer.mode-line");
    const end = footer.getBoundingClientRect().right - parseFloat(getComputedStyle(footer).paddingRight);
    return Math.abs(end - footer.lastElementChild.getBoundingClientRect().right) <= 1;
  })()`, true);
  await expectStyle(view, "footer.mode-line", {
    "font-family": "var(--font-code)", "font-size": "var(--size-small)", "background-color": "var(--bg-mode-line)",
    color: "var(--fg-mode-line)", "white-space": "nowrap", "overflow-x": "hidden",
  });

  await view.evaluate(`document.querySelector("${COMBOBOX}").focus()`);
  await press(view, "ArrowDown");
  await expectTexts(view, SELECTED, [against]);
  await expectValue(view, `${target("aria-activedescendant")}.firstChild.textContent`, against);
  await press(view, "ArrowUp", "ArrowUp");
  await expectTexts(view, SELECTED, ["Follow external editor"]);
  await press(view, "ArrowDown");
  await expectTexts(view, SELECTED, [histogram]);
  await press(view, "Enter");
  await expectTexts(view, ".toast", [`ran · ${histogram}`]);
  // Not cancelled, Enter would also click the button that gets focus when a command closes the minibuffer.
  const enter = (init = ""): string =>
    `document.querySelector("${COMBOBOX}").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ${init} }))`;
  await expectValue(view, enter(), false);
  await view.click("[role=option]:nth-child(3)");
  await expectTexts(view, ".toast", [`ran · ${pin}`]);
  await expectTexts(view, `${COMBOBOX}:focus`, [""]);

  await press(view, "ArrowDown");
  await view.type("plot");
  await expectValue(view, `document.querySelector("${COMBOBOX}").value`, "plot");
  await expectTexts(view, hint, ["2 matches · ↑↓ · ↵ run · esc"]);
  await expectTexts(view, SELECTED, [histogram]);
  await view.type(" hist");
  await expectTexts(view, hint, ["1 match · ↑↓ · ↵ run · esc"]);
  await view.type("z");
  await expectTexts(view, hint, ["0 matches · ↑↓ · ↵ run · esc"]);
  await expectTexts(view, `${COMBOBOX}:not([aria-activedescendant])`, [""]);
  await press(view, "ArrowDown", "ArrowUp", "Enter");
  await expectTexts(view, `${COMBOBOX}:not([aria-activedescendant])`, [""]);
  await expectTexts(view, ".toast", [`ran · ${pin}`]);
  await press(view, "Backspace");
  await expectTexts(view, hint, ["1 match · ↑↓ · ↵ run · esc"]);
  await expectTexts(view, SELECTED, [histogram]);
  // This Enter ends an IME composition, so it isn't cancelled and runs nothing.
  await expectValue(view, enter("isComposing: true"), true);
  await expectTexts(view, ".toast", [`ran · ${pin}`]);

  // A click in the input places the caret. One anywhere else leaves focus, and so the keys, where it was.
  await view.evaluate(`document.querySelector("${COMBOBOX}").setSelectionRange(0, 0)`);
  await view.click(COMBOBOX);
  await expectValue(view, `document.querySelector("${COMBOBOX}").selectionStart`, "plot hist".length);
  await view.click(".minibuffer-hint");
  await expectTexts(view, `${COMBOBOX}:focus`, [""]);
  await press(view, "Escape");
  await expectTexts(view, ".toast", ["closed the minibuffer"]);
  await expectTexts(view, ".minibuffer", []);
  await view.click(COMMANDS);
  await expectTexts(view, `${COMBOBOX}:focus`, [""]);
  await press(view, "Escape");
  await expectTexts(view, ".button:focus", ["⌘K commands"]);
  await view.click(COMMANDS);
  await expectTexts(view, `${COMBOBOX}:focus`, [""]);
}

async function useMenu(view: Bun.WebView): Promise<void> {
  const menu = `.menu > [role=menu][aria-label="Column actions"]`;
  const focused = `${menu} > [role=menuitem]:focus`;
  await view.click(COLUMN);
  await expectTexts(view, `${COLUMN}[aria-expanded=true]`, ["petal_length ▾"]);
  await expectTexts(view, `${menu} > button[role=menuitem].menu-item`, ["Plot histogram", "Plot against column…", "Sort · Filter…"]);
  await expectTexts(view, `${menu} + p.menu-footer`, ["Each action inserts a code cell below"]);
  const describedBy = `document.getElementById(document.querySelector("[role=menu]").getAttribute("aria-describedby")).className`;
  await expectValue(view, describedBy, "menu-footer");
  await expectStyle(view, ".menu", {
    "background-color": "var(--bg)", border: "1px solid var(--border)", "border-radius": "var(--radius-float)",
    "box-shadow": "var(--shadow-float)", position: "absolute",
  });
  await expectStyle(view, ".menu-footer", { color: "var(--fg-dim)", "font-size": "var(--size-small)" });
  await expectTexts(view, focused, ["Plot histogram"]);
  await expectStyle(view, ".menu-item:nth-child(1)", { "background-color": "var(--bg-accent)" });
  const point = await view.evaluate<{ x: number; y: number }>(`(() => {
    const { x, y, width, height } = document.querySelector(".menu-item:nth-child(2)").getBoundingClientRect();
    return { x: x + width / 2, y: y + height / 2 };
  })()`);
  await expectStyle(view, ".menu-item:nth-child(2)", { "background-color": "transparent" });
  await view.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
  await expectStyle(view, ".menu-item:nth-child(2):hover", { "background-color": "var(--bg-accent)" });
  await press(view, "ArrowDown");
  await expectTexts(view, focused, ["Plot against column…"]);
  await press(view, "ArrowUp", "ArrowUp");
  await expectTexts(view, focused, ["Sort · Filter…"]);
  await press(view, "ArrowDown");
  await expectTexts(view, focused, ["Plot histogram"]);

  // The menu lies over the next trigger, which is positioned and comes later in the page.
  await expectValue(view, `(() => {
    const { x, y, width, height } = document.querySelector(".gallery-menu:last-child").getBoundingClientRect();
    return document.elementFromPoint(x + width / 2, y + height / 2).closest(".menu") !== null;
  })()`, true);
  await view.click(".menu-footer");
  await expectTexts(view, focused, ["Plot histogram"]);
  await press(view, "Escape");
  await expectTexts(view, ".toast", ["closed the menu"]);
  await expectTexts(view, ".menu", []);
  await expectTexts(view, ".button:focus", ["petal_length ▾"]);
  await view.click(COLUMN);
  await view.click(".menu-item:nth-child(2)");
  await expectTexts(view, ".toast", ["selected · Plot against column…"]);
  await view.click(COLUMN);
  await press(view, "ArrowDown", "ArrowDown", "Enter");
  await expectTexts(view, ".toast", ["selected · Sort · Filter…"]);
  await expectTexts(view, ".button:focus", ["petal_length ▾"]);
  await view.click(COLUMN);
  await expectTexts(view, focused, ["Plot histogram"]);
}

async function useDialog(view: Bun.WebView): Promise<void> {
  const dialog = `document.querySelector("dialog.dialog:modal")`;
  await view.click(PIN);
  await expectValue(view, `${dialog}?.contains(document.activeElement)`, true);
  await expectValue(view, `document.getElementById(${dialog}.getAttribute("aria-labelledby")).outerHTML.replace(/ id="[^"]*"/, "")`, "<h2>Pin output to a file</h2>");
  await expectValue(view, `[...${dialog}.children].map((part) => [part.localName + "." + part.className, part.textContent])`, [
    ["h2.", "Pin output to a file"],
    ["p.", "Writes cell 2's figure to the project after every run."],
    ["pre.dialog-command", `writes: # %% pin="figures/petal.svg"`],
    ["div.dialog-actions", "CancelPin"],
  ]);
  await expectStyle(view, ".dialog", {
    "background-color": "var(--bg)", border: "1px solid var(--fg)", "border-radius": "var(--radius-float)", "box-shadow": "var(--shadow-float)",
  });
  await expectStyle(view, ".dialog-command", { "font-family": "var(--font-code)", "background-color": "var(--bg-dim)" });
  // It scrolls sideways, so a dialog taller than the window could squeeze it to nothing.
  await expectStyle(view, ".dialog-command", { "flex-shrink": "0" });
  await expectValue(view, `getComputedStyle(${dialog}, "::backdrop").backgroundColor`, "rgba(0, 0, 0, 0)");

  await press(view, "Escape");
  await expectTexts(view, ".toast", ["closed the dialog"]);
  await expectTexts(view, "dialog", []);
  await expectTexts(view, ".button:focus", ["Pin…"]);
  await view.click(PIN);
  await view.click(".dialog-actions > .button-outline");
  await expectTexts(view, "dialog", []);
  await expectTexts(view, ".button:focus", ["Pin…"]);
  await view.click(PIN);
  await expectValue(view, `${dialog}?.contains(document.activeElement)`, true);
}

export const SCENES: readonly Scene[] = [
  { name: "shell", steps: connected },
  { name: "fonts", steps: showFonts },
  { name: "open-failed", steps: openFailed },
  { name: "primitives", steps: showPrimitives },
];
