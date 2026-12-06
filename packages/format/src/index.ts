// The only code that knows the .nb.py syntax: parse, serialize, and match cells
// across reparses. Pure functions with no I/O. A .nb.py file is valid Python with
// cells split by `# %%` markers; metadata lives only on the marker line, and
// serialize(parse(text)) === text for every file nb wrote. See docs/brief.md.
export {};
