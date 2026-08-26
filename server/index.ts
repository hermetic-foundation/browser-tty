import { runAppearanceConfigCli } from "./appearance/cli.js";

if (process.argv[2] === "config") {
  process.exitCode = await runAppearanceConfigCli(process.argv.slice(3));
} else {
  await import("./gateway.js");
}
