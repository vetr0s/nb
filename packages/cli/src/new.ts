// `nb new [name]`: a scratch project in ~/nb-scratch/<name>. Its pyproject.toml lists numpy, pandas and
// matplotlib, and its notebook imports them. The server then creates the .venv, as opening the notebook would,
// so the first run doesn't wait for it. A ctrl-c ends only this command: a notebook may wait for that .venv too.
import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { serialize } from "@nb/format";
import { askServer } from "@nb/server/state";
import { OTHER_VERSION } from "./run.ts";
import { startServer } from "./server.ts";

/** PEP 508's rule for a project name, which also keeps the folder inside ~/nb-scratch. */
const NAME = /^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$/;

const IMPORTS = "import numpy as np\nimport pandas as pd\nimport matplotlib.pyplot as plt\n";

/** Make the project. Resolves to the exit code. */
export async function newCommand(name: string | undefined): Promise<number> {
  if (name !== undefined && !NAME.test(name)) {
    throw new Error(`"${name}" can't name a project. Use letters, digits, ".", "_" and "-", and start and end with a letter or digit.`);
  }
  const { info } = await startServer();
  const scratch = join(homedir(), "nb-scratch");
  const folder = await makeFolder(scratch, name);
  const project = join(scratch, folder);
  const notebook = join(project, `${folder}.nb.py`);
  // Not the folder's name: uv leaves out a dependency named like the project, so `nb new pandas` would lack pandas.
  const pyproject = `[project]\nname = "scratch-${folder}"\nversion = "0.1.0"\ndependencies = ["numpy", "pandas", "matplotlib"]\n`;
  try {
    await writeFile(join(project, "pyproject.toml"), pyproject);
    await writeFile(notebook, serialize({ cells: [{ kind: "code", source: IMPORTS, attrs: [], hasMarker: true }], eol: "\n" }));
  } catch (err) {
    await rm(project, { recursive: true }); // this command just made it, and it would keep the name taken
    cantMake(notebook)(err as Error);
  }
  console.log(`Creating ${project} with numpy, pandas and matplotlib.`);
  const failed = (reason: string): Error =>
    new Error(`${notebook} was created, but its .venv was not. Run "nb run ${notebook}" or open the notebook to try again.\n${reason}`);
  const res = await askServer(info, `/api/env?${new URLSearchParams({ project })}`, { method: "POST" }).catch(() => {
    throw failed("The nb server stopped before the .venv was created.");
  });
  if (res.statusCode === 404) throw failed(OTHER_VERSION);
  const message = await text(res);
  if (res.statusCode !== 200) throw failed(message);
  console.log(`Created ${notebook}. Open it with "cd ${project} && nb".`);
  return 0;
}

/** Make the project's folder and return its name: `name`, else today's date, with `-2` and on if that is taken. */
async function makeFolder(scratch: string, name: string | undefined): Promise<string> {
  const now = new Date();
  const base = name ?? [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
  await mkdir(scratch, { recursive: true }).catch(cantMake(scratch));
  for (let n = 1; ; n++) {
    const folder = n === 1 ? base : `${base}-${n}`;
    const path = join(scratch, folder);
    try {
      // Not recursive: it fails on anything already there, so two commands never share a folder.
      await mkdir(path);
      return folder;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") cantMake(path)(err as Error);
      if (name !== undefined) throw new Error(`${path} already exists. Choose another name.`);
    }
  }
}

function cantMake(path: string): (err: Error) => never {
  return (err) => {
    throw new Error(`${path} could not be created (${err.message}). Check that you can write there and that the path is not too long, then try again.`);
  };
}
