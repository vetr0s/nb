// Offers to install the package a cell failed to import. The offer is worked
// out from the error's text, which SQLite keeps, so a replayed error gets it too.
import type { ErrorMessage, InstallOffer, Output } from "@nb/protocol";

/** Packages whose name differs from the module they provide. */
const PACKAGE_OF: ReadonlyMap<string, string> = new Map([
  ["sklearn", "scikit-learn"],
  ["cv2", "opencv-python"],
  ["PIL", "pillow"],
  ["yaml", "pyyaml"],
]);

/** An error as clients see it, with an install offer when a missing module caused it. */
export function errorOutput({ ename, evalue, traceback }: Pick<ErrorMessage, "ename" | "evalue" | "traceback">): Output {
  const install = ename === "ModuleNotFoundError" ? installOffer(evalue) : undefined;
  return { kind: "error", ename, evalue, traceback, ...(install === undefined ? {} : { install }) };
}

function installOffer(evalue: string): InstallOffer | undefined {
  // A dotted name means its parent is installed. Package names start with an ASCII letter or digit.
  const module = /^No module named '([a-z0-9]\w*)'$/i.exec(evalue)?.[1];
  if (module === undefined) return undefined;
  const name = PACKAGE_OF.get(module) ?? module;
  return {
    package: name,
    message: `The module ${module} isn't in this project's environment. Install the package ${name}, then run the cell again.`,
  };
}
