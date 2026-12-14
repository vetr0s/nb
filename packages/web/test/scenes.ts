// What `bun run shots` captures. Each web change adds or updates the scenes it affects.
// Every scene opens iris.nb.py from its own copy of examples/iris on a real nb server.
// Some go on to a notebook that they write into that copy, and run or edit its cells.
// Shortcuts are pressed as the user's system has them: ⌘ is Meta on macOS and Control elsewhere.
// `primitives` goes on to open test/gallery.html, which needs no server.
import { Database } from "bun:sqlite";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { ClientOp, InstallBroadcast } from "@nb/protocol";
import type { Theme } from "../src/theme.ts";

export interface Scene {
  readonly name: string;
  /** Brings the page into the state to capture: clicks, typing, waits. */
  readonly steps?: (view: Bun.WebView) => Promise<void>;
}

interface PlatformFont {
  readonly familyName: string;
  readonly isCustomFont: boolean;
}

/** Waits for the page's fonts, and lets `expectFont` ask about them. */
async function watchFonts(view: Bun.WebView): Promise<void> {
  await view.evaluate("document.fonts.ready.then(() => true)");
  await view.cdp("DOM.enable");
  await view.cdp("CSS.enable");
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

/** Throws unless `expression` is `expected` in the page within `ms`. */
async function expectValue(view: Bun.WebView, expression: string, expected: unknown, ms = 2_000): Promise<void> {
  const deadline = performance.now() + ms;
  for (;;) {
    const found = await view.evaluate<unknown>(expression);
    if (Bun.deepEquals(found, expected)) return;
    if (performance.now() > deadline) throw new Error(`${expression} is ${JSON.stringify(found)}, not ${JSON.stringify(expected)}`);
    await Bun.sleep(50);
  }
}

/** Throws unless the elements that match `selector` have exactly these texts, in order, within `ms`. */
async function expectTexts(view: Bun.WebView, selector: string, texts: readonly string[], ms?: number): Promise<void> {
  await expectValue(view, `[...document.querySelectorAll(${JSON.stringify(selector)})].map((element) => element.textContent)`, texts, ms);
}

/** Throws unless the editors in the elements that match `selector` show exactly these texts, in order, besides their variable hints. */
async function expectCode(view: Bun.WebView, selector: string, texts: readonly string[]): Promise<void> {
  await expectValue(view, `[...document.querySelectorAll(${JSON.stringify(selector)})].map((element) =>
    [...element.querySelectorAll(".cm-line")].map((line) => {
      const hint = line.querySelector(".var-hint");
      return hint === null ? line.textContent : line.textContent.slice(0, -hint.textContent.length);
    }))`, texts.map((text) => text.split("\n")));
}

/** Throws unless the file at `path` has `text` within 2 s. */
async function expectInFile(path: string, text: string): Promise<void> {
  const deadline = performance.now() + 2_000;
  for (;;) {
    const found = await Bun.file(path).text();
    if (found.includes(text)) return;
    if (performance.now() > deadline) throw new Error(`${path} is ${JSON.stringify(found)}, without ${JSON.stringify(text)}`);
    await Bun.sleep(50);
  }
}

/** Throws unless the file at `path` is still exactly `text` after 600 ms. A save would have tidied its marker. */
async function expectNoSave(path: string, text: string): Promise<void> {
  await Bun.sleep(600);
  const found = await Bun.file(path).text();
  if (found !== text) throw new Error(`nothing was edited, but ${path} was saved as ${JSON.stringify(found)}`);
}

/** Throws unless the first code in the page that matches `pattern` has the color `token`. */
async function expectCodeColor(view: Bun.WebView, pattern: RegExp, token: string): Promise<void> {
  const found = await view.evaluate<boolean>(`(() => {
    const texts = document.createNodeIterator(document.querySelector(".document"), NodeFilter.SHOW_TEXT);
    let text = texts.nextNode();
    while (text !== null && !(text.parentElement.closest(".cm-line") && ${pattern}.test(text.data))) text = texts.nextNode();
    const probe = document.body.appendChild(document.createElement("span"));
    probe.style.color = "var(${token})";
    const wanted = getComputedStyle(probe).color;
    probe.remove();
    return text !== null && getComputedStyle(text.parentElement).color === wanted;
  })()`);
  if (!found) throw new Error(`no code matches ${pattern}, or the first that does isn't ${token}`);
}

/** Throws unless `selector` has each of these styles. A probe element turns tokens into computed values. */
async function expectStyle(view: Bun.WebView, selector: string, expected: Readonly<Record<string, string>>, pseudo = ""): Promise<void> {
  const wrong = await view.evaluate<string[]>(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (element === null) return ["not in the page"];
    const probe = document.body.appendChild(document.createElement("span"));
    // The width of a line that isn't drawn computes to 0.
    probe.style.border = probe.style.outline = "solid";
    const wrong = [];
    for (const [property, value] of Object.entries(${JSON.stringify(expected)})) {
      probe.style.setProperty(property, value);
      const found = getComputedStyle(element, ${JSON.stringify(pseudo)}).getPropertyValue(property);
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

const THEME_SEGMENTS: Readonly<Record<Theme, string>> = { operandi: "☀ operandi", vivendi: "☾ vivendi" };
/** The minibuffer's command that leaves each theme. */
const SWITCH_FROM: Readonly<Record<Theme, string>> = { operandi: "Theme: switch to Modus Vivendi", vivendi: "Theme: switch to Modus Operandi" };

async function shownTheme(view: Bun.WebView): Promise<Theme> {
  return view.evaluate<Theme>("document.documentElement.dataset.theme");
}

/** Makes the browser prefer `theme`, and reduced motion if `still`. */
export async function emulate(view: Bun.WebView, theme: Theme, still = false): Promise<void> {
  await view.cdp("Emulation.setEmulatedMedia", {
    features: [
      { name: "prefers-color-scheme", value: theme === "vivendi" ? "dark" : "light" },
      { name: "prefers-reduced-motion", value: still ? "reduce" : "" },
    ],
  });
}

/** Throws unless the mode line has exactly these segments, then the theme's, within 10 s. */
async function expectModeLine(view: Bun.WebView, ...segments: readonly string[]): Promise<void> {
  const found = `[...document.querySelectorAll(".mode-line-left > span, .mode-line > span")].map((segment) => segment.textContent.trim())`;
  await expectValue(view, found, [...segments, THEME_SEGMENTS[await shownTheme(view)]], 10_000);
}

/** Throws unless the mode line's last segment ends at the line's content edge, within 1px. */
async function expectFlushRight(view: Bun.WebView): Promise<void> {
  await expectValue(view, `(() => {
    const footer = document.querySelector("footer.mode-line");
    const end = footer.getBoundingClientRect().right - parseFloat(getComputedStyle(footer).paddingRight);
    return Math.abs(end - footer.lastElementChild.getBoundingClientRect().right) <= 1;
  })()`, true);
}

/** The folder of the page's project. */
function projectOf(view: Bun.WebView): string {
  return new URL(view.url).searchParams.get("project") ?? "";
}

/** Writes a notebook into the page's project and opens it. Returns the project's folder. */
async function openNotebook(view: Bun.WebView, path: string, text: string): Promise<string> {
  const url = new URL(view.url);
  const project = projectOf(view);
  await Bun.write(join(project, path), text);
  url.searchParams.set("path", path);
  await view.navigate(url.href);
  await connected(view);
  return project;
}

/** Sends operations from a WebSocket of their own, as another tab would. */
async function sendOps(view: Bun.WebView, ...ops: readonly ClientOp[]): Promise<void> {
  await view.evaluate(`new Promise((resolve, reject) => {
    const ws = new WebSocket("ws://" + location.host + "/ws" + location.search);
    ws.onerror = () => reject(new Error("the second WebSocket failed"));
    ws.onmessage = ({ data }) => {
      if (JSON.parse(data).type !== "joined") return;
      for (const op of ${JSON.stringify(ops)}) ws.send(JSON.stringify(op));
      ws.close();
      resolve(true);
    };
  })`);
}

/** Connects a client as `nb attach` does, which stays until the page closes it: `nbTerms` holds them. */
async function attachTerm(view: Bun.WebView): Promise<void> {
  await view.evaluate(`new Promise((resolve, reject) => {
    const ws = new WebSocket("ws://" + location.host + "/ws" + location.search + "&headless=1");
    (window.nbTerms ??= []).push(ws);
    ws.onerror = () => reject(new Error("the WebSocket of nb attach failed"));
    ws.onmessage = ({ data }) => {
      if (JSON.parse(data).type === "joined") resolve(true);
    };
  })`);
}

/** Takes a notebook's freshness from five fresh cells to one of each state, and leaves the mode line full, with one nb attach. */
async function showModeLine(view: Bun.WebView): Promise<void> {
  const notebook = (d: number): string => `# %% [md]\n# # Iris quick look\n\n# %%\na = 1\n\n# %%\nb = 2\n\n# %%\nc = 3\n\n# %%\nd = ${d}\n\n# %%\ne = 5\n`;
  const project = await openNotebook(view, "analysis.nb.py", notebook(4));
  await sendOps(view, { type: "run", cellIds: ["c2", "c3", "c4", "c5", "c6"] });
  await expectModeLine(view, "nb", "iris/analysis.nb.py", "● 5 fresh", "uv · py3.12", "idle");
  await Bun.write(join(project, "analysis.nb.py"), notebook(40));
  await expectModeLine(view, "nb", "iris/analysis.nb.py", "● 4 fresh ◆ 1 order", "⌁ following editor", "uv · py3.12", "idle");
  await sendOps(view, { type: "edit", cellId: "c5", source: "d = 41\n", version: 1 });
  const alone = ["nb", "iris/analysis.nb.py", "● 3 fresh ◆ 1 stale ◆ 1 order", "⌁ following editor", "uv · py3.12", "idle"];
  await expectModeLine(view, ...alone);
  await attachTerm(view);
  await attachTerm(view);
  await expectModeLine(view, ...alone, "⇄ 2 terms");
  await view.evaluate("window.nbTerms[0].close()");
  const segments = [...alone, "⇄ 1 term"];
  await expectModeLine(view, ...segments);

  await expectModeLineAtBottom(view);
  await expectStyle(view, ".mode-line-left > :first-child", { "font-weight": "500" });
  await expectTexts(view, ".echo-area", ["⌘K commands⌘B files⇧↵ run"]);
  await expectTexts(view, ".toast", []);
  const theme = await shownTheme(view);
  for (const next of [theme === "vivendi" ? "operandi" : "vivendi", theme] as const) {
    await emulate(view, next);
    await expectValue(view, "document.documentElement.dataset.theme", next);
    await expectModeLine(view, ...segments);
  }
}

/** Leaves a busy kernel and all segments in a narrow window, where the path gives way, and the freshness too once nb attach joins. */
async function showNarrowModeLine(view: Bun.WebView): Promise<void> {
  await resize(view, 420);
  await Bun.write(join(projectOf(view), ".venv", "pyvenv.cfg"), "version = 3.12.0\n"); // `venv` is wider than `uv`
  const project = await openNotebook(view, "sleep.nb.py", "# %%\n600\n");
  await Bun.write(join(project, "sleep.nb.py"), "# %%\nimport time\ntime.sleep(600)\n"); // the cell runs, as it changed
  const segments = ["nb", "iris/sleep.nb.py", "● 1 fresh", "⌁ following editor", "venv · py3.12", "busy"];
  await expectModeLine(view, ...segments);
  const path = ".mode-line-left > :nth-child(2)";
  await expectValue(view, `document.querySelector("${path}").scrollWidth > document.querySelector("${path}").clientWidth`, true);
  await expectStyle(view, path, { "text-overflow": "ellipsis" });
  await expectValue(view, `document.querySelector("${path}").title`, "iris/sleep.nb.py");
  // The others show in full: none is cut, and those on the right start after the left part ends.
  const cut = (selector: string): string => `[...document.querySelectorAll("${selector}")].filter((segment) => segment.scrollWidth > segment.clientWidth).length`;
  const rightOfLeft = `document.querySelector(".mode-line-left").getBoundingClientRect().right <= document.querySelector(".mode-line > span").getBoundingClientRect().left`;
  await expectValue(view, cut(`.mode-line-left, .mode-line span:not(${path}, .spinner)`), 0);
  await expectValue(view, rightOfLeft, true);
  await expectFlushRight(view);

  // The words drop, as following's do, and those on the right still show in full.
  await attachTerm(view);
  await expectModeLine(view, ...segments, "⇄ 1 term");
  await expectValue(view, `[...document.querySelectorAll(".mode-line .segment-words")].map((words) => words.getBoundingClientRect().width)`, [0, 0]);
  await expectValue(view, cut(".mode-line > span"), 0);
  await expectValue(view, rightOfLeft, true);
  await expectFlushRight(view);

  await expectTexts(view, ".mode-line > span > .spinner[aria-hidden=true]", [""]);
  await expectStyle(view, ".spinner", { "border-bottom-color": "var(--accent)" });
  const animation = `getComputedStyle(document.querySelector(".spinner")).animationName`;
  await expectValue(view, `${animation} === "none"`, false);
  await emulate(view, await shownTheme(view), true);
  await expectValue(view, animation, "none");
}

/** follow.nb.py, with `a = ${a}` in its first code cell. */
function followNotebook(a: number): string {
  return `${markdownCell("# Follow")}\n# %%\na = ${a}\na\n\n# %%\nb = a + 1\nb\n\n# %%\nc = b + 1\nc\n`;
}

const CHIPS = `[...document.querySelectorAll(".cell-code > .chip")].map((chip) => [chip.parentElement.dataset.cell, chip.textContent])`;
const CHILDREN = `[...document.querySelectorAll(".document > *")].map((child) => child.className)`;
const OUTPUT_TEXTS = ".outputs .output-text";

/** Saves follow.nb.py on disk while the page shows it, runs the cells that go out of order, and leaves c3 out of order and c4 stale. */
async function followFile(view: Bun.WebView): Promise<void> {
  const file = join(await openNotebook(view, "follow.nb.py", followNotebook(1)), "follow.nb.py");
  await sendOps(view, { type: "run", cellIds: ["c2", "c3", "c4"] });
  await expectModeLine(view, "nb", "iris/follow.nb.py", "● 3 fresh", "uv · py3.12", "idle");
  await expectTexts(view, OUTPUT_TEXTS, ["1", "2", "3"]);
  await expectValue(view, CHIPS, []);
  const children = await view.evaluate<string[]>(CHILDREN);

  await view.evaluate(`document.querySelector(${JSON.stringify(editorOf("c4"))}).focus()`);
  await view.evaluate("window.sameLoad = true");
  await Bun.write(file, followNotebook(10));
  await expectModeLine(view, "nb", "iris/follow.nb.py", "● 1 fresh ◆ 2 order", "⌁ following editor", "uv · py3.12", "idle");
  await expectCode(view, cellOf("c2"), ["a = 10\na"]);
  await expectTexts(view, OUTPUT_TEXTS, ["10", "2", "3"]);
  await expectValue(view, "window.sameLoad", true);
  await expectFocus(view, editorOf("c4"));

  await expectValue(view, CHIPS, [["c3", "◆ order"], ["c4", "◆ order"]]);
  await expectStyle(view, `${cellOf("c3")} > .chip-order`, {
    color: "var(--keyword)",
    "background-color": "var(--bg-keyword)",
    "font-family": "var(--font-ui)",
    "font-size": "var(--size-small)",
    "border-radius": "var(--radius-chip)",
  });
  await expectValue(view, CHILDREN, children);
  const chip = `${cellOf("c3")} > .chip`;
  await expectGap(view, `.outputs[data-cell="c2"]`, chip, 28);
  await expectGap(view, chip, cellOf("c3"), 4);
  await expectValue(view, `Math.abs(${box(chip)}.right - ${box(cellOf("c3"))}.right) <= 0.5`, true);

  await sendOps(view, { type: "run", cellIds: ["c3", "c4"] });
  await expectModeLine(view, "nb", "iris/follow.nb.py", "● 3 fresh", "⌁ following editor", "uv · py3.12", "idle");
  await expectTexts(view, OUTPUT_TEXTS, ["10", "11", "12"]);
  await expectValue(view, CHIPS, []);

  await Bun.write(file, followNotebook(20));
  await expectModeLine(view, "nb", "iris/follow.nb.py", "● 1 fresh ◆ 2 order", "⌁ following editor", "uv · py3.12", "idle");
  await expectTexts(view, OUTPUT_TEXTS, ["20", "11", "12"]);
  await expectValue(view, CHIPS, [["c3", "◆ order"], ["c4", "◆ order"]]);

  await expectFocus(view, editorOf("c4"));
  await press(view, "End");
  await view.type(" + 1");
  await expectModeLine(view, "nb", "iris/follow.nb.py", "● 1 fresh ◆ 1 stale ◆ 1 order", "⌁ following editor", "uv · py3.12", "idle");
  await expectValue(view, CHIPS, [["c3", "◆ order"], ["c4", "◆ stale"]]);
  await expectStyle(view, `${cellOf("c4")} > .chip-stale`, { color: "var(--warn)", "background-color": "var(--bg-warn)" });
}

/** Runs two cells, then gives their runs to a notebook that no session has opened, as a new server would see them, and opens it. */
async function showRestoredOutputs(view: Bun.WebView): Promise<void> {
  const project = await openNotebook(view, "before.nb.py", followNotebook(1));
  await sendOps(view, { type: "run", cellIds: ["c2", "c3"] });
  await expectTexts(view, OUTPUT_TEXTS, ["1", "2"]);
  using db = new Database(join(project, ".nb", "nb.db"));
  db.run("UPDATE runs SET notebook = 'restored.nb.py'");
  await openNotebook(view, "restored.nb.py", followNotebook(1));
  await expectTexts(view, OUTPUT_TEXTS, ["1", "2"]);
  await expectValue(view, CHIPS, [["c2", "◆ order"], ["c3", "◆ order"]]);
  await expectModeLine(view, "nb", "iris/restored.nb.py", "◆ 2 order", "uv · py3.12", "idle"); // c4 never ran, so it isn't counted
  await expectValue(view, `document.querySelectorAll(".var-hint").length`, 0);
}

/** Runs two cells, of which only the first one's output can't be recorded, and leaves the notice of that. */
async function showUnrecorded(view: Bun.WebView): Promise<void> {
  const project = await openNotebook(view, "two.nb.py", "# %%\nprint('one')\n\n# %%\nprint('two')\n");
  using db = new Database(join(project, ".nb", "nb.db"));
  db.run("CREATE TRIGGER full BEFORE INSERT ON outputs WHEN NEW.text = 'one' || char(10) BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
  await sendOps(view, { type: "run", cellIds: ["c1", "c2"] });
  const segments = ["nb", "iris/two.nb.py", "● 2 fresh", "uv · py3.12", "idle"];
  const notice = "cell 1 · The cell's run was not fully recorded: disk is full. Fix this, then run the cell again to record it.";
  await expectModeLine(view, ...segments);
  await expectTexts(view, ".toast", [notice]);
  await view.navigate(view.url);
  await connected(view);
  await expectModeLine(view, ...segments);
  await expectTexts(view, ".mode-line + .echo-area > .toast", [notice]);
}

/** Runs a cell that imports a project module, edits the module, and runs the cell again, which keeps the old code. */
async function showChangedModule(view: Bun.WebView): Promise<void> {
  const project = projectOf(view);
  await Bun.write(join(project, "helper.py"), "answer = 1\n");
  await openNotebook(view, "mod.nb.py", "# %%\nimport helper\nprint(helper.answer)\n");
  await sendOps(view, { type: "run", cellIds: ["c1"] });
  await expectTexts(view, OUTPUT_TEXTS, ["1"]);
  await Bun.write(join(project, "helper.py"), "answer = 22\n"); // a new size, as a .pyc of the same size and second would be trusted
  await expectValue(view, CHIPS, [["c1", "◆ stale"]]);
  await sendOps(view, { type: "run", cellIds: ["c1"] });
  const notice = "cell 1 · helper.py changed after the kernel imported it, so this run used the old code. Restart the kernel, then run the cell again.";
  await expectTexts(view, ".toast", [notice]);
  await expectValue(view, CHIPS, [["c1", "◆ stale"]]);
  await expectTexts(view, OUTPUT_TEXTS, ["1"]);
}

// Stands in for the browser's notifications, which a headless page can't show: grants them when asked, and records them.
const FAKE_NOTIFICATIONS = `window.nbAsked = 0;
window.nbNotices = [];
window.Notification = class {
  static permission = "default";
  static requestPermission() {
    window.nbAsked++;
    this.permission = "granted";
    return Promise.resolve("granted");
  }
  constructor(title, { body }) {
    window.nbNotices.push([title, body]);
  }
  close() {}
};`;

/** Runs a cell by ⇧↵, and throws unless that asked for permission and the end of the run notified, as the page looked away and 30 s seemed to pass. */
async function notifyLongRun(view: Bun.WebView): Promise<void> {
  await view.cdp("Page.addScriptToEvaluateOnNewDocument", { source: FAKE_NOTIFICATIONS });
  await openNotebook(view, "slow.nb.py", "# %%\nimport time\nprint('started', flush=True)\ntime.sleep(2)\n");
  await view.evaluate(`document.querySelector(${JSON.stringify(editorOf("c1"))}).focus()`);
  await pressShiftEnter(view);
  await expectValue(view, "window.nbAsked", 1);
  await expectTexts(view, OUTPUT_TEXTS, ["started"]); // so the page has seen the run start
  await view.evaluate(`(() => {
    const now = performance.now.bind(performance);
    performance.now = () => now() + 30_000;
    document.hasFocus = () => false;
  })()`);
  await expectValue(view, "window.nbNotices", [["Cell 1 finished", "slow.nb.py"]], 10_000);
}

/** Promotes a scratch entry by keyboard, then one of three by mouse, then drops one, and leaves the section open with three. */
async function showScratch(view: Bun.WebView): Promise<void> {
  const project = await openNotebook(view, "scratch.nb.py", "# %%\nx = 1\n");
  await expectCode(view, ".cell", ["x = 1"]);
  await expectTexts(view, ".scratch", []);

  // As a cell, it fits the window, but not in the place of the section.
  const long = `"${"w".repeat(200)}"${"\nx".repeat(29)}`;
  const summary = ".scratch > summary";
  await sendOps(view, { type: "scratch", source: `${long}\n` });
  await expectTexts(view, `.scratch:not([open]) > summary`, ["Scratch · 1 from nb attach"]);
  await expectStyle(view, ".scratch", { "border-top": "1px dashed var(--border)" });
  await expectStyle(view, summary, { "font-size": "var(--size-code)", "font-weight": "500" });
  await expectStyle(view, `${summary} > span`, { color: "var(--fg-dim)", "font-weight": "400" });
  await expectValue(view, `Math.abs(${box(".scratch")}.top - ${box(".cell:nth-child(1)")}.bottom - 28) <= 0.5`, true);

  await view.click(".cell");
  await press(view, "Tab");
  await expectStyle(view, `${summary}:focus`, { outline: "1.5px solid var(--accent)", "outline-offset": "1.5px", "border-radius": "var(--radius-control)" });
  await press(view, "Enter");
  await expectTexts(view, ".scratch[open] code", [`${long}\n`]);
  await resize(view, 420);
  await expectNoSidewaysScroll(view, ".document");
  await expectValue(view, `(() => {
    const text = document.createRange();
    text.selectNodeContents(document.querySelector(".scratch .button"));
    return text.getClientRects().length;
  })()`, 1);
  await resize(view, 1280);
  await press(view, "Tab");
  await expectTexts(view, ".scratch .button.button-quiet:focus", ["promote ↑"]);
  await press(view, "Enter");
  await expectCode(view, ".document > .cell-code", ["x = 1", long]);
  await expectCellInView(view, 1);
  await expectTexts(view, ".scratch", []);
  await sendOps(view, { type: "delete", cellId: "c3" });
  await expectCode(view, ".cell", ["x = 1"]);

  const sources = ["df.head()\n", "def double(n):\n    return 2 * n\n", "x + 1\n"];
  await sendOps(view, ...sources.map((source): ClientOp => ({ type: "scratch", source })));
  await expectTexts(view, `.scratch:not([open]) > summary`, ["Scratch · 3 from nb attach"]);
  await view.click(summary);
  await expectTexts(view, ".scratch[open] code", sources);
  await expectValue(view, `[...document.querySelectorAll(".scratch time")].map((time) => /^([01]\\d|2[0-3]):[0-5]\\d$/.test(time.textContent))`, [true, true, true]);
  const type = { "font-family": "var(--font-code)", "font-size": "var(--size-code)" };
  await expectStyle(view, ".scratch time", { ...type, color: "var(--fg-dim)" });
  await expectStyle(view, ".scratch code", { ...type, color: "var(--fg)", "white-space": "pre-wrap" });

  await view.click(".scratch .button");
  await expectCode(view, ".document > .cell-code", ["x = 1", "df.head()"]);
  await expectCellInView(view, 1);
  await view.type("top = ");
  await expectInFile(join(project, "scratch.nb.py"), "\n# %%\ntop = df.head()\n");
  await expectTexts(view, ".scratch[open] > summary", ["Scratch · 2 from nb attach"]);
  await expectTexts(view, ".scratch code", sources.slice(1));
  await expectModeLine(view, "nb", "iris/scratch.nb.py", "uv · py3.12", "idle");

  // An interrupt drops a queued entry, which wasn't promoted, so focus on its button doesn't go into a cell.
  const queued = ["import time\ntime.sleep(600)\n", "y = 2\n"];
  await sendOps(view, ...queued.map((source): ClientOp => ({ type: "scratch", source })));
  await expectTexts(view, ".scratch code", [...sources.slice(1), ...queued]);
  await view.evaluate(`[...document.querySelectorAll(".scratch .button")].at(-1).focus()`);
  await sendOps(view, { type: "interrupt" });
  await expectTexts(view, ".scratch code", [...sources.slice(1), queued[0]!]);
  await expectValue(view, `document.activeElement.closest(".cell") === null`, true);
  await expectModeLine(view, "nb", "iris/scratch.nb.py", "uv · py3.12", "idle");
}

/** Opens a notebook that doesn't exist, and throws unless the page says so in --err. */
async function openFailed(view: Bun.WebView): Promise<void> {
  const url = new URL(view.url);
  // Without a hyphen, which is all Chrome would break a path at.
  url.searchParams.set("path", `${"missing_".repeat(16)}.nb.py`);
  await view.navigate(url.href);
  await waitFor(view, `document.querySelector(${JSON.stringify(ALERT)}) !== null`, "an alert");
  const text = await view.evaluate<string>(`document.querySelector(${JSON.stringify(ALERT)}).textContent`);
  if (!text.includes("could not be read")) throw new Error(`the alert says: ${text}`);
  await expectStyle(view, ALERT, { color: "var(--err)" });
  await expectNoSidewaysScroll(view, ".document");
  await expectModeLineAtBottom(view);
  await expectModeLine(view, "nb");
}

const SCROLL_TO_END = `(() => {
  const column = document.querySelector(".document");
  column.scrollTop = column.scrollHeight;
})()`;

/** A JS expression for the box of the first element that matches `selector`. */
function box(selector: string): string {
  return `document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect()`;
}

/** A JS expression for how far, in whole px, the middle of each element that matches `selector` is right of its output's. */
function offCenter(selector: string): string {
  return `[...document.querySelectorAll(${JSON.stringify(selector)})].map((element) => {
    const { left, right } = element.getBoundingClientRect(), output = element.closest(".output").getBoundingClientRect();
    return Math.round((left + right - output.left - output.right) / 2);
  })`;
}

/** A JS expression for the array of what `property` gives for each cell. */
function eachCell(property: string): string {
  return `[...document.querySelectorAll(".cell")].map((cell) => ${property})`;
}

/** Throws unless the echo area is at the window's bottom, with the mode line right above it. */
async function expectModeLineAtBottom(view: Bun.WebView): Promise<void> {
  await expectValue(view, `[${box(".echo-area")}.bottom === innerHeight, ${box(".mode-line")}.bottom === ${box(".echo-area")}.top]`, [true, true]);
}

async function expectNoSidewaysScroll(view: Bun.WebView, selector: string): Promise<void> {
  const element = `document.querySelector(${JSON.stringify(selector)})`;
  await expectValue(view, `${element}.scrollWidth - ${element}.clientWidth`, 0);
}

async function resize(view: Bun.WebView, width: number, height = 800): Promise<void> {
  await view.cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await expectValue(view, "[innerWidth, innerHeight]", [width, height]);
}

const IRIS = [
  "# Iris quick look\nLoad the sample data and plot petal sizes.\n",
  `import pandas as pd\ndf = pd.read_csv("data/iris.csv")\n`,
  `df.groupby("species").mean()\n`,
  `fig = df.plot.scatter(x="petal_length", y="petal_width", logy=True)\n`,
] as const;

const IRIS_CODE = IRIS.slice(1).map((source) => source.trimEnd());

/** Checks the column on iris.nb.py, and leaves the last cell focused. */
async function showColumn(view: Bun.WebView): Promise<void> {
  await connected(view);
  await expectValue(view, eachCell("cell.className"), ["cell cell-prose", ...IRIS_CODE.map(() => "cell cell-code")]);
  await expectTexts(view, ".document > div.cell.cell-prose > .prose > *", ["Iris quick look", "Load the sample data and plot petal sizes."]);
  await expectCode(view, ".document > div.cell.cell-code", IRIS_CODE);
  await expectValue(view, `${eachCell("cell.getBoundingClientRect()")}.every((cell, i, cells) =>
    i === 0 || Math.abs(cell.top - cells[i - 1].bottom - 28) <= 0.5)`, true);
  await expectValue(view, eachCell("[cell.getBoundingClientRect().left, cell.getBoundingClientRect().width]"), IRIS.map(() => [260, 760]));

  await expectStyle(view, ".cell-code", { "background-color": "var(--bg-dim)", "border-radius": "var(--radius-control)" });
  await expectStyle(view, ".cell-code .cm-line", {
    color: "var(--fg)", "font-family": "var(--font-code)", "font-size": "var(--size-code)", "line-height": "var(--line-height)",
  });
  await expectStyle(view, ".cell-code .cm-content", { "caret-color": "var(--fg)" });
  // From the cell's edges to the text: its left, the top of its first line, and the bottom of its last one.
  await expectValue(view, `[...document.querySelectorAll(".cell-code")].map((cell) => {
    const lines = [...cell.querySelectorAll(".cm-line")].map((line) => line.getBoundingClientRect());
    const text = document.createRange();
    text.selectNodeContents(cell.querySelector(".cm-line"));
    const { left, top, bottom } = cell.getBoundingClientRect();
    return [text.getBoundingClientRect().left - left, lines[0].top - top, bottom - lines.at(-1).bottom].map(Math.round);
  })`, IRIS_CODE.map(() => [14, 12, 12]));
  for (const keyword of [/\bimport\b/, /\bas\b/, /\bTrue\b/]) await expectCodeColor(view, keyword, "--keyword");
  await expectCodeColor(view, /"data\/iris\.csv"/, "--accent");
  await expectCodeColor(view, /\bdf\b/, "--fg");
  await expectStyle(view, ".cell-prose", {
    "background-color": "transparent", color: "var(--fg)",
    "font-family": "var(--font-ui)", "font-size": "var(--size-prose)", "line-height": "var(--line-height)",
  });
  await expectStyle(view, ".prose h1", { "font-size": "var(--size-h1)", "font-weight": "600", margin: "0 0 var(--space-8)" });
  await watchFonts(view);
  await expectFont(view, ".cell-code .cm-line", "JetBrains Mono");
  await expectFont(view, ".prose > p", "Inter");
  await expectFont(view, ".mode-line-left > :first-child", "JetBrains Mono"); // the font lacks ☀ and ☾
  await expectModeLineAtBottom(view);
  await expectModeLine(view, "nb", "iris/iris.nb.py", "⌖ 1 pin", "uv · py3.12", "idle"); // of a cell that hasn't run

  await view.click(".cell-code:nth-child(3)");
  await expectCode(view, ".cell-code:focus-within", IRIS_CODE.slice(1, 2));
  await press(view, "Tab");
  // CodeMirror marks the editor that got focus 10 ms later, and unmarks the one that lost it first.
  await expectCode(view, ".cell-code:focus-within:has(.cm-focused)", IRIS_CODE.slice(2));
  await expectStyle(view, ".cell-code:focus-within", { outline: "1.5px solid var(--accent)" });
  await expectStyle(view, ".cell-code:not(:focus-within)", { "outline-style": "none" });
  for (const part of [".cm-editor.cm-focused", ".cm-content:focus"]) await expectStyle(view, part, { "outline-style": "none" });
}

const LONG_LINE = `ones = ${"1 + ".repeat(48)}1`;
const LONG = `# %% [md]
# ${"w".repeat(200)}

# %%
${LONG_LINE}

# %%
${"x = 1\n".repeat(60)}`;

/** Checks a notebook longer than the window, with a line and a word wider than it, and leaves it at its end. */
async function showLongNotebook(view: Bun.WebView): Promise<void> {
  const project = await openNotebook(view, "long.nb.py", LONG);
  await expectValue(view, eachCell("cell.scrollHeight - cell.clientHeight"), [0, 0, 0]);
  await expectValue(view, eachCell("cell.scrollWidth - cell.clientWidth"), [0, 0, 0]);
  await expectValue(view, `[...document.querySelectorAll(".cm-scroller")].map((line) => line.scrollWidth > line.clientWidth)`, [true, false]);
  await expectNoSidewaysScroll(view, ".document");
  const lineHeight = `document.querySelector(".cm-line").getBoundingClientRect().height`;
  await expectValue(view, `Math.abs(${box(".cell:last-child")}.height - 60 * ${lineHeight} - 24) <= 1`, true);
  await expectValue(view, `${box(".cell-prose")}.width`, 760);
  await expectValue(view, `${box(".cell-prose")}.height >= 2 * parseFloat(getComputedStyle(document.querySelector(".cell-prose")).lineHeight)`, true);

  await resize(view, 420);
  await expectValue(view, eachCell("cell.getBoundingClientRect().left"), [20, 20, 20]);
  await expectValue(view, eachCell(`document.querySelector(".document").clientWidth - cell.getBoundingClientRect().right`), [20, 20, 20]);
  await expectNoSidewaysScroll(view, ".document");
  await resize(view, 1280);

  await view.cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x: 20, y: 400, deltaX: 0, deltaY: 200 });
  await expectValue(view, `document.querySelector(".document").scrollTop > 0`, true);

  await view.evaluate(`document.querySelector(".cell-code .cm-content").focus()`);
  await expectCode(view, ".cell-code:focus-within", [LONG_LINE]);
  const scrolled = `document.querySelector(".cell-code:focus-within .cm-scroller").scrollLeft`;
  await press(view, "End");
  await expectValue(view, `${scrolled} > 0`, true);
  await press(view, "Home");
  await expectValue(view, scrolled, 0);
  await Bun.write(join(project, "long.nb.py"), `# %%\n# Added above\n\n${LONG}`);
  await waitFor(view, `document.querySelectorAll(".cell").length === 4`, "the cell added on disk");
  await expectCode(view, ".cell:nth-child(1)", ["# Added above"]);
  await expectCode(view, ".cell-code:focus-within", [LONG_LINE]);

  await view.evaluate(SCROLL_TO_END);
  await expectModeLineAtBottom(view);
  await expectValue(view, `Math.abs(${box(".mode-line")}.top - ${box(".cell:last-child")}.bottom - 40) <= 0.5`, true);
  await expectValue(view, "document.documentElement.scrollHeight === innerHeight", true);
}

// Lets a scene use the page's socket to nb. Vite's own has another path, and that of `sendOps` comes later.
const KEEP_SOCKET = `window.WebSocket = class extends WebSocket {
  constructor(...args) {
    super(...args);
    if (new URL(this.url).pathname === "/ws") window.nbSocket ??= this;
  }
};`;

/** Loses the connection at the end of a long notebook with a stale first cell, and throws unless the alert is in view. */
async function loseConnection(view: Bun.WebView): Promise<void> {
  await view.cdp("Page.addScriptToEvaluateOnNewDocument", { source: KEEP_SOCKET });
  await openNotebook(view, "long.nb.py", `# %%\na = 1\na\n\n${LONG}`);
  await sendOps(view, { type: "run", cellIds: ["c1"] });
  await expectTexts(view, OUTPUT_TEXTS, ["1"]);
  await view.evaluate(`document.querySelector(${JSON.stringify(editorOf("c1"))}).focus()`);
  await press(view, "End");
  await view.type("0");
  await expectValue(view, CHIPS, [["c1", "◆ stale"]]);
  await view.evaluate(SCROLL_TO_END);
  await expectValue(view, `document.querySelector(".document").scrollTop > 0`, true);
  await view.evaluate("window.nbSocket.close()");
  await waitFor(view, `document.querySelector(${JSON.stringify(ALERT)}) !== null`, "an alert");
  await expectValue(view, `document.querySelector(${JSON.stringify(ALERT)}).textContent.startsWith("Lost the connection")`, true);
  await expectValue(view, `${box(ALERT)}.top === 0 && ${box(ALERT)}.bottom <= ${box(".mode-line")}.top`, true);
  await expectValue(view, `(() => {
    const { x, y, width, height } = ${box(ALERT)};
    return document.elementFromPoint(x + width / 2, y + height / 2)?.role;
  })()`, "alert");
  await expectStyle(view, ALERT, { "background-color": "var(--bg)" });
  await view.evaluate(`document.querySelector(".document").scrollTop = 0`);
  await expectGap(view, ALERT, `${cellOf("c1")} > .chip`, 28);
  await view.evaluate(SCROLL_TO_END);

  await view.click(640, 400);
  const text = `document.querySelector(".cell-code:focus-within [aria-readonly=true]").textContent`;
  const before = await view.evaluate<string>(text);
  await view.type("y");
  await Bun.sleep(200);
  await expectValue(view, text, before);
}

// Holds back each message to the page by 300 ms, as a slow server would.
const SLOW_SERVER = `window.WebSocket = class extends WebSocket {
  addEventListener(type, listener, ...options) {
    const slow = type === "message" && new URL(this.url).pathname === "/ws";
    super.addEventListener(type, slow ? (event) => setTimeout(listener, 300, event) : listener, ...options);
  }
};`;

const UNTIDY = `# %%   name="circle"\nimport math\nradius = 2  # cm\n\n# %%\n`; // a save leaves one space in the marker

/** Types into a cell of a slow server's notebook, while the file and another tab change it too. */
async function editCode(view: Bun.WebView): Promise<void> {
  await view.cdp("Page.addScriptToEvaluateOnNewDocument", { source: SLOW_SERVER });
  const file = join(await openNotebook(view, "circle.nb.py", UNTIDY), "circle.nb.py");
  await expectCode(view, ".cm-content", ["import math\nradius = 2  # cm", ""]);

  await view.click(".cell-code");
  const focused = ".cell-code:nth-child(1):focus-within";
  await expectCode(view, focused, ["import math\nradius = 2  # cm"]);
  await press(view, "ArrowUp", "ArrowLeft");
  await expectNoSave(file, UNTIDY);

  await press(view, "Tab");
  await view.type("1");
  await expectInFile(file, "\n# %%\n1\n");
  await press(view, "Backspace");
  await view.press("Tab", { modifiers: ["Shift"] });
  await expectCode(view, focused, ["import math\nradius = 2  # cm"]);

  await press(view, "ArrowUp", "ArrowUp", "Home", "ArrowDown");
  for (const _ of "radius") await press(view, "ArrowRight");
  for (const letter of "_of_the_circle") {
    await view.type(letter);
    await Bun.sleep(60);
  }
  const typed = "import math\nradius_of_the_circle = 2  # cm";
  for (const wait of [0, 600]) {
    await Bun.sleep(wait);
    await expectCode(view, focused, [typed]);
    await expectInFile(file, `\n${typed}\n`);
  }

  await press(view, "End", "Enter");
  await view.type("if radius:");
  await press(view, "Enter");
  await view.type("pass");
  const indented = `${typed}\nif radius:\n    pass`;
  await expectCode(view, focused, [indented]);
  await expectInFile(file, `\n${indented}\n`);
  await undoUntil(view, "_of_the_circle", false);
  await expectInFile(file, "\nimport math\nradius = 2  # cm\n\n");
  await undoUntil(view, "    pass", true, true);
  await expectInFile(file, `\n${indented}\n`);

  await press(view, "ArrowUp", "End", "ArrowLeft");
  const merged = indented.replace("import math", "import math, sys");
  const outside = UNTIDY.replace("import math\nradius = 2  # cm", merged);
  await Bun.write(file, outside);
  await expectCode(view, focused, [merged]);
  await expectNoSave(file, outside);
  await view.type("2");
  const lettered = merged.replace("if radius:", "if radius2:");
  await expectCode(view, focused, [lettered]);
  await expectInFile(file, `\n${lettered}\n`);
  await Bun.sleep(600);
  await expectValue(view, eachCell("cell.className"), ["cell cell-code", "cell cell-code"]);
  // Past the letter too, so an undo of the file's change would show.
  await undoUntil(view, "pass", false);
  await expectValue(view, `document.querySelector(".cm-line").textContent`, "import math, sys");
  await undoUntil(view, "    pass", true, true);
  await expectCode(view, focused, [merged]);

  await sendOps(view, { type: "edit", cellId: "c2", source: "print(*[math.pi])\n", version: 1 });
  await expectCode(view, ".cell-code", [merged, "print(*[math.pi])"]);

  for (const other of [/# cm/, /\*/]) await expectCodeColor(view, other, "--fg");
  await view.press("ArrowLeft", { modifiers: ["Alt", "Shift"] });
  await expectValue(view, "getSelection().toString()", "pass");
  await expectStyle(view, ".cm-line", { color: "var(--fg)", "background-color": "var(--bg-accent)" }, "::selection");
  await expectCode(view, focused, [merged]);
}

const COMPLETIONS = ".cell-code .cm-tooltip-autocomplete";
const HELP = ".cell-code .help";
const POPOVER = {
  "background-color": "var(--bg)", border: "1px solid var(--border)", "border-radius": "var(--radius-float)", "box-shadow": "var(--shadow-float)",
};
const IN_CODE = { color: "var(--fg)", "font-family": "var(--font-code)", "font-size": "var(--size-code)" };
const NO_HELP = "No help for the name at the caret. Run the cell that defines it, then ask again once no cell is running.";

/** Types a comment that ends in a dot, completes a frame's column from the live kernel in iris.nb.py, then shows help on
 * `groupby`, and leaves it open. */
async function completeFromKernel(view: Bun.WebView): Promise<void> {
  await view.cdp("Page.addScriptToEvaluateOnNewDocument", { source: KEEP_SOCKET });
  await view.navigate(view.url);
  await connected(view);
  await view.evaluate(KEEP_SENT);
  await sendOps(view, { type: "run", cellIds: ["c2"] });
  await expectModeLine(view, "nb", "iris/iris.nb.py", "● 1 fresh", "⌖ 1 pin", "uv · py3.12", "idle");

  const line = `${cellOf("c3")} .cm-line`;
  await view.click(...(await view.evaluate<[number, number]>(`(({ right, top, height }) => [right - 20, top + height / 2])(${box(line)})`)));
  await press(view, "Enter");
  await view.type("# uses df.");
  await Bun.sleep(400); // past CodeMirror's 100 ms wait after typing and 75 ms before Enter takes a match
  await expectValue(view, `document.querySelector(${JSON.stringify(COMPLETIONS)})`, null);
  await press(view, "Enter");
  const first = 'df.groupby("species").mean()\n# uses df.';
  await expectCode(view, cellOf("c3"), [`${first}\n`]);

  // The list for `df.` narrows by its case-sensitive prefix as a person types on, without asking again.
  const options = `[...document.querySelectorAll(${JSON.stringify(`${COMPLETIONS} [role=option]`)})].map(({ textContent }) => textContent)`;
  const asks = `window.sent.filter(({ type }) => type === "complete").map(({ reqId, ...op }) => [typeof reqId, op])`;
  await view.type("df.");
  await expectValue(view, `${options}.includes("T")`, true);
  await view.type("t");
  await expectValue(view, `${options}.includes("to_csv") && ${options}.every((label) => label.startsWith("t"))`, true);
  await press(view, "Backspace");
  await expectValue(view, `${options}.includes("T")`, true);
  await view.type("pe");
  await expectTexts(view, `${COMPLETIONS} [role=option]`, ["petal_length", "petal_width"]);
  const asked = ["number", { type: "complete", code: `${first}\ndf.`, cursor: first.length + 4 }];
  await expectValue(view, asks, [asked]);
  await expectStyle(view, COMPLETIONS, POPOVER);
  await expectStyle(view, `${COMPLETIONS} [aria-selected]`, { ...IN_CODE, "background-color": "var(--bg-accent)" });
  await expectValue(view, `document.querySelector(${JSON.stringify(`${COMPLETIONS} .cm-completionIcon`)})`, null);

  await Bun.sleep(100); // CodeMirror takes Enter only once the list has been open for 75 ms
  await press(view, "Enter");
  await expectValue(view, `document.querySelector(${JSON.stringify(COMPLETIONS)})`, null);
  await expectCode(view, cellOf("c3"), [`${first}\ndf.petal_length`]);

  // The kernel's answer for `df.` leaves private names out, so a leading `_` asks again.
  const second = `${first}\ndf.petal_length\ndf.`;
  await press(view, "Enter");
  await view.type("df.");
  await expectValue(view, `${options}.includes("T")`, true);
  await view.type("_");
  await expectValue(view, `${options}.length > 2 && ${options}.every((label) => label.startsWith("_"))`, true);
  await expectValue(view, asks, [
    asked,
    ["number", { type: "complete", code: second, cursor: second.length }],
    ["number", { type: "complete", code: `${second}_`, cursor: second.length + 1 }],
  ]);
  // Ctrl-Space at `df.t` gets only the `t` names, so Backspace to `df.` asks again.
  const lastAsk = `(({ reqId, ...op }) => [typeof reqId, op])(window.sent.at(-1))`;
  await press(view, "Escape", "Backspace");
  await view.type("t");
  await expectValue(view, `${options}.includes("to_csv")`, true);
  await press(view, "Escape");
  await view.press("Space", { modifiers: ["Control"] });
  await expectValue(view, lastAsk, ["number", { type: "complete", code: `${second}t`, cursor: second.length + 1 }]);
  await expectValue(view, `${options}.includes("to_csv") && !${options}.includes("T")`, true);
  await press(view, "Backspace");
  await expectValue(view, lastAsk, ["number", { type: "complete", code: second, cursor: second.length }]);
  await expectValue(view, `${options}.includes("T") && ${options}.includes("abs")`, true);
  await press(view, "Escape", "Backspace", "Backspace", "Backspace", "Backspace");
  await expectCode(view, cellOf("c3"), [`${first}\ndf.petal_length`]);

  const toGroupby = (): Promise<void> => press(view, "Home", "ArrowRight", "ArrowRight", "ArrowRight", "ArrowRight", "ArrowRight");
  const helpStarts = `document.querySelector(${JSON.stringify(HELP)})?.textContent.startsWith("DataFrame.groupby(self, by=None")`;
  await press(view, "ArrowUp", "ArrowUp");
  await toGroupby();
  await pressChord(view, "i");
  await expectValue(view, `(({ reqId, ...op }) => [typeof reqId, op])(window.sent.at(-1))`, [
    "number", { type: "inspect", code: `${first}\ndf.petal_length`, cursor: 5 },
  ]);
  await expectValue(view, helpStarts, true);
  await expectValue(view, `document.querySelector(${JSON.stringify(HELP)}).textContent.includes("Group DataFrame using a mapper or by a Series of columns.")`, true);

  await expectValue(view, `document.querySelector(${JSON.stringify(HELP)}).role`, "tooltip");
  await expectValue(view, `(() => {
    const id = document.querySelector(${JSON.stringify(HELP)}).id;
    return id !== "" && document.querySelector(${JSON.stringify(editorOf("c3"))}).getAttribute("aria-describedby") === id;
  })()`, true);
  await view.click(HELP);
  await Bun.sleep(200);
  await expectValue(view, helpStarts, true);
  await expectStyle(view, HELP, {
    ...POPOVER, ...IN_CODE, "white-space": "pre-wrap", "max-width": "var(--help-width)", "max-height": "var(--help-height)", "overflow-y": "auto",
  });
  await expectValue(view, `(({ scrollHeight, clientHeight }) => scrollHeight > clientHeight)(document.querySelector(${JSON.stringify(HELP)}))`, true);

  const gone = `document.querySelector(${JSON.stringify(HELP)}) === null`;
  await press(view, "Escape");
  await expectValue(view, gone, true);
  await expectFocus(view, editorOf("c3"));
  await pressChord(view, "i");
  await expectValue(view, helpStarts, true);
  await press(view, "ArrowRight");
  await expectValue(view, gone, true);
  await pressChord(view, "i");
  await expectValue(view, helpStarts, true);
  await press(view, "Tab");
  await expectValue(view, gone, true);
  await expectFocus(view, editorOf("c4"));

  await view.evaluate(`document.querySelector(${JSON.stringify(editorOf("c3"))}).focus()`);
  await press(view, "End");
  await pressChord(view, "i");
  await expectTexts(view, HELP, [NO_HELP]);

  await press(view, "Escape");
  await toGroupby();
  await pressChord(view, "k");
  await expectValue(view, `[...document.querySelectorAll(".minibuffer [role=option]")].some((option) =>
    option.firstElementChild.textContent === "Show help" && option.lastElementChild.textContent === "⌘I")`, true);
  await view.type("help");
  await press(view, "Enter");
  await expectValue(view, helpStarts, true);
}

const HINTED = [
  `import csv\nrows = list(csv.DictReader(open("data/iris.csv")))`,
  `petals = [float(row["petal_length"]) for row in rows]\nmax(petals)`,
  `(a, b) = 1, "two"\nn: int = 3\nn = 4`,
  "del b",
];

/** Each variable hint, with the code of its line before it. */
const HINTS = `[...document.querySelectorAll(".var-hint")].map((hint) =>
  [hint.closest(".cm-line").textContent.slice(0, -hint.textContent.length), hint.textContent])`;

/** Runs cells that set variables, re-runs one that changes none, deletes one, and edits above a hint. */
async function showVarHints(view: Bun.WebView): Promise<void> {
  await openNotebook(view, "hints.nb.py", HINTED.map((source) => `# %%\n${source}\n`).join("\n"));
  await sendOps(view, { type: "run", cellIds: ["c1", "c2", "c3"] });
  await expectModeLine(view, "nb", "iris/hints.nb.py", "● 3 fresh", "uv · py3.12", "idle");
  const hints = (b: string): string[][] => [
    [`rows = list(csv.DictReader(open("data/iris.csv")))`, "rows · list len 150"],
    [`petals = [float(row["petal_length"]) for row in rows]`, "petals · list len 150"],
    [`(a, b) = 1, "two"`, `a · int 1${b}`],
    ["n: int = 3", "n · int 4"],
  ];
  await expectValue(view, HINTS, hints("  b · str 'two'"));
  await expectStyle(view, ".var-hint", { color: "var(--fg)", "margin-left": "var(--space-40)", "font-family": "var(--font-code)", "font-size": "var(--size-small)" });
  await view.click(".var-hint");
  await view.press("Home", { modifiers: ["Shift"] });
  await expectValue(view, "getSelection().toString()", hints("")[0]![0]);

  // The third cell's re-run reports the same values, so its hints stay, and the fourth deletes `b`.
  await sendOps(view, { type: "run", cellIds: ["c3", "c4"] });
  await expectModeLine(view, "nb", "iris/hints.nb.py", "● 4 fresh", "uv · py3.12", "idle");
  await expectValue(view, HINTS, hints(""));
  await view.navigate(view.url);
  await connected(view);
  await expectValue(view, HINTS, hints(""));

  await view.click('.cell-code[data-cell="c3"]');
  await press(view, "ArrowUp", "Home", "Enter");
  await expectValue(view, `[...document.querySelectorAll('[data-cell="c3"] .cm-line')].map((line) => line.textContent)`, ["", ...hints("").slice(2).map((pair) => pair.join("")), "n = 4"]);
  await expectModeLine(view, "nb", "iris/hints.nb.py", "● 2 fresh ◆ 1 stale ◆ 1 order", "uv · py3.12", "idle");
  await pressUndo(view);
  // The fourth cell stays `◆ order`, as the third changed after it ran.
  await expectModeLine(view, "nb", "iris/hints.nb.py", "● 3 fresh ◆ 1 order", "uv · py3.12", "idle");
  await expectValue(view, HINTS, hints(""));
}

/** Presses ⌘Z, or ⌘⇧Z. `view.press` sends no key code, and without one CodeMirror takes ⌘⇧Z for ⌘Z. */
async function pressUndo(view: Bun.WebView, redo = false): Promise<void> {
  const key = { key: "z", code: "KeyZ", windowsVirtualKeyCode: 90, modifiers: redo ? 12 : 4 };
  await view.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", ...key });
  await view.cdp("Input.dispatchKeyEvent", { type: "keyUp", ...key });
}

/** Undoes or redoes until the focused editor has `text`, or lacks it if `present` is false. */
async function undoUntil(view: Bun.WebView, text: string, present: boolean, redo = false): Promise<void> {
  for (let presses = 0; (await view.evaluate<string>("document.activeElement.innerText")).includes(text) !== present; presses++) {
    if (presses === 5) throw new Error(`${redo ? "redo" : "undo"} never ${present ? "brought back" : "removed"} ${text}`);
    await pressUndo(view, redo);
  }
}

/** Brings up each notice about an edit, and leaves all three. */
async function showEditNotices(view: Bun.WebView): Promise<void> {
  await view.cdp("Page.addScriptToEvaluateOnNewDocument", { source: KEEP_SOCKET });
  const notebook = (b: number): string => `# %%\na = 1\n\n# %%\nb = ${b}\n`;
  const project = await openNotebook(view, "two.nb.py", notebook(2));
  const conflict = "cell 3 · The cell above changed in the file before an edit made here was saved. This cell holds the edit. Keep one and delete the other.";
  const refused = "Cell c99 no longer exists; it was probably deleted by another client. Reload the notebook and try again.";
  const unsaved = `The notebook could not be saved: Cell 1 has a line that would read back as a cell marker: "# %%". Indent it or change its start so the line doesn't begin with "# %%" (markdown lines must not begin with "%%"). Your edits are only in memory. Fix this, then edit any cell to save them all.`;

  await Bun.write(join(project, "two.nb.py"), notebook(20));
  await expectCode(view, ".cell-code", ["a = 1", "b = 20"]);
  await sendOps(view, { type: "edit", cellId: "c2", source: "b = 3\n", version: 0 });
  await expectCode(view, ".cell-code", ["a = 1", "b = 20", "b = 3"]);
  await expectTexts(view, ".toast", [conflict]);

  const editMissing = JSON.stringify({ type: "edit", cellId: "c99", source: "", version: 0 } satisfies ClientOp);
  await view.evaluate(`window.nbSocket.send(${JSON.stringify(editMissing)})`);
  await expectTexts(view, ".toast", [refused, conflict]);

  await view.click(".cell-code");
  await press(view, "End", "Enter");
  await view.type("# %%");
  await expectTexts(view, ".toast", [unsaved, conflict]);
  await press(view, "Backspace");
  await expectTexts(view, ".toast", [conflict]);
  await view.type("%");
  await expectTexts(view, ".toast", [unsaved, conflict]);
  await view.evaluate(`window.nbSocket.send(${JSON.stringify(editMissing)})`);
  await expectTexts(view, ".toast", [unsaved, refused, conflict]);
}

/** A markdown cell, as a notebook file has it. */
function markdownCell(source: string): string {
  return `# %% [md]\n${source.split("\n").map((line) => (line === "" ? "#" : `# ${line}`)).join("\n")}\n`;
}

const SAMPLE = `# Iris *quick* look at \`df\`
Load the sample data and plot petal sizes. Some *emphasis*, *emphasized \`code\`*, plain \`code\`, **strong**
and ~~struck~~ text, [a link](https://example.com), and an image beside the notebook: ![petal sizes](figures/petal.svg).

A second paragraph, with <b onclick="document.title='run'">raw HTML</b> and [a script](javascript:alert(1)).
<script>document.title = "run"</script>

## Species
- *Iris setosa*
- *Iris versicolor*
  - found in the north

10. first
11. second

- [x] load the data
- [ ] plot it

### Sizes
> Petals are measured at their widest.

| species | petal length | petal width of the flower | count |
|---|--:|:-:|--:|
| setosa | 1.462 | 0.246 | 50 |
| virginica | 5.552 | 2.026 | 50 |

---

\`\`\`python
df.groupby("species").mean()  # ${"as wide as it gets, ".repeat(6)}
\`\`\``;

/** Drags the mouse from the start of the first element that matches `selector` along its first line. */
async function drag(view: Bun.WebView, selector: string): Promise<void> {
  const { x, y } = await view.evaluate<{ x: number; y: number }>(`(({ x, y }) => ({ x, y }))(${box(selector)})`);
  for (const [type, right] of [["mousePressed", 1], ["mouseMoved", 60], ["mouseReleased", 60]] as const) {
    await view.cdp("Input.dispatchMouseEvent", { type, x: x + right, y: y + 12, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 });
  }
}

/** Checks what markdown renders as, and that reading it doesn't open its editor. */
async function showProse(view: Bun.WebView): Promise<void> {
  await connected(view);
  const title = await view.evaluate<string>("document.title");
  // The first cell is empty, and still has a line to click.
  await openNotebook(view, "prose.nb.py", `# %% [md]\n\n${markdownCell(SAMPLE)}\n# %%\nx = 1\n`);
  await expectTexts(view, ".prose > h1", ["Iris quick look at df"]);
  await expectValue(view, `${box(".cell-prose")}.height`, 24);

  for (const [element, size, weight] of [["h1", "h1", "600"], ["h2", "h2", "600"], ["h3", "h3", "600"], ["p", "prose", "400"]] as const) {
    await expectStyle(view, `.prose ${element}`, { "font-size": `var(--size-${size})`, "font-weight": weight });
  }
  await expectStyle(view, ".prose a", { color: "var(--accent)" });
  await expectStyle(view, ".prose p > code", { "background-color": "var(--bg-dim)", "font-size": "var(--size-code)" });
  await expectStyle(view, ".prose pre", { "background-color": "var(--bg-dim)", "border-radius": "var(--radius-control)" });
  await expectStyle(view, ".prose li:has(input)", { "list-style-type": "none" });
  for (const [state, background] of [[":checked", "var(--fg)"], [":not(:checked)", "transparent"]] as const) {
    await expectStyle(view, `.prose input${state}`, { "background-color": background, border: "1px solid var(--fg)" });
  }
  await expectStyle(view, ".prose th", { "border-bottom": "1px solid var(--border)", "text-align": "left" });
  await expectStyle(view, ".prose th:last-child", { "text-align": "-webkit-right" });
  await watchFonts(view);
  await expectFont(view, ".prose p > em", "Inter");
  await expectFont(view, ".prose p > code", "JetBrains Mono");
  // The browser would slant the upright face if there were no other. JetBrains Mono has no italic one here.
  await expectValue(view, `[...document.fonts].filter((font) => font.style === "italic" && font.status === "loaded").length`, 1);
  await expectStyle(view, ".prose em > code", { "font-style": "normal" });

  await expectTexts(view, ".prose :is(script, b)", []);
  await expectValue(view, "document.title", title);
  await expectValue(view, `[...document.querySelectorAll(".prose a")].map((link) => [link.href, link.target])`, [["https://example.com/", "_blank"]]);
  // The server has no route for the project's files, so such an image shows its alt text.
  await expectValue(view, `[document.querySelectorAll(".prose img").length, document.querySelector(".prose p").textContent.endsWith("notebook: petal sizes.")]`, [0, true]);

  const wide = (part: string): string => `((part) => part.scrollWidth > part.clientWidth)(document.querySelector("${part}"))`;
  await expectValue(view, `[${wide(".prose pre")}, ${wide(".document")}]`, [true, false]);
  await resize(view, 240);
  await expectValue(view, `[${wide(".prose table")}, ${wide(".document")}]`, [true, false]);
  await resize(view, 1280);

  await view.evaluate(`document.addEventListener("click", (event) => event.preventDefault(), { capture: true, once: true })`);
  await view.click(".prose a");
  await expectTexts(view, ".cell-prose .cm-content", []);
  await drag(view, ".prose > p");
  await expectValue(view, `getSelection().toString().startsWith("Load")`, true);
  await expectTexts(view, ".cell-prose .cm-content", []);
  await expectStyle(view, ".prose p", { color: "var(--fg)", "background-color": "var(--bg-accent)" }, "::selection");
  await view.evaluate(`(getSelection().removeAllRanges(), document.activeElement.blur())`);
}

const PROSE = "# Title\n\nOne.\n\nTwo.\n\nThree.";
const BELOW = "[Below](https://example.com).";
// A save tidies the first marker. The second cell moves by more than its height when the first one's editor closes.
const PROSE_NOTEBOOK = `${markdownCell(PROSE).replace("%% ", "%%   ")}\n${markdownCell(BELOW)}\n# %% [md]\n\n# %%\nx = 1\n`;

/** Edits prose on a slow server, by mouse and by keyboard, and leaves an editor open. */
async function editProse(view: Bun.WebView): Promise<void> {
  await view.cdp("Page.addScriptToEvaluateOnNewDocument", { source: SLOW_SERVER });
  const file = join(await openNotebook(view, "prose.nb.py", PROSE_NOTEBOOK), "prose.nb.py");
  await expectTexts(view, ".cell-prose", ["Title\nOne.\nTwo.\nThree.\n", "Below.\n", ""]);
  // The editor in use, if there is one.
  const open = ".cell-prose:focus-within:has(.cm-focused)";

  // A click opens the source in place, with the caret where the click was.
  await view.click(".prose > h1");
  await expectCode(view, open, [PROSE]);
  await expectTexts(view, ".prose", ["Below.\n", ""]);
  await expectStyle(view, open, { outline: "1.5px solid var(--accent)", "background-color": "transparent" });
  await expectStyle(view, `${open} .cm-line`, {
    color: "var(--fg)", "font-family": "var(--font-ui)", "font-size": "var(--size-prose)", "line-height": "var(--line-height)",
  });
  await expectValue(view, `[${box(`${open} .cm-line`)}.left, ${box(`${open} .cm-line`)}.width]`, [260, 760]);
  await expectNoSave(file, PROSE_NOTEBOOK);
  await view.type("s");
  await expectInFile(file, "\n# # Titles\n#\n# One.\n");

  // A window that loses focus keeps the editor open. Its blur is like this one.
  await view.evaluate(`document.activeElement.dispatchEvent(new FocusEvent("focusout", { bubbles: true }))`);
  await expectTexts(view, ".prose", ["Below.\n", ""]);

  // Keys open and close it, before the server's answers, and lose no letter and no undo.
  await view.type("!");
  await press(view, "Escape");
  await expectTexts(view, ".cell-prose:focus > .prose > h1", ["Titles!"]);
  await expectStyle(view, ".cell-prose:focus", { outline: "1.5px solid var(--accent)" });
  await press(view, "Enter");
  await view.type("?");
  await press(view, "Escape", "Enter");
  await view.type("?");
  const typed = PROSE.replace("Title", "Titles!??");
  for (const wait of [0, 700]) {
    await Bun.sleep(wait);
    await expectCode(view, open, [typed]);
    await expectInFile(file, "\n# # Titles!??\n#\n# One.\n");
  }
  await undoUntil(view, "Titles", false);
  await expectInFile(file, "\n# # Title\n#\n# One.\n");
  await undoUntil(view, "Titles!??", true, true);

  // Dragging a link of another cell closes the editor, though that ends without a `mouseup`. Selecting its text doesn't.
  await drag(view, ".prose a");
  await expectTexts(view, ".prose", ["Titles!??\nOne.\nTwo.\nThree.\n", "Below.\n", ""]);
  await view.click(".prose > h1");
  await expectCode(view, open, [typed]);
  await drag(view, `${open} .cm-line`);
  await Bun.sleep(100);
  await expectCode(view, open, [typed]);
  await expectValue(view, `getSelection().toString().startsWith("# T")`, true);

  // A click on another cell gets there, though that cell moves when this editor closes.
  await view.click(".cell-prose:nth-child(2)");
  await expectCode(view, open, [BELOW]);
  await expectTexts(view, ".prose", ["Titles!??\nOne.\nTwo.\nThree.\n", ""]);

  // Tab leaves an editor, and passes rendered cells as it does others, and their links.
  await view.press("Tab", { modifiers: ["Shift"] });
  await expectTexts(view, ".cell-prose:focus > .prose > h1", ["Titles!??"]);
  const rendered = ["Titles!??\nOne.\nTwo.\nThree.\n", "Below.\n", ""];
  await expectTexts(view, ".prose", rendered); // a Tab before the editor closes would go into it
  await press(view, "Tab", "Tab", "Tab");
  await expectTexts(view, ".cell-prose:focus", [""]);
  await expectTexts(view, ".prose", rendered);
  await press(view, "Enter");
  await expectCode(view, open, [""]);
  await view.type("New");
  await expectInFile(file, "\n# %% [md]\n# New\n");

  // Changes of others show in an editor and in rendered text.
  await Bun.sleep(700);
  const outside = (await Bun.file(file).text()).replace("# New", "# *New*").replace("Below", "**Below**");
  await Bun.write(file, outside);
  await expectCode(view, open, ["*New*"]);
  await expectTexts(view, ".prose strong", ["Below"]);
  await expectNoSave(file, outside);

  await view.click(".cell-prose");
  await expectCode(view, open, [typed]);
  await expectTexts(view, ".prose em", ["New"]);
}

/** Markdown whose source is taller than its text. */
function paragraphs(count: number): string {
  return Array.from({ length: count }, (_, i) => `Paragraph ${i + 1}.`).join("\n\n");
}

/** Markdown whose source is as tall as its text, so a click on a line should put the caret in that line. */
function lines(count: number): string {
  return Array.from({ length: count }, (_, i) => `line ${i + 1}  `).join("\n");
}

const SCROLL_TOP = `document.querySelector(".document").scrollTop`;

// Counts the page's edits and the server's answers, as rendered text is the server's and lags behind them.
const COUNT_EDITS = `window.WebSocket = class extends WebSocket {
  edits = 0;
  edited = 0;
  constructor(...args) {
    super(...args);
    if (new URL(this.url).pathname !== "/ws" || (window.nbSocket ??= this) !== this) return;
    this.addEventListener("message", ({ data }) => this.edited += JSON.parse(data).type === "cellEdited");
  }
  send(data) {
    if (this === window.nbSocket) this.edits += JSON.parse(data).type === "edit";
    super.send(data);
  }
};`;

/**
 * Clicks rendered text at this point in the window, and throws unless typing goes into its source line, or into `line`.
 * Waits for the server's answers, else a "!" that split a block could still show, so the next click finds another block.
 */
async function clickLine(view: Bun.WebView, y: number, line?: string, x = 270): Promise<void> {
  line ??= await view.evaluate<string>(`document.caretPositionFromPoint(${x}, ${y}).offsetNode.textContent.trim()`);
  await view.click(x, y);
  await view.type("!");
  await expectValue(view, `[...document.querySelectorAll(".cm-line")].map((line) => line.textContent.trim()).filter((line) => line.includes("!")).map((line) => line.replace("!", "").replace(/^- /, ""))`, [line]);
  await press(view, "Backspace");
  await expectValue(view, "nbSocket.edited === nbSocket.edits", true);
}

const TALL = [
  markdownCell(paragraphs(7)), markdownCell(lines(12)), markdownCell(paragraphs(30)), "# %%\nx = 1\n", markdownCell(lines(60)), "# %%\nx = 1\n",
].join("\n");

/** Clicks in and around long markdown cells, and leaves an editor open at the notebook's end. */
async function clickProse(view: Bun.WebView): Promise<void> {
  await view.cdp("Page.addScriptToEvaluateOnNewDocument", { source: COUNT_EDITS });
  // A click goes to the source of the paragraph it was on, though the source is taller than the text.
  await openNotebook(view, "paragraphs.nb.py", markdownCell(paragraphs(30)));
  for (const paragraph of [".prose > p:nth-child(24)", ".prose > p:first-child"]) {
    await view.scrollTo(paragraph);
    await clickLine(view, await view.evaluate<number>(`${box(paragraph)}.top + 12`));
    await press(view, "Escape");
  }
  // A click in the margin below a paragraph goes to that paragraph, not to the cell's start.
  await view.scrollTo(".prose > p:nth-child(24)");
  await clickLine(view, await view.evaluate<number>(`${box(".prose > p:nth-child(24)")}.bottom + 3`), "Paragraph 24.");
  await press(view, "Escape");

  // A click inside a block keeps its line, though the blocks above it moved its source down.
  const items = Array.from({ length: 20 }, (_, i) => `- item ${i + 1}`).join("\n");
  await openNotebook(view, "blocks.nb.py", markdownCell(`${paragraphs(30)}\n\n${lines(30)}\n\n${items}`));
  await view.scrollTo(".prose > p:nth-child(31)", { block: "end" });
  await clickLine(view, await view.evaluate<number>(`${box(".prose > p:nth-child(31)")}.top + 24.5 * 24`), "line 25");
  await press(view, "Escape");
  await view.scrollTo(".prose li:nth-child(15)");
  await clickLine(view, await view.evaluate<number>(`${box(".prose li:nth-child(15)")}.top + 12`), "item 15");
  await press(view, "Escape");

  // A click in a fenced code block keeps its line, though the fence shows no row and code rows are shorter than lines.
  const code = Array.from({ length: 15 }, (_, i) => `c${i + 1} = 1`);
  await openNotebook(view, "fence.nb.py", markdownCell(`${paragraphs(30)}\n\n\`\`\`\n${code.join("\n")}\n\`\`\``));
  for (const [row, part] of [[4, 0.5], [0, 0.5], [0, 0.9], [14, 0.1], [14, 0.9]] as const) {
    await view.scrollTo(".prose > pre");
    const rect = `document.querySelector(".prose > pre > code").getClientRects()[${row}]`;
    await clickLine(view, await view.evaluate<number>(`${rect}.top + ${rect}.height * ${part}`), code[row]);
    await press(view, "Escape");
  }

  // A click in a table keeps its row, though rows are taller than lines and the `|---|` line shows no row.
  const table = ["| name | value |", "|---|---|", ...Array.from({ length: 12 }, (_, i) => `| row ${i + 1} | ${i + 1} |`)];
  await openNotebook(view, "table.nb.py", markdownCell(`${paragraphs(30)}\n\n${table.join("\n")}`));
  for (const [row, part] of [[1, 0.1], [1, 0.9], [4, 0.5], [12, 0.1], [12, 0.9], [0, 0.1], [0, 0.9]] as const) {
    await view.scrollTo(".prose > table");
    const rect = `document.querySelector(".prose > table").rows[${row}].getBoundingClientRect()`;
    await clickLine(view, await view.evaluate<number>(`${rect}.top + ${rect}.height * ${part}`), table[row === 0 ? 0 : row + 1]);
    await press(view, "Escape");
  }
  // The table is as wide as the cell, so a click right of its rows is on no row, but it is level with one.
  await view.scrollTo(".prose > table");
  const fifth = `document.querySelector(".prose > table").rows[5].getBoundingClientRect()`;
  const [right, middle] = await view.evaluate<[number, number]>(`[${box(".prose > table")}.right - 12, ${fifth}.top + ${fifth}.height / 2]`);
  await expectValue(view, `document.elementFromPoint(${right}, ${middle}).tagName`, "TABLE");
  await clickLine(view, middle, table[6], right);
  await press(view, "Escape");

  // A code block or table inside a list item or quote keeps its line too, though the block's first line is above it.
  // The list and quote indent them, so each click is in the middle of the row.
  const fence = ["```", ...code.slice(0, 5), "```"];
  const quoted = table.slice(0, 8);
  const quote = (lines: readonly string[]): string => lines.map((line) => `> ${line}`).join("\n");
  await openNotebook(view, "nested.nb.py", markdownCell(`${paragraphs(30)}\n\n- item\n${fence.map((line) => `  ${line}`).join("\n")}\n\n${quote(fence)}\n\n${quote(quoted)}`));
  const middleOf = (rect: string): Promise<[number, number]> => view.evaluate(`[${rect}.left + ${rect}.width / 2, ${rect}.top + ${rect}.height / 2]`);
  for (const [pre, prefix] of [[".prose > ul pre", ""], [".prose > blockquote pre", "> "]] as const) {
    for (const row of [0, 4]) {
      await view.scrollTo(pre);
      const [x, y] = await middleOf(`document.querySelector("${pre} > code").getClientRects()[${row}]`);
      await clickLine(view, y, `${prefix}${code[row]}`, x);
      await press(view, "Escape");
    }
  }
  for (const row of [1, 6, 0]) {
    await view.scrollTo(".prose > blockquote table");
    const [x, y] = await middleOf(`document.querySelector(".prose > blockquote table").rows[${row}].getBoundingClientRect()`);
    await clickLine(view, y, `> ${quoted[row === 0 ? 0 : row + 1]}`, x);
    await press(view, "Escape");
  }
  // A click in a code block's bottom padding, below its last row, goes to that row and not to the closing fence.
  await openNotebook(view, "padding.nb.py", markdownCell(`${paragraphs(30)}\n\n${fence.join("\n")}\n\n- item\n${fence.map((line) => `  ${line}`).join("\n")}`));
  for (const pre of [".prose > pre", ".prose > ul pre"]) {
    await view.scrollTo(pre);
    const [x] = await middleOf(`document.querySelector("${pre} > code").getClientRects()[4]`);
    const y = await view.evaluate<number>(`${box(pre)}.bottom - parseFloat(getComputedStyle(document.querySelector("${pre}")).paddingBottom) / 2`);
    await expectValue(view, `document.elementFromPoint(${x}, ${y}).tagName`, "PRE");
    await clickLine(view, y, code[4], x);
    await press(view, "Escape");
  }
  // Text below a code block or table in a list or quote keeps its line, though the fences, rows and blank or `>` lines
  // above it show no row. A loose list and a table in a quote need those blank lines.
  const indent = (lines: readonly string[]): string => lines.map((line) => `  ${line}`).join("\n");
  await openNotebook(view, "below.nb.py", markdownCell([
    paragraphs(30), "", "- item", indent(fence), "- after", "", quote(fence), "> after", "",
    "- item", "", indent(fence), "", "- after", "", quote(fence), ">", "> after", "", quote(quoted), ">", "> after", "",
    "- item", indent(fence), "", "  after",
  ].join("\n")));
  for (const [text, line] of [
    [".prose > ul:nth-of-type(1) > li:nth-child(2)", "after"],
    [".prose > blockquote:nth-of-type(1) > p", "> after"],
    [".prose > ul:nth-of-type(2) > li:nth-child(2) > p", "after"],
    [".prose > blockquote:nth-of-type(2) > p", "> after"],
    [".prose > blockquote:nth-of-type(3) > p", "> after"],
    [".prose > ul:nth-of-type(3) > li > p:last-child", "after"],
  ] as const) {
    await view.scrollTo(text);
    const [x, y] = await middleOf(`(() => { const range = document.createRange(); range.selectNodeContents(document.querySelector("${text}")); return range.getBoundingClientRect(); })()`);
    await expectValue(view, `document.elementFromPoint(${x}, ${y}).textContent`, "after");
    await clickLine(view, y, line, x);
    await press(view, "Escape");
  }

  // Esc leaves a cell that is taller than the window where it was.
  await openNotebook(view, "esc.nb.py", markdownCell(paragraphs(40)));
  await view.click(".prose > p");
  await expectTexts(view, ".prose", []);
  await view.evaluate("new Promise(requestAnimationFrame)"); // the editor scrolls to its caret
  await expectValue(view, SCROLL_TOP, 0);
  await press(view, "Escape");
  await expectTexts(view, ".cell-prose:focus > .prose > p:first-child", ["Paragraph 1."]);
  await view.evaluate("new Promise(requestAnimationFrame)");
  await expectValue(view, SCROLL_TOP, 0);

  // Markdown nested too deep for marked shows its source, and a click on it puts the caret at its start.
  const deep = `${">".repeat(10_000)} deep`;
  const deepFile = join(await openNotebook(view, "deep.nb.py", markdownCell(deep)), "deep.nb.py");
  await expectTexts(view, ".prose > pre", [`${deep}\n`]);
  await view.click(".prose > pre");
  await view.type("!");
  await expectInFile(deepFile, `# !${deep}\n`);
  await press(view, "Backspace");
  await expectValue(view, "nbSocket.edited === nbSocket.edits", true);
  await press(view, "Escape");

  // The Scratch section stays under the click that opens it, though the editor above it closes.
  await openNotebook(view, "scratch.nb.py", markdownCell(paragraphs(30)));
  await sendOps(view, { type: "scratch", source: "x\n".repeat(40) });
  await view.click(".prose > p");
  await expectTexts(view, ".prose", []);
  await view.evaluate("new Promise(requestAnimationFrame)"); // the editor scrolls to its caret
  await view.evaluate(SCROLL_TO_END);
  const top = await view.evaluate<number>(`${box(".scratch")}.top`);
  await view.click(".scratch > summary");
  await expectTexts(view, ".prose > p:first-child", ["Paragraph 1."]);
  await expectValue(view, `[document.querySelector(".scratch").open, ${box(".scratch")}.top]`, [true, top]);

  await openNotebook(view, "tall.nb.py", TALL);

  // The clicked cell moves up when the editor above it closes. The caret goes where the click was before that.
  await view.click(".prose > p");
  await clickLine(view, await view.evaluate<number>(`${box(".cell:nth-child(2)")}.top + 5.5 * 24`));

  // The notebook scrolls with it, where it can.
  await view.click(".cell:nth-child(3) p:nth-child(2)");
  await view.evaluate("new Promise(requestAnimationFrame)"); // the editor scrolls to its caret
  // Twice, as a frame after a scroll the editor draws the lines that came into view, whose height it had guessed.
  for (let i = 0; i < 2; i++) {
    await view.evaluate(`${SCROLL_TOP} += ${box(".cell-code")}.top - 250`);
    await view.evaluate("new Promise(requestAnimationFrame)");
  }
  await expectValue(view, `Math.round(${box(".cell-code")}.top)`, 250);
  await view.click(270, 265);
  await expectValue(view, `document.querySelectorAll(".prose").length`, 4);
  await expectValue(view, `Math.round(${box(".cell-code:focus-within")}.top)`, 250);

  // Opening an editor scrolls nothing, though a new one is short until it has measured its lines.
  await view.evaluate(SCROLL_TO_END);
  const scrollTop = await view.evaluate<number>(SCROLL_TOP);
  await clickLine(view, 200);
  await expectValue(view, SCROLL_TOP, scrollTop);

  // The same clicks work in an editor that was open before, at the place that had the caret and at others.
  for (const y of [200, 200, 600, 600, 400]) {
    await press(view, "Escape");
    await Bun.sleep(100);
    await clickLine(view, y);
  }
}

// 48 cells: 40 of one line, some of them markdown, then 8 of six. At the window's edge, only a part of those is in
// view before Tab gets there.
const MANY = Array.from({ length: 48 }, (_, i) =>
  i % 7 === 3 ? markdownCell(`Cell ${i}`) : `# %%\n${`x${i} = ${i}\n`.repeat(i < 40 ? 1 : 6)}`).join("\n");

/** Tabs through more cells than fit the window, and back with the connection lost. */
async function tabThrough(view: Bun.WebView): Promise<void> {
  await view.cdp("Page.addScriptToEvaluateOnNewDocument", { source: KEEP_SOCKET });
  await openNotebook(view, "many.nb.py", MANY);
  await view.evaluate(`document.querySelector(".cell .cm-content").focus()`);
  await expectCellInView(view, 0);
  for (let cell = 1; cell <= 47; cell++) {
    await press(view, "Tab");
    await expectCellInView(view, cell);
  }
  const back = async (cell: number): Promise<void> => {
    await view.press("Tab", { modifiers: ["Shift"] });
    await expectCellInView(view, cell);
  };
  for (let cell = 46; cell >= 20; cell--) await back(cell);
  await view.evaluate("window.nbSocket.close()");
  await waitFor(view, `document.querySelector(${JSON.stringify(ALERT)}) !== null`, "an alert");
  // The next one back starts out partly under the alert.
  await view.evaluate(`document.querySelector(".document").scrollTop += ${box(".cell:nth-of-type(20)")}.top - 20`);
  await expectValue(view, `${box(".cell:nth-of-type(20)")}.top < ${box(ALERT)}.bottom`, true);
  for (let cell = 19; cell >= 0; cell--) await back(cell);

  // Ctrl+Tab switches tabs, and its keyup can reach the page. It scrolls nothing.
  await view.evaluate(SCROLL_TO_END);
  const end = await view.evaluate<number>(SCROLL_TOP);
  await view.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: 2 });
  await view.evaluate("new Promise(requestAnimationFrame)");
  await expectValue(view, SCROLL_TOP, end);
}

/** Throws unless the cell of this index has focus, and it and its outline are in view. */
async function expectCellInView(view: Bun.WebView, index: number): Promise<void> {
  await expectValue(view, `(() => {
    const cells = [...document.querySelectorAll(".cell")];
    const focused = cells.findIndex((cell) => cell.matches(":focus-within"));
    const { top, bottom } = cells[focused]?.getBoundingClientRect() ?? {};
    const alert = document.querySelector(${JSON.stringify(ALERT)})?.getBoundingClientRect().bottom ?? 0;
    return [focused, top - 1.5 >= alert && bottom + 1.5 <= ${box(".mode-line")}.top];
  })()`, [index, true]);
}

/** Writes a notebook of these code cells into the page's project, opens it and runs them all, failing ones too. */
async function runCells(view: Bun.WebView, path: string, ...sources: readonly string[]): Promise<void> {
  await openNotebook(view, path, sources.map((source) => `# %%\n${source}\n`).join("\n"));
  await sendOps(view, ...sources.map((_, i): ClientOp => ({ type: "run", cellIds: [`c${i + 1}`] })));
  await expectModeLine(view, "nb", `iris/${path}`, `● ${sources.length} fresh`, "uv · py3.12", "idle");
  await view.evaluate("new Promise(requestAnimationFrame)"); // outputs are drawn on the next frame
}

/** A selector for the nth cell or cell's outputs on the page. */
function nth(n: number): string {
  return `.document > :nth-child(${n})`;
}

/** Throws unless `below` starts `px` below `above`. */
async function expectGap(view: Bun.WebView, above: string, below: string, px: number): Promise<void> {
  await expectValue(view, `Math.abs(${box(below)}.top - ${box(above)}.bottom - ${px}) <= 0.5`, true);
}

/** Throws unless each toolbar on the page has exactly these buttons. */
async function expectToolbars(view: Bun.WebView, ...toolbars: readonly (readonly string[])[]): Promise<void> {
  await expectValue(view, `[...document.querySelectorAll(".output-toolbar")].map((toolbar) =>
    [...toolbar.querySelectorAll(".button.button-quiet")].map((button) => button.textContent))`, toolbars);
}

/** Scrolls to an element and clicks it. */
async function scrollAndClick(view: Bun.WebView, selector: string): Promise<void> {
  await view.evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: "center" })`);
  await view.click(selector);
}

const SCROLL_TO_START = `document.querySelector(".document").scrollTop = 0`;

// Keeps what the page copies and saves in `window.kept`, so a shot never touches the owner's clipboard or folders.
const KEEP_FILES = `window.kept = [];
async function keep(name, blob) {
  window.kept.push([name, blob.type, await blob.text()]);
}
navigator.clipboard.write = async ([item]) => keep("clipboard", await item.getType(item.types[0]));
HTMLAnchorElement.prototype.click = function () {
  fetch(this.href).then((res) => res.blob()).then((blob) => keep(this.download, blob));
};`;

/** Throws unless the page has kept exactly these files: the name, the type and how the text starts. */
async function expectKept(view: Bun.WebView, ...files: readonly (readonly [string, string, string])[]): Promise<void> {
  const starts = JSON.stringify(files.map(([, , start]) => start.length));
  await expectValue(view, `window.kept.map(([name, type, text], i) => [name, type, text.slice(0, ${starts}[i])])`, files);
}

/** A stand-in for tqdm, which isn't installed. It writes to stderr as tqdm does: each frame after a `\r`, then a newline. */
const TQDM = `import sys


def tqdm(iterable):
    items = list(iterable)
    for done in range(len(items) + 1):
        bar = "█" * (10 * done // len(items))
        sys.stderr.write(f"\\r{100 * done // len(items):3d}%|{bar:10}| {done}/{len(items)} [00:0{2 * done // len(items)}<00:00, 50.00it/s]")
        sys.stderr.flush()
        if done < len(items):
            yield items[done]
    sys.stderr.write("\\n")
`;

/** The words a cell prints in each ANSI colour, and the tokens that DESIGN.md gives them. Cyan has none, so it stays text-coloured. */
const ANSI_WORDS = [["red", "--err"], ["green", "--ok"], ["yellow", "--warn"], ["blue", "--accent"], ["magenta", "--keyword"], ["cyan", "--fg"]] as const;

/** Checks a markdown cell under outputs. Runs cells that print and that end in a value, and leaves the first ones in view. */
async function showText(view: Bun.WebView): Promise<void> {
  await openNotebook(view, "below.nb.py", `# %%\nprint("above")\n\n${markdownCell("Below.")}`);
  await sendOps(view, { type: "run", cellIds: ["c1"] });
  await expectValue(view, `document.querySelector(".outputs + .cell-prose > .prose > p")?.textContent`, "Below.", 10_000);
  await expectGap(view, ".outputs", ".cell-prose", 28);

  await Bun.write(join(projectOf(view), "tqdm.py"), TQDM);
  const words = ANSI_WORDS.map(([word]) => word).join(" ");
  await runCells(
    view,
    "text.nb.py",
    `from tqdm import tqdm\n\nfor step in tqdm(range(100)):\n    pass\nwords = "${words}".split()\nprint(" ".join(f"\\033[{31 + i}m{word}\\033[0m" for i, word in enumerate(words)))`,
    `print("\\r \\r", end="")`,
    `print("loaded 150 rows")\n"a value"`,
    `for n in range(1, 3001):\n    print("line", n)\nprint("\\n" * 1500, end="")`, // the empty lines at the end hide none of it
    `class Letters:\n    def __repr__(self):\n        return "w" * 300_000\n\nLetters()`,
    `for n in range(1, 12_001):\n    print(f"epoch {n}: loss=0.123456 acc=0.98765", flush=True)`, // each line is a message of its own
  );
  // Long texts as their start and length, as an error names them.
  const texts = `[...document.querySelectorAll(".outputs > .output > pre.output-text")].map(({ textContent: text }) =>
    text.length < 50 ? text : [text.slice(0, 10), text.length])`;
  const lines = Array.from({ length: 1000 }, (_, i) => `line ${i + 2001}`).join("\n");
  const epochs = Array.from({ length: 1000 }, (_, i) => `epoch ${i + 11_001}: loss=0.123456 acc=0.98765`).join("\n");
  // The bar's last frame, alone on its line.
  const printed = `100%|██████████| 100/100 [00:02<00:00, 50.00it/s]\n${words}`;
  const shown = [[printed.slice(0, 10), printed.length], "loaded 150 rows", "'a value'", ["line 2001\n", lines.length], ["wwwwwwwwww", 300_000], ["epoch 1100", epochs.length]];
  for (const reload of [false, true]) {
    if (reload) {
      await view.navigate(view.url);
      await connected(view);
    }
    await expectValue(view, texts, shown, 10_000);
    await expectTexts(view, `${nth(2)} .output-text`, [printed]);
    const spans = `[...document.querySelectorAll(${JSON.stringify(`${nth(2)} .output-text > span`)})].map((span) => [span.className, span.textContent])`;
    await expectValue(view, spans, ANSI_WORDS.slice(0, 5).map(([word]) => [`ansi-${word}`, word]));
    await expectTexts(view, ".output-more", [2, 11].map((thousand) => `… ${thousand},000 earlier lines · nb export shows them all`));
    // The second cell's output shows nothing.
    await expectValue(view, `[...document.querySelector(".document").children].map((element) => element.classList[0])`, [
      "cell", "outputs", "cell", "cell", "outputs", "cell", "outputs", "cell", "outputs", "cell", "outputs",
    ]);
  }
  await expectToolbars(view);
  await expectGap(view, nth(1), `${nth(2)} .output-text`, 12);
  await expectGap(view, `${nth(2)} .output-text`, nth(3), 28);
  await expectGap(view, nth(3), nth(4), 28);
  await expectGap(view, nth(4), `${nth(5)} .output:nth-child(1) > .output-text`, 12);
  await expectGap(view, `${nth(5)} .output:nth-child(1) > .output-text`, `${nth(5)} .output:nth-child(2) > .output-text`, 12);
  await expectGap(view, `${nth(5)} .output:nth-child(2) > .output-text`, nth(6), 28);
  const type = { "font-family": "var(--font-code)", "font-size": "var(--size-code)" };
  await expectStyle(view, ".output-text", { ...type, color: "var(--fg)", "white-space": "pre-wrap" });
  for (const [word, token] of ANSI_WORDS.slice(0, 5)) await expectStyle(view, `.ansi-${word}`, { color: `var(${token})` });
  await expectStyle(view, ".output-more", { color: "var(--fg-dim)" });
  // Text stays at the column's left, however short it is.
  await expectValue(view, `(() => {
    const text = document.createRange();
    text.selectNodeContents(document.querySelector("${nth(5)} .output-text"));
    return [text.toString(), Math.round(text.getBoundingClientRect().left - ${box(".cell")}.left)];
  })()`, ["loaded 150 rows", 0]);
  await resize(view, 420);
  await expectNoSidewaysScroll(view, ".document");
  await resize(view, 1280);
}

/** An SVG of a line across the whole picture, with a note in it that doesn't show. */
function svgOf(width: number, height: number, note: string): string {
  const line = `<path d="M0 ${height} L${width} 0" stroke="#0031a9" stroke-width="2"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><!--${note}-->${line}</svg>`;
}

// A value that shows as a PNG, as an SVG or as both.
const PICTURES = `import struct
import zlib


class Picture:
    def __init__(self, width, height, png=True, svg=None):
        self.width, self.height, self.png, self.svg = width, height, png, svg

    def __repr__(self):
        return f"<Picture {self.width}x{self.height}>"

    def _repr_svg_(self):
        return self.svg

    def _repr_png_(self):
        if not self.png:
            return None
        rows = b""
        for y in range(self.height):
            at = y * self.width // self.height
            rows += b"\\0" + b"\\xff" * (3 * at) + b"\\x00\\x31\\xa9" + b"\\xff" * (3 * (self.width - at - 1))
        header = struct.pack(">2I5B", self.width, self.height, 8, 2, 0, 0, 0)
        chunks = ((b"IHDR", header), (b"IDAT", zlib.compress(rows)), (b"IEND", b""))
        parts = (struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data)) for kind, data in chunks)
        return b"\\x89PNG\\r\\n\\x1a\\n" + b"".join(parts)
`;

const PNG_START = "�PNG"; // the first byte of a PNG isn't text

/** Shows images, uses their toolbars, and leaves the first ones in view. */
async function showImages(view: Bun.WebView): Promise<void> {
  await view.cdp("Page.addScriptToEvaluateOnNewDocument", { source: KEEP_FILES });
  const small = svgOf(300, 100, "");
  await Bun.write(join(projectOf(view), "pictures.py"), PICTURES);
  await Bun.write(join(projectOf(view), "small.svg"), small);
  await Bun.write(join(projectOf(view), "large.svg"), svgOf(480, 120, "x".repeat(300_000)));
  // Without its xmlns, a browser can't draw an SVG as an image.
  await Bun.write(join(projectOf(view), "bare.svg"), small.replace(' xmlns="http://www.w3.org/2000/svg"', ""));
  await runCells(
    view,
    "images.nb.py",
    "from pictures import Picture\n\nPicture(480, 320)",
    `Picture(480, 120, svg=open("large.svg").read())`,
    "Picture(2000, 100)",
    `Picture(300, 100, png=False, svg=open("small.svg").read())`,
    // Each falls back to its next type: an empty SVG, one that won't load, and then a PNG that won't either.
    `Picture(300, 50, png=False, svg="")`,
    `Picture(300, 60, svg=open("bare.svg").read())`,
    `class Broken(Picture):\n    def _repr_png_(self):\n        return b"not a png"\n\n\nBroken(300, 70, svg=open("bare.svg").read())`,
  );
  const images = (property: string): string => `[...document.querySelectorAll("img.output-image")].map((image) => ${property})`;
  await expectValue(view, images("image.naturalWidth"), [480, 480, 2000, 300, 300]);
  const [png, svg] = ["data:image/png;base64", "data:image/svg+xml;base64"];
  await expectValue(view, images(`image.src.split(",")[0]`), [png, svg, png, svg, png]);
  await expectValue(view, images("image.alt"), ["<Picture 480x320>", "<Picture 480x120>", "<Picture 2000x100>", "<Picture 300x100>", "<Picture 300x60>"]);
  await expectValue(view, images("Math.round(image.getBoundingClientRect().width)"), [482, 482, 760, 302, 302]); // with its frame
  await expectValue(view, offCenter("img.output-image"), [0, 0, 0, 0, 0]);
  await expectStyle(view, ".output-image", { border: "1px solid var(--border)" });
  await expectTexts(view, ".output > pre.output-text", ["<Picture 300x50>", "<Picture 300x70>"]);

  await expectToolbars(
    view,
    ["compare", "copy", "png", "pin…"],
    ["compare", "copy", "png", "svg", "pin…"],
    ["compare", "copy", "png", "pin…"],
    ["compare", "copy", "svg", "pin…"],
    ["compare", "copy", "png", "pin…"],
  );
  await expectStyle(view, ".output-toolbar .button", { color: "var(--fg-dim)", "font-size": "var(--size-small)", opacity: "1" });
  await expectValue(view, `${box(".output-toolbar .button:last-child")}.right === ${box(".cell")}.right`, true);
  await expectValue(view, `${box(".output-toolbar .button:first-child")}.left === ${box(".cell")}.left`, true);
  await expectValue(view, `${box(".output-toolbar .button")}.top >= ${box(".output-image")}.bottom`, true);

  const button = (cell: number, label: number): string => `${nth(cell * 2)} .output-toolbar .button:nth-child(${label})`;
  await scrollAndClick(view, button(2, 2));
  await expectTexts(view, button(2, 2), ["copied"]);
  await Bun.sleep(1_500);
  await expectTexts(view, button(2, 2), ["copied"]);
  await expectTexts(view, button(2, 2), ["copy"]);
  await scrollAndClick(view, button(2, 3));
  await scrollAndClick(view, button(2, 4));
  const kept = [["clipboard", "image/png", PNG_START], ["figure.png", "image/png", PNG_START], ["figure.svg", "image/svg+xml", "<svg "]] as const;
  await expectKept(view, ...kept);
  await expectTexts(view, button(2, 3), ["png"]);
  await scrollAndClick(view, button(4, 2));
  await expectKept(view, ...kept, ["clipboard", "text/plain", small]);
  await expectTexts(view, button(4, 2), ["copied"]);
  await expectTexts(view, button(4, 2), ["copy"], 4_000); // its 2 s can start after `copied` was seen

  // They can only be pinned as what they are, at their own size.
  const formats: readonly (readonly string[])[] = [["png"], ["svg", "png"], ["png"], ["svg"]];
  for (const [i, can] of formats.entries()) {
    await scrollAndClick(view, pinButton(2 * i + 2));
    await expectValue(view, `document.querySelector(${JSON.stringify(PATH_FIELD)}).value`, `figures/cell-${i + 1}.${can[0]}`);
    await expectTexts(view, `${DIALOG} [aria-pressed]`, can.length > 1 ? can : []);
    await expectTexts(view, SIZE_FIELD, []);
    await press(view, "Escape");
  }

  // A browser refuses to copy while the page lacks focus.
  const refuse = `new DOMException("Failed to execute 'write' on 'Clipboard': Document is not focused.", "NotAllowedError")`;
  await view.evaluate(`navigator.clipboard.write = async () => { throw ${refuse}; }`);
  await scrollAndClick(view, button(1, 2));
  await expectTexts(view, `${nth(2)} .output-toolbar > .output-error`, ["The browser refused to copy. Click the page, then try again."]);
  await expectTexts(view, button(1, 2), ["copy"]);
  await view.evaluate(SCROLL_TO_START);
}

// A class that passes for that of pandas, which python3 may lack. Its CSV is what to_csv gives, so the first column
// is the index. A column after it holds floats if each of its values reads as one.
const FRAMES = `class Index:
    nlevels = 1


class Dtype:
    def __init__(self, kind):
        self.kind = kind


def is_number(value):
    try:
        float(value)
        return True
    except ValueError:
        return False


def frame_of(cells):
    return DataFrame("".join(",".join(row) + "\\n" for row in cells))


class DataFrame:
    __module__ = "pandas"
    index = columns = Index()

    def __init__(self, csv):
        self.csv = csv

    def cells(self):
        return [line.split(",") for line in self.csv.splitlines()]

    @property
    def dtypes(self):
        header, *rows = self.cells()
        return [Dtype("f" if rows and all(is_number(row[at]) for row in rows) else "O") for at in range(1, len(header))]

    def tail(self, n=5):
        header, *rows = self.cells()
        return frame_of([header, *rows[-n:]])

    def sort_values(self, by, ascending=True):
        header, *rows = self.cells()
        return frame_of([header, *sorted(rows, key=lambda row: float(row[header.index(by)]), reverse=not ascending)])

    def groupby(self, by):
        return Groups(self, by)

    # A column's name gives the column, and a mask from its \`>\` gives the rows that it keeps.
    def __getitem__(self, key):
        header, *rows = self.cells()
        if isinstance(key, str):
            return Column(float(row[header.index(key)]) for row in rows)
        return frame_of([header, *(row for row, kept in zip(rows, key) if kept)])

    @property
    def shape(self):
        return (self.csv.count("\\n") - 1, self.csv.partition("\\n")[0].count(","))

    @property
    def iloc(self):
        return Rows(self.csv)

    def __repr__(self):
        return "a frame as text"

    def _repr_html_(self):
        return '<p id="injected">a frame as HTML</p>'

    def to_csv(self):
        return self.csv


class Column(list):
    def __gt__(self, number):
        return [value > number for value in self]


class Rows:
    def __init__(self, csv):
        self.lines = csv.splitlines()

    # Fields are split at each comma, as no frame here quotes one.
    def __getitem__(self, at):
        rows, columns = at
        cells = [line.split(",") for line in self.lines[:1] + self.lines[1:][rows]]
        return DataFrame("".join(",".join(line[:1] + line[1:][columns]) + "\\n" for line in cells))


class Groups:
    def __init__(self, frame, by):
        self.frame, self.by = frame, by

    # The key is the index, and only the other columns are averaged.
    def mean(self):
        header, *rows = self.frame.cells()
        key = header.index(self.by)
        averaged = [at for at in range(1, len(header)) if at != key]
        groups = {}
        for row in rows:
            groups.setdefault(row[key], []).append(row)
        means = [[name, *(str(sum(float(row[at]) for row in group) / len(group)) for at in averaged)] for name, group in groups.items()]
        return frame_of([[self.by, *(header[at] for at in averaged)], *means])


class Report:
    def __repr__(self):
        return "a report as text"

    def _repr_html_(self):
        return '<p id="injected">a report as HTML</p>'


def read_csv(path):
    with open(path) as file:
        return DataFrame(file.read())
`;

/** Shows tables, uses the first one's toolbar, and leaves that one in view. */
async function showTables(view: Bun.WebView): Promise<void> {
  await view.cdp("Page.addScriptToEvaluateOnNewDocument", { source: KEEP_FILES });
  const data = join(projectOf(view), "data");
  const [names, , ...rows] = (await Bun.file(join(data, "iris.csv")).text()).trim().split("\n") as [string, ...string[]];
  const indexed = ["5.005999999999999,3.5,1.4,0.2,<b>setosa</b>", ...rows].map((row, i) => `${i},${row}\n`);
  const iris = `,${names}\n${indexed.join("")}`;
  const letters = Array.from({ length: 12 }, (_, i) => `column_${i}`).join(",");
  await Bun.write(join(projectOf(view), "frames.py"), FRAMES);
  await Bun.write(join(data, "numbered.csv"), iris);
  await Bun.write(join(data, "means.csv"), "species,petal_length\nsetosa,1.462\nversicolor,4.26\nvirginica,5.552\n");
  await Bun.write(join(data, "large.csv"), `,word\n${Array.from({ length: 300 }, (_, i) => `${i},${"w".repeat(1000)}\n`).join("")}`);
  // Each cell ends in a call, so no column has a menu and a table itself is where Tab stops.
  await Bun.write(join(data, "wide.csv"), `,${letters}\nw,${letters}\n`);
  await runCells(
    view,
    "tables.nb.py",
    `from frames import Report, read_csv\n\nread_csv("data/numbered.csv")`,
    `read_csv("data/means.csv")`,
    `read_csv("data/large.csv")`,
    "Report()",
    `read_csv("data/wide.csv")`,
    "from frames import DataFrame\n\nDataFrame('\"\"\\n')",
    `DataFrame(",n\\n" + "".join(f"{i},{i}\\n" for i in range(60)))`,
    `DataFrame(",n\\n" + "".join(f"{i},{i}\\n" for i in range(61)))`,
    // Over 256 KiB without columns, and wider than the kernel sends.
    `DataFrame('""\\n' + "".join(f"{i:0300}\\n" for i in range(60_000)))`,
    `DataFrame("".join(f",gene_{i}" for i in range(150)) + "\\n" + "".join(f"{r}" + f",{r}" * 150 + "\\n" for r in range(5)))`,
    // Longer than the kernel sends, and with no whole row in 256 KiB.
    `DataFrame(",n\\n" + "".join(f"{i},{i}\\n" for i in range(5000)))`,
    `DataFrame(",a\\n0," + "x" * 300_000 + "\\n")`,
  );
  const table = (cell: number): string => `${nth(cell * 2)} table`;
  const shownRows = (cell: number): string =>
    `[...document.querySelectorAll("${table(cell)} > tbody > tr")].map((row) => [...row.children].map((value) => value.textContent))`;
  await expectTexts(view, `${table(1)} > thead th`, IRIS_NAMES);
  await expectTexts(view, ".output-table th .button", []);
  await expectValue(view, `${shownRows(1)}.length`, 11);
  await expectValue(view, `${shownRows(1)}[0]`, ["5.006", "3.5", "1.4", "0.2", "<b>setosa</b>"]);
  await expectTexts(view, `${table(1)} > tbody > tr:last-child > .output-more`, ["… 140 more rows"]);
  await expectTexts(view, "table b", []);
  await expectTexts(view, `${table(2)} > thead th`, ["species", "petal_length"]);
  await expectValue(view, shownRows(2), [["setosa", "1.462"], ["versicolor", "4.26"], ["virginica", "5.552"]]);
  const more = "… more rows · a .csv pin writes them all";
  await expectTexts(view, `${table(3)} > tbody > tr:last-child`, [more]);
  await expectTexts(view, `${table(3)} > tbody > tr:first-child > td`, [`${"w".repeat(49)}…`]);
  await expectValue(view, shownRows(7), Array.from({ length: 60 }, (_, i) => [`${i}`]));
  await expectValue(view, `${shownRows(8)}.length`, 11);
  await expectTexts(view, `${table(8)} > tbody > tr:last-child > .output-more`, ["… 51 more rows"]);
  await expectValue(view, `${shownRows(10)}.map((row) => [row.length, row[0], row.at(-1)])`, [
    ...Array.from({ length: 5 }, (_, i) => [100, `${i}`, `${i}`]),
    [1, "… more columns · a .csv pin writes them all", "… more columns · a .csv pin writes them all"],
  ]);
  await expectValue(view, `[...document.querySelectorAll("${table(10)} > thead th")].map((name) => name.textContent).at(-1)`, "gene_99");
  await expectValue(view, `${shownRows(11)}.length`, 11);
  await expectTexts(view, `${table(11)} > tbody > tr:last-child > .output-more`, [more]);
  await expectTexts(view, "#injected", []);
  await expectTexts(view, ".output-text", []);
  const frames = ["a report as HTML", ...Array.from({ length: 3 }, () => "a frame as HTML")];
  await expectValue(view, `[...document.querySelectorAll("iframe.output-html")].map((frame) => frame.srcdoc.match(/a \\w+ as HTML/)?.[0])`, frames);

  const labels = ["compare", "copy csv", "copy md", "save", "pin…"];
  const toolbars = Array.from({ length: 8 }, () => labels);
  await expectToolbars(view, ...toolbars);
  const button = (label: number): string => `.output-toolbar .button:nth-child(${label})`;
  await view.click(button(2));
  await expectTexts(view, `${nth(2)} ${button(2)}`, ["copied"]);
  await view.click(button(3));
  await view.click(button(4));
  const md = `| ${names.replaceAll(",", " | ")} |\n| --- | --- | --- | --- | --- |\n| 5.005999999999999 | 3.5 | 1.4 | 0.2 | <b>setosa</b> |\n`;
  await expectKept(view, ["clipboard", "text/plain", iris], ["clipboard", "text/plain", md], ["table.csv", "text/csv", iris]);
  await expectValue(view, "[0, 2].map((i) => window.kept[i][2].length)", [iris.length, iris.length]);
  await expectValue(view, `window.kept[1][2].split("\\n").length`, 152);
  await expectToolbars(view, ...toolbars); // once they stopped saying `copied`

  await scrollAndClick(view, pinButton(4));
  await expectValue(view, `document.querySelector(${JSON.stringify(PATH_FIELD)}).value`, "tables/cell-2.csv");
  await expectTexts(view, `${DIALOG} [aria-pressed], ${SIZE_FIELD}`, []);
  await press(view, "Escape");
  await expectTexts(view, DIALOG, []);

  const type = { "font-family": "var(--font-code)", "font-size": "var(--size-code)", "text-align": "left" };
  await expectStyle(view, "th", { ...type, "font-weight": "500", "border-bottom": "1px solid var(--border)" });
  await expectStyle(view, "td", type);
  await expectStyle(view, "td.output-more", { color: "var(--fg-dim)" });
  // A table narrower than the column is centered in it. A wider one starts at its left and scrolls.
  await expectValue(view, offCenter(`${table(1)}, ${table(2)}`), [0, 0]);
  await expectValue(view, `Math.round(${box(table(10))}.left - ${box(".cell")}.left)`, 0);
  await resize(view, 420);
  await expectNoSidewaysScroll(view, ".document");
  const wide = `document.querySelector("${nth(10)} .output-table")`;
  await expectValue(view, `${wide}.scrollWidth > ${wide}.clientWidth`, true);
  await view.evaluate(`document.querySelector("${nth(9)} .cm-content").focus()`);
  await press(view, "Tab");
  // Around the table, so it isn't over the text.
  await expectStyle(view, `${nth(10)} .output-table:focus`, { outline: "1.5px solid var(--accent)", "outline-offset": "1.5px" });
  await resize(view, 1280);
  await view.evaluate(SCROLL_TO_START);
}

const IRIS_NAMES = ["sepal_length", "sepal_width", "petal_length", "petal_width", "species"];
const COLUMN_MENU = ".output > .column-menu > .menu";
const MENU_ITEMS = `${COLUMN_MENU} > [role=menu] > [role=menuitem]`;
const COLUMN_ITEMS = ["Plot histogram", "Plot against column…", "Sort · Filter…"];
const HISTOGRAM = 'df["petal_length"].plot.hist();';
const SCATTER = 'df.plot.scatter(x="petal_length", y="petal_width");';

/** The button of the nth column of a cell's table, the index's columns included. */
function columnButton(n: number, cell = "c1"): string {
  return `.outputs[data-cell="${cell}"] th:nth-child(${n}) > .button`;
}

/** Runs a notebook of these cells, with iris as a frame whose index counts its rows. */
async function openColumns(view: Bun.WebView, ...cells: readonly string[]): Promise<void> {
  const project = projectOf(view);
  const [, ...rows] = (await Bun.file(join(project, "data", "iris.csv")).text()).trim().split("\n");
  await Bun.write(join(project, "frames.py"), FRAMES);
  await Bun.write(join(project, "data", "numbered.csv"), `,${IRIS_NAMES.join(",")}\n${rows.map((row, i) => `${i},${row}\n`).join("")}`);
  await runCells(view, "columns.nb.py", ...cells);
  await expectTexts(view, ".outputs th:first-child", ["sepal_length ▾", "species", "", "", ""]); // a table is drawn once its CSV is read
}

/** Iris, and the frames that groupby, sort_values and tail give, each in a variable. The last cell ends in a call. */
const COLUMN_CELLS = [
  'from frames import read_csv\n\ndf = read_csv("data/numbered.csv")\ndf',
  'means = df.groupby("species").mean()\nmeans',
  'longest = df.sort_values("petal_length", ascending=False)\nlongest',
  "last = df.tail()\nlast",
  "df.tail()",
] as const;

/** Inserts histograms and scatter plots from a table's column menus and from the minibuffer, and leaves the menu of petal_length open. */
async function useColumnActions(view: Bun.WebView): Promise<void> {
  await view.cdp("Page.addScriptToEvaluateOnNewDocument", { source: KEEP_SOCKET });
  const cells = COLUMN_CELLS;
  await openColumns(view, ...cells);
  await view.evaluate(KEEP_SENT);
  const file = join(projectOf(view), "columns.nb.py");
  const petal = columnButton(3);
  const rest = cells.slice(1);

  // Each column of numbers after the index has a menu, but not in a cell that ends in a call, which the code would run again.
  const menus = IRIS_NAMES.slice(0, 4).map((name) => `${name} ▾`);
  await expectTexts(view, '.outputs[data-cell="c1"] th > .button[aria-haspopup=menu][aria-expanded=false]', menus);
  await expectTexts(view, '.outputs[data-cell="c1"] th', [...menus, "species"]);
  await expectTexts(view, '.outputs[data-cell="c2"] th', ["species", ...menus]);
  await expectTexts(view, '.outputs[data-cell="c2"] th .button', menus);
  for (const cell of ["c3", "c4"]) await expectTexts(view, `.outputs[data-cell="${cell}"] th`, ["", ...menus, "species"]);
  await expectTexts(view, '.outputs[data-cell="c4"] tbody > tr > td:first-child', ["145", "146", "147", "148", "149"]);
  await expectTexts(view, '.outputs[data-cell="c5"] th', ["", ...IRIS_NAMES]);
  await expectTexts(view, '.outputs[data-cell="c5"] th .button', []);
  await expectStyle(view, petal, {
    color: "var(--fg)", "background-color": "transparent", "font-family": "var(--font-code)", "font-size": "var(--size-code)", "font-weight": "500",
  });
  await expectStyle(view, `${petal} > span[aria-hidden=true]`, { visibility: "hidden" });
  // The table box has room for a focus outline, and the table is centered under the cell.
  await expectValue(view, offCenter('.outputs[data-cell="c1"] table'), [0]);
  await expectStyle(view, '.outputs[data-cell="c1"] .output-table', { padding: "var(--space-4)" });

  await view.click(petal);
  await expectTexts(view, `${petal}[aria-expanded=true]:focus`, []); // focus is on the first item
  await expectTexts(view, `${petal}[aria-expanded=true]`, ["petal_length ▾"]);
  await expectTexts(view, MENU_ITEMS, COLUMN_ITEMS);
  await expectTexts(view, `${COLUMN_MENU} > [role=menu][aria-label="Column actions"] + .menu-footer`, ["Each action inserts a code cell below"]);
  await expectTexts(view, `${MENU_ITEMS}:focus`, ["Plot histogram"]);
  await expectStyle(view, petal, { "background-color": "var(--bg-accent)" });
  await expectStyle(view, `${petal} > span`, { visibility: "visible" });
  await expectStyle(view, COLUMN_MENU, { "font-family": "var(--font-ui)", "font-weight": "400" });
  await expectValue(view, `(() => {
    const button = ${box(petal)}, menu = ${box(COLUMN_MENU)};
    return [Math.abs(menu.top - button.bottom) <= 0.5, Math.abs(menu.left - button.left) <= 0.5];
  })()`, [true, true]);
  await press(view, "Enter");
  await expectValue(view, "window.sent.at(-1)", { type: "insert", after: "c1", kind: "code", source: HISTOGRAM });
  await expectCode(view, ".document > .cell-code", [cells[0], HISTOGRAM, ...rest]);
  await expectInFile(file, `\n# %%\n${HISTOGRAM}\n`);
  await expectTexts(view, COLUMN_MENU, []);
  await expectFocus(view, petal);

  // By keyboard alone. The second menu lists the other columns of numbers.
  await press(view, "Enter");
  await expectTexts(view, `${MENU_ITEMS}:focus`, ["Plot histogram"]);
  await press(view, "ArrowDown", "Enter");
  await expectTexts(view, `${COLUMN_MENU} > [role=menu][aria-label="Plot petal_length against"] > [role=menuitem]`, ["sepal_length", "sepal_width", "petal_width"]);
  await expectTexts(view, `${MENU_ITEMS}:focus`, ["sepal_length"]);
  await expectTexts(view, `${COLUMN_MENU} > .menu-footer`, ["Each action inserts a code cell below"]);
  await press(view, "ArrowDown", "ArrowDown", "Enter");
  await expectValue(view, "window.sent.at(-1)", { type: "insert", after: "c1", kind: "code", source: SCATTER });
  await expectCode(view, ".document > .cell-code", [cells[0], SCATTER, HISTOGRAM, ...rest]);
  await expectInFile(file, `\n# %%\n${SCATTER}\n\n# %%\n${HISTOGRAM}\n`);
  await expectFocus(view, petal);
  await expectValue(view, `window.sent.filter(({ type }) => type !== "insert")`, []); // nothing runs by itself
  await expectValue(view, KERNEL_STATE, "idle");

  // Esc, the button again, a click elsewhere and another column's button close it.
  await press(view, "Enter", "Escape");
  await expectTexts(view, COLUMN_MENU, []);
  await expectFocus(view, petal);
  await view.click(petal);
  await view.click(petal);
  await expectTexts(view, COLUMN_MENU, []);
  await expectTexts(view, `${petal}[aria-expanded=false]`, ["petal_length ▾"]);
  await view.click(petal);
  await view.click(cellOf("c2"));
  await expectTexts(view, COLUMN_MENU, []);
  await expectValue(view, `document.querySelector(${JSON.stringify(cellOf("c2"))}).contains(document.activeElement)`, true);
  await view.click(petal);
  await view.click(columnButton(4));
  await expectTexts(view, '.outputs[data-cell="c1"] th > .button[aria-expanded=true]', ["petal_width ▾"]);
  await expectTexts(view, `${MENU_ITEMS}:focus`, ["Plot histogram"]);
  await press(view, "Escape");
  const sent = await view.evaluate<number>("window.sent.length");

  // In a narrow window, Tab scrolls the table to a column, and its menu stays in the column.
  await resize(view, 420);
  // Wider than the column, it stays in line with the cell.
  await expectValue(view, `Math.abs(${box('.outputs[data-cell="c1"] table')}.left - ${box(cellOf("c1"))}.left) <= 0.5`, true);
  await view.evaluate(`document.querySelector(${JSON.stringify(editorOf("c1"))}).focus()`);
  for (let n = 1; n <= 4; n++) {
    await press(view, "Tab");
    await expectFocus(view, columnButton(n));
  }
  await expectValue(view, `document.querySelector('.outputs[data-cell="c1"] .output-table').scrollLeft > 0`, true);
  await press(view, "Enter");
  await expectTexts(view, MENU_ITEMS, COLUMN_ITEMS);
  await expectNoSidewaysScroll(view, ".document");
  await expectValue(view, `${box(COLUMN_MENU)}.right <= ${box('.outputs[data-cell="c1"] .output')}.right + 0.5`, true);
  await press(view, "Escape");
  await expectValue(view, "window.sent.length", sent);
  await resize(view, 1280);
  await view.evaluate(`document.querySelector('.outputs[data-cell="c1"] .output-table').scrollLeft = 0`);

  // The minibuffer lists the actions of the column whose button has focus, and they insert the same code.
  const options = `[...document.querySelectorAll(".minibuffer [role=option]")].slice(0, 3).map((option) => option.textContent)`;
  const focus = (selector: string): Promise<unknown> => view.evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
  await focus(petal);
  await pressChord(view, "k");
  await expectTexts(view, ".minibuffer-acting-on", ["ACTING ON · cell 1 · column petal_length"]);
  await expectValue(view, options, ["Plot histogram of petal_lengthinserts code", "Plot petal_length against…inserts code", "Sort · filter petal_length…inserts code"]);
  await press(view, "Enter");
  await expectValue(view, "window.sent.at(-1)", { type: "insert", after: "c1", kind: "code", source: HISTOGRAM });
  await expectTexts(view, ".minibuffer", []);
  await expectFocus(view, petal);
  await pressChord(view, "k");
  await view.type("against");
  await press(view, "Enter");
  await expectTexts(view, `${COLUMN_MENU} > [role=menu][aria-label="Plot petal_length against"] > [role=menuitem]`, ["sepal_length", "sepal_width", "petal_width"]);
  await expectTexts(view, `${MENU_ITEMS}:focus`, ["sepal_length"]);
  await press(view, "Enter");
  const against = 'df.plot.scatter(x="petal_length", y="sepal_length");';
  await expectValue(view, "window.sent.at(-1)", { type: "insert", after: "c1", kind: "code", source: against });
  await expectCode(view, ".document > .cell-code", [cells[0], against, HISTOGRAM, SCATTER, HISTOGRAM, ...rest]);
  await expectFocus(view, petal);
  await focus(columnButton(1));
  await pressChord(view, "k");
  await expectTexts(view, ".minibuffer-acting-on", ["ACTING ON · cell 1 · column sepal_length"]);
  await expectValue(view, options, ["Plot histogram of sepal_lengthinserts code", "Plot sepal_length against…inserts code", "Sort · filter sepal_length…inserts code"]);
  await press(view, "Escape");
  await expectFocus(view, columnButton(1));
  await focus(editorOf("c1"));
  await pressChord(view, "k");
  await expectTexts(view, ".minibuffer-acting-on", ["ACTING ON · cell 1"]);
  await expectValue(view, `${options}[0]`, "Run cell");
  await press(view, "Escape");

  // The code is that of the run that drew the table, also once an edit gives the cell another frame, and after a reload.
  const edited = `${cells[0]}.describe()`;
  await sendOps(view, { type: "edit", cellId: "c1", source: edited, version: 0 });
  await expectCode(view, cellOf("c1"), [edited]);
  for (const reload of [false, true]) {
    if (reload) {
      await view.navigate(view.url);
      await connected(view);
      await view.evaluate(KEEP_SENT);
      await expectCode(view, cellOf("c1"), [edited]);
    }
    await expectTexts(view, petal, ["petal_length ▾"]);
    await view.click(petal);
    await press(view, "Enter");
    await expectValue(view, "window.sent.at(-1)", { type: "insert", after: "c1", kind: "code", source: HISTOGRAM });
  }
  await sendOps(view, { type: "edit", cellId: "c1", source: cells[0], version: 0 });
  await expectCode(view, ".document > .cell-code", [cells[0], HISTOGRAM, HISTOGRAM, against, HISTOGRAM, SCATTER, HISTOGRAM, ...rest]);

  // The code of the frames that groupby, sort_values and tail gave names their variables.
  await scrollAndClick(view, columnButton(4, "c2"));
  await expectTexts(view, MENU_ITEMS, COLUMN_ITEMS);
  await press(view, "Enter");
  await expectValue(view, "window.sent.at(-1)", { type: "insert", after: "c2", kind: "code", source: 'means["petal_length"].plot.hist();' });
  await scrollAndClick(view, columnButton(4, "c3"));
  await press(view, "ArrowDown", "Enter");
  await expectTexts(view, `${MENU_ITEMS}:focus`, ["sepal_length"]);
  await press(view, "ArrowDown", "ArrowDown", "Enter");
  await expectValue(view, "window.sent.at(-1)", { type: "insert", after: "c3", kind: "code", source: 'longest.plot.scatter(x="petal_length", y="petal_width");' });
  await scrollAndClick(view, columnButton(5, "c4"));
  await press(view, "ArrowDown", "Enter");
  await expectTexts(view, `${COLUMN_MENU} > [role=menu][aria-label="Plot petal_width against"] > [role=menuitem]`, ["sepal_length", "sepal_width", "petal_length"]);
  await press(view, "ArrowUp", "Enter");
  await expectValue(view, "window.sent.at(-1)", { type: "insert", after: "c4", kind: "code", source: 'last.plot.scatter(x="petal_width", y="petal_length");' });
  await expectValue(view, `window.sent.filter(({ type }) => type !== "insert")`, []);

  // A command finds its column again when it runs, as a run that ends while the minibuffer is open draws a new table.
  const flowers = 'from frames import read_csv\n\nflowers = read_csv("data/numbered.csv")\nflowers';
  const redrawn = async (...ops: readonly ClientOp[]): Promise<void> => {
    await view.evaluate(`window.drawn = document.querySelector(${JSON.stringify(petal)})`);
    await sendOps(view, ...ops, { type: "run", cellIds: ["c1"] });
    await expectValue(view, `!window.drawn.isConnected && document.querySelector(${JSON.stringify(petal)}) !== null`, true, 10_000);
  };
  await view.evaluate(SCROLL_TO_START);
  await focus(petal);
  await pressChord(view, "k");
  await redrawn({ type: "edit", cellId: "c1", source: flowers, version: 0 });
  await expectTexts(view, ".minibuffer-acting-on", ["ACTING ON · cell 1 · column petal_length"]);
  await press(view, "Enter");
  await expectValue(view, "window.sent.at(-1)", { type: "insert", after: "c1", kind: "code", source: 'flowers["petal_length"].plot.hist();' });
  await expectFocus(view, petal);
  await pressChord(view, "k");
  await view.type("against");
  await redrawn();
  await press(view, "Enter");
  await expectTexts(view, `${COLUMN_MENU} > [role=menu][aria-label="Plot petal_length against"] > [role=menuitem]`, ["sepal_length", "sepal_width", "petal_width"]);
  await expectValue(view, `Math.abs(${box(COLUMN_MENU)}.top - ${box(petal)}.bottom) <= 0.5`, true);
  await press(view, "Escape");
  await expectFocus(view, petal);

  // One that finds no column, as a run started meanwhile, says so and gives focus to the cell. It works again once the run ends.
  await pressChord(view, "k");
  await sendOps(view, { type: "edit", cellId: "c1", source: `import time\n\ntime.sleep(30)\n${flowers}`, version: 0 }, { type: "run", cellIds: ["c1"] });
  await expectTexts(view, petal, [], 10_000); // a run empties the outputs as it starts
  await expectTexts(view, ".minibuffer-acting-on", ["ACTING ON · cell 1 · column petal_length"]);
  const before = await view.evaluate<number>("window.sent.length");
  await press(view, "Enter");
  const gone = "Plot histogram of petal_length did nothing, as its table changed while the minibuffer was open. Wait for the cell's run to end, then pick the column again.";
  await expectTexts(view, ".toast", [gone]);
  await expectFocus(view, editorOf("c1"));
  await expectValue(view, "window.sent.length", before);
  await sendOps(view, { type: "interrupt" });
  await expectValue(view, KERNEL_STATE, "idle", 10_000);
  await sendOps(view, { type: "edit", cellId: "c1", source: flowers, version: 0 }, { type: "run", cellIds: ["c1"] });
  await expectTexts(view, petal, ["petal_length ▾"], 10_000);
  await expectTexts(view, ".toast", [gone]);
  await focus(petal);
  await pressChord(view, "k");
  await press(view, "Enter");
  await expectValue(view, "window.sent.at(-1)", { type: "insert", after: "c1", kind: "code", source: 'flowers["petal_length"].plot.hist();' });
  await expectTexts(view, ".toast", []); // the page sent an op

  await view.evaluate(SCROLL_TO_START);
  await view.click(petal);
  await expectTexts(view, `${MENU_ITEMS}:focus`, ["Plot histogram"]);
}

/** The frames that groupby and sort_values give, with the menu of petal_length open beside the groupby's index. */
async function showFrameColumns(view: Bun.WebView): Promise<void> {
  await openColumns(view, ...COLUMN_CELLS);
  await view.evaluate(`document.querySelector(${JSON.stringify(cellOf("c2"))}).scrollIntoView({ block: "start" })`);
  await view.click(columnButton(4, "c2"));
  await expectTexts(view, `${MENU_ITEMS}:focus`, ["Plot histogram"]);
}

/** The minibuffer, opened on the button of petal_length, as in v2Minibuffer. */
async function showColumnCommands(view: Bun.WebView): Promise<void> {
  await openColumns(view, ...COLUMN_CELLS);
  await view.evaluate(`document.querySelector(${JSON.stringify(columnButton(3))}).focus()`);
  await pressChord(view, "k");
  await expectTexts(view, ".minibuffer-acting-on", ["ACTING ON · cell 1 · column petal_length"]);
  await expectTexts(view, OPTION_LABELS, [
    "Plot histogram of petal_length", "Plot petal_length against…", "Sort · filter petal_length…", "Run cell", "Run cell and go to next", "Run all cells",
    "Insert code cell below", "Insert code cell above", "Switch cell to markdown", "Delete cell", "Move cell down", "Pin output to file…", "Compare output versions", "Show help", "Restore from file history…", "Interrupt kernel", "Restart kernel",
    "Show sidebar", SWITCH_FROM[await shownTheme(view)],
  ]);
}

/** Sorts and filters iris from petal_length's menu and the minibuffer, and runs the code. Leaves the dialog open with both set. */
async function sortAndFilter(view: Bun.WebView): Promise<void> {
  await view.cdp("Page.addScriptToEvaluateOnNewDocument", { source: KEEP_SOCKET });
  const cells = COLUMN_CELLS;
  await openColumns(view, ...cells);
  await view.evaluate(KEEP_SENT);
  const file = join(projectOf(view), "columns.nb.py");
  const petal = columnButton(3);
  const field = `${DIALOG} > .field > input`;
  const sorts = `${DIALOG} > [role=group][aria-label=Sort] > .button`;
  const command = `${DIALOG} > .dialog-command`;
  const insert = `${DIALOG} > .dialog-actions > .button-solid`;
  const underPetal = `Math.abs(${box(DIALOG)}.top - ${box(petal)}.bottom) <= 0.5`;
  const open = async (): Promise<void> => {
    await view.click(petal);
    await expectTexts(view, `${MENU_ITEMS}:focus`, ["Plot histogram"]);
    await press(view, "ArrowUp", "Enter");
    await expectFocus(view, field);
  };
  const clear = async (): Promise<void> => {
    await view.evaluate(`((input) => (input.focus(), input.select()))(document.querySelector(${JSON.stringify(field)}))`);
    await press(view, "Backspace");
  };

  // A column of numbers after the index has the item, as it has the other actions.
  await view.click(petal);
  await expectTexts(view, MENU_ITEMS, COLUMN_ITEMS);
  await expectTexts(view, `${COLUMN_MENU} > .menu-footer`, ["Each action inserts a code cell below"]);
  await expectTexts(view, '.outputs[data-cell="c1"] th:nth-child(5)', ["species"]);
  await expectTexts(view, '.outputs[data-cell="c1"] th:nth-child(5) > .button', []);

  // It opens a dialog under the column's button, with nothing set.
  await press(view, "ArrowUp", "Enter");
  await expectTexts(view, COLUMN_MENU, []);
  await expectTexts(view, `${DIALOG} > h2`, ["Sort · filter petal_length"]);
  await expectValue(view, underPetal, true);
  await expectFocus(view, field);
  await expectTexts(view, `${DIALOG} > .field`, ["Keep rows where petal_length"]);
  await expectValue(view, `document.querySelector(${JSON.stringify(field)}).placeholder`, "> 1.5");
  await expectTexts(view, sorts, ["unsorted", "ascending", "descending"]);
  await expectTexts(view, `${sorts}[aria-pressed=true]`, ["unsorted"]);
  await expectTexts(view, command, ["inserts nothing until a filter or a sort is set"]);
  await expectTexts(view, `${DIALOG} > .dialog-actions > .button-outline`, ["Cancel"]);
  await expectTexts(view, `${insert}:disabled`, ["Insert"]);
  await expectStyle(view, DIALOG, { width: "var(--dialog-width)" });

  // The command line shows the code as the filter and the order change.
  const code = 'df[df["petal_length"] > 6].sort_values("petal_length", ascending=False)';
  await fill(view, field, "> 6");
  await expectTexts(view, command, ['inserts: df[df["petal_length"] > 6]']);
  await expectTexts(view, `${insert}:enabled`, ["Insert"]);
  await view.click(`${sorts}:nth-child(3)`);
  await expectTexts(view, `${sorts}[aria-pressed=true]`, ["descending"]);
  await expectStyle(view, `${sorts}[aria-pressed=true]`, { "background-color": "var(--bg-accent)" });
  await expectTexts(view, command, [`inserts: ${code}`]);
  await clear();
  await view.click(`${sorts}:nth-child(2)`);
  await expectTexts(view, command, ['inserts: df.sort_values("petal_length")']);

  // Insert adds a cell below the table's and runs nothing.
  await fill(view, field, "> 6");
  await view.click(`${sorts}:nth-child(3)`);
  await view.click(insert);
  await expectValue(view, "window.sent", [{ type: "insert", after: "c1", kind: "code", source: code }]);
  await expectCode(view, ".document > .cell-code", [cells[0], code, ...cells.slice(1)]);
  await expectInFile(file, `\n${cells[0]}\n\n# %%\n${code}\n`);
  await expectValue(view, KERNEL_STATE, "idle");
  await expectTexts(view, DIALOG, []);
  await expectFocus(view, petal);
  const inserted = await view.evaluate<string>(`document.querySelectorAll(".document > .cell-code")[1].dataset.cell`);

  // Enter in the field inserts too, but not while there is nothing to insert.
  await open();
  await view.click(`${sorts}:nth-child(2)`);
  await view.click(field);
  await press(view, "Enter");
  await expectValue(view, "window.sent.at(-1)", { type: "insert", after: "c1", kind: "code", source: 'df.sort_values("petal_length")' });
  await expectTexts(view, DIALOG, []);
  await expectFocus(view, petal);
  await open();
  const sent = await view.evaluate<number>("window.sent.length");
  await press(view, "Enter");
  await expectTexts(view, `${DIALOG} > h2`, ["Sort · filter petal_length"]);

  // Esc and Cancel close it and send nothing.
  await fill(view, field, "> 6");
  await press(view, "Escape");
  await expectTexts(view, DIALOG, []);
  await expectFocus(view, petal);
  await open();
  await fill(view, field, "> 6");
  await view.click(`${DIALOG} > .dialog-actions > .button-outline`);
  await expectTexts(view, DIALOG, []);
  await expectFocus(view, petal);
  await expectValue(view, "window.sent.length", sent);
  await expectValue(view, `window.sent.filter(({ type }) => type !== "insert")`, []);

  // The inserted code keeps the longest petals, longest first.
  await sendOps(view, { type: "run", cellIds: [inserted] });
  const rows = `.outputs[data-cell="${inserted}"] tbody > tr`;
  await expectTexts(view, `${rows} > td:first-child`, ["118", "117", "122", "105", "131", "107", "109", "130", "135"], 10_000);
  await expectTexts(view, `${rows} > td:nth-child(4)`, ["6.9", "6.7", "6.7", "6.6", "6.4", "6.3", "6.1", "6.1", "6.1"]);

  // The minibuffer offers it on the column's button, and in the column's open menu, which it closes.
  const labels = ["Plot histogram of petal_length", "Plot petal_length against…", "Sort · filter petal_length…"];
  const firstLabels = `[...document.querySelectorAll(${JSON.stringify(OPTION_LABELS)})].slice(0, 3).map((label) => label.textContent)`;
  const hints = ".minibuffer [role=option]:nth-child(-n+3) > .minibuffer-option-hint";
  await view.evaluate(SCROLL_TO_START);
  await view.evaluate(`document.querySelector(${JSON.stringify(petal)}).focus()`);
  await pressChord(view, "k");
  await expectValue(view, firstLabels, labels);
  await expectTexts(view, hints, ["inserts code", "inserts code", "inserts code"]);
  await view.type("sort");
  await press(view, "Enter");
  await expectTexts(view, `${DIALOG} > h2`, ["Sort · filter petal_length"]);
  await expectValue(view, underPetal, true);
  await expectFocus(view, field);
  await press(view, "Escape");
  await expectFocus(view, petal);
  await view.click(petal);
  await expectTexts(view, `${MENU_ITEMS}:focus`, ["Plot histogram"]);
  await pressChord(view, "k");
  await expectTexts(view, ".minibuffer-acting-on", ["ACTING ON · cell 1 · column petal_length"]);
  await expectValue(view, firstLabels, labels);
  await expectTexts(view, COLUMN_MENU, []);
  await press(view, "Escape");
  await expectFocus(view, petal);
  await view.click(petal);
  await expectTexts(view, `${MENU_ITEMS}:focus`, ["Plot histogram"]);
  await pressChord(view, "k");
  await view.type("sort");
  await press(view, "Enter");
  await expectTexts(view, `${DIALOG} > h2`, ["Sort · filter petal_length"]);
  await expectValue(view, underPetal, true);

  await fill(view, field, "> 6");
  await view.click(`${sorts}:nth-child(3)`);
  await expectTexts(view, command, [`inserts: ${code}`]);
}

// Keeps the lists that the scripts of HTML outputs send to the page, and when the last height came.
const KEEP_TOLD = `window.told = [];
window.heightAt = 0;
addEventListener("message", ({ data }) => {
  if (Array.isArray(data)) window.told.push(data);
  if (typeof data === "number") window.heightAt = performance.now();
});`;

/** HTML with a script that tries to get at the token, or to use it, and tells the page what came of each try. */
function nosyHtml(view: Bun.WebView): string {
  const { host, search } = new URL(view.url);
  return `<p>A script in this output tried to read</p>
<script type="module">
const tries = {
  "the cookie": () => document.cookie,
  "the page": () => parent.document.title,
  "its address": () => parent.location.href,
  "the server": async () => (await fetch("http://${host}/api/health", { credentials: "include" })).status,
  "the notebook": () => new Promise((resolve, reject) => {
    const ws = new WebSocket("ws://${host}/ws${search}&headless=1");
    ws.onopen = () => resolve("open");
    ws.onerror = reject;
  }),
};
const found = [];
for (const [what, look] of Object.entries(tries)) {
  found.push(String(await Promise.resolve().then(look).catch((err) => err.name ?? err.type)));
  document.body.append(what + ": " + found.at(-1), document.createElement("br"));
}
parent.postMessage(["tries", ...found], "*");
</script>`;
}

// Tells the page the output's address when it scrolls.
const TELL_SCROLL = `<script>addEventListener("scroll", () => parent.postMessage(["scrolled", location.href], "*"))</script>`;

// It takes up room, as it does with a mouse on a Mac.
const WIDE_SCROLLBAR = `<style>::-webkit-scrollbar { width: 20px }</style>`;

/** A chart redrawn once a resize has been quiet for 50 ms, below boxes that wrap in a narrower frame. It tells the page its height. */
function redrawnChart(name: string, height: string): string {
  return `<div style="display: flex; flex-wrap: wrap">${`<div style="width: 180px; height: 60px"></div>`.repeat(4)}</div><svg id="chart" style="display: block"></svg>
<script>const fit = () => chart.setAttribute("height", ${height}); fit(); let redraw; addEventListener("resize", () => { clearTimeout(redraw); redraw = setTimeout(fit, 50); });
setInterval(() => parent.postMessage(["tall", "${name}", document.body.offsetHeight], "*"), 100);</script>`;
}

// What the other HTML outputs hold. The first one tells the page about its look, over and over.
const HTML = [
  `<style>table { border-collapse: collapse; } th, td { padding: 0 12px 0 0; } .high { background: #ffe97f; color: #000000; }</style>
<table>
<tr><th>species</th><th>petal_length</th></tr>
<tr><td>setosa</td><td>1.462</td></tr>
<tr><td>versicolor</td><td>4.260</td></tr>
<tr><td>virginica</td><td class="high">5.552</td></tr>
</table>
<script>
setInterval(() => {
  const { color, fontSize } = getComputedStyle(document.body);
  parent.postMessage(["look", color, fontSize, matchMedia("(prefers-color-scheme: dark)").matches], "*");
}, 100);
</script>`,
  // A page as tall as its frame, which grows with what it holds.
  `<style>html, body { height: 100%; }</style><svg id="grown" width="760" height="60" style="display: block; background: #0031a9"></svg>
<script>setTimeout(() => grown.setAttribute("height", 200), 300)</script>`,
  // Too long for a message, and wider than the column. Its scrollbar takes up room, as it does with a mouse on a Mac.
  `<!--${"x".repeat(300_000)}--><style>::-webkit-scrollbar { height: 20px }</style><div style="width: 2000px; height: 60px"></div>`,
  // Always a paragraph taller than its frame, so it fits the frame it starts in and scrolls.
  `<div style="height: 100vh"></div><p>The end</p>${TELL_SCROLL}`,
  // A link within a long page. The frame's middle is in it.
  `<a href="#end" style="display: block; height: 2000px">To the end</a><p id="end">The end</p>${TELL_SCROLL}`,
  // Half as tall as its frame.
  `<div style="height: 50vh"></div>`,
  // A page that is at least as tall as its frame, as those of Bokeh and Leaflet are.
  `<!doctype html><html><head><style>html, body { height: 100%; }</style></head><body>${"A line<br>".repeat(10)}</body></html>`,
  // Pages that are 0px tall, as all they hold is out of the flow: one that sticks out of its frame, and one that fills it.
  `<div style="position: absolute; height: 300px">Tall</div>`,
  `<div style="position: absolute; inset: 0">Full</div>`,
  // One that really is 0px tall.
  `<style>p { margin: 0; }</style>`,
  // It gives the names of what the script at its start uses to something else.
  `<script>var innerHeight = 360; const parent = null, setTimeout = null;</script><div style="height: 400px"></div>`,
  // Once their frames fit them, their scrollbars go and they seem shorter: one no longer wraps, and what is out of the
  // flow in the others no longer sticks out of the frame.
  `${WIDE_SCROLLBAR}<div style="display: flex; flex-wrap: wrap">${`<div style="width: 380px; height: 60px"></div>`.repeat(10)}</div>`,
  `${WIDE_SCROLLBAR}<p>Title</p><div style="position: absolute; top: 0; height: 300px">Beside it</div>`,
  `${WIDE_SCROLLBAR}<div style="height: 200px">A chart</div><div style="position: absolute; top: 160px; height: 92px">Its tooltip</div>`,
  // Always 20px taller than its frame.
  `<style>html, body { height: 100%; } body { padding: 10px; }</style><p>Short</p>`,
  // A page as tall as its frame, whose content a script draws late.
  `<style>html, body { height: 100%; }</style><div id="root" style="display: contents"></div>
<script>addEventListener("load", () => setTimeout(() => (root.innerHTML = '<div style="height: 400px"></div>'), 300))</script>`,
  // Charts that get shorter each time their frame does.
  `<svg id="chart" style="display: block"></svg>
<script>const fit = () => chart.setAttribute("height", Math.max(0, innerHeight - 40)); fit(); addEventListener("resize", fit);</script>`,
  `<div id="chart"></div><script>window.onresize = () => (chart.style.height = innerHeight * 0.8 + "px"); onresize();</script>`,
  // Charts a quarter as tall as their frame is wide, and a grid of small multiples that gets shorter as it gets wider.
  redrawnChart("wide", "Math.round(innerWidth / 4)"),
  redrawnChart("grid", "Math.ceil(24 / Math.floor(innerWidth / 60)) * 50"),
];
const HTML_HEIGHTS = [96, 200, 80, 204, 640, 75, 240, 300, 150, 0, 400, 600, 300, 252, 170, 400, 110, 120, 250, 160];

/** Shows HTML outputs, and throws if one of them can get at the app. */
async function showHtml(view: Bun.WebView): Promise<void> {
  await view.cdp("Page.addScriptToEvaluateOnNewDocument", { source: KEEP_TOLD });
  using library = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(`chart.textContent = "Drawn"; parent.postMessage(["drawn", document.baseURI], "*")`),
  });
  // The last one loads a library as older snippets do.
  const pages = [nosyHtml(view), ...HTML, `<div id="chart"></div><script src="//127.0.0.1:${library.port}/lib.js"></script>`];
  await Bun.write(join(projectOf(view), "page.py"), `class Page:
    def __init__(self, n):
        self.n = n

    def _repr_html_(self):
        with open(f"{self.n}.html") as file:
            return file.read()
`);
  for (const [i, html] of pages.entries()) await Bun.write(join(projectOf(view), `${i}.html`), html);
  await runCells(view, "html.nb.py", ...pages.map((_, i) => `${i === 0 ? "from page import Page\n\n" : ""}Page(${i})`));

  const frames = (property: string): string => `[...document.querySelectorAll("iframe.output-html")].map((frame) => ${property})`;
  await expectValue(view, frames("frame.sandbox.value"), pages.map(() => "allow-scripts"));
  await expectValue(view, frames("frame.contentDocument"), pages.map(() => null));
  const tries = `window.told.filter(([what]) => what === "tries")`;
  const failed = ["tries", "SecurityError", "SecurityError", "SecurityError", "TypeError", "error"];
  await expectValue(view, tries, [failed]);
  // Not `view.url`, which a frame's navigation can change.
  const href = await view.evaluate<string>("location.href");
  // Without the sandbox, every try works, though a script never sees the cookie.
  await view.evaluate(`(() => {
    const unsafe = document.querySelector("iframe.output-html").cloneNode();
    unsafe.removeAttribute("sandbox");
    unsafe.id = "unsafe";
    document.body.append(unsafe);
  })()`);
  await expectValue(view, tries, [failed, ["tries", "", "nb", href, "200", "open"]]);
  await view.evaluate(`document.querySelector("#unsafe").remove()`);

  // From the fourth one on, they start out below the window.
  await expectValue(view, `${box(nth(8))}.top >= innerHeight`, true);
  await expectValue(view, frames("frame.clientHeight"), [174, ...HTML_HEIGHTS, 24], 10_000);
  // Until no frame has told a height for 500 ms, as one can tell a height that its max-height keeps from changing it.
  await expectValue(view, "performance.now() - window.heightAt >= 500", true, 5_000);
  await expectValue(view, frames("frame.clientHeight"), [174, ...HTML_HEIGHTS, 24], 0); // and they stay so
  // It loaded the library, and can't tell where the project is.
  await expectValue(view, `window.told.find(([what]) => what === "drawn")`, ["drawn", "http://nb.invalid/"]);
  await expectGap(view, nth(1), `${nth(2)} iframe`, 12);
  await expectValue(view, frames("frame.getBoundingClientRect().width"), pages.map(() => 760));
  const looks = { operandi: ["look", "rgb(0, 0, 0)", "15px", false], vivendi: ["look", "rgb(255, 255, 255)", "15px", true] };
  const theme = await shownTheme(view);
  for (const next of [theme === "vivendi" ? "operandi" : "vivendi", theme] as const) {
    await emulate(view, next);
    await expectValue(view, `window.told.findLast(([what]) => what === "look")`, looks[next]);
  }

  const scrolls = `window.told.findLast(([what]) => what === "scrolled")`;
  await view.evaluate(`document.querySelector("${nth(12)} iframe").scrollIntoView({ block: "center" })`);
  await Bun.sleep(300); // a click lands on what Chrome drew last, so before this it can miss the frame
  await view.click(`${nth(12)} iframe`);
  await expectValue(view, scrolls, ["scrolled", "about:srcdoc#end"]);

  const focused = `[...document.querySelector(".document").children].findIndex((child) => child.contains(document.activeElement)) + 1`;
  // Tab stops only at an output that scrolls: not at the third one, but at the fourth, which is too wide, and the fifth.
  await view.evaluate(`document.querySelector("${nth(5)} .cm-content").focus()`);
  for (const stop of [7, 8, 9, 10]) {
    await press(view, "Tab");
    await expectValue(view, focused, stop);
  }
  // Around the frame, so it isn't over the text.
  await expectStyle(view, `${nth(10)} iframe`, { outline: "1.5px solid var(--accent)", "outline-offset": "1.5px" });
  await expectStyle(view, `${nth(8)} iframe`, { "outline-style": "none" });
  // The keys go to the output's own page, and Tab leads out of it.
  await pressChord(view, "k");
  await Bun.sleep(200);
  await expectTexts(view, ".minibuffer", []);
  await press(view, "End");
  await expectValue(view, scrolls, ["scrolled", "about:srcdoc"]);
  await press(view, "Tab");
  await expectValue(view, focused, 11);
  await expectStyle(view, `${nth(10)} iframe`, { "outline-style": "none" });
  await pressChord(view, "k");
  await expectTexts(view, `${COMBOBOX}:focus`, [""]);
  await press(view, "Escape");
  await expectValue(view, focused, 11);

  // The charts that follow their width end as tall as their pages, where their frame's resize to the boxes re-arms their
  // redraw. At 1280px, the grid's redraw shrinks it after its frame shrank to the boxes.
  const charts = [["wide", HTML.length - 1, 250], ["grid", HTML.length, 160]] as const;
  for (const width of [420, 1280]) {
    await resize(view, width);
    if (width === 420) await expectNoSidewaysScroll(view, ".document");
    for (const [name, i, wide] of charts) {
      const chart = `document.querySelectorAll("iframe.output-html")[${i}]`;
      const fits = `${chart}.clientHeight === window.told.findLast(([what, which]) => what === "tall" && which === "${name}")[2]`;
      await view.evaluate(`${chart}.scrollIntoView({ block: "center" })`);
      await expectValue(view, fits, true, 5_000);
      await Bun.sleep(500);
      await expectValue(view, fits, true, 0);
      await expectValue(view, `${chart}.clientHeight === ${wide}`, width === 1280, 0);
    }
  }
  await view.evaluate(SCROLL_TO_START);
  await Bun.sleep(300); // until Chrome draws the frames, as it doesn't while they are out of view
}

