import { effect, signal } from "@preact/signals";
import { render } from "preact";
import type { ClientOp } from "@nb/protocol";
import { App } from "./app.tsx";
import { connect } from "./connection.ts";
import type { Theme } from "./status.tsx";
import { createStore } from "./store.ts";
import "./fonts/fonts.css";
import "./ui/tokens.css";
import "./ui/ui.css";
import "./app.css";

const dark = matchMedia("(prefers-color-scheme: dark)");
const preferred = (): Theme => (dark.matches ? "vivendi" : "operandi");
const theme = signal(preferred());
effect(() => {
  document.documentElement.dataset.theme = theme.value;
});
dark.addEventListener("change", () => {
  theme.value = preferred();
});

const page = new URL(location.href);
const store = createStore();
const socket = connect(store, page);
const send = (op: ClientOp): void => socket.send(JSON.stringify(op));
render(<App store={store} project={page.searchParams.get("project") ?? ""} theme={theme} send={send} />, document.getElementById("app")!);
