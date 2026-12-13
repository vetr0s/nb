// `nb vars <file> [--json]`: list the globals of a notebook's live kernel with their types, the shape of each array
// and DataFrame, and a DataFrame's columns and dtypes, so an agent learns a frame's columns without printing it.
// It runs no cell. A notebook that isn't open has no kernel, so it isn't opened, as for `nb export`. While a cell
// runs, the kernel answers once it ends. With --json, each global is a `GlobalInfo` on a line of its own.
import type { GlobalInfo } from "@nb/protocol";
import { openNotebook, ownLine, write } from "./run.ts";

/** Print the globals of the notebook's kernel. Resolves to the exit code. */
export async function varsCommand(file: string, json: boolean): Promise<number> {
  const { session, kernel } = await openNotebook(file, "readonly");
  try {
    let globals: readonly GlobalInfo[] = [];
    if (kernel.state !== "stopped" && kernel.state !== "dead") {
      if (kernel.state === "busy") console.error(ownLine("A cell is running. The kernel lists its globals once it ends."));
      session.send({ type: "globals" });
      let message = await session.next();
      while (message.type !== "globals") message = await session.next();
      globals = message.globals;
    }
    if (json) {
      if (globals.length > 0) await write(process.stdout, globals.map((info) => `${JSON.stringify(info)}\n`).join(""));
    } else if (globals.length === 0) {
      await write(process.stdout, `The kernel has no globals to list. Run the cells that make them, as with nb run ${file}.\n`);
    } else {
      await write(process.stdout, listing(globals));
    }
    return 0;
  } finally {
    session.close();
  }
}

/** A line for each global, with names and types in columns, and below a DataFrame a line for each of its columns. */
function listing(globals: readonly GlobalInfo[]): string {
  const width = Math.max(...globals.map(({ name }) => Bun.stringWidth(name)));
  const lines = globals.flatMap(({ name, type, shape, columns = [] }) => {
    const labels = Math.max(...columns.map((column) => Bun.stringWidth(column.name)));
    return [
      `${pad(name, width)}  ${type}${shape === undefined ? "" : `  ${pythonTuple(shape)}`}`,
      ...columns.map(({ name, dtype }) => `  ${pad(name, labels)}  ${dtype}`),
    ];
  });
  return lines.map((line) => `${line}\n`).join("");
}

/** The text padded with spaces to `width` terminal columns, as a CJK character or an emoji takes two. */
function pad(text: string, width: number): string {
  return text + " ".repeat(width - Bun.stringWidth(text));
}

/** A shape as Python writes it, as `(150, 5)` or `(3,)`. */
function pythonTuple(shape: readonly number[]): string {
  return `(${shape.join(", ")}${shape.length === 1 ? "," : ""})`;
}