// Rows 40px apart that try to leave, and scripts that show the output and the frame in it are still there. Only the last stays.
// The frame without scripts holds a frame, so its `length` is 1 only while its own page is in.
const LINKS_HTML = `<style>a, p, button { display: block; height: 40px; margin: 0; } svg, iframe { display: block; border: 0; }</style>
<a href="elsewhere.html">A relative link</a>
<a href="https://example.com/">A link to another site</a>
<a href="https://example.com/" target="_blank">A link that opens a tab</a>
<svg width="300" height="40"><a xlink:href="https://example.com/"><rect width="300" height="40" fill="transparent"/><text y="25" fill="currentColor">An SVG link</text></a></svg>
<form action="elsewhere.html"><button>A form that sends</button></form>
<p onclick="location.href = '#x'">A script that sets the address</p>
<p id="shadow"></p>
<script>shadow.attachShadow({ mode: "closed" }).innerHTML = "<a href='https://example.com/' style='display: block; height: 40px'>A link in a closed shadow root</a>"</script>
<iframe id="scriptless" height="40" sandbox srcdoc="<style>body { margin: 0; } a { display: block; height: 40px; }</style>
<a href='https://example.com/'>A link in a frame without scripts</a><iframe hidden></iframe>"></iframe>
<iframe height="80" srcdoc="<base href='https://example.com/'><style>body { margin: 0; } a { display: block; height: 40px; }</style>
<a href='https://example.com/'>A link in a frame, as folium's maps have</a>
<a href='#end'>A link to the end of the frame</a><p id='end' style='margin-top: 200px'>The end</p>
<script>setInterval(() => top.postMessage(['tick', 'frame', scrollY], '*'), 100)</script>"></iframe>
<script>setInterval(() => parent.postMessage(["tick", "page", scriptless.contentWindow.length], "*"), 100)</script>`;

