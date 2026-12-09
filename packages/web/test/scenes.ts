// What `bun run shots` captures. Each web change adds or updates the scenes it affects.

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

// shortcut: a specimen stands in for cells until `document-column` renders real ones.
const SPECIMEN = `
<p>Sepal width by species · 0O 1lI</p>
<pre style="font: var(--size-code) / var(--line-height) var(--font-code)">df.groupby("species")["sepal_width"].mean()  # 0O 1lI</pre>`;

async function showFonts(view: Bun.WebView): Promise<void> {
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

export const SCENES: readonly Scene[] = [{ name: "shell" }, { name: "fonts", steps: showFonts }];
