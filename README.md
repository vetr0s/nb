# nb

A local-first notebook. Notebooks are `.nb.py` files: valid Python with `# %%`
cell markers, editable in any editor. A local Bun server runs Python kernels and
keeps output history in SQLite. A web UI and the `nb` CLI are both clients of it.

Status: the v1 backlog in `BACKLOG.md` is built. Ideas for what comes next are in `IDEAS.md`.

## Try it

```sh
bun install && bun run build:cli
cd examples/iris
../../dist/nb run iris.nb.py         # runs it headless; the first run creates .venv
../../dist/nb                        # opens the same live session in the browser
```

## Requirements

- Bun 1.3 or later
- Python 3.11 or later
- uv (optional; nb falls back to `python -m venv` and pip)

## Setup

```sh
bun install
```

## Commands

```sh
bun run dev                          # server on 127.0.0.1:7878 and web UI on :5173; open the link it prints
bun test                             # TypeScript tests
python3 -m unittest discover kernel  # kernel tests
bun run typecheck
bun run build:cli                    # writes dist/nb
```

## Layout

See `CLAUDE.md` for the package layout and rules, `DESIGN.md` for the design
system, and `docs/brief.md` for the full product spec. `examples/iris/` holds a
sample notebook.

## Credits

The color themes are Modus Operandi and Modus Vivendi from the
[Modus themes](https://protesilaos.com/emacs/modus-themes) by Protesilaos Stavrou.
