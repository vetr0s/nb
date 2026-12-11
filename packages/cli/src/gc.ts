// `nb gc`: delete the old runs and unused files of the project that the current folder is
// in, and take deleted projects off the list of `nb ls`. The server does it, as it owns both.
import { text } from "node:stream/consumers";
import { askServer } from "@nb/server/state";
import { OTHER_VERSION, projectOf } from "./run.ts";
import { startServer } from "./server.ts";

/** Clean up and print what was removed. Resolves to the exit code. */
export async function gcCommand(): Promise<number> {
  const project = projectOf(process.cwd());
  const { info } = await startServer();
  const res = await askServer(info, `/api/gc?${new URLSearchParams({ project })}`, { method: "POST" });
  if (res.statusCode === 404) throw new Error(OTHER_VERSION);
  const message = await text(res);
  if (res.statusCode !== 200) throw new Error(message);
  console.log(message);
  return 0;
}
