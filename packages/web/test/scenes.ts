// What `bun run shots` captures. Each web change adds or updates the scenes it affects.
// Every scene opens iris.nb.py from its own copy of examples/iris on a real nb server.
// Some go on to a notebook that they write into that copy, and run or edit its cells.
// `primitives` goes on to open test/gallery.html, which needs no server.
import { Database } from "bun:sqlite";
import { join } from "node:path";
import type { ClientOp } from "@nb/protocol";
import type { Theme } from "../src/status.tsx";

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

const THEME_SEGMENTS: Readonly<Record<Theme, string>> = { operandi: "☀ operandi", vivendi: "☾ vivendi" };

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

/** Takes a notebook's freshness from five fresh cells to one of each state, and leaves the mode line full. */
async function showModeLine(view: Bun.WebView): Promise<void> {
  const notebook = (d: number): string => `# %% [md]\n# # Iris quick look\n\n# %%\na = 1\n\n# %%\nb = 2\n\n# %%\nc = 3\n\n# %%\nd = ${d}\n\n# %%\ne = 5\n`;
  const project = await openNotebook(view, "analysis.nb.py", notebook(4));
  await sendOps(view, { type: "run", cellIds: ["c2", "c3", "c4", "c5", "c6"] });
  await expectModeLine(view, "nb", "iris/analysis.nb.py", "● 5 fresh", "uv · py3.12", "idle");
  await Bun.write(join(project, "analysis.nb.py"), notebook(40));
  await expectModeLine(view, "nb", "iris/analysis.nb.py", "● 4 fresh ◆ 1 order", "⌁ following editor", "uv · py3.12", "idle");
  await sendOps(view, { type: "edit", cellId: "c5", source: "d = 41\n", version: 1 });
  const segments = ["nb", "iris/analysis.nb.py", "● 3 fresh ◆ 1 stale ◆ 1 order", "⌁ following editor", "uv · py3.12", "idle"];
  await expectModeLine(view, ...segments);

  await expectModeLineAtBottom(view);
  await expectStyle(view, ".mode-line-left > :first-child", { "font-weight": "500" });
  await expectTexts(view, ".echo-area", []);
  const theme = await shownTheme(view);
  for (const next of [theme === "vivendi" ? "operandi" : "vivendi", theme] as const) {
    await emulate(view, next);
    await expectValue(view, "document.documentElement.dataset.theme", next);
    await expectModeLine(view, ...segments);
  }
}