/** Clicks each row of an HTML output, and throws if the output or a frame in it goes, or a link within a page fails. */
async function clickHtmlLinks(view: Bun.WebView): Promise<void> {
  await view.cdp("Page.addScriptToEvaluateOnNewDocument", { source: KEEP_TOLD });
  await Bun.write(join(projectOf(view), "links.html"), LINKS_HTML);
  await runCells(view, "links.nb.py", `class Links:\n    def _repr_html_(self):\n        with open("links.html") as file:\n            return file.read()\n\nLinks()`);
  const frame = `document.querySelector("iframe.output-html")`;
  const ticks = (from: string): string => `window.told.filter(([what, where]) => what === "tick" && where === "${from}").length`;
  await expectValue(view, `${frame}?.clientHeight`, 400, 10_000);
  await expectValue(view, `${ticks("frame")} > 0`, true, 10_000);
  await Bun.sleep(300); // a click lands on what Chrome drew last, so before this it can miss the frame
  const { left, top } = await view.evaluate<{ left: number; top: number }>(`${frame}.getBoundingClientRect().toJSON()`);
  for (const row of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) {
    await view.click(left + 10, top + 20 + 40 * row);
    await Bun.sleep(500); // a page that replaced the output would be in by now
    for (const from of ["page", "frame"]) await expectValue(view, `${ticks(from)} > ${await view.evaluate<number>(ticks(from))}`, true);
    await expectValue(view, `window.told.findLast(([, where]) => where === "page")[2]`, 1);
    await expectValue(view, `${frame}.clientHeight`, 400, 0);
  }
  await expectValue(view, `window.told.findLast(([, where]) => where === "frame")[2] > 0`, true);
}

