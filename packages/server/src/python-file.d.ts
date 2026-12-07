/** `import path from "x.py" with { type: "file" }`: the file's path, which is inside the binary in the compiled CLI. */
declare module "*.py" {
  const path: string;
  export default path;
}
