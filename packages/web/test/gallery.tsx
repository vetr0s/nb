// Every primitive on one page, for the `primitives` scene. Vite's dev server has it at /test/gallery.html.
import { render } from "preact";
import { useState } from "preact/hooks";
import { Button, IconButton } from "../src/ui/button.tsx";
import { Chip } from "../src/ui/chip.tsx";
import { Dialog } from "../src/ui/dialog.tsx";
import { Field } from "../src/ui/field.tsx";
import { Menu } from "../src/ui/menu.tsx";
import { Minibuffer } from "../src/ui/minibuffer.tsx";
import { ModeLine } from "../src/ui/mode-line.tsx";
import { Toast } from "../src/ui/toast.tsx";
import "../src/fonts/fonts.css";
import "../src/ui/tokens.css";
import "../src/ui/ui.css";
import "../src/app.css";

const dark = matchMedia("(prefers-color-scheme: dark)").matches;
document.documentElement.dataset.theme = dark ? "vivendi" : "operandi";

const COLUMN_ACTIONS = ["Plot histogram", "Plot against column…", "Sort · Filter…"];
const COMMANDS: readonly { label: string; hint?: string; keys?: string }[] = [
  { label: "Plot histogram of petal_length", hint: "inserts code" },
  { label: "Plot petal_length against…", hint: "inserts code" },
  { label: "Pin output to file…", keys: "⌘⇧P" },
  { label: "Compare output versions", keys: "⌘⇧H" },
  { label: "Theme: switch to Modus Vivendi", keys: "⌘⇧T" },
  { label: "Follow external editor", hint: "on" },
];

function Gallery() {
  const [message, setMessage] = useState("re-ran 1 cell · 0.6s");
  const [path, setPath] = useState("figures/petal.svg");
  const [query, setQuery] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [minibufferOpen, setMinibufferOpen] = useState(true);
  const [dialogOpen, setDialogOpen] = useState(false);
  const closeMenu = (why: string): void => {
    setMessage(why);
    setMenuOpen(false);
  };

  return (
    <>
      <div class="gallery">
        <div class="gallery-row">
          <Button variant="solid" onClick={() => setDialogOpen(true)}>
            Pin…
          </Button>
          <Button variant="outline">Compare</Button>
          <Button variant="quiet" onClick={() => setMinibufferOpen(true)}>
            ⌘K commands
          </Button>
        </div>
        <div class="gallery-row">
          <IconButton label="Previous version">‹</IconButton>
          <IconButton label="Next version">›</IconButton>
        </div>
        <div class="gallery-row">
          <Button variant="solid" disabled>
            Unpin
          </Button>
          <Button variant="outline" disabled>
            Installing pandas…
          </Button>
        </div>
        <div class="gallery-row">
          <Chip status="stale">stale</Chip>
          <Chip status="order">order</Chip>
          <Chip status="synced">synced</Chip>
          <Chip status="running">running</Chip>
        </div>
        <div class="gallery-row">
          <Button variant="outline" aria-pressed={true}>
            svg
          </Button>
          <Button variant="outline" aria-pressed={false}>
            png
          </Button>
        </div>
        <Field label="Path in project" value={path} onInput={setPath} onEnter={() => setMessage(`entered · ${path}`)} />
        <Toast>{message}</Toast>
        <div class="gallery-menu">
          <Button variant="quiet" aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen(true)}>
            petal_length ▾
          </Button>
          {menuOpen && (
            <Menu
              label="Column actions"
              items={COLUMN_ACTIONS.map((label) => ({ label, onSelect: () => closeMenu(`selected · ${label}`) }))}
              footer="Each action inserts a code cell below"
              onClose={() => closeMenu("closed the menu")}
            />
          )}
        </div>
        {/* The menu above opens over this one. */}
        <div class="gallery-menu">
          <Button variant="quiet">petal_width ▾</Button>
        </div>
      </div>
      {minibufferOpen && (
        <div class="gallery-bottom">
          <Minibuffer
            value={query}
            onInput={setQuery}
            options={COMMANDS.filter(({ label }) => label.toLowerCase().includes(query.toLowerCase())).map((command) => ({
              ...command,
              onRun: () => setMessage(`ran · ${command.label}`),
            }))}
            onClose={() => {
              setMessage("closed the minibuffer");
              setQuery("");
              setMinibufferOpen(false);
            }}
            actingOn="cell 2 · column petal_length"
          >
            <ModeLine
              left={["nb", "iris.nb.py", "● 3 fresh ◆ 1 stale"]}
              right={["uv · py3.12", "idle", dark ? "☾ vivendi" : "☀ operandi"]}
            />
          </Minibuffer>
        </div>
      )}
      {dialogOpen && (
        <Dialog
          title="Pin output to a file"
          command={'writes: # %% pin="figures/petal.svg"'}
          actions={
            <>
              <Button variant="outline" onClick={() => setDialogOpen(false)}>
                Cancel
              </Button>
              <Button variant="solid" onClick={() => setDialogOpen(false)}>
                Pin
              </Button>
            </>
          }
          onClose={() => {
            setMessage("closed the dialog");
            setDialogOpen(false);
          }}
        >
          <p>Writes cell 2's figure to the project after every run.</p>
        </Dialog>
      )}
    </>
  );
}

render(<Gallery />, document.getElementById("app")!);