/** Pages that leave by themselves, each at another point of its loading, and one that rewrites itself, by what each tells on its start. */
function leavingPages(slowImage: string): Record<string, string> {
  const boot = (name: string): string => `<script>parent.postMessage(["boot", "${name}"], "*")</script>`;
  return {
    parse: `${boot("parse")}<p>parse</p><script>location.href = "elsewhere.html"</script>`,
    jump: `${boot("jump")}<p>jump</p><script>location.href = "#top"</script>`,
    loading: `${boot("loading")}<p>loading</p><script>setTimeout(() => location.href = "elsewhere.html", 100)</script><img src="${slowImage}">`,
    loaded: `${boot("loaded")}<script>addEventListener("load", () => setTimeout(() => location.href = "elsewhere.html", 0))</script>`,
    later: `${boot("later")}<p>later</p><script>setTimeout(() => location.href = "elsewhere.html", 300)</script>`,
    rewrite: `${boot("rewrite")}<p>rewrite</p><script>setTimeout(() => {
  document.open();
  document.write("<p>rewritten</p><script>parent.postMessage(['boot', 'rewritten'], '*')</" + "script>");
  document.close();
}, 300)</script>`,
    nested: `${boot("nested")}<iframe srcdoc="<script>top.postMessage(['boot', 'frame'], '*'); addEventListener('load', () => setTimeout(() => location.href = 'elsewhere.html', 0))</script>"></iframe>`,
  };
}

