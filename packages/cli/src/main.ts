// The `nb` command. Every subcommand talks to the server, starting it if needed;
// none of them touch kernels, venvs, SQLite or blobs directly.
import { parseArgs } from "node:util";
import { serverCommand } from "./server.ts";

const usage = `usage:
  nb                         open web UI for the current folder
  nb new [name]              scratch project + notebook
  nb run <file> [--cell N]   headless run; prints text outputs, updates cache and pins
  nb attach <file>           REPL on the live kernel; entries land in Scratch
  nb add <pkg...>            install into the project env
  nb export <file> --to html|py|md [--hide-code]
  nb check <file>            clean-room reproducibility check
  nb history <file>          list or restore saved versions of the file
  nb ls | nb gc | nb server start|stop|status`;

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  options: { help: { type: "boolean", short: "h" } },
  allowPositionals: true,
  strict: false,
});

const [command, action] = positionals;
if (values.help || command === undefined) {
  console.log(usage);
} else if (command === "server") {
  try {
    process.exitCode = await serverCommand(action);
  } catch (err) {
    console.error(`nb: ${(err as Error).message}`);
    process.exit(1);
  }
} else {
  console.error(`nb: unknown command "${command}". Run "nb --help" for the list.\n\n${usage}`);
  process.exit(1);
}
