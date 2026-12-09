// `nb add <pkg...>`: install packages into the .venv of the project that the current
// folder is in. The server does it, so that it can't clash with an install from an open
// notebook. It ends the install when this process ends first, e.g. on ctrl-c.
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { askServer } from "@nb/server/state";
import { OTHER_VERSION, projectOf } from "./run.ts";
import { startServer } from "./server.ts";

/** Install the packages. Resolves to the exit code. */
export async function addCommand(packages: readonly string[]): Promise<number> {
  const project = projectOf(process.cwd());
  const { info } = await startServer();
  console.log(`Installing ${packages.join(", ")} in ${join(project, ".venv")}.`);
  const query = new URLSearchParams([["project", project], ["cwd", process.cwd()], ...packages.map((name) => ["package", name])]);
  const res = await askServer(info, `/api/packages?${query}`, { method: "POST" }).catch(() => {
    throw new Error("The nb server stopped before the install ended. Run the command again.");
  });
  if (res.statusCode === 404) throw new Error(OTHER_VERSION);
  const message = await text(res);
  if (res.statusCode !== 200) throw new Error(message);
  console.log(message);
  return 0;
}