/** Shows pages that leave by themselves, and throws unless each starts again just once, and the page that rewrites itself never does. */
async function leaveHtml(view: Bun.WebView): Promise<void> {
  await view.cdp("Page.addScriptToEvaluateOnNewDocument", { source: KEEP_TOLD });
  // Answers after the pages have left, so `loading` leaves before its load event.
  const slow = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Bun.sleep(3000).then(() => new Response()) });
  try {
    const pages = leavingPages(`http://127.0.0.1:${slow.port}/slow`);
    for (const [name, html] of Object.entries(pages)) await Bun.write(join(projectOf(view), `${name}.html`), html);
    const page = `class Page:\n    def __init__(self, name):\n        self.name = name\n\n    def _repr_html_(self):\n        with open(f"{self.name}.html") as file:\n            return file.read()`;
    await runCells(view, "leaving.nb.py", page, ...Object.keys(pages).map((name) => `Page("${name}")`));
    const boots = `Object.groupBy(window.told.filter(([what]) => what === "boot"), ([, name]) => name)`;
    const counts = `Object.fromEntries(Object.entries(${boots}).map(([name, told]) => [name, told.length]))`;
    const started = { parse: 2, jump: 2, loading: 2, loaded: 2, later: 2, rewrite: 1, rewritten: 1, nested: 1, frame: 2 };
    await expectValue(view, counts, started, 5_000);
    await Bun.sleep(1000); // a page that went on leaving would have started again by now
    await expectValue(view, counts, started, 0);
    await expectTexts(view, ".output-advice", Array(5).fill("This output keeps loading another page in its place. Run its cell again to show it."));
    await expectValue(view, `document.querySelectorAll("iframe.output-html").length`, 2, 0);
  } finally {
    void slow.stop(true);
  }
  await view.evaluate(SCROLL_TO_START);
}

const ADD_ROW =`rows.append(Object.assign(document.createElement("div"), { style: "height: 20px" }))`;
// Timers that run as d3's do: in one loop, which sleeps in a timeout until the next is due and steps in frames.
const D3_TIMERS = `const timers = new Set();
let alarm, stepping = false;
const wake = () => {
  stepping = false;
  for (const timer of timers) if (timer.at <= performance.now() && !timer.step(performance.now())) timers.delete(timer);
  sleep();
};
const sleep = () => {
  clearTimeout(alarm);
  const wait = Math.min(...[...timers].map((timer) => timer.at)) - performance.now();
  if (stepping || wait === Infinity) return;
  if (wait > 24) alarm = setTimeout(wake, wait);
  else (stepping = true), requestAnimationFrame(wake);
};
const timer = (step, at = 0) => (timers.add({ step, at }), sleep());`;

// Pages whose height changes after they start, as charts and animations change theirs, each with the height its frame ends at.
const SIZING_HTML = {
  // Charts that fit their frames, once a resize has been quiet for 50 ms or in the frame after it. Each fits the frame it starts in.
  debounced: [`<svg id="chart" style="display: block"></svg>
<script>const fit = () => chart.setAttribute("height", innerHeight / 2); fit(); addEventListener("resize", () => setTimeout(fit, 50));</script>`, 75],
  nextFrame: [`<div id="chart"></div>
<script>const fit = () => (chart.style.height = innerHeight * 0.8 + "px"); fit(); onresize = () => requestAnimationFrame(fit);</script>`, 120],
  // It shrinks twice, 16 ms apart.
  twice: [`<div id="box" style="height: 400px"></div>
<script>addEventListener("load", () => setTimeout(() => { box.style.height = "200px"; setTimeout(() => (box.style.height = "100px"), 16); }, 300));</script>`, 100],
  // Always 40px taller than its frame.
  padded: [`<style>body { min-height: 100vh; padding: 20px; }</style><p>Short</p>`, 190],
  // It adds a row on every frame.
  rows: [`<div id="rows"></div>
<script>const add = () => rows.children.length < 20 && (${ADD_ROW}, requestAnimationFrame(add)); requestAnimationFrame(add);</script>`, 400],
  // Feeds that add a row every 300 ms, 10 in all: one whose resize handler adds the next row at once, one drawn by a frame
  // loop that a resize starts, and one in d3's loop while a resize starts a transition in it.
  redrawn: [`<div id="rows"></div>
<script>let next; const add = () => rows.children.length < 10 && (${ADD_ROW}, (next = setTimeout(add, 300))); next = setTimeout(add, 300);
addEventListener("resize", () => { clearTimeout(next); next = setTimeout(add, 0); });</script>`, 200],
  drawn: [`<div id="rows"></div>
<script>let fed = 0, drawn = 0, drawing = false; const feed = setInterval(() => ++fed === 10 && clearInterval(feed), 300);
const draw = () => { for (; drawn < fed; drawn++) ${ADD_ROW}; requestAnimationFrame(draw); };
addEventListener("resize", () => drawing || ((drawing = true), requestAnimationFrame(draw)));</script>`, 200],
  shared: [`<div id="rows"></div>
<script>${D3_TIMERS}
timer(function (now) { ${ADD_ROW}; this.at = now + 300; return rows.children.length < 10; }, performance.now() + 300);
addEventListener("resize", () => { const end = performance.now() + 100; timer((now) => ((rows.style.opacity = String(Math.min(1, 0.5 + (now - end + 100) / 200))), now < end)); });</script>`, 200],
  // It grows to 300px when told to, which the history view hides it for.
  grows: [`<div id="box" style="height: 100px"></div><script>addEventListener("message", () => (box.style.height = "300px"))</script>`, 100],
  // They collapse after they load: in a transition, and in steps.
  transition: [`<div id="box" style="height: 400px; transition: height 300ms"></div>
<script>addEventListener("load", () => setTimeout(() => (box.style.height = "100px"), 100));</script>`, 100],
  steps: [`<div id="box" style="height: 400px"></div>
<script>addEventListener("load", () => { const step = setInterval(() => { box.style.height = box.offsetHeight - 50 + "px"; if (box.offsetHeight <= 100) clearInterval(step); }, 30); });</script>`, 100],
} as const;
type Sizing = keyof typeof SIZING_HTML;
// In view, the races of `twice` and `transition` with their frames' resizes go either way, so they run more than once.
const FEEDS: readonly Sizing[] = ["redrawn", "drawn", "shared", "grows"];
const IN_VIEW: readonly Sizing[] = ["debounced", "nextFrame", ...Array.from({ length: 8 }, (): Sizing => "twice"), "padded", "rows", "transition", "transition", "steps", ...FEEDS];
const OUT_OF_VIEW: readonly Sizing[] = ["debounced", "nextFrame", "nextFrame", "nextFrame", "nextFrame", "twice", "padded", "rows", "transition", "steps", ...FEEDS];
// It counts how often it is measured, as a frame's script reads its size each time.
const MEASURED = `<p>Measured</p><script>{
  const page = document.documentElement;
  let reads = 0;
  for (const name of ["offsetWidth", "offsetHeight", "scrollWidth", "scrollHeight", "clientWidth", "clientHeight"]) {
    const { get } = Object.getOwnPropertyDescriptor(Element.prototype, name) ?? Object.getOwnPropertyDescriptor(HTMLElement.prototype, name);
    Object.defineProperty(page, name, { get() { reads++; return get.call(this); } });
  }
  setInterval(() => parent.postMessage(["reads", reads], "*"), 100);
}</script>`;

/** Shows HTML outputs whose height changes, in view and below the window, and throws unless each frame ends as tall as its page. */
async function sizeHtml(view: Bun.WebView): Promise<void> {
  await view.cdp("Page.addScriptToEvaluateOnNewDocument", { source: KEEP_TOLD });
  await resize(view, 1280, 8000); // so the first ones start in view, the tallest at 400px each
  const project = projectOf(view);
  const pages = [...IN_VIEW.map((name) => SIZING_HTML[name][0]), ...OUT_OF_VIEW.map((name) => SIZING_HTML[name][0]), MEASURED];
  await Bun.write(join(project, "page.py"), `class Page:\n    def __init__(self, n):\n        self.n = n\n\n    def _repr_html_(self):\n        with open(f"{self.n}.html") as file:\n            return file.read()\n`);
  // Filled, so the shot shows how much of each frame they take.
  for (const [i, html] of pages.entries()) await Bun.write(join(project, `${i}.html`), `<style>#chart, #box, #rows { background: #0031a9; }</style>${html}`);
  const cells = pages.map((_, i) => `${i === 0 ? "from page import Page\n\n" : ""}Page(${i})`);
  // Text taller than the window, which is drawn before the frames below it.
  cells.splice(IN_VIEW.length, 0, "for n in range(300):\n    print(n)");
  await runCells(view, "sizing.nb.py", ...cells);
  const frame = (i: number): string => `document.querySelectorAll("iframe.output-html")[${i}]`;
  const heights = `[...document.querySelectorAll("iframe.output-html")].map((frame) => frame.clientHeight)`;
  const below = IN_VIEW.length;
  const outOfView = `${frame(below)}?.getBoundingClientRect().top >= innerHeight`;
  await expectValue(view, outOfView, true);
  await expectValue(view, `${heights}.slice(0, ${below})`, IN_VIEW.map((name) => SIZING_HTML[name][1]), 10_000);
  await Bun.sleep(1_000);
  await expectValue(view, `${heights}.slice(0, ${below})`, IN_VIEW.map((name) => SIZING_HTML[name][1]), 0); // and they stay so
  await expectValue(view, outOfView, true);
  // The last was in view even while the frames above it were at their tallest: 75 + 30 + 8 × 300 + 3 × 300px taller in all.
  await expectValue(view, `${frame(below - 1)}.getBoundingClientRect().top + 3405 < innerHeight`, true);

  await resize(view, 1280);
  for (const [i, name] of OUT_OF_VIEW.entries()) {
    await view.evaluate(`${frame(below + i)}.scrollIntoView({ block: "center" })`);
    await expectValue(view, `${frame(below + i)}.clientHeight`, SIZING_HTML[name][1], 5_000);
  }
  await Bun.sleep(1_000);
  await expectValue(view, `${heights}.slice(${below}, ${below + OUT_OF_VIEW.length})`, OUT_OF_VIEW.map((name) => SIZING_HTML[name][1]), 0);

  // While the history hides the notebook, its frames are measured no more, though the two that grow are told to.
  const [growsInView, growsBelow] = [IN_VIEW.indexOf("grows"), below + OUT_OF_VIEW.indexOf("grows")];
  const reads = `window.told.findLast(([what]) => what === "reads")?.[1]`;
  await expectValue(view, `${reads} > 0`, true);
  await view.evaluate(`${frame(growsInView)}.scrollIntoView({ block: "center" })`);
  await view.evaluate(`${frame(growsInView)}.closest(".document > *").previousElementSibling.querySelector(".cm-content").focus({ preventScroll: true })`);
  await pressChord(view, "h", true);
  await expectValue(view, `document.querySelector(".document").hidden`, true);
  for (const i of [growsInView, growsBelow]) await view.evaluate(`${frame(i)}.contentWindow.postMessage("grow", "*")`);
  await Bun.sleep(1_500);
  const hidden = await view.evaluate<number>(reads);
  await Bun.sleep(2_500);
  await expectValue(view, reads, hidden, 0);
  await press(view, "Escape");
  await expectValue(view, `document.querySelector(".document").hidden`, false);
  // Shown again, the one in view takes its new height, and the other once scrolled into view. The rest keep theirs.
  await expectValue(view, `${frame(growsInView)}.clientHeight`, 300, 5_000);
  await expectValue(view, `${frame(growsInView)}.getBoundingClientRect().top < innerHeight / 2`, true);
  await view.evaluate(`${frame(growsBelow)}.scrollIntoView({ block: "center" })`);
  await expectValue(view, `${frame(growsBelow)}.clientHeight`, 300, 5_000);
  await Bun.sleep(1_000);
  const grown = (name: Sizing): number => (name === "grows" ? 300 : SIZING_HTML[name][1]);
  await expectValue(view, `${heights}.slice(0, ${pages.length - 1})`, [...IN_VIEW, ...OUT_OF_VIEW].map(grown), 0);
  await view.evaluate(SCROLL_TO_START);
  await Bun.sleep(300); // until Chrome draws the frames, as it doesn't while they are out of view
}

