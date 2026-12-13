// The server of `bun run dev`. The installed one is started by `nb server start`.
import { resolve } from "node:path";
import { serve } from "./serve.ts";

// The Vite dev server serves the web app from another port, and proxies the link's page load to this one (#110).
// vite.config.ts names the same port, and fails rather than move off it. `nb` opens its notebooks there too.
const page = "http://127.0.0.1:5173";
const { token } = await serve([page, "http://localhost:5173"], page);
const query = new URLSearchParams({ token, project: resolve(import.meta.dir, "../../../examples/iris"), path: "iris.nb.py" });
console.log(`Open ${page}/?${query}`);
