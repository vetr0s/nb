import { render } from "preact";
import { App } from "./app.tsx";
import { connect } from "./connection.ts";
import { createStore } from "./store.ts";
import "./fonts/fonts.css";
import "./ui/tokens.css";
import "./ui/ui.css";
import "./app.css";

const dark = matchMedia("(prefers-color-scheme: dark)");
const applyTheme = () => {
  document.documentElement.dataset.theme = dark.matches ? "vivendi" : "operandi";
};
applyTheme();
dark.addEventListener("change", applyTheme);

const store = createStore();
connect(store, new URL(location.href));
render(<App store={store} />, document.getElementById("app")!);
