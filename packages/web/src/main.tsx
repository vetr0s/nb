import { effect } from "@preact/signals";
import { render } from "preact";
import { App } from "./app.tsx";
import { changePackage, connect, readData, readProject, send } from "./connection.ts";
import { longRunNotices } from "./notify.ts";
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
// Firefox can be set to have no notifications, and the page must work without them.
const notices =
  typeof Notification === "undefined"
    ? undefined
    : longRunNotices(store, { Notification, hasFocus: () => document.hasFocus(), focus: () => window.focus(), now: () => performance.now() });
const ws = connect(store, page, (message) => notices?.heard(message));
render(
  <App
    store={store}
    send={(op) => {
      notices?.sent(op);
      send(store, ws, op);
    }}
    read={(data) => readData(page, data)}
    project={page.searchParams.get("project") ?? ""}
    theme={theme}
    list={() => readProject(page)}
    change={(change, requirement) => changePackage(page, change, requirement)}
  />,
  document.getElementById("app")!,
);
