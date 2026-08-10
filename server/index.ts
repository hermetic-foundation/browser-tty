import express from "express";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { readAccessConfig } from "./access-config.js";
import { readListenConfig } from "./config.js";
import { attachTerminalEndpoint } from "./terminal-endpoint.js";

const isDevelopment = process.argv.includes("--dev");
const { host, port } = readListenConfig();
const accessConfig = readAccessConfig({ host, port });

const app = express();

app.disable("x-powered-by");
app.use((_request, response, next) => {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  next();
});

app.get("/healthz", (_request, response) => {
  response.type("text/plain").send("ok");
});

if (isDevelopment) {
  const { createServer: createViteServer } = await import("vite");
  const vite = await createViteServer({
    appType: "spa",
    server: { middlewareMode: true },
  });
  app.use(vite.middlewares);
} else {
  const publicDirectory =
    process.env.BROWSER_TTY_PUBLIC_DIR ??
    fileURLToPath(new URL("../client", import.meta.url));

  app.use(
    express.static(publicDirectory, {
      fallthrough: true,
      index: false,
      immutable: true,
      maxAge: "1y",
    }),
  );
  app.use((request, response, next) => {
    if (request.method !== "GET" || !request.accepts("html")) {
      next();
      return;
    }
    response.setHeader("Cache-Control", "no-store");
    response.sendFile("index.html", { root: publicDirectory });
  });
}

const server = createServer(app);
const terminalEndpoint = attachTerminalEndpoint(server, accessConfig);

server.listen(port, host, () => {
  process.stdout.write(`browser-tty listening on http://${host}:${port}\n`);
});

let isShuttingDown = false;
const shutdown = () => {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;

  const httpServerClosed = new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  void Promise.all([httpServerClosed, terminalEndpoint.close()]).finally(() => {
    process.exit(0);
  });
};

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
