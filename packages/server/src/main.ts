// The server of `bun run dev`. The installed one is started by `nb server start`.
import { serve } from "./serve.ts";

// The Vite dev server serves the web app from another port.
await serve(["http://127.0.0.1:5173", "http://localhost:5173"]);
