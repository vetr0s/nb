import { effect } from "@preact/signals";
import { render } from "preact";
import { App } from "./app.tsx";
import { connect, readData, readProject, send } from "./connection.ts";
import { createStore } from "./store.ts";
import { pageTheme } from "./theme.ts";
import "./fonts/fonts.css";
import "./ui/tokens.css";
import "./ui/ui.css";
import "./app.css";

const theme = pageTheme(localStorage, matchMedia("(prefers-color-scheme: dark)"));
effect(() => {
  document.documentElement.dataset.theme = theme.value;
});

const page = new URL(location.href);
const store = createStore();
const ws = connect(store, page);
render(
  <App
    store={store}
    send={(op) => send(store, ws, op)}
    read={(data) => readData(page, data)}
    project={page.searchParams.get("project") ?? ""}
    theme={theme}
    list={() => readProject(page)}
  />,
  document.getElementById("app")!,
);
