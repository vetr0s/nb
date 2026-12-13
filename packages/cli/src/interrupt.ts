// `nb interrupt <file>`: stop the running cell, whoever asked for it, such as one that a killed `nb run` left. It sends
// the web's `interrupt`, so the queued runs of every client are dropped too. A cell that catches KeyboardInterrupt may
// go on, so after STOP_MS it exits 1 and says to restart. A notebook that isn't open, or runs nothing, is left alone.
import { openNotebook, write } from "./run.ts";

/** How long the running cell gets to stop. The message names it in seconds. */
const STOP_MS = 5000;

/** Interrupt the notebook's running cell. Resolves to the exit code. */
export async function interruptCommand(file: string): Promise<number> {
  const { session, kernel } = await openNotebook(file, "readonly");
  try {
    let state = kernel.state;
    for (let message = await session.next(); message.type !== "joined"; message = await session.next()) {
      if (message.type === "kernel") state = message.state;
    }
    if (state !== "busy") {
      await write(process.stdout, `Nothing is running in ${file}.\n`);
      return 0;
    }
    session.send({ type: "interrupt" });
    const finished = (async (): Promise<boolean> => {
      let message = await session.next();
      while (message.type !== "runFinished") message = await session.next();
      return true;
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), STOP_MS)));
    try {
      if (await Promise.race([finished, late])) return 0;
    } finally {
      clearTimeout(timer);
    }
    throw new Error(`The running cell did not stop within ${STOP_MS / 1000} s, so it may catch KeyboardInterrupt. Run "nb restart ${file}" to stop it. This loses the kernel's variables.`);
  } finally {
    session.close();
  }
}
