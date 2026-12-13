// Captures every scene in both themes into shots/. The page talks to a real nb
// server through Vite's dev proxy, as in `bun run dev`, and opens iris.nb.py from
// a copy of examples/iris. Each shot has its own copy, as scenes run and edit cells.
// The copy has no `.nb`, and its `.venv` passes for one that uv made, but only runs
// $NB_TEST_PYTHON or python3, so nothing is installed. A console error, page
// error or sideways scroll fails the run, so this is a check as well as a camera.
// Run with `bun run shots`.
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionRegistry } from "@nb/server/registry";
import { createServer as createNbServer } from "@nb/server/server";
import { createServer } from "vite";
import { nbProxy } from "../vite.config.ts";
import type { Theme } from "../src/theme.ts";
import { emulate, SCENES, type Scene } from "./scenes.ts";

const SIZE = { width: 1280, height: 800 };

const out = join(import.meta.dir, "../../../shots");
const IRIS = join(import.meta.dir, "../../../examples/iris");
const problems: string[] = [];

/** Makes a copy of examples/iris for one shot, and returns its folder. */
function makeProject(name: string): string {
  const project = join(temp, name, "iris");
  cpSync(IRIS, project, { recursive: true, filter: (source) => source !== join(IRIS, ".venv") && source !== join(IRIS, ".nb") });
  mkdirSync(join(project, ".venv", "bin"), { recursive: true });
  writeFileSync(join(project, ".venv", "bin", "python"), `#!/bin/sh\nexec '${python}' "$@"\n`, { mode: 0o755 });
  writeFileSync(join(project, ".venv", "pyvenv.cfg"), "uv = 0\nversion_info = 3.12.0\n");
  return project;
}

async function shoot(origin: string, scene: Scene, theme: Theme): Promise<void> {
  const name = `${scene.name}-${theme}`;
  const url = `${origin}/?${new URLSearchParams({ token, project: makeProject(name), path: "iris.nb.py" })}`;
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
  await view.cdp("Page.enable");
  view.addEventListener("Runtime.exceptionThrown", (event) => {
    const { exceptionDetails } = (event as MessageEvent<{ exceptionDetails: { text: string; exception?: { description?: string } } }>).data;
    report(exceptionDetails.exception?.description ?? exceptionDetails.text);
  });
  // `view.loading` misses a load the page starts itself, and a `navigate` begun during one can throw.
  let loading = true;
  view.addEventListener("Page.frameStartedLoading", () => void (loading = true));
  view.addEventListener("Page.frameStoppedLoading", () => void (loading = false));
  // The window size includes browser chrome, so set the page size itself.
  await view.cdp("Emulation.setDeviceMetricsOverride", { ...SIZE, deviceScaleFactor: 1, mobile: false });
  await emulate(view, theme);
  // Shots share the browser's storage, and a theme that one chose would win over `emulate` in the next.
  await view.cdp("Storage.clearDataForOrigin", { origin, storageTypes: "local_storage" });
  await view.navigate(url);
  // The token's page moves on by itself, after its own load. `view.url` changes as the notebook's page starts.
  const deadline = performance.now() + 10_000;
  while (view.url.includes("token=") || loading) {
    if (performance.now() > deadline) throw new Error("the page with the token didn't move on to the notebook and load it within 10 s");
    await Bun.sleep(10);
  }
  await scene.steps?.(view);
  // Fonts load when layout first needs them, which can be after the load event.
  await view.evaluate("(document.body.offsetHeight, document.fonts.ready.then(() => true))");
  const shown = await view.evaluate<string>("document.documentElement.dataset.theme");
  if (shown !== theme) report(`the page shows theme ${shown}`);
  const overflow = await view.evaluate<number>("document.documentElement.scrollWidth - innerWidth");
  if (overflow > 0) report(`the page is ${overflow}px too wide`);
  await Bun.write(join(out, `${name}.png`), await view.screenshot());
}

function unusedPort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port ?? 0; // gone once it stops
  void probe.stop(true);
  return port;
}

const python = Bun.which(Bun.env.NB_TEST_PYTHON ?? "python3");
if (python === null) throw new Error("python3 was not found. Install Python 3, or set NB_TEST_PYTHON to one, then run bun run shots again.");
rmSync(out, { recursive: true, force: true });
mkdirSync(out);
const temp = mkdtempSync(join(tmpdir(), "nb-shots-"));

const vitePort = unusedPort();
const token = crypto.randomUUID();
const sessions = new SessionRegistry();
const nb = createNbServer({ port: 0, token, allowedOrigins: [`http://127.0.0.1:${vitePort}`], sessions });
try {
  const vite = await createServer({
    root: join(import.meta.dir, ".."),
    logLevel: "error",
    server: { host: "127.0.0.1", port: vitePort, strictPort: true, proxy: nbProxy(nb.port ?? 0) },
  });
  await vite.listen();
  for (const scene of SCENES) {
    for (const theme of ["operandi", "vivendi"] as const) {
      await shoot(`http://127.0.0.1:${vitePort}`, scene, theme).catch((error: unknown) => problems.push(`${scene.name}-${theme}: ${error}`));
    }
  }
  await vite.close();
} finally {
  await nb.stop(true);
  await sessions.close();
  rmSync(temp, { recursive: true, force: true });
}
console.log(`${SCENES.length * 2} shots, ${problems.length} problems`);
for (const problem of problems) console.error(problem);
process.exit(problems.length > 0 ? 1 : 0);
