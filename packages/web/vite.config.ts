import { defineConfig, type ProxyOptions } from "vite";

/**
 * In dev the page comes from Vite, so Vite hands the nb server what it needs (#110): the link's page load,
 * which sets the token cookie, the WebSocket and the API. The Origin stays the page's, for the server to check.
 */
export function nbProxy(port: number | string): Record<string, ProxyOptions> {
  const target = `http://127.0.0.1:${port}`;
  return {
    "/ws": { target, ws: true },
    "/api/": { target },
    "^[^?]*\\?(.*&)?token=": { target },
  };
}

export default defineConfig({
  oxc: { jsx: { runtime: "automatic", importSource: "preact" } },
  // Vite's default `localhost` is ::1 on macOS, which the printed 127.0.0.1 link can't reach.
  // The port is the one in the link and allowed origins of packages/server/src/main.ts, so Vite must not move off it.
  server: { host: "127.0.0.1", port: 5173, strictPort: true, proxy: nbProxy(process.env.NB_PORT ?? 7878) },
});
