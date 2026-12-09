import { render } from "preact";
import { App } from "./app.tsx";
import "./fonts/fonts.css";
import "./ui/tokens.css";
import "./app.css";

const dark = matchMedia("(prefers-color-scheme: dark)");
const applyTheme = () => {
  document.documentElement.dataset.theme = dark.matches ? "vivendi" : "operandi";
};
applyTheme();
dark.addEventListener("change", applyTheme);

render(<App />, document.getElementById("app")!);
