// Inline variable hints, such as `df · DataFrame 150×5` after the line of a code cell that first assigns `df`.
// Only names that a top-level `=` binds count, found with the Python grammar: a hint names what the line bound.
import { pythonLanguage } from "@codemirror/lang-python";
import type { VarInfo } from "@nb/protocol";

/** The hint after each line, by its number from 1, that is the first to assign one of `vars`. */
export function hintLines(source: string, vars: readonly VarInfo[]): Map<number, string> {
  const left = new Map(vars.map((info) => [info.name, info]));
  const hints = new Map<number, string>();
  for (let node = pythonLanguage.parser.parse(source).topNode.firstChild; node !== null; node = node.nextSibling) {
    // The grammar takes an indented line at the top level, which Python refuses.
    if (node.from > 0 && source[node.from - 1] !== "\n") continue;
    const statements = node.name === "StatementGroup" ? node.getChildren("AssignStatement") : node.name === "AssignStatement" ? [node] : [];
    // `x = y = 1` binds `x` and `y`, while `x = y` and `x: int` bind nothing past their last `=`.
    const names = statements.flatMap((statement) => {
      const value = statement.getChildren("AssignOp").at(-1)?.from ?? statement.from;
      return targets(statement).filter((name) => name.to <= value);
    });
    const shown = names.flatMap((name) => {
      const info = left.get(source.slice(name.from, name.to));
      if (info === undefined) return [];
      left.delete(info.name);
      return [info.summary === "" ? `${info.name} · ${info.type}` : `${info.name} · ${info.type} ${info.summary}`];
    });
    if (shown.length > 0) hints.set(source.slice(0, node.from).split("\n").length, shown.join("  "));
  }
  return hints;
}

type Node = ReturnType<typeof pythonLanguage.parser.parse>["topNode"];

/** The names among `node`'s children and inside its tuples, lists and parentheses, as `(a, [(b), *c]) = t` binds all three. */
function targets(node: Node): Node[] {
  const names: Node[] = [];
  for (let child = node.firstChild; child !== null; child = child.nextSibling) {
    if (child.name === "VariableName") names.push(child);
    else if (["TupleExpression", "ArrayExpression", "ParenthesizedExpression"].includes(child.name)) names.push(...targets(child));
  }
  return names;
}