// Answers each request for a blob as the server does when it is gone. A real refusal would be a console error.
const NO_BLOBS = `{
  const { fetch } = window;
  window.fetch = (input, ...init) =>
    new URL(input, location.href).pathname.startsWith("/api/blobs/")
      ? Promise.resolve(new Response("no such blob", { status: 404 }))
      : fetch(input, ...init);
}`;

/** Leaves an error, one with a hint, an output that can't be read, and one with a button whose file can't be. */
async function showErrors(view: Bun.WebView): Promise<void> {
  await view.cdp("Page.addScriptToEvaluateOnNewDocument", { source: NO_BLOBS });
  await resize(view, 1280, 1000); // all four fit
  await Bun.write(join(projectOf(view), "pictures.py"), PICTURES);
  await Bun.write(join(projectOf(view), "notes/helper.py"), "");
  await runCells(
    view,
    "notes/demo.nb.py",
    "def ratio(a, b):\n    return a / b\n\nratio(1, 0)",
    "import helper",
    "from pictures import Picture\n\nPicture(480, 320)",
    `Picture(300, 100, svg='${svgOf(300, 100, "")}')`,
  );
  const traceback = `document.querySelector("pre.output-error").textContent`;
  await expectValue(view, `${traceback}.includes("in ratio") && ${traceback}.endsWith("ZeroDivisionError: division by zero")`, true);
  await expectStyle(view, "pre.output-error", { color: "var(--err)", "font-family": "var(--font-code)", "font-size": "var(--size-code)" });
  await expectTexts(view, `${nth(4)} .output > pre + .output-advice`, [
    "Cells import from the project folder, so they don't find notes/helper.py. Move it to the project folder or add its folder to sys.path, then run the cell again.",
  ]);
  const unread = "An output could not be read (no such blob). Run the cell again.";
  await expectTexts(view, `${nth(6)} .output-error`, [unread]);
  await expectStyle(view, `${nth(6)} .output-error`, { color: "var(--err)" });
  await expectToolbars(view, ["compare", "copy", "png", "svg", "pin…"]);
  await view.click(`${nth(8)} .button:nth-of-type(3)`);
  await expectTexts(view, `${nth(8)} .output-error`, [unread]);
  await expectValue(view, `${box(`${nth(8)} .output-error`)}.top >= ${box(`${nth(8)} .button:last-child`)}.bottom`, true);
}

/** Leaves an offer to install a package in each of its four states, and one whose install needs a restart. */
async function showInstalls(view: Bun.WebView): Promise<void> {
  await view.cdp("Page.addScriptToEvaluateOnNewDocument", { source: KEEP_SOCKET });
  await resize(view, 1280, 1480); // all five fit
  const names = ["nb_missing_a", "nb_missing_b", "nb_missing_c", "nb_missing_d"] as const;
  // Raised, as a Python before 3.12 has distutils.
  await runCells(view, "missing.nb.py", ...names.map((name) => `import ${name}`), `raise ModuleNotFoundError("No module named 'distutils'")`);
  const restart = `The module distutils isn't in this project's environment. Install the package setuptools with "nb add setuptools", then restart the kernel and run the cell again.`;
  const offers = names.map((name) =>
    `The module ${name} isn't in this project's environment. Check its spelling and your local files first. nb can only guess that a package of the same name has it. ` +
    `Install the package ${name} with "nb add ${name}" if you know that this is right, then run the cell again.`);
  const advice = ".output > pre.output-error + .output-advice";
  const button = `${advice} + .button.button-outline`;
  await expectTexts(view, advice, [...offers, restart]);
  await expectTexts(view, button, [...names, "setuptools"].map((name) => `Install ${name}`));
  await expectStyle(view, advice, { color: "var(--fg)", "font-family": "var(--font-ui)", "white-space": "pre-wrap" });

  await view.evaluate("(window.sent = [], window.nbSocket.send = (message) => void window.sent.push(JSON.parse(message)), true)");
  await view.click(`${nth(2)} .button`);
  await expectValue(view, "window.sent", [{ type: "install", package: names[0] }]);

  const states = [
    { package: names[1], state: "installing", message: `Installing ${names[1]} in the project's environment.` },
    { package: names[2], state: "installed", message: `Installed ${names[2]} in /home/me/iris/.venv. Run the cells that need this now.` },
    { package: names[3], state: "failed", message: `${names[3]} could not be installed. Fix the problem below, then try again.\nERROR: No matching distribution found for ${names[3]}` },
  ] as const satisfies readonly Omit<InstallBroadcast, "type">[];
  for (const state of states) {
    const message = JSON.stringify({ type: "install", ...state } satisfies InstallBroadcast);
    await view.evaluate(`window.nbSocket.dispatchEvent(new MessageEvent("message", { data: ${JSON.stringify(message)} }))`);
  }
  await expectTexts(view, advice, [offers[0]!, ...states.map(({ message }) => message), restart]);
  await expectTexts(view, button, [`Install ${names[0]}`, `Installing ${names[1]}…`, `Installed ${names[2]}`, `Install ${names[3]}`, "Install setuptools"]);
  await expectValue(view, `[...document.querySelectorAll("${button}")].map((button) => button.disabled)`, [false, true, true, false, false]);
  await view.click(`${nth(8)} .button`);
  await view.click(`${nth(10)} .button`);
  const sent = [...[names[0], names[3]].map((name) => ({ type: "install", package: name })), { type: "install", package: "setuptools", restart: true }];
  await expectValue(view, "window.sent", sent);
}

// Stands in for matplotlib, which python3 may lack. Drawing takes a while, so that figures reach the page one by one.
const PLOTS = `import sys
import time
import types

from pictures import Picture


class Figure:
    dpi = 100
    bbox_inches = None
    size = (8, 5)

    def get_size_inches(self):
        return self.size

    def set_size_inches(self, *size):
        self.size = size

    def savefig(self, file, format, **options):
        time.sleep(0.2)
        file.write(b'${svgOf(800, 500, "")}' if format == "svg" else Picture(800, 500)._repr_png_())


def plot(count=1):
    opened.update((number, Figure()) for number in range(1, count + 1))


opened = {}
pyplot = types.ModuleType("matplotlib.pyplot")
pyplot.get_fignums, pyplot.figure, pyplot.close = lambda: list(opened), opened.get, opened.pop
sys.modules["matplotlib.pyplot"] = pyplot
`;

const DIALOG = "dialog.dialog:modal";
const PATH_FIELD = `${DIALOG} > .field > input`;
const SIZE_FIELD = `${DIALOG} > .pin-size > .field > input`;
const PIN_OR_UNPIN = `${DIALOG} > .dialog-actions > .button-solid`;

/** A selector for `pin…` below the last of the outputs that are the nth child of the page, while no dialog is open. */
function pinButton(n: number): string {
  return `${nth(n)} > .output:last-child > .output-toolbar > .button:last-child`;
}

/** Replaces the text of a field. */
async function fill(view: Bun.WebView, field: string, text: string): Promise<void> {
  await view.evaluate(`((input) => (input.focus(), input.select()))(document.querySelector(${JSON.stringify(field)}))`);
  await view.type(text);
}

/** Throws unless the dialog is as wide as it should be, and under `pin…` or, without room there, at the window's bottom. */
async function expectDialogPlace(view: Bun.WebView): Promise<void> {
  await expectValue(view, `(() => {
    const button = ${box(".button:has(+ .dialog)")};
    const { left, top, right, bottom, width, height } = ${box(".dialog")};
    const wanted = Math.max(0, Math.min(button.bottom, innerHeight - height));
    return [width, Math.abs(right - button.right) <= 0.5, Math.abs(top - wanted) <= 0.5, left >= 0 && bottom <= innerHeight];
  })()`, [340, true, true, true]);
}

const MEANS = "species,petal_length\nsetosa,1.462\nversicolor,4.26\nvirginica,5.552\n";

/** A cell that shows the CSV `text` as a table, with frames.py in the project. */
function csv(text: string): string {
  return `from frames import DataFrame\n\nDataFrame(${JSON.stringify(text)})\n`;
}

