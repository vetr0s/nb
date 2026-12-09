// The server of `bun run dev`. The installed one is started by `nb server start`.
import { resolve } from "node:path";
import { serve } from "./serve.ts";

// The Vite dev server serves the web app from another port, and proxies the link's page load to this one (#110).
const { token } = await serve(["http://127.0.0.1:5173", "http://localhost:5173"]);
const query = new URLSearchParams({ token, project: resolve(import.meta.dir, "../../../examples/iris"), path: "iris.nb.py" });
console.log(`Open http://127.0.0.1:5173/?${query}`);
