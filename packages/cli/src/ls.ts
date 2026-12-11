// `nb ls`: the folders of the projects that a notebook was opened in, one per line, the
// one opened last first. The server keeps that list in index.db, so it asks the server.
import { json } from "node:stream/consumers";
import { askServer } from "@nb/server/state";
import { OTHER_VERSION } from "./run.ts";
import { startServer } from "./server.ts";

/** Print the projects. Resolves to the exit code. */
export async function lsCommand(): Promise<number> {
  const { info } = await startServer();
  const res = await askServer(info, "/api/projects");
  if (res.statusCode === 404) throw new Error(OTHER_VERSION);
  const projects = (await json(res)) as string[];
  // On stderr, so a script that reads the folders gets none.
  if (projects.length === 0) console.error("No projects yet. A project is listed once a notebook in it has been opened.");
  for (const project of projects) console.log(project);
  return 0;
}