/** Pins a figure, runs its cell, and leaves the dialog open beside pins that are up to date and one that isn't. */
async function showPins(view: Bun.WebView): Promise<void> {
  await resize(view, 1280, 880);
  await Bun.write(join(projectOf(view), "pictures.py"), PICTURES);
  await Bun.write(join(projectOf(view), "plots.py"), PLOTS);
  await Bun.write(join(projectOf(view), "frames.py"), FRAMES);
  const title = "Step 1: plot"; // a Jupytext title, which the marker keeps before the pin
  const cells = [
    `# %% ${title}\nfrom plots import plot\n\nplot()\n`,
    `# %% pin="figures/sepal-hist.png"\nplot()\n`,
    `# %% pin="tables/summary.csv"\n${csv(MEANS)}`,
  ];
  const project = await openNotebook(view, "pins.nb.py", cells.join("\n"));
  const expectPins = (freshness: string, pins: string): Promise<void> =>
    expectModeLine(view, "nb", "iris/pins.nb.py", freshness, pins, "uv · py3.12", "idle");
  const chip = (n: number): string => `${nth(n)} .output-toolbar > .button:first-child + .chip`;
  await sendOps(view, { type: "run", cellIds: ["c1", "c2", "c3"] });
  await expectPins("● 3 fresh", "⌖ 2 pins");
  await expectInFile(join(project, "figures/sepal-hist.png"), PNG_START);
  await expectInFile(join(project, "tables/summary.csv"), MEANS);
  await expectTexts(view, chip(2), []);
  await expectTexts(view, chip(4), ["● figures/sepal-hist.png · synced"]);
  await expectTexts(view, chip(6), ["● tables/summary.csv · synced"]);
  await expectToolbars(view, ["compare", "copy", "png", "pin…"], ["compare", "copy", "png", "pin…"], ["compare", "copy csv", "copy md", "save", "pin…"]);

  await view.click(pinButton(2));
  const parts = `[...document.querySelector("${DIALOG}").children].map((part) => part.textContent)`;
  const line = `writes: # %% ${title} pin=`;
  await expectValue(view, parts, [
    "Pin output to a file", "Path in project", "svgpngpdf", "Sizepx · 2× dpi", "Update on every run", `${line}"figures/cell-1.svg"`, "CancelPin",
  ]);
  await expectValue(view, `document.querySelector("${PATH_FIELD}:focus")?.value`, "figures/cell-1.svg");
  await expectValue(view, `(({ value, placeholder }) => [value, placeholder])(document.querySelector("${SIZE_FIELD}"))`, ["", "800 × 500"]);
  await expectValue(view, `document.querySelector("${DIALOG} input[type=checkbox]").checked`, true);
  await expectDialogPlace(view);
  const format = (n: number): string => `${DIALOG} .button[aria-pressed]:nth-child(${n})`;
  const pressed = `${DIALOG} [aria-pressed=true]`;
  await expectTexts(view, pressed, ["svg"]);
  await view.click(format(2));
  await expectTexts(view, pressed, ["png"]);
  await expectValue(view, `document.querySelector("${PATH_FIELD}").value`, "figures/cell-1.png");
  await expectTexts(view, ".dialog-command", [`${line}"figures/cell-1.png"`]);
  await view.click(format(1));
  await expectTexts(view, pressed, ["svg"]);
  for (const [path, formats] of [["", []], ["figures/.svg", []], ["figures/petal.PDF", ["pdf"]], ["figures/petal.svg", ["svg"]]] as const) {
    await fill(view, PATH_FIELD, path);
    if (path === "") await press(view, "Backspace");
    await expectTexts(view, pressed, formats);
    await expectTexts(view, `${PIN_OR_UNPIN}:enabled`, formats.length > 0 ? ["Pin"] : []);
    await expectTexts(view, ".dialog-command", [path === "" ? `writes: # %% ${title}` : `${line}"${path}"`]);
  }

  await press(view, "Enter");
  await expectTexts(view, "dialog", []);
  await expectTexts(view, ".button:focus", ["pin…"]);
  await expectInFile(join(project, "pins.nb.py"), `# %% ${title} pin="figures/petal.svg"\n${cells[0]!.slice(`# %% ${title}\n`.length)}`);
  await expectTexts(view, chip(2), ["◆ figures/petal.svg · stale"]);
  await expectPins("● 2 fresh ◆ 1 stale", "⌖ 3 pins · 1 stale");
  const petal = join(project, "figures/petal.svg");
  if (await Bun.file(petal).exists()) throw new Error("pinning wrote the file before the cell ran");

  await sendOps(view, { type: "run", cellIds: ["c1"] });
  await expectPins("● 1 fresh ◆ 2 order", "⌖ 3 pins");
  await expectTexts(view, chip(2), ["● figures/petal.svg · synced"]);
  await expectInFile(petal, svgOf(800, 500, ""));

  await sendOps(view, { type: "edit", cellId: "c3", source: csv(`${MEANS}mean,3.758\n`), version: 0 });
  await expectPins("● 1 fresh ◆ 1 stale ◆ 1 order", "⌖ 3 pins · 1 stale");
  await expectTexts(view, chip(6), ["◆ tables/summary.csv · stale"]);
  await expectStyle(view, chip(2), { color: "var(--ok)" });
  const compare = `${nth(2)} .output-toolbar > .button:first-child`;
  await expectTexts(view, compare, ["compare"]);
  await expectValue(view, `Math.round(${box(compare)}.left) === ${box(nth(2))}.left`, true);
  await expectValue(view, `${box(chip(2))}.left > ${box(compare)}.right`, true);
  await view.click(pinButton(2));
  await expectValue(view, `document.querySelector("${PATH_FIELD}:focus")?.value`, "figures/petal.svg");
  await expectDialogPlace(view);
}

/** Shows what can go wrong with pins, unpins a cell, and leaves the dialog open. */
async function showPinStates(view: Bun.WebView): Promise<void> {
  await Bun.write(join(projectOf(view), "pictures.py"), PICTURES);
  await Bun.write(join(projectOf(view), "plots.py"), PLOTS);
  const cells = [
    `# %% pin="a.txt"\nfrom plots import plot\n`,
    `# %% pin="b.svg"\nprint("no figure")\n`,
    "# %%\nplot(2)\n",
    `# %% pin="c.svg" hide\nplot()\n`,
  ];
  const project = await openNotebook(view, "states.nb.py", cells.join("\n"));
  const file = join(project, "states.nb.py");
  await sendOps(view, { type: "run", cellIds: ["c1", "c2", "c3", "c4"] });
  await expectModeLine(view, "nb", "iris/states.nb.py", "● 4 fresh", "⌖ 3 pins · 1 stale", "uv · py3.12", "idle");
  const notices = [
    "cell 1 · nb can't pin to a.txt. Pin to a .svg, .png, .pdf or .csv file.",
    "cell 2 · b.svg was not written, because the cell shows no figure. Show one, or change its pin.",
  ];
  await expectTexts(view, ".toast", notices);

  const [two, pinned] = [5, 7]; // where the outputs of the last two cells are
  await expectToolbars(view, ["compare", "copy", "png"], ["compare", "copy", "png", "pin…"], ["compare", "copy", "png", "pin…"]);
  await scrollAndClick(view, pinButton(two));
  await fill(view, SIZE_FIELD, "big");
  await expectTexts(view, `${PIN_OR_UNPIN}:disabled`, ["Pin"]);
  await expectStyle(view, PIN_OR_UNPIN, { "background-color": "transparent", color: "var(--fg-dim)" });
  await press(view, "Enter");
  await expectTexts(view, `${PIN_OR_UNPIN}:disabled`, ["Pin"]);
  await resize(view, 1280, 480); // so low that the dialog has to move up when its line wraps
  await fill(view, SIZE_FIELD, "640 × 480");
  const markerOf = (path: string): string => `# %% pin="${path}" pin-size="640x480"`;
  for (const path of ["figures/cell-4.svg", `figures/${"long".repeat(20)}.svg`, "figures/cell-4.svg"]) {
    await fill(view, PATH_FIELD, path);
    await expectTexts(view, ".dialog-command", [`writes: ${markerOf(path)}`]);
    await expectValue(view, `(({ scrollWidth, clientWidth }) => scrollWidth - clientWidth)(document.querySelector(".dialog-command"))`, 0);
    await expectDialogPlace(view);
  }
  await resize(view, 1280);
  const marker = markerOf("figures/cell-4.svg");
  await press(view, "Enter");
  await expectInFile(file, `\n${marker}\nplot(2)\n`);
  await expectTexts(view, `${nth(two)} .chip`, ["◆ figures/cell-4.svg · stale"]);

  const saved = await Bun.file(file).text();
  await scrollAndClick(view, pinButton(two));
  await expectValue(view, `document.querySelector("${SIZE_FIELD}").value`, "640x480");
  await fill(view, PATH_FIELD, "../a.svg");
  await view.click(PIN_OR_UNPIN);
  await expectTexts(view, ".toast", ["../a.svg is outside the project folder. Pin to a file in it.", ...notices]);
  await expectNoSave(file, saved);

  for (const close of ["Escape", "Cancel"]) {
    await scrollAndClick(view, pinButton(pinned));
    await fill(view, PATH_FIELD, "figures/other.png");
    await (close === "Escape" ? press(view, "Escape") : view.click(`${DIALOG} > .dialog-actions > .button-outline`));
    await expectTexts(view, "dialog", []);
    await expectTexts(view, ".button:focus", ["pin…"]);
  }
  await expectNoSave(file, saved);

  await scrollAndClick(view, pinButton(pinned));
  await expectTexts(view, ".dialog-command", [`writes: # %% pin="c.svg" hide`]);
  await view.click(`${DIALOG} input[type=checkbox]`);
  await expectTexts(view, ".dialog-command", ["writes: # %% hide"]);
  await expectTexts(view, PIN_OR_UNPIN, ["Unpin"]);
  await view.click(PIN_OR_UNPIN);
  await expectInFile(file, "\n# %% hide\nplot()\n");
  await expectTexts(view, `${nth(pinned)} .chip`, []);
  await expectInFile(join(project, "c.svg"), "<svg");

  await scrollAndClick(view, pinButton(pinned));
  await expectValue(view, `document.querySelector("${PATH_FIELD}").value`, "figures/cell-5.svg"); // as the cell above has cell-4
  await view.click(`${DIALOG} input[type=checkbox]`);
  await expectTexts(view, `${PIN_OR_UNPIN}:disabled`, ["Unpin"]); // nothing is pinned any more
  await resize(view, 420);
  await expectDialogPlace(view);
  await expectNoSidewaysScroll(view, ".document");
  await resize(view, 1280);
  await expectDialogPlace(view);
  await press(view, "Escape");
  await scrollAndClick(view, pinButton(two));
  await expectDialogPlace(view);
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
  // A mode line hides what doesn't fit, so a long notebook could squeeze it to nothing.
  await expectStyle(view, ".shell > footer.mode-line", { "flex-shrink": "0" });

  await view.navigate(new URL("/test/gallery.html", view.url).href);
  await waitFor(view, `document.querySelector(".minibuffer") !== null`, ".minibuffer");
  await view.evaluate("document.fonts.ready.then(() => true)");
  await expectTexts(view, `${COMBOBOX}:focus`, [""]);
  await expectTexts(view, SELECTED, ["Plot histogram of petal_length"]);

  await useButtons(view);
  await useChipsAndToast(view);
  await useField(view);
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

async function useField(view: Bun.WebView): Promise<void> {
  await expectStyle(view, ".button[aria-pressed=true]", { "background-color": "var(--bg-accent)", color: "var(--fg)", border: "1px solid var(--fg)" });
  await expectStyle(view, ".button[aria-pressed=false]", { "background-color": "transparent", border: "1px solid var(--border)" });
  const input = ".field > input";
  await expectValue(view, `document.querySelector("${input}").labels[0].textContent`, "Path in project");
  await expectStyle(view, ".field", { color: "var(--fg-dim)", "font-size": "var(--size-small)" });
  await expectStyle(view, input, {
    color: "var(--fg)", "background-color": "var(--bg)", border: "1px solid var(--border)", "border-radius": "var(--radius-control)",
    "font-family": "var(--font-code)", "font-size": "var(--size-code)",
  });
  await view.evaluate(`document.querySelector("${input}").focus()`);
  await expectStyle(view, `${input}:focus-visible`, { outline: "1.5px solid var(--accent)" });
  await fill(view, input, "figures/petal.png");
  const enter = (init = ""): string =>
    `document.querySelector("${input}").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ${init} }))`;
  await expectValue(view, enter("isComposing: true"), true);
  await expectTexts(view, ".toast", ["re-ran 1 cell · 0.6s"]);
  await expectValue(view, enter(), false); // or it would click the button that gets focus
  await expectTexts(view, ".toast", ["entered · figures/petal.png"]);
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
  await expectStyle(view, "[role=option]:nth-child(3) > .minibuffer-option-keys", { "font-family": "var(--font-code)" });
  await expectStyle(view, "[role=option]:nth-child(1) > .minibuffer-option-hint", { "font-family": "var(--font-ui)" });

  await expectModeLine(view, "nb", "iris.nb.py", "● 3 fresh ◆ 1 stale", "uv · py3.12", "idle");
  await expectTexts(view, "footer.mode-line > .mode-line-left:first-child > span", ["nb", "iris.nb.py", "● 3 fresh ◆ 1 stale"]);
  await expectFlushRight(view);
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
  // Or this Escape would also close what the menu is in.
  await expectValue(view, `(() => {
    let reached = false;
    document.body.addEventListener("keydown", () => (reached = true), { once: true });
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    return [document.querySelector(".menu-item").dispatchEvent(escape), reached];
  })()`, [false, false]);
  await expectTexts(view, ".menu", []);
  await view.click(COLUMN);
  await view.click(".menu-item:nth-child(2)");
  await expectTexts(view, ".toast", ["selected · Plot against column…"]);
  await view.click(COLUMN);
  await press(view, "ArrowDown", "ArrowDown", "Enter");
  await expectTexts(view, ".toast", ["selected · Sort · Filter…"]);
  await expectTexts(view, ".button:focus", ["petal_length ▾"]);
  // Focus that left the menu stays where it went.
  await view.click(COLUMN);
  await view.click(COMBOBOX);
  await view.click(".menu-item:nth-child(1)");
  await expectTexts(view, ".toast", ["selected · Plot histogram"]);
  await expectTexts(view, `${COMBOBOX}:focus`, [""]);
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
    width: "var(--dialog-width)",
  });
  await expectStyle(view, ".dialog-command", { "font-family": "var(--font-code)", "background-color": "var(--bg-dim)" });
  // A dialog taller than the window must not squeeze it.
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

// CDP's modifier bits. ⌘ is Meta on macOS and Control elsewhere, as the app reads it.
const MOD = process.platform === "darwin" ? 4 : 2;
const SHIFT = 8;

/**
 * Presses ⌘ and a letter's key, with Shift if `shift`, on a layout where it types `typed`, held for `repeats` auto-repeats.
 * Like `pressUndo`, as `view.press` sends no key code.
 */
async function pressChord(view: Bun.WebView, letter: string, shift = false, typed = shift ? letter.toUpperCase() : letter, repeats = 0): Promise<void> {
  const upper = letter.toUpperCase();
  const key = { key: typed, code: `Key${upper}`, windowsVirtualKeyCode: upper.charCodeAt(0), modifiers: MOD | (shift ? SHIFT : 0) };
  await view.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", ...key });
  for (let i = 0; i < repeats; i++) await view.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", autoRepeat: true, ...key });
  await view.cdp("Input.dispatchKeyEvent", { type: "keyUp", ...key });
}

async function pressShiftEnter(view: Bun.WebView): Promise<void> {
  await view.press("Enter", { modifiers: ["Shift"] });
}

/** Presses ⌘ and a key that names no letter, with Shift if `shift`. */
async function pressWithMod(view: Bun.WebView, key: "Enter" | "ArrowUp" | "ArrowDown" | "Backspace", shift = false): Promise<void> {
  await view.press(key, { modifiers: [process.platform === "darwin" ? "Meta" : "Control", ...(shift ? (["Shift"] as const) : [])] });
}

const PALETTE = ["a = 1", "from pictures import Picture\n\nPicture(480, 320)", "b = 2"] as const;

/** The text of a notebook of these code cells, as `runCells` writes it. */
function notebookOf(...sources: readonly string[]): string {
  return sources.map((source) => `# %%\n${source}\n`).join("\n");
}

/** Opens palette.nb.py, runs its cells, of which the second shows an image, and waits for its `pin…`. Returns the file. */
async function openPalette(view: Bun.WebView): Promise<string> {
  await Bun.write(join(projectOf(view), "pictures.py"), PICTURES);
  await runCells(view, "palette.nb.py", ...PALETTE);
  await waitFor(view, `document.querySelector(${JSON.stringify(pinOf("c2"))}) !== null`, "cell 2's pin…");
  return join(projectOf(view), "palette.nb.py");
}

/** Selectors for a code cell, its editor and the last `pin…` of its outputs. */
function cellOf(id: string): string {
  return `.cell-code[data-cell="${id}"]`;
}
function editorOf(id: string): string {
  return `${cellOf(id)} .cm-content`;
}
function pinOf(id: string): string {
  return `.outputs[data-cell="${id}"] .output:last-child [aria-haspopup=dialog]`;
}

/** Throws unless the first element that matches `selector` has focus. */
async function expectFocus(view: Bun.WebView, selector: string): Promise<void> {
  await expectValue(view, `document.activeElement === document.querySelector(${JSON.stringify(selector)})`, true);
}

/** Throws unless `read` gives `expected` for the file at `path` within 2 s. */
async function expectFile(path: string, read: (text: string) => unknown, expected: unknown): Promise<void> {
  const deadline = performance.now() + 2_000;
  for (;;) {
    const found = read(await Bun.file(path).text());
    if (Bun.deepEquals(found, expected)) return;
    if (performance.now() > deadline) throw new Error(`${path} gives ${JSON.stringify(found)}, not ${JSON.stringify(expected)}`);
    await Bun.sleep(50);
  }
}

const OPTION_LABELS = ".minibuffer [role=option] > :first-child";
const NO_CELL = ["Run all cells", "Insert code cell below", "Restore from file history…", "Interrupt kernel", "Restart kernel"];
const KERNEL_STATE = `[...document.querySelectorAll(".mode-line > span")].at(-2).textContent.trim()`;

/** Throws unless the minibuffer has its parts in order at the window's bottom, with its combobox focused and empty. */
async function expectMinibuffer(view: Bun.WebView): Promise<void> {
  await expectValue(view, `document.querySelector("${COMBOBOX}:focus")?.value`, "");
  await expectTexts(view, ".echo-area", []);
  const parts = `[...document.querySelector(".shell > .minibuffer:last-child").children].map((part) => part.localName + "." + part.className)`;
  await expectValue(view, parts, ["div.minibuffer-completions", "footer.mode-line", "div.minibuffer-input"]);
  await expectValue(view, `${box(".minibuffer-input")}.bottom === innerHeight`, true);
}

/** Opens the minibuffer on each kind of place, then checks its looks in a low and a narrow window, and leaves it open on cell 2. */
async function showMinibuffer(view: Bun.WebView): Promise<void> {
  await openPalette(view);
  await expectValue(view, `[...document.querySelector(".echo-area").children].map((child) => child.localName + "." + child.className)`, ["p.echo-hints"]);
  await expectTexts(view, ".echo-hints > span", ["⌘K commands", "⌘B files", "⇧↵ run"]);
  await expectStyle(view, ".echo-hints", { color: "var(--fg-dim)", "font-size": "var(--size-small)" });
  await expectModeLineAtBottom(view);

  const toggle = SWITCH_FROM[await shownTheme(view)];
  await view.click(cellOf("c2"));
  await pressChord(view, "k");
  await expectMinibuffer(view);
  await expectTexts(view, ".minibuffer-completions > .minibuffer-acting-on:first-child", ["ACTING ON · cell 2"]);
  const labels = [
    "Run cell", "Run cell and go to next", "Run all cells", "Insert code cell below", "Insert code cell above", "Switch cell to markdown",
    "Delete cell", "Move cell up", "Move cell down", "Pin output to file…", "Compare output versions", "Show help", "Restore from file history…",
    "Interrupt kernel", "Restart kernel", "Show sidebar", toggle,
  ];
  await expectTexts(view, OPTION_LABELS, labels);
  await expectTexts(view, ".minibuffer [role=option] > :last-child", [
    "Run cell", "⇧↵", "Run all cells", "⌘↵", "⌘⇧↵", "⌘⇧M", "⌘⇧⌫", "⌘⇧↑", "⌘⇧↓", "⌘⇧P", "⌘⇧H", "⌘I", "Restore from file history…", "Interrupt kernel",
    "loses variables", "⌘B", "⌘⇧T",
  ]);
  const small = { "font-size": "var(--size-small)" };
  await expectStyle(view, "[aria-selected=false] > .minibuffer-option-keys", { color: "var(--fg-dim)", ...small });
  await press(view, "ArrowDown"); // the first option with keys
  await expectStyle(view, "[aria-selected=true] > .minibuffer-option-keys", { "font-family": "var(--font-code)", color: "var(--fg)", ...small });
  await expectStyle(view, ".minibuffer-option-hint", { "font-family": "var(--font-ui)", color: "var(--fg-dim)", ...small });

  await press(view, "Escape");
  await expectTexts(view, ".minibuffer", []);
  await expectTexts(view, ".echo-hints > span", ["⌘K commands", "⌘B files", "⇧↵ run"]);
  await expectFocus(view, editorOf("c2"));
  // On a Russian layout the K key types л.
  await pressChord(view, "k", false, "л");
  await expectMinibuffer(view);
  await press(view, "Escape");
  await expectFocus(view, editorOf("c2"));

  // Focus that left the minibuffer stays where it went, and the minibuffer still acts on the cell it opened on.
  await pressChord(view, "k");
  await scrollAndClick(view, cellOf("c3"));
  await expectFocus(view, editorOf("c3"));
  await pressChord(view, "k");
  await expectTexts(view, `${COMBOBOX}:focus`, [""]);
  await expectTexts(view, ".minibuffer-acting-on", ["ACTING ON · cell 2"]);
  await scrollAndClick(view, cellOf("c3"));
  await view.click(".minibuffer [role=option]:first-child");
  await expectTexts(view, ".minibuffer", []);
  await expectFocus(view, editorOf("c3"));
  await pressChord(view, "k");
  await scrollAndClick(view, cellOf("c1"));
  await pressShiftEnter(view);
  await expectTexts(view, ".minibuffer", []);
  await expectFocus(view, editorOf("c2"));

  await expectValue(view, KERNEL_STATE, "idle", 10_000);
  await waitFor(view, `document.querySelector(${JSON.stringify(pinOf("c2"))}) !== null`, "cell 2's pin… after its run");
  await view.evaluate(`document.querySelector(${JSON.stringify(pinOf("c2"))}).focus()`);
  await pressChord(view, "k");
  await expectTexts(view, ".minibuffer-acting-on", ["ACTING ON · cell 2"]);
  await press(view, "Escape");
  await view.evaluate("document.activeElement.blur()");
  await pressChord(view, "k");
  await expectMinibuffer(view);
  await expectTexts(view, ".minibuffer-acting-on", []);
  await expectTexts(view, OPTION_LABELS, [...NO_CELL, "Show sidebar", toggle]);
  await press(view, "Escape");
  await pressChord(view, "p", true);
  await Bun.sleep(200);
  await expectTexts(view, "dialog", []);

  await scrollAndClick(view, pinOf("c2"));
  await waitFor(view, `document.querySelector("${PATH_FIELD}:focus") !== null`, "the pin dialog");
  await pressChord(view, "k");
  await Bun.sleep(200);
  await expectTexts(view, ".minibuffer", []);
  await expectTexts(view, `${DIALOG} h2`, ["Pin output to a file"]);
  await press(view, "Escape");
  await expectTexts(view, "dialog", []);

  await resize(view, 1280, 400);
  await view.evaluate(`document.querySelector(${JSON.stringify(editorOf("c2"))}).focus()`);
  await pressChord(view, "k");
  await expectMinibuffer(view);
  const completions = `document.querySelector(".minibuffer-completions")`;
  await expectValue(view, `${completions}.scrollHeight > ${completions}.clientHeight`, true);
  await press(view, "ArrowUp");
  await expectTexts(view, SELECTED, [toggle]);
  // Scrolling snaps to whole pixels and an option is 29.6px tall, so it may stick out by less than one.
  await expectValue(view, `(() => {
    const option = ${box("[role=option][aria-selected=true]")};
    const list = ${box(".minibuffer-completions")};
    return option.top > list.top - 1 && option.bottom < list.bottom + 1;
  })()`, true);
  await press(view, "Escape");
  await resize(view, 1280);

  await resize(view, 360);
  await view.evaluate(`document.querySelector(${JSON.stringify(editorOf("c2"))}).focus()`);
  await pressChord(view, "k");
  await expectMinibuffer(view);
  const sameHeights = `[...document.querySelectorAll("[role=option]")].map((option) => option.getBoundingClientRect().height).every((height, _, [first]) => height === first)`;
  await expectValue(view, sameHeights, true);
  // The second option is the first with keys.
  const label = `document.querySelectorAll("[role=option]")[1].querySelector(":scope > .minibuffer-option-label")`;
  const keys = `document.querySelectorAll("[role=option]")[1].querySelector(":scope > .minibuffer-option-keys")`;
  await expectValue(view, `${keys}.textContent`, "⇧↵");
  await view.evaluate(`${label}.textContent = "${"w".repeat(400)}"`);
  await expectValue(view, `${label}.scrollWidth > ${label}.clientWidth`, true);
  await expectValue(view, `${keys}.scrollWidth === ${keys}.clientWidth && ${keys}.getBoundingClientRect().right <= innerWidth`, true);
  await expectValue(view, sameHeights, true);
  // The hint is several pieces of text, so it is one line if they all share a top.
  await expectValue(view, `[".minibuffer-input > label", ".minibuffer-hint"].map((selector) => {
    const text = document.createRange();
    text.selectNodeContents(document.querySelector(selector));
    return new Set([...text.getClientRects()].map((rect) => Math.round(rect.top))).size;
  })`, [1, 1]);
  await expectNoSidewaysScroll(view, ".minibuffer");
  await expectNoSidewaysScroll(view, "html");
  await press(view, "Escape");
  await resize(view, 1280);

  await view.evaluate(SCROLL_TO_START);
  await view.click(cellOf("c2"));
  await pressChord(view, "k");
  await expectMinibuffer(view);
}

const SAVED = ["import pandas as pd", 'df = pd.read_csv("data/iris.csv")', "df.describe()", 'df.groupby("species").mean()'];
const SAVED_LABEL = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/;

/** Opens the file history of a notebook without one, restores an older version of another, and leaves the list of its versions open. */
async function showFileHistory(view: Bun.WebView): Promise<void> {
  const openVersions = async (): Promise<void> => {
    await pressChord(view, "k");
    await view.type("file history");
    await expectTexts(view, OPTION_LABELS, ["Restore from file history…"]);
    await press(view, "Enter");
    await expectMinibuffer(view);
  };
  const project = await openNotebook(view, "saved.nb.py", notebookOf(...SAVED));
  await view.click(cellOf("c1"));
  await openVersions();
  await expectTexts(view, ".minibuffer-acting-on", ["ACTING ON · saved.nb.py"]);
  await expectTexts(view, ".minibuffer [role=option] > *", ["No saved versions yet", "nb keeps one as it saves an edit"]);
  await press(view, "Escape");
  await expectFocus(view, editorOf("c1"));

  // As saves this morning would have kept them.
  const kept = [notebookOf(...SAVED.slice(0, 2)), notebookOf(...SAVED.slice(0, 3))];
  {
    using db = new Database(join(project, ".nb", "nb.db"));
    kept.forEach((text, i) => {
      db.run("INSERT INTO file_history (path, saved_at, hash, content) VALUES ('saved.nb.py', ?, 'h', ?)", [new Date(2026, 11, 11, 9, 14 + 6 * i, 5).getTime(), text]);
    });
  }
  await openVersions();
  await expectTexts(view, OPTION_LABELS, ["2026-12-11 09:20:05", "2026-12-11 09:14:05"]);
  await expectTexts(view, ".minibuffer-option-hint", ["latest"]);
  await expectTexts(view, SELECTED, ["2026-12-11 09:20:05"]);
  await press(view, "ArrowDown");
  await press(view, "Enter");
  await expectTexts(view, ".minibuffer", []);
  await expectCode(view, ".document > .cell-code", SAVED.slice(0, 2));
  await expectFile(join(project, "saved.nb.py"), (text) => text, kept[0]);
  await expectFocus(view, editorOf("c1"));

  // The text that the restore replaced, then the restored one.
  await openVersions();
  const labels = `[...document.querySelectorAll(${JSON.stringify(OPTION_LABELS)})].map((label) => label.textContent)`;
  await expectValue(view, `${labels}.slice(2)`, ["2026-12-11 09:20:05", "2026-12-11 09:14:05"]);
  await expectValue(view, `${labels}.slice(0, 2).every((label) => ${SAVED_LABEL}.test(label))`, true);
}

/** Keeps in `window.sent` each op that the page sends from now on. Needs KEEP_SOCKET. */
const KEEP_SENT = `(() => {
  window.sent = [];
  const send = window.nbSocket.send.bind(window.nbSocket);
  window.nbSocket.send = (message) => (window.sent.push(JSON.parse(message)), send(message));
  return true;
})()`;

/** Runs each command, by its keys or from the minibuffer, and checks where focus goes and what reaches the file and the kernel. */
async function useCommands(view: Bun.WebView): Promise<void> {
  await view.cdp("Page.addScriptToEvaluateOnNewDocument", { source: KEEP_SOCKET });
  const file = await openPalette(view);
  await view.evaluate(KEEP_SENT);
  const command = async (query: string): Promise<void> => {
    await pressChord(view, "k");
    await view.type(query);
    await press(view, "Enter");
  };

  await view.click(cellOf("c2"));
  await pressShiftEnter(view);
  await expectValue(view, "window.sent.at(-1)", { type: "run", cellIds: ["c2"] });
  await expectValue(view, `window.sent.some(({ type }) => type === "edit")`, false);
  await expectCode(view, cellOf("c2"), [PALETTE[1]]);
  await expectFocus(view, editorOf("c3"));
  await expectValue(view, KERNEL_STATE, "idle", 10_000);

  await view.click(cellOf("c2"));
  await pressChord(view, "k");
  await view.type("move");
  await expectTexts(view, ".minibuffer-hint", ["2 matches · ↑↓ · ↵ run · esc"]);
  await press(view, "Enter");
  const moved = [PALETTE[1], PALETTE[0], PALETTE[2]];
  await expectCode(view, ".document > .cell-code", moved);
  await expectFile(file, (text) => text, notebookOf(...moved));
  await expectFocus(view, editorOf("c2"));
  await command("move cell down");
  await expectCode(view, ".document > .cell-code", PALETTE);
  await expectFile(file, (text) => text, notebookOf(...PALETTE));
  await expectFocus(view, editorOf("c2"));
  // Without moveBefore, as in a browser that lacks it, Preact moves cell 2 up with insertBefore, which takes its focus.
  await view.evaluate("delete Element.prototype.moveBefore");
  await command("move cell up");
  await expectCode(view, ".document > .cell-code", moved);
  await expectFocus(view, editorOf("c2"));
  await command("move cell down");
  await expectFile(file, (text) => text, notebookOf(...PALETTE));
  await expectFocus(view, editorOf("c2"));
  // By keys, which select nothing in the editor.
  await pressWithMod(view, "ArrowUp", true);
  await expectCode(view, ".document > .cell-code", moved);
  await expectFile(file, (text) => text, notebookOf(...moved));
  await expectFocus(view, editorOf("c2"));
  await expectValue(view, "getSelection().isCollapsed", true);
  await pressWithMod(view, "ArrowDown", true);
  await expectCode(view, ".document > .cell-code", PALETTE);
  await expectFile(file, (text) => text, notebookOf(...PALETTE));
  await expectFocus(view, editorOf("c2"));

  await waitFor(view, `document.querySelector(${JSON.stringify(pinOf("c2"))}) !== null`, "cell 2's pin…");
  await pressChord(view, "p", true);
  await expectValue(view, `document.querySelector("${PATH_FIELD}:focus")?.value`, "figures/cell-2.png");
  await press(view, "Escape");
  await expectTexts(view, ".button:focus", ["pin…"]);
  await expectFocus(view, pinOf("c2"));
  // Russian types З on Shift+P, and Arabic types the sign ؛.
  for (const typed of ["З", "؛"]) {
    await pressChord(view, "p", true, typed);
    await expectValue(view, `document.querySelector("${PATH_FIELD}:focus")?.value`, "figures/cell-2.png");
    await press(view, "Escape");
    await expectFocus(view, pinOf("c2"));
  }

  await view.click(cellOf("c2"));
  await command("pin");
  await expectValue(view, `document.querySelector("${PATH_FIELD}:focus")?.value`, "figures/cell-2.png");
  await press(view, "Escape");
  await expectFocus(view, pinOf("c2"));
  // The run replaces the outputs that hold the focused `pin…`. `Run cell` runs in place.
  await view.evaluate("(window.focused = document.activeElement, true)");
  await command("run cell");
  await expectValue(view, "window.sent.at(-1)", { type: "run", cellIds: ["c2"] });
  await waitFor(view, `!window.focused.isConnected && document.querySelector(${JSON.stringify(pinOf("c2"))}) !== null`, "cell 2's new outputs");
  await expectValue(view, KERNEL_STATE, "idle", 10_000);
  await expectFocus(view, editorOf("c2"));
  // So does another client's run, and the page stays where it was, though cell 2's editor is out of sight.
  // The padding keeps the run's empty outputs from pulling the page up.
  await view.evaluate(`document.querySelector(".document").style.paddingBottom = "100vh"`);
  await view.evaluate(`(window.focused = document.querySelector(${JSON.stringify(pinOf("c2"))}), window.focused.focus(), true)`);
  await view.evaluate(`${SCROLL_TOP} += ${box(pinOf("c2"))}.top - ${box(".document")}.top`);
  await expectValue(view, `${box(editorOf("c2"))}.bottom < ${box(".document")}.top`, true);
  const scrollTop = await view.evaluate<number>(SCROLL_TOP);
  await sendOps(view, { type: "run", cellIds: ["c2"] });
  await waitFor(view, `!window.focused.isConnected && document.querySelector(${JSON.stringify(pinOf("c2"))}) !== null`, "cell 2's new outputs");
  await expectValue(view, KERNEL_STATE, "idle", 10_000);
  await expectFocus(view, editorOf("c2"));
  await expectValue(view, SCROLL_TOP, scrollTop);
  await view.evaluate(`document.querySelector(".document").style.paddingBottom = ""`);

  await view.click(cellOf("c2"));
  const kept = await Bun.file(file).text();
  await command("insert");
  await expectCode(view, ".document > .cell-code", [PALETTE[0], PALETTE[1], "", PALETTE[2]]);
  await expectFile(file, (text) => text.match(/^# %%/gm)?.length, 4);
  await expectValue(view, `document.activeElement === document.querySelectorAll(".document > .cell-code")[2].querySelector(".cm-content")`, true);
  await command("delete");
  await expectCode(view, ".document > .cell-code", PALETTE);
  await expectFile(file, (text) => text, kept);
  await expectFocus(view, editorOf("c3"));

  // The minibuffer gives focus back to the entry's `promote ↑` before it promotes the entry, and focus goes on into its cell.
  await view.evaluate(`(window.nbSocket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    if (message.type === "scratch") window.entry = message.entries.at(-1).id;
  }), true)`);
  await sendOps(view, { type: "scratch", source: "c = 3\n" });
  await waitFor(view, `document.querySelector(".scratch") !== null`, "the scratch section");
  await view.click(".scratch > summary");
  await view.evaluate(`document.querySelector(".scratch .button").focus()`);
  await command("promote");
  await expectCode(view, ".document > .cell-code", [...PALETTE, "c = 3"]);
  await expectFile(file, (text) => text.endsWith("\n# %%\nc = 3\n"), true);
  await expectTexts(view, ".scratch", []);
  await expectCellInView(view, 3);
  // So does another window's promote.
  await sendOps(view, { type: "scratch", source: "d = 4\n" });
  await waitFor(view, `document.querySelector(".scratch") !== null`, "the scratch section");
  await view.click(".scratch > summary");
  await view.evaluate(`document.querySelector(".scratch .button").focus()`);
  await sendOps(view, { type: "promote", entryId: await view.evaluate<string>("window.entry") });
  await expectCode(view, ".document > .cell-code", [...PALETTE, "c = 3", "d = 4"]);
  await expectTexts(view, ".scratch", []);
  await expectCellInView(view, 4);

  await sendOps(view, { type: "scratch", source: "import time\ntime.sleep(600)\n" });
  await expectValue(view, KERNEL_STATE, "busy", 10_000);
  await command("interrupt");
  await expectValue(view, "window.sent.at(-1)", { type: "interrupt" });
  await expectValue(view, KERNEL_STATE, "idle", 10_000);

  await command("restart");
  await expectValue(view, "window.sent.at(-1)", { type: "restart" });
  const restarted = "The kernel was restarted, so variables and imports from earlier runs are gone.";
  await expectValue(view, `[...document.querySelectorAll(".toast")].map((toast) => toast.textContent)`, [restarted], 10_000);
  await expectValue(view, KERNEL_STATE, "idle");
}

const REPORT = `# %% [md]
# # Iris

# %% [md]
# Petal sizes of three species.

# %%
import pandas as pd
fig = pd.read_csv("data/iris.csv").plot.scatter(x="petal_length", y="petal_width")

# %% [md]
# Petals grow together.
`;

const KINDS = `[...document.querySelectorAll(".document > .cell")].map((cell) => cell.classList.contains("cell-prose") ? "md" : "code")`;

/** An expression for the nth element, from 0, that matches `selector`. */
function nthOf(selector: string, n: number): string {
  return `document.querySelectorAll(${JSON.stringify(selector)})[${n}]`;
}

/** Throws unless focus is in the editor of the nth element, from 0, that matches `selector`. */
async function expectFocusIn(view: Bun.WebView, selector: string, n: number): Promise<void> {
  await expectValue(view, `document.activeElement === ${nthOf(selector, n)}?.querySelector(".cm-content")`, true);
}

/** Throws unless the nth markdown cell, from 0, is rendered and has focus. */
async function expectProseFocus(view: Bun.WebView, n: number): Promise<void> {
  const cell = nthOf(".cell-prose", n);
  await expectValue(view, `document.activeElement === ${cell} && ${cell}.querySelector(":scope > .prose") !== null`, true);
}

/** Throws unless the editor of the nth cell, from 0, shows these lines. */
async function expectLines(view: Bun.WebView, n: number, lines: readonly string[]): Promise<void> {
  await expectValue(view, `[...${nthOf(".document > .cell", n)}.querySelectorAll(".cm-line")].map((line) => line.textContent)`, lines);
}

const HEADING = `${nthOf(".cell-prose", 0)}.querySelector(":scope > .prose > h1")?.textContent`;

/** Writes a report from an empty notebook with keys only, then moves, deletes and switches its cells, and leaves it as it was written. */
async function writeReport(view: Bun.WebView): Promise<void> {
  await view.cdp("Page.addScriptToEvaluateOnNewDocument", { source: KEEP_SOCKET });
  const file = join(await openNotebook(view, "report.nb.py", ""), "report.nb.py");
  await expectTexts(view, ".cell", []);
  await view.evaluate(KEEP_SENT);

  await pressWithMod(view, "Enter");
  await expectValue(view, KINDS, ["code"]);
  await expectFocusIn(view, ".cell-code", 0);
  await pressChord(view, "m", true);
  await expectValue(view, KINDS, ["md"]);
  await expectFocusIn(view, ".cell-prose", 0);
  await view.type("# Iris");

  await pressWithMod(view, "Enter");
  await expectValue(view, KINDS, ["md", "code"]);
  await expectFocusIn(view, ".cell-code", 0);
  await pressChord(view, "m", true);
  await expectValue(view, KINDS, ["md", "md"]);
  await expectFocusIn(view, ".cell-prose", 1);
  await expectValue(view, HEADING, "Iris");
  await view.type("Petal sizes of three species.");

  await pressWithMod(view, "Enter");
  await expectValue(view, KINDS, ["md", "md", "code"]);
  await expectFocusIn(view, ".cell-code", 0);
  await view.type("import pandas as pd");
  await press(view, "Enter");
  await view.type('fig = pd.read_csv("data/iris.csv").plot.scatter(x="petal_length", y="petal_width")');

  await pressShiftEnter(view);
  await expectValue(view, `window.sent.slice(-2).map(({ type }) => type)`, ["run", "insert"]);
  const code = await view.evaluate<string>(`document.querySelector(".cell-code").dataset.cell`);
  await expectValue(view, "window.sent.at(-2)", { type: "run", cellIds: [code] });
  await expectValue(view, "window.sent.at(-1)", { type: "insert", after: code, kind: "code", source: "" });
  await expectValue(view, KINDS, ["md", "md", "code", "code"]);
  await expectFocusIn(view, ".cell-code", 1);
  await expectCellInView(view, 3);

  // The switch takes the typing that the server hasn't echoed, and leaves the caret after it.
  await view.type("Petals grow");
  await pressChord(view, "m", true);
  await expectValue(view, KINDS, ["md", "md", "code", "md"]);
  await expectFocusIn(view, ".cell-prose", 2);
  await view.type(" together.");
  await expectLines(view, 3, ["Petals grow together."]);

  await press(view, "Escape");
  await expectValue(view, KINDS, ["md", "md", "code", "md"]);
  await expectTexts(view, ".cell-prose h1", ["Iris"]);
  await expectValue(view, `document.querySelector(".outputs img.output-image") !== null`, true, 20_000);
  await expectFile(file, (text) => text, REPORT);

  await expectProseFocus(view, 2);
  await pressChord(view, "k");
  await expectTexts(view, ".minibuffer-acting-on", ["ACTING ON · markdown cell"]);
  const toggle = SWITCH_FROM[await shownTheme(view)];
  await expectTexts(view, OPTION_LABELS, [
    "Go to next cell", "Run all cells", "Insert code cell below", "Insert code cell above", "Switch cell to code", "Delete cell", "Move cell up",
    "Restore from file history…", "Interrupt kernel", "Restart kernel", "Show sidebar", toggle,
  ]);
  await expectTexts(view, ".minibuffer [role=option] > :last-child", [
    "⇧↵", "Run all cells", "⌘↵", "⌘⇧↵", "⌘⇧M", "⌘⇧⌫", "⌘⇧↑", "Restore from file history…", "Interrupt kernel", "loses variables", "⌘B", "⌘⇧T",
  ]);
  await press(view, "Escape");
  await expectProseFocus(view, 2);

  await pressWithMod(view, "ArrowUp", true);
  await expectValue(view, KINDS, ["md", "md", "md", "code"]);
  await expectProseFocus(view, 2);
  await expectFile(file, (text) => text.indexOf("# Petals grow") < text.indexOf("import pandas"), true);
  await pressWithMod(view, "ArrowDown", true);
  await expectFile(file, (text) => text, REPORT);
  await expectValue(view, KINDS, ["md", "md", "code", "md"]);
  await expectProseFocus(view, 2);

  await pressWithMod(view, "Enter", true);
  await expectValue(view, KINDS, ["md", "md", "code", "code", "md"]);
  await expectLines(view, 3, [""]);
  await expectFocusIn(view, ".cell-code", 1);
  await pressWithMod(view, "Backspace", true);
  await expectValue(view, KINDS, ["md", "md", "code", "md"]);
  await expectProseFocus(view, 2);
  await expectFile(file, (text) => text, REPORT);

  // ⇧↵ goes through markdown without running or opening it.
  await view.evaluate(`${nthOf(".cell-prose", 0)}.focus()`);
  await press(view, "Enter");
  await expectFocusIn(view, ".cell-prose", 0);
  const sent = await view.evaluate<number>("window.sent.length");
  await pressShiftEnter(view);
  await expectValue(view, HEADING, "Iris");
  await expectProseFocus(view, 1);
  await expectFile(file, (text) => text, REPORT);
  await pressShiftEnter(view);
  await expectFocusIn(view, ".cell-code", 0);
  await expectValue(view, "window.sent.length", sent);
  await pressShiftEnter(view);
  await expectValue(view, "window.sent.at(-1)", { type: "run", cellIds: [code] });
  await expectProseFocus(view, 2);
  await expectValue(view, KINDS, ["md", "md", "code", "md"]);

  // A heading switched to code and back.
  await view.evaluate(`${nthOf(".cell-prose", 0)}.focus()`);
  await pressChord(view, "m", true);
  await expectValue(view, KINDS, ["code", "md", "code", "md"]);
  await expectLines(view, 0, ["# Iris"]);
  await expectFocusIn(view, ".cell", 0);
  await view.type("!");
  await expectLines(view, 0, ["# Iris!"]);
  await press(view, "Backspace");
  await pressChord(view, "m", true);
  await expectValue(view, KINDS, ["md", "md", "code", "md"]);
  await expectFocusIn(view, ".cell", 0);
  await press(view, "Escape");
  await expectFile(file, (text) => text, REPORT);
  await expectTexts(view, ".cell-prose h1", ["Iris"]);
  await expectValue(view, `document.querySelector(".outputs img.output-image") !== null`, true);
  await expectValue(view, CHIPS, []); // the switch deleted a code cell above the run, but one that never ran
  await resize(view, 1280, 920); // so the shot has the closing paragraph below the plot
  await view.evaluate(SCROLL_TO_START);
}

/** Runs every code cell of iris.nb.py, which has no outputs yet, from the minibuffer, and leaves all three fresh. */
async function runAll(view: Bun.WebView): Promise<void> {
  await connected(view);
  await expectModeLine(view, "nb", "iris/iris.nb.py", "⌖ 1 pin", "uv · py3.12", "idle");
  await expectTexts(view, ".outputs, .var-hint", []);
  await pressChord(view, "k");
  await view.type("run all");
  await expectTexts(view, OPTION_LABELS, ["Run all cells"]);
  await press(view, "Enter");
  await expectModeLine(view, "nb", "iris/iris.nb.py", "● 3 fresh", "⌖ 1 pin", "uv · py3.12", "idle");
  // The first cell prints nothing, so its hint shows its run. The pin's cell is `hide`, which only exports read.
  await expectValue(view, `document.querySelector('${cellOf("c2")} .var-hint')?.textContent.startsWith("df · DataFrame")`, true);
  const outputs = `[...document.querySelectorAll(".outputs")].map((outputs) => [outputs.dataset.cell, outputs.querySelector(".output-table, img.output-image")?.className])`;
  await expectValue(view, outputs, [["c3", "output-table"], ["c4", "output-image"]], 10_000);
  await expectValue(view, CHIPS, []);
}

const HISTORY = ".history";
const STRIP = ".history-strip > .button";
const RESTORE = ".history-actions > .button-solid";
const PANE_IMAGES = `[...document.querySelectorAll(".history-pane img")].map((image) => image.clientHeight)`;

/** Throws unless the history view has its answer, and these versions in its strip, of which `selected` is pressed. */
async function expectStrip(view: Bun.WebView, count: number, selected: number): Promise<void> {
  await expectValue(view, `document.querySelector(${JSON.stringify(HISTORY)})?.getAttribute("aria-busy")`, "false", 10_000);
  const labels = `[...document.querySelectorAll(${JSON.stringify(STRIP)})].map((button, i, all) =>
    [button.getAttribute("aria-pressed"), i === all.length - 1 ? button.textContent : /^v\\d+ · \\d\\d:\\d\\d$/.test(button.textContent)])`;
  const expected = Array.from({ length: count }, (_, i) => [String(i === selected), i === count - 1 ? `v${count} · now` : true]);
  await expectValue(view, labels, expected);
}

/** Steps through a cell's three versions, restores one, and leaves the view open as in v2History. */
async function showHistory(view: Bun.WebView): Promise<void> {
  await view.cdp("Page.addScriptToEvaluateOnNewDocument", { source: KEEP_SOCKET });
  await resize(view, 1280, 820);
  await Bun.write(join(projectOf(view), "pictures.py"), PICTURES);
  const picture = (height: number): string => `from pictures import Picture\n\nPicture(480, ${height})`;
  await runCells(view, "history.nb.py", `for n in range(1, 81):\n    print("line", n)`, picture(320));
  await view.evaluate(KEEP_SENT);
  const image = `document.querySelector(".outputs[data-cell=c2] img")?.naturalHeight`;
  for (const height of [200, 120]) {
    await sendOps(view, { type: "edit", cellId: "c2", source: picture(height), version: 0 }, { type: "run", cellIds: ["c2"] });
    await expectValue(view, image, height, 10_000);
  }
  await expectModeLine(view, "nb", "iris/history.nb.py", "● 2 fresh", "uv · py3.12", "idle");
  await view.evaluate(`document.querySelector(${JSON.stringify(cellOf("c2"))}).scrollIntoView({ block: "center" })`);
  await view.evaluate(`(window.before = { top: ${SCROLL_TOP}, editors: [...document.querySelectorAll(".cm-editor")] }, true)`);
  await expectValue(view, "window.before.top > 0", true);

  const compare = `.outputs[data-cell="c2"] .output-toolbar > .button:first-child`;
  await expectToolbars(view, ["compare", "copy", "png", "pin…"]);
  await expectValue(view, `${box(compare)}.left === ${box(cellOf("c2"))}.left`, true);

  await view.click(compare);
  await expectValue(view, "window.sent.at(-1)", { type: "history", cellId: "c2" });
  await expectStrip(view, 3, 1);
  await expectValue(view, `[...document.querySelector(${JSON.stringify(HISTORY)}).children].map((part) => part.className)`, [
    "history-head", "history-strip", "history-panes", "history-diff", "history-actions",
  ]);
  await expectTexts(view, ".history-head > *", ["Output history", "from pictures import Picture", "3 versions"]);
  await expectStyle(view, ".history-head > h2", { "font-size": "var(--size-h3)", "font-weight": "600" });
  await expectStyle(view, ".history-head > code", { "font-family": "var(--font-code)" });
  await expectStyle(view, ".history-count", { color: "var(--fg-dim)" });
  await expectFocus(view, `${STRIP}[aria-pressed=true]`);
  await expectStyle(view, `${STRIP}:last-child`, { "border-top-color": "var(--keyword)" });
  await expectStyle(view, STRIP, { "background-color": "transparent" });
  await expectValue(view, `[...document.querySelectorAll(".history-label")].map((label) => label.textContent.split(" · ")[0])`, ["v2", "v3"]);
  await expectTexts(view, ".history-label-last", ["v3 · now"]);
  const label = { "font-family": "var(--font-code)", "font-size": "var(--size-small)" };
  await expectStyle(view, ".history-label-selected", { ...label, color: "var(--accent)" });
  await expectStyle(view, ".history-label-last", { ...label, color: "var(--keyword)" });
  await expectStyle(view, ".history-pane", { border: "1px solid var(--border)", "max-height": "var(--history-pane-height)" });
  await expectValue(view, PANE_IMAGES, [200, 120]);
  await expectValue(view, `new Set([...document.querySelectorAll(".history-pane")].map((pane) => pane.getBoundingClientRect().height)).size`, 1);
  await expectValue(view, `[...document.querySelectorAll(".history .output-toolbar")].map((toolbar) =>
    [...toolbar.children].map((part) => part.textContent))`, [["copy", "png"], ["copy", "png"]]);
  await expectValue(view, `[...document.querySelectorAll(".history-diff > p")].map((line) => [[...line.classList].at(-1), line.textContent])`, [
    ["history-diff-title", "source diff v2 → v3"],
    ["history-diff-same", "  from pictures import Picture"],
    ["history-diff-same", "  "],
    ["history-diff-removed", "- Picture(480, 200)"],
    ["history-diff-added", "+ Picture(480, 120)"],
  ]);
  await expectStyle(view, ".history-diff", { border: "1px solid var(--border)", "background-color": "transparent", "font-family": "var(--font-code)" });
  for (const [kind, color] of [["title", "--fg-dim"], ["same", "--fg"], ["removed", "--err"], ["added", "--ok"]]) {
    await expectStyle(view, `.history-diff-${kind}`, { color: `var(${color})` });
  }
  await expectTexts(view, `${RESTORE}:enabled`, ["Restore v2 code"]);
  await expectTexts(view, ".history .button-solid", ["Restore v2 code"]);
  await expectTexts(view, ".history-keys", ["←→ step · esc close"]);
  await expectStyle(view, ".history-keys", { color: "var(--fg-dim)" });
  await expectModeLine(view, "nb", "iris/history.nb.py", "history · cell 2", "● 2 fresh", "uv · py3.12", "idle");
  await expectValue(view, `document.querySelector(".document").inert`, true);
  await expectValue(view, `${box(".history")}.bottom === ${box(".mode-line")}.top`, true);
  await expectValue(view, `${box(".history-head")}.width`, 1120);

  await press(view, "ArrowLeft");
  await press(view, "ArrowLeft");
  await expectStrip(view, 3, 0);
  await expectFocus(view, `${STRIP}[aria-pressed=true]`);
  await expectValue(view, PANE_IMAGES, [320, 120]);
  await expectTexts(view, ".history-diff-title", ["source diff v1 → v3"]);
  await expectTexts(view, RESTORE, ["Restore v1 code"]);
  const copyInPane = ".history-pane .output-toolbar > .button:first-child";
  for (let presses = 0; !(await view.evaluate<boolean>(`document.activeElement === document.querySelector(${JSON.stringify(copyInPane)})`)); presses++) {
    if (presses === 4) throw new Error("Tab never reached copy in the left pane");
    await press(view, "Tab");
  }
  await press(view, "ArrowRight");
  await expectStrip(view, 3, 0);
  await expectFocus(view, copyInPane);
  await view.click(`${STRIP}:last-child`);
  await expectStrip(view, 3, 2);
  await expectStyle(view, `${STRIP}:last-child`, { "border-top-color": "var(--fg)" });
  await expectValue(view, `[...document.querySelectorAll(".history-diff-line")].map((line) => line.textContent.slice(0, 2))`, ["  ", "  ", "  "]);
  await expectTexts(view, `${RESTORE}:disabled`, ["Restore v3 code"]);

  await press(view, "Escape");
  await expectTexts(view, HISTORY, []);
  await expectFocus(view, compare);
  await expectValue(view, `${SCROLL_TOP} === window.before.top`, true);
  const sameEditors = `(() => {
    const editors = [...document.querySelectorAll(".cm-editor")];
    return editors.length === window.before.editors.length && editors.every((editor, i) => editor === window.before.editors[i]);
  })()`;
  await expectValue(view, sameEditors, true);
  await expectModeLine(view, "nb", "iris/history.nb.py", "● 2 fresh", "uv · py3.12", "idle");

  await view.evaluate(`document.querySelector(${JSON.stringify(editorOf("c2"))}).focus()`);
  await pressChord(view, "k");
  await view.type("compare");
  await press(view, "Enter");
  await expectStrip(view, 3, 1);
  await expectValue(view, "window.sent.at(-1)", { type: "history", cellId: "c2" });
  await view.click(`${STRIP}:first-child`);
  await view.click(RESTORE);
  await expectTexts(view, HISTORY, []);
  await expectValue(view, "window.sent.at(-1)", { type: "edit", cellId: "c2", source: `${picture(320)}\n`, version: 0 });
  await expectFile(join(projectOf(view), "history.nb.py"), (text) => text.endsWith(`# %%\n${picture(320)}\n`), true);
  await expectFocus(view, editorOf("c2"));
  await expectCode(view, cellOf("c2"), [picture(320)]);
  await expectValue(view, sameEditors, true);
  await Bun.sleep(500); // a run would have started
  await expectValue(view, "window.sent.map(({ type }) => type)", ["history", "history", "edit"]);
  await expectValue(view, KERNEL_STATE, "idle");
  await expectValue(view, image, 120);

  await pressChord(view, "h", true);
  await expectStrip(view, 3, 1);
  await expectTexts(view, ".history-count", ["3 versions"]);
  await expectTexts(view, `${RESTORE}:enabled`, ["Restore v2 code"]);
}

/** Opens the history of cells that never ran, ran once or ran before nb kept their code, and leaves the last one open. */
async function showHistoryStates(view: Bun.WebView): Promise<void> {
  const sources = ["x = 1", `print("once")`, "y = 2", "print(1)"];
  const project = await openNotebook(view, "versions.nb.py", notebookOf(...sources));
  const long = `print(2, "x" * 200)`; // a line wider than a pane
  await sendOps(view, { type: "run", cellIds: ["c2", "c3", "c4"] }, { type: "edit", cellId: "c4", source: `${long}\n`, version: 0 }, { type: "run", cellIds: ["c4"] });
  await expectModeLine(view, "nb", "iris/versions.nb.py", "● 3 fresh", "uv · py3.12", "idle");
  const open = async (id: string): Promise<void> => {
    await view.evaluate(`document.querySelector(${JSON.stringify(editorOf(id))}).focus()`);
    await pressChord(view, "h", true);
    await expectValue(view, `document.querySelector(${JSON.stringify(HISTORY)})?.getAttribute("aria-busy")`, "false", 10_000);
  };
  const close = async (id: string): Promise<void> => {
    await press(view, "Escape");
    await expectTexts(view, HISTORY, []);
    await expectFocus(view, editorOf(id));
  };

  await open("c1");
  await expectTexts(view, ".history-count", ["0 versions"]);
  await expectTexts(view, ".history > p", ["No output of this cell is kept. Run it to keep one."]);
  await expectValue(view, `document.querySelectorAll(".history > :not(.history-head, p)").length`, 0);
  await expectTexts(view, ".history .button", []);
  await close("c1");

  await open("c2");
  await expectStrip(view, 1, 0);
  await expectTexts(view, ".history-count", ["1 version"]);
  await expectFocus(view, `${STRIP}[aria-pressed=true]`);
  await expectTexts(view, ".history-label", ["v1 · now", "v1 · now"]);
  await expectTexts(view, ".history-pane .output-text", ["once", "once"]);
  await expectTexts(view, ".history .output-toolbar", []);
  await close("c2");

  await open("c3");
  await expectTexts(view, ".history-pane > *", ["no output", "no output"]);
  await expectStyle(view, ".history-none", { color: "var(--fg-dim)" });
  await close("c3");

  const db = new Database(join(project, ".nb", "nb.db"));
  db.run("UPDATE runs SET source = NULL WHERE source = 'print(1)\n'");
  db.close();
  await open("c4");
  await expectStrip(view, 2, 0);
  await expectTexts(view, ".history-diff > *", ["v1 was run before nb kept the code it ran."]);
  await expectTexts(view, `${RESTORE}:disabled`, ["Restore v1 code"]);
  await press(view, "ArrowRight");
  await expectTexts(view, ".history-diff-line", [`  ${long}`]);
  await expectTexts(view, `${RESTORE}:disabled`, ["Restore v2 code"]);
  await press(view, "ArrowLeft");

  const wide = `[...document.querySelectorAll(".history-pane, .history-pane *")].filter((part) => part.scrollWidth > part.clientWidth).length`;
  await expectTexts(view, ".history-pane .output-text", ["1", `2 ${"x".repeat(200)}`]);
  await expectValue(view, wide, 0);
  await resize(view, 420);
  await expectNoSidewaysScroll(view, HISTORY);
  await expectValue(view, wide, 0);
  await resize(view, 1280);
}

const DARK = `matchMedia("(prefers-color-scheme: dark)").matches`;
const BACKGROUNDS: Readonly<Record<Theme, string>> = { operandi: "#ffffff", vivendi: "#000000" };

/** Throws unless the page shows `theme`, in its colors and in the mode line. */
async function expectTheme(view: Bun.WebView, theme: Theme): Promise<void> {
  await expectValue(view, "document.documentElement.dataset.theme", theme);
  await expectStyle(view, "body", { "background-color": BACKGROUNDS[theme] });
  await expectValue(view, `document.querySelector(".mode-line").lastElementChild.textContent.trim()`, THEME_SEGMENTS[theme]);
}

/** Makes the system prefer `theme`, and gives the page time to hear of it. */
async function preferTheme(view: Bun.WebView, theme: Theme): Promise<void> {
  await emulate(view, theme);
  await expectValue(view, DARK, theme === "vivendi");
  await Bun.sleep(200);
}

/** Opens the minibuffer on cell 2 and leaves only the theme command listed. */
async function findThemeCommand(view: Bun.WebView, from: Theme): Promise<void> {
  await view.click(cellOf("c2"));
  await pressChord(view, "k");
  await view.type("theme");
  await expectTexts(view, ".minibuffer [role=option]", [`${SWITCH_FROM[from]}⌘⇧T`]);
}

/** Switches the theme by ⌘⇧T in a cell, then back from the minibuffer. A reload and the system keep each choice. Leaves the command listed. */
async function toggleTheme(view: Bun.WebView): Promise<void> {
  await connected(view);
  const system: Theme = (await view.evaluate<boolean>(DARK)) ? "vivendi" : "operandi";
  const other: Theme = system === "vivendi" ? "operandi" : "vivendi";
  await expectTheme(view, system);

  await view.click(cellOf("c2"));
  // Held: an odd number of repeats, so a switch on each would end on the system's theme.
  await view.evaluate(`window.repeats = 0, addEventListener("keydown", (event) => void (window.repeats += Number(event.repeat)), true)`);
  await pressChord(view, "t", true, "T", 3);
  await expectValue(view, "window.repeats", 3);
  await expectTheme(view, other);
  await expectFocus(view, editorOf("c2"));
  await view.navigate(view.url);
  await connected(view);
  await expectTheme(view, other);
  await preferTheme(view, other);
  await preferTheme(view, system);
  await expectTheme(view, other);

  await findThemeCommand(view, other);
  await press(view, "Enter");
  await expectTheme(view, system);
  await expectFocus(view, editorOf("c2"));
  await view.navigate(view.url);
  await connected(view);
  await preferTheme(view, other);
  await expectTheme(view, system);
  await preferTheme(view, system);

  await findThemeCommand(view, system);
}

const SIDEBAR = ".sidebar";
const TABS = ".sidebar-tabs > .button";
const FILES_TAB = `${TABS}:first-child`;
const PACKAGES_TAB = `${TABS}:last-child`;
const PATHS = ".sidebar-files > li > :first-child";
const STALE_NOTE = "A stale pin's file doesn't hold what its cell makes now. Run the cell to update it.";
/** The Files tree's top-level names, with every folder closed, once the sidebar scenes wrote their files. */
const ROOT = ["analysis.nb.py", "data/", "figures/", "frames.py", "iris.nb.py", "notes/", "pictures.py", "plots.py", "pyproject.toml", "tables/"];

/** The selector of the Files tree's row whose name is `name`. */
async function rowOf(view: Bun.WebView, name: string): Promise<string> {
  const n = await view.evaluate<number>(`[...document.querySelectorAll(${JSON.stringify(PATHS)})].findIndex((name) => name.textContent === ${JSON.stringify(name)})`);
  if (n === -1) throw new Error(`no row of the Files tree is named ${name}`);
  return `.sidebar-files > li:nth-child(${n + 1})`;
}

async function expectFocusedRow(view: Bun.WebView, name: string): Promise<void> {
  await expectTexts(view, ".sidebar-files > li:focus > :first-child", [name]);
}

/** Hides the sidebar by ⌘B and shows it again, so it asks for a new listing. */
async function showAgain(view: Bun.WebView): Promise<void> {
  await pressChord(view, "b");
  await waitFor(view, `document.querySelector("${SIDEBAR}") === null`, "the sidebar to hide");
  await pressChord(view, "b");
  await waitFor(view, `document.querySelector("${SIDEBAR}") !== null`, "the sidebar");
}

/** Shows Files beside a notebook with four pins, one stale and one never run, checking ⌘B, the layout and the listing on the way. */
async function showFilesTab(view: Bun.WebView): Promise<void> {
  await connected(view);
  await expectValue(view, `[document.querySelector("${SIDEBAR}"), ${box(".document")}.width === innerWidth]`, [null, true]);

  const project = projectOf(view);
  const long = `notes/${"long-".repeat(12)}name.md`;
  const files = [["pictures.py", PICTURES], ["plots.py", PLOTS], ["frames.py", FRAMES], [".gitignore", ".venv\n"], ["__pycache__/old.pyc", ""], ["notes/.cache/x.txt", ""], [long, "# Notes\n"]] as const;
  for (const [path, text] of files) await Bun.write(join(project, path), text);
  const cells = [
    `# %% pin="figures/petal.svg"\nfrom plots import plot\n\nplot()\n`,
    `# %% pin="figures/sepal-hist.png"\nplot()\n`,
    `# %% pin="tables/summary.csv"\n${csv(MEANS)}`,
    `# %% pin="data/iris.csv"\nimport pandas as pd\n\npd.read_csv("data/iris.csv")\n`,
  ];
  await openNotebook(view, "analysis.nb.py", cells.join("\n"));
  await sendOps(view, { type: "run", cellIds: ["c1", "c2", "c3"] });
  await expectModeLine(view, "nb", "iris/analysis.nb.py", "● 3 fresh", "⌖ 4 pins", "uv · py3.12", "idle");
  await expectInFile(join(project, "figures/petal.svg"), svgOf(800, 500, ""));
  await expectInFile(join(project, "figures/sepal-hist.png"), PNG_START);
  await expectInFile(join(project, "tables/summary.csv"), MEANS);

  await scrollAndClick(view, cellOf("c2"));
  await pressChord(view, "b");
  await expectTexts(view, `${TABS}:focus`, ["Files"]);
  await expectValue(view, `[...document.querySelectorAll("${TABS}")].map((tab) => tab.textContent + " " + tab.getAttribute("aria-pressed"))`, ["Files true", "Packages false"]);

  const children = (selector: string): string => `[...document.querySelector("${selector}").children].map((child) => child.localName + "." + child.className)`;
  await expectValue(view, children(".shell"), ["div.workspace", "footer.mode-line", "div.echo-area"]);
  await expectValue(view, children(".workspace"), ["aside.sidebar", "main.document"]);
  await expectValue(view, `document.querySelector("${SIDEBAR}").getAttribute("aria-label")`, "Files and packages");
  await expectValue(view, `(({ left, top, width, bottom }) => [left, top, width, bottom === ${box(".mode-line")}.top])(${box(SIDEBAR)})`, [0, 0, 280, true]);
  await expectValue(view, `(({ left, right }) => [left, right === innerWidth])(${box(".document")})`, [280, true]);
  await expectValue(view, `(({ left, right }) => Math.abs((left + right) / 2 - (280 + innerWidth) / 2) <= 1)(${box(".cell")})`, true);
  await expectStyle(view, SIDEBAR, { width: "var(--sidebar-width)", "background-color": "var(--bg-dim)", "border-right": "1px solid var(--border)" });
  await expectModeLineAtBottom(view);

  await expectTexts(view, PATHS, ROOT);
  await expectTexts(view, ".sidebar-files > li[aria-current=true]", ["analysis.nb.py"]);
  await expectTexts(view, ".sidebar-more", []);

  const pins = ["figures/petal.svg ← cell 1", "figures/sepal-hist.png ← cell 2", "tables/summary.csv ← cell 3", "data/iris.csv ← cell 4"];
  await expectTexts(view, ".sidebar-files .chip", ["● pinned", "● pinned"]);
  await expectTexts(view, ".sidebar-files > li:has(.chip) > :first-child", ["figures/", "tables/"]);
  await expectTexts(view, `.sidebar-files > li:nth-child(${ROOT.indexOf("data/") + 1})`, ["data/"]);
  await expectTexts(view, ".sidebar-heading", ["Pins · 4"]);
  await expectTexts(view, ".sidebar-pins > li", pins);
  await expectTexts(view, ".sidebar-note", []);
  await sendOps(view, { type: "edit", cellId: "c3", source: csv(`${MEANS}mean,3.758\n`), version: 0 });
  await expectTexts(view, ".sidebar-files .chip", ["● pinned", "◆ stale"]);
  await expectTexts(view, ".sidebar-note", [STALE_NOTE]);

  const fg = { color: "var(--fg)" };
  for (const text of [PATHS, ".sidebar-heading", ".sidebar-note"]) await expectStyle(view, text, fg);
  await expectStyle(view, ".sidebar-pins > li", { ...fg, "font-family": "var(--font-code)", "font-size": "var(--size-small)" });
  await expectStyle(view, ".sidebar-files > [aria-current=true]", { "background-color": "var(--bg)", "font-weight": "500" });
  await expectStyle(view, ".sidebar-files .chip-stale", { color: "var(--warn)" });

  await pressChord(view, "b", false, "b", 3);
  await expectTexts(view, SIDEBAR, []);
  await expectFocus(view, editorOf("c2"));

  await pressChord(view, "k");
  await view.type("sidebar");
  await expectTexts(view, ".minibuffer [role=option]", ["Show sidebar⌘B"]);
  await press(view, "Enter");
  await waitFor(view, `document.querySelector("${SIDEBAR}") !== null`, "the sidebar");
  await expectTexts(view, `${TABS}:focus`, ["Files"]);
  await pressChord(view, "k");
  await view.type("sidebar");
  await expectTexts(view, ".minibuffer [role=option]", ["Hide sidebar⌘B"]);
  await press(view, "Escape");

  const many = join(project, "many");
  for (let i = 0; i < 1000; i++) await Bun.write(join(many, `${String(i).padStart(4, "0")}.txt`), "");
  await showAgain(view);
  const rows = `document.querySelectorAll(".sidebar-files > li").length`;
  await expectValue(view, rows, 6);
  await expectTexts(view, ".sidebar-files > li:last-child > :first-child", ["many/"]);
  await expectTexts(view, ".sidebar-more", ["Only the first 1000 files are listed."]);
  await view.click(await rowOf(view, "many/"));
  await expectValue(view, rows, 1000);
  rmSync(many, { recursive: true });
  await showAgain(view);
  await expectValue(view, rows, ROOT.length);
  await expectTexts(view, ".sidebar-more", []);

  await view.click(await rowOf(view, "notes/"));
  await expectTexts(view, `.sidebar-files > li[aria-level="2"] > :first-child`, [long.slice("notes/".length)]);
  await resize(view, 1280, 400);
  await expectValue(view, `(({ scrollHeight, clientHeight }) => scrollHeight > clientHeight)(document.querySelector("${SIDEBAR}"))`, true);
  await expectNoSidewaysScroll(view, SIDEBAR);
  await expectNoSidewaysScroll(view, "html");
  await expectModeLineAtBottom(view);
  await resize(view, 1280, 800);

  await view.navigate(view.url);
  await connected(view);
  await expectTexts(view, SIDEBAR, []);
  await scrollAndClick(view, cellOf("c2"));
  await pressChord(view, "b");
  await expectTexts(view, ".sidebar-files .chip", ["● pinned", "◆ stale"]);
}

/** Shows Packages: without a notebook, after a reload, with no dependencies and with bad ones. Leaves the example's listed. */
async function showPackagesTab(view: Bun.WebView): Promise<void> {
  await connected(view);
  const iris = view.url;
  await openFailed(view);
  await pressChord(view, "k");
  await expectTexts(view, OPTION_LABELS, ["Show sidebar", SWITCH_FROM[await shownTheme(view)]]);
  await press(view, "Escape");
  await pressChord(view, "b");
  await expectTexts(view, PATHS, ["data/", "iris.nb.py", "pyproject.toml"]);
  await expectTexts(view, ".sidebar-files > [aria-current]", []);

  await view.navigate(iris);
  await connected(view);
  await pressChord(view, "b");
  await view.click(PACKAGES_TAB);
  await expectTexts(view, `${TABS}[aria-pressed=true]`, ["Packages"]);
  await expectTexts(view, ".sidebar-packages > li", ["pandas", "matplotlib"]);
  await expectTexts(view, ".sidebar-note", ["From [project] dependencies in pyproject.toml."]);
  await expectStyle(view, ".sidebar-packages > li", { "font-family": "var(--font-code)", "font-size": "var(--size-small)" });
  await expectStyle(view, ".sidebar-note", { color: "var(--fg)" });

  await showAgain(view);
  await expectTexts(view, `${TABS}[aria-pressed=true]:focus`, ["Packages"]);
  await expectTexts(view, ".sidebar-packages > li", ["pandas", "matplotlib"]);

  const pyproject = join(projectOf(view), "pyproject.toml");
  const example = await Bun.file(pyproject).text();
  await Bun.write(pyproject, '[project]\nname = "iris"\nversion = "0.1.0"\n');
  await showAgain(view);
  await expectTexts(view, ".sidebar-note", ["pyproject.toml lists no dependencies. Add the packages this notebook needs to [project] dependencies."]);
  await expectTexts(view, ".sidebar-packages", []);

  await Bun.write(pyproject, '[project]\nname = "iris"\ndependencies = "pandas"\n');
  await showAgain(view);
  const bad = `dependencies in ${pyproject} must be a list of strings. Fix it, then open the notebook again.`;
  await expectTexts(view, ".sidebar-error[role=alert]", [bad]);
  await expectStyle(view, ".sidebar-error", { color: "var(--err)", "background-color": "var(--bg)" });
  await view.click(FILES_TAB);
  await expectTexts(view, ".sidebar-error[role=alert]", [bad]);
  await expectTexts(view, ".sidebar-files", []);
  await view.click(PACKAGES_TAB);

  await Bun.write(pyproject, example);
  await showAgain(view);
  await expectTexts(view, ".sidebar-packages > li", ["pandas", "matplotlib"]);
}

/** Throws unless the page is still the one that `window.stays` marks, at `href`, 300 ms after a key or click that should do nothing. */
async function expectNoLoad(view: Bun.WebView, href: string): Promise<void> {
  await Bun.sleep(300);
  await expectValue(view, "[location.href, window.stays]", [href, true], 0);
}

/** Waits for the page that a key or click loads in place of the one that `window.stays` marks, and its notebook. */
async function loaded(view: Bun.WebView, what: string): Promise<void> {
  await waitFor(view, "window.stays === undefined", what);
  await connected(view);
}

/** Moves through the Files tree by keys and clicks, opens iris.nb.py from it and comes back. Leaves iris.nb.py's row focused, with figures/ open. */
async function browseFileTree(view: Bun.WebView): Promise<void> {
  await connected(view);
  const project = projectOf(view);
  const files = [["pictures.py", PICTURES], ["plots.py", PLOTS], ["frames.py", FRAMES], ["notes/2026/june.md", "# June\n"], ["notes/todo.md", "# To do\n"]] as const;
  for (const [path, text] of files) await Bun.write(join(project, path), text);
  const cells = [`# %% pin="figures/petal.svg"\nfrom plots import plot\n\nplot()\n`, `# %% pin="tables/summary.csv"\n${csv(MEANS)}`];
  await openNotebook(view, "analysis.nb.py", cells.join("\n"));
  await sendOps(view, { type: "run", cellIds: ["c1", "c2"] });
  await expectModeLine(view, "nb", "iris/analysis.nb.py", "● 2 fresh", "⌖ 2 pins", "uv · py3.12", "idle");
  await expectInFile(join(project, "figures/petal.svg"), svgOf(800, 500, ""));
  await expectInFile(join(project, "tables/summary.csv"), MEANS);

  const rows = (attribute: string): string => `[...document.querySelectorAll(".sidebar-files > li")].map((row) => row.getAttribute(${JSON.stringify(attribute)}))`;
  /** Throws unless the row named `name` has these attributes, where null is none. */
  const expectRow = async (name: string, attributes: Readonly<Record<string, string | null>>): Promise<void> => {
    const row = JSON.stringify(await rowOf(view, name));
    await expectValue(view, `Object.fromEntries(${JSON.stringify(Object.keys(attributes))}.map((key) => [key, document.querySelector(${row}).getAttribute(key)]))`, attributes);
  };
  const chipRows = ".sidebar-files > li:has(.chip) > :first-child";
  const tabStop = `.sidebar-files > li[tabindex="0"] > :first-child`;
  const closed = ROOT.map((name) => (name.endsWith("/") ? "false" : null));
  await view.click(editorOf("c1"));
  await pressChord(view, "b");
  await expectTexts(view, PATHS, ROOT);
  await expectValue(view, `[...document.querySelectorAll(".sidebar-files")].map((tree) => [tree.getAttribute("role"), tree.getAttribute("aria-label")])`, [["tree", "Files"]]);
  await expectValue(view, rows("role"), ROOT.map(() => "treeitem"));
  await expectValue(view, rows("aria-level"), ROOT.map(() => "1"));
  await expectValue(view, rows("aria-expanded"), closed);
  await expectTexts(view, ".sidebar-files .chip", ["● pinned", "● pinned"]);
  await expectTexts(view, chipRows, ["figures/", "tables/"]);
  await expectTexts(view, tabStop, ["analysis.nb.py"]);

  // Tab goes from Files to Packages, then to the tree.
  await press(view, "Tab");
  await expectTexts(view, `${TABS}:focus`, ["Packages"]);
  await press(view, "Tab");
  await expectFocusedRow(view, "analysis.nb.py");
  await press(view, "ArrowUp");
  await expectFocusedRow(view, "analysis.nb.py");

  await press(view, "ArrowDown", "ArrowDown");
  await expectFocusedRow(view, "figures/");
  await expectTexts(view, tabStop, ["figures/"]);
  await press(view, "ArrowRight");
  const withPetal = [...ROOT.slice(0, 3), "petal.svg", ...ROOT.slice(3)];
  await expectTexts(view, PATHS, withPetal);
  await expectFocusedRow(view, "figures/");
  await expectRow("figures/", { "aria-expanded": "true" });
  await expectRow("petal.svg", { "aria-level": "2", "aria-expanded": null });
  await expectTexts(view, ".sidebar-files .chip", ["● pinned", "● pinned"]);
  await expectTexts(view, chipRows, ["petal.svg", "tables/"]);

  await press(view, "ArrowRight");
  await expectFocusedRow(view, "petal.svg");
  await press(view, "ArrowRight");
  await expectFocusedRow(view, "petal.svg");
  await press(view, "ArrowLeft");
  await expectFocusedRow(view, "figures/");
  await expectRow("figures/", { "aria-expanded": "true" });
  await press(view, "ArrowLeft");
  await expectTexts(view, PATHS, ROOT);
  await expectFocusedRow(view, "figures/");
  await expectTexts(view, chipRows, ["figures/", "tables/"]);
  await press(view, "Enter");
  await expectTexts(view, PATHS, withPetal);

  await press(view, "ArrowDown", "ArrowDown", "ArrowDown", "ArrowDown");
  await expectFocusedRow(view, "notes/");
  const notes = withPetal.indexOf("notes/") + 1;
  const inNotes = (...names: string[]): string[] => [...withPetal.slice(0, notes), ...names, ...withPetal.slice(notes)];
  await press(view, "ArrowRight");
  await expectTexts(view, PATHS, inNotes("2026/", "todo.md"));
  await expectValue(view, `${rows("aria-level")}.slice(${notes}, ${notes + 2})`, ["2", "2"]);
  await press(view, "ArrowRight");
  await expectFocusedRow(view, "2026/");
  await press(view, "ArrowRight");
  await expectTexts(view, PATHS, inNotes("2026/", "june.md", "todo.md"));
  await expectRow("june.md", { "aria-level": "3" });
  await press(view, "ArrowRight");
  await expectFocusedRow(view, "june.md");
  await press(view, "ArrowLeft");
  await expectFocusedRow(view, "2026/");
  await press(view, "ArrowLeft");
  await expectTexts(view, PATHS, inNotes("2026/", "todo.md"));
  await press(view, "ArrowLeft");
  await expectFocusedRow(view, "notes/");
  await press(view, "ArrowLeft");
  await expectTexts(view, PATHS, withPetal);
  await press(view, "ArrowLeft");
  await expectFocusedRow(view, "notes/");
  await expectTexts(view, PATHS, withPetal);

  await view.press("Tab", { modifiers: ["Shift"] });
  await expectTexts(view, `${TABS}:focus`, ["Packages"]);
  await press(view, "Tab");
  await expectFocusedRow(view, "notes/");

  const analysis = await view.evaluate<string>("location.href");
  await view.evaluate("window.stays = true");
  await press(view, "ArrowDown", "ArrowDown");
  await expectFocusedRow(view, "plots.py");
  await press(view, "Enter");
  await expectNoLoad(view, analysis);
  await expectValue(view, `document.querySelector("${SIDEBAR}") !== null`, true);
  await expectFocusedRow(view, "plots.py");
  await view.press("ArrowDown", { modifiers: ["Shift"] });
  await expectFocusedRow(view, "plots.py");
  await press(view, "ArrowDown", "ArrowDown");
  await expectFocusedRow(view, "tables/");
  await press(view, "ArrowDown");
  await expectFocusedRow(view, "tables/");

  await sendOps(view, { type: "edit", cellId: "c2", source: csv(`${MEANS}mean,3.758\n`), version: 0 });
  await expectTexts(view, `${await rowOf(view, "tables/")} > .chip`, ["◆ stale"]);
  await view.click(await rowOf(view, "tables/"));
  await expectRow("tables/", { "aria-expanded": "true" });
  await expectFocusedRow(view, "tables/");
  await expectTexts(view, PATHS, [...withPetal, "summary.csv"]);
  await expectRow("summary.csv", { "aria-level": "2" });
  await expectTexts(view, chipRows, ["petal.svg", "summary.csv"]);
  await expectTexts(view, `${await rowOf(view, "summary.csv")} > .chip`, ["◆ stale"]);
  await view.click(await rowOf(view, "tables/"));
  await expectRow("tables/", { "aria-expanded": "false" });
  await expectTexts(view, `${await rowOf(view, "tables/")} > .chip`, ["◆ stale"]);

  await showAgain(view);
  await expectTexts(view, PATHS, withPetal);
  await expectTexts(view, `${TABS}:focus`, ["Files"]);
  await press(view, "Tab", "Tab");
  await expectFocusedRow(view, "tables/");

  await view.click(await rowOf(view, "analysis.nb.py"));
  await expectNoLoad(view, analysis);
  await expectFocusedRow(view, "analysis.nb.py");
  await press(view, "Enter");
  await expectNoLoad(view, analysis);
  await press(view, "ArrowDown", "ArrowDown", "ArrowDown", "ArrowDown", "ArrowDown");
  await expectFocusedRow(view, "iris.nb.py");
  await press(view, "Enter");
  await loaded(view, "iris.nb.py to load");
  const params = `(({ searchParams }) => [searchParams.get("path"), searchParams.get("project")])(new URL(location.href))`;
  await expectValue(view, params, ["iris.nb.py", project]);
  await expectValue(view, `document.querySelectorAll(".mode-line-left > span, .mode-line > span")[1].textContent.trim()`, "iris/iris.nb.py");
  await expectTexts(view, SIDEBAR, []);

  await pressChord(view, "b");
  await expectTexts(view, PATHS, ROOT);
  await expectValue(view, rows("aria-expanded"), closed);
  await expectTexts(view, ".sidebar-files > li[aria-current=true] > :first-child", ["iris.nb.py"]);
  await expectTexts(view, tabStop, ["iris.nb.py"]);
  await press(view, "Tab", "Tab");
  await expectFocusedRow(view, "iris.nb.py");

  await view.evaluate("window.stays = true");
  await view.click(await rowOf(view, "analysis.nb.py"));
  await loaded(view, "analysis.nb.py to load");
  await expectValue(view, params, ["analysis.nb.py", project]);

  await pressChord(view, "b");
  await expectTexts(view, PATHS, ROOT);
  await press(view, "Tab", "Tab", "ArrowDown", "ArrowDown", "ArrowRight");
  await expectTexts(view, PATHS, withPetal);
  await press(view, "ArrowDown", "ArrowDown", "ArrowDown");
  await expectFocusedRow(view, "iris.nb.py");
  await expectTexts(view, ".sidebar-files .chip", ["● pinned", "◆ stale"]);
  await expectTexts(view, ".sidebar-heading", ["Pins · 2"]);
  await expectTexts(view, ".sidebar-note", [STALE_NOTE]);

  const figures = await rowOf(view, "figures/");
  const left = (selector: string): string => `${box(selector)}.left`;
  const name = (row: string): string => left(`${row} > :first-child`);
  await expectValue(view, `[${name(await rowOf(view, "petal.svg"))} - ${name(figures)}, ${name(figures)} - ${left(figures)}]`, [16, 24]);
  const before = (row: string): string => `(({ content, rotate }) => [content, rotate])(getComputedStyle(document.querySelector(${JSON.stringify(row)}), "::before"))`;
  await expectValue(view, before(figures), [`"›" / ""`, "90deg"]);
  await expectValue(view, before(await rowOf(view, "notes/")), [`"›" / ""`, "none"]);
  await expectValue(view, `${before(await rowOf(view, "frames.py"))}[0]`, `""`);
  await expectStyle(view, ".sidebar-files > li:focus", { "outline-style": "solid", "outline-width": "1.5px", "outline-color": "var(--accent)" });
  await expectStyle(view, PATHS, { color: "var(--fg)" });
  await expectStyle(view, figures, { color: "var(--fg)" }, "::before");
  await watchFonts(view);
  await expectFont(view, await rowOf(view, "notes/"), "Inter");
}

/** Opens a cell's history, then the sidebar, which keeps its place on the left. Leaves both open. */
async function showHistoryBesideSidebar(view: Bun.WebView): Promise<void> {
  await openNotebook(view, "beside.nb.py", notebookOf("print(1)"));
  await sendOps(view, { type: "run", cellIds: ["c1"] }, { type: "edit", cellId: "c1", source: "print(2)\n", version: 0 }, { type: "run", cellIds: ["c1"] });
  await expectTexts(view, `.outputs[data-cell="c1"] .output-text`, ["2"]);
  await expectModeLine(view, "nb", "iris/beside.nb.py", "● 1 fresh", "uv · py3.12", "idle");
  await view.evaluate(`document.querySelector(${JSON.stringify(editorOf("c1"))}).focus()`);
  await pressChord(view, "h", true);
  await expectStrip(view, 2, 0);

  await pressChord(view, "b");
  await expectTexts(view, `${TABS}:focus`, ["Files"]);
  await expectValue(view, `[...document.querySelector(".workspace").children].map((child) => child.localName + "." + child.className)`, [
    "aside.sidebar", "main.document", "section.history",
  ]);
  await expectValue(view, `(({ left, right, bottom }) => [left, right === innerWidth, bottom === ${box(".mode-line")}.top])(${box(HISTORY)})`, [280, true, true]);
  await press(view, "ArrowRight"); // in the sidebar, so the strip stays
  await expectStrip(view, 2, 0);
  await pressChord(view, "b");
  await expectFocus(view, `${STRIP}[aria-pressed=true]`);
  await pressChord(view, "b");
  await expectTexts(view, `${TABS}:focus`, ["Files"]);
  await expectModeLine(view, "nb", "iris/beside.nb.py", "history · cell 1", "● 1 fresh", "uv · py3.12", "idle");
}

export const SCENES: readonly Scene[] = [
  { name: "document-column", steps: showColumn },
  { name: "long-notebook", steps: showLongNotebook },
  { name: "connection-lost", steps: loseConnection },
  { name: "code-editing", steps: editCode },
  { name: "kernel-completion", steps: completeFromKernel },
  { name: "var-hints", steps: showVarHints },
  { name: "markdown", steps: showProse },
  { name: "markdown-editing", steps: editProse },
  { name: "markdown-clicks", steps: clickProse },
  { name: "edit-notices", steps: showEditNotices },
  { name: "tab-through", steps: tabThrough },
  { name: "mode-line", steps: showModeLine },
  { name: "mode-line-narrow", steps: showNarrowModeLine },
  { name: "follow-mode", steps: followFile },
  { name: "restored-outputs", steps: showRestoredOutputs },
  { name: "minibuffer", steps: showMinibuffer },
  { name: "commands", steps: useCommands },
  { name: "keyboard-report", steps: writeReport },
  { name: "run-all", steps: runAll },
  { name: "file-history", steps: showFileHistory },
  { name: "theme-toggle", steps: toggleTheme },
  { name: "sidebar-files", steps: showFilesTab },
  { name: "sidebar-packages", steps: showPackagesTab },
  { name: "file-tree", steps: browseFileTree },
  { name: "unrecorded", steps: showUnrecorded },
  { name: "changed-module", steps: showChangedModule },
  { name: "long-run-notice", steps: notifyLongRun },
  { name: "scratch", steps: showScratch },
  { name: "outputs-text", steps: showText },
  { name: "outputs-images", steps: showImages },
  { name: "outputs-table", steps: showTables },
  { name: "column-actions", steps: useColumnActions },
  { name: "column-commands", steps: showColumnCommands },
  { name: "column-frames", steps: showFrameColumns },
  { name: "column-sort-filter", steps: sortAndFilter },
  { name: "outputs-html", steps: showHtml },
  { name: "outputs-html-links", steps: clickHtmlLinks },
  { name: "outputs-html-leaving", steps: leaveHtml },
  { name: "outputs-html-sizing", steps: sizeHtml },
  { name: "outputs-error", steps: showErrors },
  { name: "install-offer", steps: showInstalls },
  { name: "pins", steps: showPins },
  { name: "pin-states", steps: showPinStates },
  { name: "history", steps: showHistory },
  { name: "history-states", steps: showHistoryStates },
  { name: "history-sidebar", steps: showHistoryBesideSidebar },
  { name: "open-failed", steps: openFailed },
  { name: "primitives", steps: showPrimitives },
];
