import { fileURLToPath } from "node:url";

process.env.HOST = "127.0.0.1";
if (process.env.BROWSER_TTY_E2E_PORT === undefined) {
  throw new Error("BROWSER_TTY_E2E_PORT is required");
}
process.env.PORT = process.env.BROWSER_TTY_E2E_PORT;
process.env.BROWSER_TTY_COMMAND = process.execPath;
process.env.BROWSER_TTY_ARGS = JSON.stringify([
  fileURLToPath(new URL("./fixtures/terminal-fixture.mjs", import.meta.url)),
]);
process.env.BROWSER_TTY_CWD = fileURLToPath(new URL("..", import.meta.url));
await import("../dist/server/index.js");
