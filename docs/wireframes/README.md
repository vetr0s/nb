# Wireframes (v2, approved)

Source files of the approved wireframes, exported from the nb wireframes canvas.
Use them as a layout and content reference. They use a canvas runtime
(`support.js`, `<x-dc>`, `{{ }}` holes), so read them as annotated markup; don't
run them or copy their structure into the app.

| File | Screen |
|---|---|
| v2Notebook.dc.html | Notebook, Modus Operandi. The theme tokens are in its script block |
| v2NotebookDark.dc.html | The same screen in Modus Vivendi |
| v2Minibuffer.dc.html | ⌘K minibuffer palette |
| v2History.dc.html | Output history and compare |
| v2Editor.dc.html | Follow mode with an external editor |
| v2Pins.dc.html | Pin dialog, and pins in the Files tab |
| v2Files.dc.html | The Files tab as a tree, with pin chips and keyboard focus |
| v2Settings.dc.html | The Settings tab: theme and [tool.nb] keys |

Key notes from the canvas:
- Freshness replaces run counts: fresh = no marker, ◆ stale, ◆ order.
- No top bar. Everything lives in the mode line and the ⌘K minibuffer. The
  sidebar is hidden until ⌘B.
- Column menu actions insert code cells. The output toolbar is always visible
  but low weight.
- Output history comes from the hash cache and the lineage table.
- After an external save, re-run only the changed cells and mark the ones below.
  Pins live in the cell marker.
