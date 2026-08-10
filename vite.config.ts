import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { defineConfig, type Plugin } from "vite";

const wtermWasmPath = process.env.BROWSER_TTY_WTERM_WASM;
if (wtermWasmPath === undefined || wtermWasmPath.length === 0) {
  throw new Error(
    "BROWSER_TTY_WTERM_WASM is required; run npm commands inside `nix develop`.",
  );
}
if (!isAbsolute(wtermWasmPath)) {
  throw new Error("BROWSER_TTY_WTERM_WASM must be an absolute path.");
}

function serveWtermWasm(path: string): Plugin {
  const bytes = readFileSync(path);
  return {
    name: "browser-tty-wterm-wasm",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url?.split("?", 1)[0] !== "/wterm.wasm") {
          next();
          return;
        }
        response.statusCode = 200;
        response.setHeader("Content-Type", "application/wasm");
        response.setHeader("Content-Length", bytes.byteLength);
        response.end(bytes);
      });
    },
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "wterm.wasm",
        source: bytes,
      });
    },
  };
}

export default defineConfig({
  plugins: [serveWtermWasm(wtermWasmPath)],
  build: {
    outDir: "dist/client",
    emptyOutDir: true,
  },
});
