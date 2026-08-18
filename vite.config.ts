import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { defineConfig, type Plugin } from "vite";

interface BundledAsset {
  readonly environment: string;
  readonly fileName: string;
  readonly mimeType: string;
}

const bundledAssets: readonly BundledAsset[] = [
  {
    environment: "BROWSER_TTY_WTERM_WASM",
    fileName: "wterm.wasm",
    mimeType: "application/wasm",
  },
  {
    environment: "BROWSER_TTY_FONT_REGULAR",
    fileName: "JetBrainsMonoNerdFontMono-Regular.woff2",
    mimeType: "font/woff2",
  },
  {
    environment: "BROWSER_TTY_FONT_BOLD",
    fileName: "JetBrainsMonoNerdFontMono-Bold.woff2",
    mimeType: "font/woff2",
  },
  {
    environment: "BROWSER_TTY_FONT_ITALIC",
    fileName: "JetBrainsMonoNerdFontMono-Italic.woff2",
    mimeType: "font/woff2",
  },
  {
    environment: "BROWSER_TTY_FONT_BOLD_ITALIC",
    fileName: "JetBrainsMonoNerdFontMono-BoldItalic.woff2",
    mimeType: "font/woff2",
  },
];

function serveBundledAssets(assets: readonly BundledAsset[]): Plugin {
  const bundled = assets.map((asset) => {
    const path = process.env[asset.environment];
    if (path === undefined || path.length === 0) {
      throw new Error(
        `${asset.environment} is required; run npm commands inside \`nix develop\`.`,
      );
    }
    if (!isAbsolute(path)) {
      throw new Error(`${asset.environment} must be an absolute path.`);
    }
    return { ...asset, bytes: readFileSync(path) };
  });

  return {
    name: "browser-tty-bundled-assets",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const requestedPath = request.url?.split("?", 1)[0];
        const asset = bundled.find(
          ({ fileName }) => requestedPath === `/${fileName}`,
        );
        if (asset === undefined) {
          next();
          return;
        }
        response.statusCode = 200;
        response.setHeader("Content-Type", asset.mimeType);
        response.setHeader("Content-Length", asset.bytes.byteLength);
        response.end(asset.bytes);
      });
    },
    generateBundle() {
      for (const asset of bundled) {
        this.emitFile({
          type: "asset",
          fileName: asset.fileName,
          source: asset.bytes,
        });
      }
    },
  };
}

export default defineConfig({
  plugins: [serveBundledAssets(bundledAssets)],
  build: {
    outDir: "dist/client",
    emptyOutDir: true,
  },
});
