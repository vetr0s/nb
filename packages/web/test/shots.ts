// Captures every scene in both themes into shots/, against a Vite server on a
// free port. A console error, page error or sideways scroll fails the run, so
// this is a check as well as a camera. Run with `bun run shots`.
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "vite";
import { SCENES, type Scene } from "./scenes.ts";

const THEMES = { operandi: "light", vivendi: "dark" } as const;
type Theme = keyof typeof THEMES;
const SIZE = { width: 1280, height: 800 };

const out = join(import.meta.dir, "../../../shots");
const problems: string[] = [];

async function shoot(url: string, scene: Scene, theme: Theme): Promise<void> {
  const name = `${scene.name}-${theme}`;
  const report = (text: string): void => void problems.push(`${name}: ${text}`);
  await using view = new Bun.WebView({
    ...SIZE,
    // `url: false` never attaches to the Chrome you have open.
    backend: { type: "chrome", url: false, argv: Bun.env.NB_SHOTS_CHROME_ARGS?.split(" ") ?? [] },
    console: (type, ...args) => {
      if (type === "error") report(args.map(String).join(" "));
    },
  });
  // CDP needs a page before it can be used.
  await view.navigate("about:blank");
  await view.cdp("Runtime.enable");
  view.addEventListener("Runtime.exceptionThrown", (event) => {
    const { exceptionDetails } = (event as MessageEvent<{ exceptionDetails: { text: string; exception?: { description?: string } } }>).data;
    report(exceptionDetails.exception?.description ?? exceptionDetails.text);
  });
  // The window size includes browser chrome, so set the page size itself.
  await view.cdp("Emulation.setDeviceMetricsOverride", { ...SIZE, deviceScaleFactor: 1, mobile: false });
  await view.cdp("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: THEMES[theme] }],
  });
  await view.navigate(url);
  await scene.steps?.(view);
  // Fonts load when layout first needs them, which can be after the load event.
  await view.evaluate("(document.body.offsetHeight, document.fonts.ready.then(() => true))");
  const shown = await view.evaluate<string>("document.documentElement.dataset.theme");
  if (shown !== theme) report(`the page shows theme ${shown}`);
  const overflow = await view.evaluate<number>("document.documentElement.scrollWidth - innerWidth");
  if (overflow > 0) report(`the page is ${overflow}px too wide`);
  await Bun.write(join(out, `${name}.png`), await view.screenshot());
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out);
const vite = await createServer({
  root: join(import.meta.dir, ".."),
  logLevel: "error",
  server: { host: "127.0.0.1", port: 0 },
});
await vite.listen();
const url = vite.resolvedUrls?.local[0];
if (url === undefined) throw new Error("Vite started without a local URL.");

for (const scene of SCENES) {
  for (const theme of Object.keys(THEMES) as Theme[]) {
    await shoot(url, scene, theme).catch((error: unknown) => problems.push(`${scene.name}-${theme}: ${error}`));
  }
}
await vite.close();
console.log(`${SCENES.length * 2} shots, ${problems.length} problems`);
for (const problem of problems) console.error(problem);
process.exit(problems.length > 0 ? 1 : 0);
