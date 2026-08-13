import "./style.css";
import "./paste-status.css";
import { BrowserTerminal } from "./terminal/browser-terminal.js";

const app = document.querySelector<HTMLElement>("#app");

if (!app) {
  throw new Error("Missing application root");
}

const terminal = new BrowserTerminal(app);

void terminal.start();

window.addEventListener(
  "beforeunload",
  () => {
    terminal.destroy();
  },
  { once: true },
);
