// `nb history <file> [--restore N]`: list the versions of a notebook that nb kept as it saved, or make one of them the
// notebook again. Both go through the notebook's session, as a restore must reach its open tabs, so this opens the
// notebook as `nb run` does. The session saves the restored text after this has ended.
import type { ClientOp } from "@nb/protocol";
import { openNotebook } from "./run.ts";

/** List the versions, or restore the one numbered `restore`. Resolves to the exit code. */
export async function historyCommand(file: string, restore: string | undefined): Promise<number> {
  if (restore !== undefined && !/^[1-9]\d*$/.test(restore)) {
    throw new Error("--restore takes the number of a saved version, such as 3. Run nb history <file> to list them.");
  }
  const { session, snapshot } = await openNotebook(file);
  try {
    const op: ClientOp = restore === undefined ? { type: "fileHistory" } : { type: "restore", id: Number(restore) };
    session.send(op);
    for (;;) {
      const message = await session.next();
      if (message.type === "rejected") throw new Error(message.message);
      if (message.type === "snapshot") {
        console.log(`Restored version ${restore} of ${snapshot.path}.`);
        return 0;
      }
      if (message.type !== "fileHistory") continue;
      if (message.versions.length === 0) console.log(`${snapshot.path} has no saved versions yet. nb keeps one each time it saves an edit.`);
      // sv-SE writes the local time as 2026-12-11 14:02:13.
      for (const { id, at } of message.versions) console.log(`${id}  ${new Date(at).toLocaleString("sv-SE")}`);
      return 0;
    }
  } finally {
    session.close();
  }
}
