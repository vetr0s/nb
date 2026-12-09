// What `bun run shots` captures. Each web change adds or updates the scenes it affects.
// Every scene opens iris.nb.py from a copy of examples/iris on a real nb server.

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
  // A probe turns the token into the same rgb() form as the alert's computed color.
  const { text, color, err } = await view.evaluate<{ text: string; color: string; err: string }>(`(() => {
    const alert = document.querySelector(${JSON.stringify(ALERT)});
    const probe = document.body.appendChild(document.createElement("span"));
    probe.style.color = "var(--err)";
    const err = getComputedStyle(probe).color;
    probe.remove();
    return { text: alert.textContent, color: getComputedStyle(alert).color, err };
  })()`);
  if (!text.includes("could not be read")) throw new Error(`the alert says: ${text}`);
  if (color !== err) throw new Error(`the alert is ${color}, not --err ${err}`);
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

export const SCENES: readonly Scene[] = [
  { name: "shell", steps: connected },
  { name: "fonts", steps: showFonts },
  { name: "open-failed", steps: openFailed },
];