/** Leaves a busy kernel and all segments in a narrow window, where the path gives way. */
async function showNarrowModeLine(view: Bun.WebView): Promise<void> {
  await resize(view, 420);
  await Bun.write(join(projectOf(view), ".venv", "pyvenv.cfg"), "version = 3.12.0\n"); // `venv` is wider than `uv`
  const project = await openNotebook(view, "sleep.nb.py", "# %%\n600\n");
  await Bun.write(join(project, "sleep.nb.py"), "# %%\nimport time\ntime.sleep(600)\n"); // the cell runs, as it changed
  await expectModeLine(view, "nb", "iris/sleep.nb.py", "● 1 fresh", "⌁ following editor", "venv · py3.12", "busy");
  const path = ".mode-line-left > :nth-child(2)";
  await expectValue(view, `document.querySelector("${path}").scrollWidth > document.querySelector("${path}").clientWidth`, true);
  await expectStyle(view, path, { "text-overflow": "ellipsis" });
  // The others show in full: none is cut, and those on the right start after the left part ends.
  await expectValue(view, `[...document.querySelectorAll(".mode-line-left, .mode-line span:not(${path}, .spinner)")].filter((segment) => segment.scrollWidth > segment.clientWidth).length`, 0);
  await expectValue(view, `document.querySelector(".mode-line-left").getBoundingClientRect().right <= document.querySelector(".mode-line > span").getBoundingClientRect().left`, true);
  await expectFlushRight(view);

  await expectTexts(view, ".mode-line > span > .spinner[aria-hidden=true]", [""]);
  await expectStyle(view, ".spinner", { "border-bottom-color": "var(--accent)" });
  const animation = `getComputedStyle(document.querySelector(".spinner")).animationName`;
  await expectValue(view, `${animation} === "none"`, false);
  await emulate(view, await shownTheme(view), true);
  await expectValue(view, animation, "none");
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

/** Promotes a scratch entry by keyboard, then one of three by mouse, and leaves the section open with two. */
async function showScratch(view: Bun.WebView): Promise<void> {
  await openNotebook(view, "scratch.nb.py", "# %%\nx = 1\n");
  await expectTexts(view, ".cell", ["x = 1\n"]);
  await expectTexts(view, ".scratch", []);

  const long = `"${"w".repeat(200)}"\n`;
  const summary = ".scratch > summary";
  await sendOps(view, { type: "scratch", source: long });
  await expectTexts(view, `.scratch:not([open]) > summary`, ["Scratch · 1 from nb attach"]);
  await expectStyle(view, ".scratch", { "border-top": "1px dashed var(--border)" });
  await expectStyle(view, summary, { "font-size": "var(--size-code)", "font-weight": "500" });
  await expectStyle(view, `${summary} > span`, { color: "var(--fg-dim)", "font-weight": "400" });
  await expectValue(view, `Math.abs(${box(".scratch")}.top - ${box(".cell:nth-child(1)")}.bottom - 28) <= 0.5`, true);

  await view.click(".cell");
  await press(view, "Tab");
  await expectStyle(view, `${summary}:focus`, { outline: "1.5px solid var(--accent)" });
  await press(view, "Enter");
  await expectTexts(view, ".scratch[open] code", [long]);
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
  await expectTexts(view, ".document > .cell-code", ["x = 1\n", long]);
  await expectTexts(view, ".cell-code:focus", [long]);
  await expectTexts(view, ".scratch", []);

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
  await expectTexts(view, ".document > .cell-code", ["x = 1\n", long, "df.head()\n"]);
  await expectTexts(view, ".cell-code:focus", ["df.head()\n"]);
  await expectTexts(view, ".scratch[open] > summary", ["Scratch · 2 from nb attach"]);
  await expectTexts(view, ".scratch code", sources.slice(1));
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

/** A JS expression for the array of what `property` gives for each cell. */
function eachCell(property: string): string {
  return `[...document.querySelectorAll(".cell")].map((cell) => ${property})`;
}

async function expectModeLineAtBottom(view: Bun.WebView): Promise<void> {
  await expectValue(view, `${box(".mode-line")}.bottom === innerHeight`, true);
}

async function expectNoSidewaysScroll(view: Bun.WebView, selector: string): Promise<void> {
  const element = `document.querySelector(${JSON.stringify(selector)})`;
  await expectValue(view, `${element}.scrollWidth - ${element}.clientWidth`, 0);
}

async function resize(view: Bun.WebView, width: number): Promise<void> {
  await view.cdp("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: false });
  await expectValue(view, "innerWidth", width);
}

const IRIS = [
  "# Iris quick look\nLoad the sample data and plot petal sizes.\n",
  `import pandas as pd\ndf = pd.read_csv("data/iris.csv")\n`,
  `df.groupby("species").mean()\n`,
  `fig = df.plot.scatter(x="petal_length", y="petal_width", logy=True)\n`,
] as const;

/** Checks the column on iris.nb.py, and leaves the last cell focused. */
async function showColumn(view: Bun.WebView): Promise<void> {
  await connected(view);
  await expectTexts(view, ".document > .cell", IRIS);
  await expectTexts(view, ".document > div.cell.cell-prose", IRIS.slice(0, 1));
  await expectTexts(view, ".document > pre.cell.cell-code", IRIS.slice(1));
  await expectValue(view, `${eachCell("cell.getBoundingClientRect()")}.every((cell, i, cells) =>
    i === 0 || Math.abs(cell.top - cells[i - 1].bottom - 28) <= 0.5)`, true);
  await expectValue(view, eachCell("[cell.getBoundingClientRect().left, cell.getBoundingClientRect().width]"), IRIS.map(() => [260, 760]));

  await expectStyle(view, ".cell-code", {
    "background-color": "var(--bg-dim)", color: "var(--fg)", "border-radius": "var(--radius-control)", padding: "12px 14px",
    "font-family": "var(--font-code)", "font-size": "var(--size-code)", "line-height": "var(--line-height)",
  });
  await expectStyle(view, ".cell-prose", {
    "background-color": "transparent", color: "var(--fg)", "white-space": "pre-wrap",
    "font-family": "var(--font-ui)", "font-size": "var(--size-prose)", "line-height": "var(--line-height)",
  });
  await view.evaluate("document.fonts.ready.then(() => true)");
  await view.cdp("DOM.enable");
  await view.cdp("CSS.enable");
  await expectFont(view, ".cell-code", "JetBrains Mono");
  await expectFont(view, ".cell-prose", "Inter");
  await expectFont(view, ".mode-line-left > :first-child", "JetBrains Mono"); // the font lacks ☀ and ☾
  await expectModeLineAtBottom(view);
  await expectModeLine(view, "nb", "iris/iris.nb.py", "uv · py3.12", "idle");

  await view.click(".cell-code:nth-child(3)");
  await expectTexts(view, ".cell-code:focus", [IRIS[2]]);
  await press(view, "Tab");
  await expectTexts(view, ".cell-code:focus", [IRIS[3]]);
  await expectStyle(view, ".cell-code:focus", { outline: "1.5px solid var(--accent)" });
  await expectStyle(view, ".cell-code:not(:focus)", { "outline-style": "none" });
}

const LONG_LINE = `ones = ${"1 + ".repeat(48)}1\n`;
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
  await expectValue(view, eachCell("cell.scrollWidth > cell.clientWidth"), [false, true, false]);
  await expectNoSidewaysScroll(view, ".document");
  await expectValue(view, `${eachCell("cell.clientHeight")}.at(-1) > 1200`, true);
  await expectValue(view, `${box(".cell-prose")}.width`, 760);
  await expectValue(view, `${box(".cell-prose")}.height >= 2 * parseFloat(getComputedStyle(document.querySelector(".cell-prose")).lineHeight)`, true);

  await resize(view, 420);
  await expectValue(view, eachCell("cell.getBoundingClientRect().left"), [20, 20, 20]);
  await expectValue(view, eachCell(`document.querySelector(".document").clientWidth - cell.getBoundingClientRect().right`), [20, 20, 20]);
  await expectNoSidewaysScroll(view, ".document");
  await resize(view, 1280);

  await view.cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x: 20, y: 400, deltaX: 0, deltaY: 200 });
  await expectValue(view, `document.querySelector(".document").scrollTop > 0`, true);

  await view.evaluate(`document.querySelector(".cell-code").focus()`);
  await expectTexts(view, ".cell-code:focus", [LONG_LINE]);
  await Bun.write(join(project, "long.nb.py"), `# %%\n# Added above\n\n${LONG}`);
  await waitFor(view, `document.querySelectorAll(".cell").length === 4`, "the cell added on disk");
  await expectTexts(view, ".cell:nth-child(1)", ["# Added above\n"]);
  await expectTexts(view, ".cell-code:focus", [LONG_LINE]);

  await view.evaluate(SCROLL_TO_END);
  await expectModeLineAtBottom(view);
  await expectValue(view, `Math.abs(${box(".mode-line")}.top - ${box(".cell:last-child")}.bottom - 40) <= 0.5`, true);
  await expectValue(view, "document.documentElement.scrollHeight === innerHeight", true);
}

// Lets a scene close the page's socket to nb. Vite's own has another path.
const KEEP_SOCKET = `window.WebSocket = class extends WebSocket {
  constructor(...args) {
    super(...args);
    if (new URL(this.url).pathname === "/ws") window.nbSocket = this;
  }
};`;

/** Loses the connection at the end of a long notebook, and throws unless the alert is in view. */
async function loseConnection(view: Bun.WebView): Promise<void> {
  await view.cdp("Page.addScriptToEvaluateOnNewDocument", { source: KEEP_SOCKET });
  await openNotebook(view, "long.nb.py", LONG);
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
  { name: "document-column", steps: showColumn },
  { name: "long-notebook", steps: showLongNotebook },
  { name: "connection-lost", steps: loseConnection },
  { name: "mode-line", steps: showModeLine },
  { name: "mode-line-narrow", steps: showNarrowModeLine },
  { name: "unrecorded", steps: showUnrecorded },
  { name: "scratch", steps: showScratch },
  { name: "open-failed", steps: openFailed },
  { name: "primitives", steps: showPrimitives },
];
