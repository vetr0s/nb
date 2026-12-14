// Reads a client's message. The session trusts the types of an operation, so
// one with a missing or wrong field must not get that far.
import type { ClientOp } from "@nb/protocol";

/** The operation in a message, or null when it isn't one. */
export function parseOp(text: string): ClientOp | null {
  try {
    const op: unknown = JSON.parse(text);
    return typeof op === "object" && op !== null && isOp(op as Record<string, unknown>) ? (op as ClientOp) : null;
  } catch {
    return null;
  }
}

function isOp({ type, cellId, cellIds, entryId, after, kind, source, version, package: name, restart, path, size, id, reqId, code, cursor }: Record<string, unknown>): boolean {
  const hasAfter = after === null || typeof after === "string";
  const known = type as ClientOp["type"];
  switch (known) {
    case "edit":
      return typeof cellId === "string" && typeof source === "string" && typeof version === "number";
    case "insert":
      return hasAfter && (kind === "code" || kind === "md") && typeof source === "string";
    case "move":
      return typeof cellId === "string" && hasAfter;
    case "delete":
    case "history":
      return typeof cellId === "string";
    case "pin":
      return typeof cellId === "string" && (path === null || typeof path === "string") && (size === null || typeof size === "string");
    case "run":
      return Array.isArray(cellIds) && cellIds.every((id) => typeof id === "string");
    case "install":
      return typeof name === "string" && (restart === undefined || restart === true);
    case "scratch":
      return typeof source === "string";
    case "promote":
      return typeof entryId === "string";
    case "restore":
      return Number.isInteger(id);
    case "complete":
    case "inspect":
      return Number.isInteger(reqId) && typeof code === "string" && Number.isInteger(cursor);
    case "interrupt":
    case "cancel":
    case "restart":
    case "fileHistory":
    case "globals":
      return true;
    default:
      known satisfies never; // a new operation without a case fails the typecheck
      return false;
  }
}
