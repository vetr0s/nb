// The `nb` command. Every subcommand that needs more than the notebook file talks to
// the server, starting it if needed; none of them touch kernels, venvs, SQLite or blobs directly.
import { parseArgs } from "node:util";
import { addCommand } from "./add.ts";
import { attachCommand } from "./attach.ts";
import { checkCommand } from "./check.ts";
import { exportCommand } from "./export.ts";
import { gcCommand } from "./gc.ts";
import { AGENT_GUIDE } from "./guide.ts";
import { historyCommand } from "./history.ts";
import { interruptCommand } from "./interrupt.ts";
import { lsCommand } from "./ls.ts";
import { newCommand } from "./new.ts";
import { openCommand } from "./open.ts";
import { outCommand } from "./out.ts";
import { restartCommand } from "./restart.ts";
import { ownLine, runCommand } from "./run.ts";
import { serverCommand } from "./server.ts";
import { statusCommand } from "./status.ts";
import { varsCommand } from "./vars.ts";

const usage = `usage:
  nb                         open the web UI for the current folder's notebook
  nb new [name]              scratch project + notebook
  nb run <file> [--cell N|name] [--json]   headless run; prints text outputs, or a JSON object per cell
  nb status <file> [--json]  each code cell's freshness, status and output; runs nothing
  nb out <file> <cell> [--to <path>]   a cell's latest outputs, or one of them as .png|.svg|.csv|.html; runs nothing
  nb attach <file>           REPL on the live kernel; entries land in Scratch
  nb vars <file> [--json]    the live kernel's globals and their types; runs nothing
  nb restart <file>          a fresh kernel: edited modules load again, variables are lost
  nb interrupt <file>        stop the running cell, whoever started it
  nb add <pkg...>            install into the project env
  nb export <file> --to html|md [--hide-code]   report with outputs, to stdout
  nb export <file> --to typst|pdf [--hide-code] report beside the notebook; pdf needs typst
  nb export <file> --to py [--no-markdown]      plain script, to stdout
  nb check <file>            clean-room reproducibility check
  nb history <file> [--restore N]   saved versions of the notebook, or restore one
  nb ls                      known projects, the one opened last first
  nb gc                      delete old outputs of this project, and forget deleted projects
  nb server start|stop|status
  nb help agents             a guide for agents: read, edit, run and inspect a notebook from a shell`;

// The switch in main must handle exactly these, which tsc checks.
const COMMANDS = ["server", "new", "run", "status", "out", "attach", "vars", "restart", "interrupt", "add", "export", "check", "history", "ls", "gc", "help"] as const;

/** Run the command line. Resolves to the exit code. */
async function main(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      help: { type: "boolean", short: "h" },
      cell: { type: "string" },
      to: { type: "string" },
      "hide-code": { type: "boolean" },
      "no-markdown": { type: "boolean" },
      restore: { type: "string" },
      json: { type: "boolean" },
    },
    allowPositionals: true,
  });
  const [first, target, ...rest] = positionals;
  const command = COMMANDS.find((known) => known === first);
  if (values.help) {
    console.log(usage);
    return 0;
  }
  if (first !== undefined && command === undefined) throw new Error(`unknown command "${first}". Run "nb --help" for the list.\n\n${usage}`);
  if (values.json === true && !["run", "status", "vars"].includes(command ?? "")) {
    const name = command === undefined ? "nb" : `nb ${command}`;
    throw new Error(`"${name}" has no --json form. Run it without --json. Only nb run, nb status and nb vars have one.`);
  }
  switch (command) {
    case undefined:
      return openCommand();
    case "server":
      return serverCommand(target);
    case "new":
      if (rest.length > 0) throw new Error('"nb new" takes one name. Run nb new [name].');
      return newCommand(target);
    case "run":
      if (target === undefined || rest.length > 0) throw new Error('"nb run" takes one notebook. Run nb run <file> [--cell N|name] [--json].');
      return runCommand(target, values.cell, values.json === true);
    case "status":
      if (target === undefined || rest.length > 0) throw new Error('"nb status" takes one notebook. Run nb status <file> [--json].');
      return statusCommand(target, values.json === true);
    case "out":
      if (target === undefined || rest.length !== 1) throw new Error('"nb out" takes one notebook and one cell. Run nb out <file> <cell> [--to <path>].');
      return outCommand(target, rest[0]!, values.to);
    case "attach":
      if (target === undefined || rest.length > 0) throw new Error('"nb attach" takes one notebook. Run nb attach <file>.');
      return attachCommand(target);
    case "vars":
      if (target === undefined || rest.length > 0) throw new Error('"nb vars" takes one notebook. Run nb vars <file> [--json].');
      return varsCommand(target, values.json === true);
    case "restart":
      if (target === undefined || rest.length > 0) throw new Error('"nb restart" takes one notebook. Run nb restart <file>.');
      return restartCommand(target);
    case "interrupt":
      if (target === undefined || rest.length > 0) throw new Error('"nb interrupt" takes one notebook. Run nb interrupt <file>.');
      return interruptCommand(target);
    case "add":
      if (target === undefined) throw new Error('"nb add" needs at least one package. Run nb add <pkg...>.');
      return addCommand([target, ...rest]);
    case "export":
      if (target === undefined || rest.length > 0) throw new Error('"nb export" takes one notebook. Run nb export <file> --to html|md|typst|pdf|py.');
      return exportCommand(target, values.to, values["hide-code"] === true, values["no-markdown"] === true);
    case "check":
      if (target === undefined || rest.length > 0) throw new Error('"nb check" takes one notebook. Run nb check <file>.');
      return checkCommand(target);
    case "history":
      if (target === undefined || rest.length > 0) throw new Error('"nb history" takes one notebook. Run nb history <file> [--restore N].');
      return historyCommand(target, values.restore);
    case "ls":
      if (target !== undefined) throw new Error('"nb ls" takes no arguments. Run nb ls.');
      return lsCommand();
    case "gc":
      if (target !== undefined) throw new Error('"nb gc" takes no arguments. Run nb gc in the project\'s folder.');
      return gcCommand();
    case "help":
      if (target !== "agents" || rest.length > 0) throw new Error('"nb help" has one topic. Run nb help agents, or nb --help for the commands.');
      console.log(AGENT_GUIDE);
      return 0;
  }
}

try {
  process.exitCode = await main(Bun.argv.slice(2));
} catch (err) {
  console.error(ownLine((err as Error).message));
  process.exit(1);
}
