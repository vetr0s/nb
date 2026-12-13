// `nb restart <file>`: replace the notebook's kernel, so edited project modules load again. Its variables are lost, and
// a running cell ends as interrupted. A notebook that isn't open, or whose kernel stopped when idle, gets no kernel, as
// its next run starts a fresh one. A restart that another client started is waited for, not repeated. One that fails
// exits 1 with the reason.
import { openNotebook, write } from "./run.ts";

/** Restart the notebook's kernel. Resolves to the exit code. */
export async function restartCommand(file: string): Promise<number> {
  const { session, kernel } = await openNotebook(file, "readonly");
  try {
    if (kernel.state === "stopped") {
      await write(process.stdout, `No kernel runs for ${file}. Its next run starts a fresh one.\n`);
      return 0;
    }
    let starting = kernel.state === "starting";
    for (let message = await session.next(); message.type !== "joined"; message = await session.next()) {
      if (message.type === "kernel") starting = message.state === "starting";
    }
    if (!starting) session.send({ type: "restart" });
    for (;;) {
      const message = await session.next();
      if (message.type !== "kernel") continue;
      if (message.state === "starting") starting = true;
      else if (starting && message.state === "dead") throw new Error(message.message);
      else if (starting) {
        if (message.message !== undefined) await write(process.stdout, `${message.message}\n`);
        return 0;
      }
    }
  } finally {
    session.close();
  }
}
