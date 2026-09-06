import express from "express";
import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { mkdir } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isAllowedOrigin, readAccessConfig } from "./access-config.js";
import { windowUrl } from "../shared/window-url.js";
import type { AccessConfig } from "./access-config.js";
import { appearancePathOptionsFromEnvironment } from "./appearance/cli.js";
import { ensureDefaultUserAppearanceConfig } from "./appearance/default-config.js";
import { AppearanceManager } from "./appearance/manager.js";
import { attachAppearanceRoutes } from "./appearance/router.js";
import { resolveAppearancePaths } from "./appearance/xdg-paths.js";
import { readListenConfig } from "./config.js";
import { attachNewSessionEndpoint } from "./new-session-endpoint.js";
import { attachRemoteLaunchEndpoint } from "./remote-launch-endpoint.js";
import { createRuntimeState } from "./runtime-state.js";
import { attachTerminalEndpoint } from "./terminal-endpoint.js";

const isDevelopment = process.argv.includes("--dev");
const { host, port } = readListenConfig();
const appearancePaths = resolveAppearancePaths(
  appearancePathOptionsFromEnvironment(process.env),
);
const defaultConfig = await ensureDefaultUserAppearanceConfig(appearancePaths);
if (defaultConfig.status === "created") {
  process.stdout.write(
    `browser-tty created default configuration at ${defaultConfig.path}\n`,
  );
}
const appearanceManager = await AppearanceManager.create(appearancePaths, {
  requireConfigLayer: defaultConfig.status !== "disabled",
});
const runtimeDirectory = process.env.BROWSER_TTY_RUNTIME_DIR;
const preservesEndpoint = process.env.BROWSER_TTY_PRESERVE_ENDPOINT === "1";
if (
  runtimeDirectory !== undefined &&
  (host !== "127.0.0.1" || (port !== 0 && !preservesEndpoint))
) {
  throw new Error(
    "Runtime discovery requires HOST=127.0.0.1 and PORT=0.",
  );
}
const runtimeState =
  runtimeDirectory === undefined
    ? undefined
    : await createRuntimeState(
        runtimeDirectory,
        preservesEndpoint
          ? {
              nonce: process.env.BROWSER_TTY_NONCE ?? "",
              token: process.env.BROWSER_TTY_TOKEN ?? "",
            }
          : undefined,
      );

const app = express();
let accessConfig: AccessConfig | undefined;

app.disable("x-powered-by");
app.use((request, response, next) => {
  // A restrictive explicit allowlist wins over automatic window hosts. Keep
  // old deployments usable without silently broadening their security policy.
  const name = request.hostname;
  if (request.method === "GET" && request.path === "/" && accessConfig !== undefined &&
      /^browser-tty-[a-f0-9]{32}\.localhost$/.test(name) &&
      !isAllowedOrigin(accessConfig, `http://${request.headers.host}`)) {
    const legacy = `http://${host}:${address.port}`;
    if (isAllowedOrigin(accessConfig, legacy)) {
      response.setHeader("Cache-Control", "no-store");
      response.redirect(307, `${legacy}${request.originalUrl}`);
      return;
    }
  }
  next();
});
app.use((_request, response, next) => {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  // Chromium permits the fixed srcdoc program sandbox under this policy but
  // blocks that frame from navigating itself to a network URL. The sandbox's
  // own stricter CSP governs scripts and every other resource type.
  response.setHeader("Content-Security-Policy", "frame-src 'none'");
  response.setHeader("Cache-Control", "no-store");
  next();
});

attachAppearanceRoutes(app, appearanceManager, () => accessConfig);

function secretsMatch(candidate: string | undefined, expected: string): boolean {
  const candidateDigest = Buffer.from(candidate ?? "", "utf8");
  const expectedDigest = Buffer.from(expected, "utf8");
  return (
    candidateDigest.length === expectedDigest.length &&
    timingSafeEqual(candidateDigest, expectedDigest)
  );
}

app.get("/healthz", (request, response) => {
  if (runtimeState !== undefined) {
    const authorization = request.header("authorization");
    const token = authorization?.startsWith("Bearer ")
      ? authorization.slice("Bearer ".length)
      : undefined;
    if (
      !secretsMatch(token, runtimeState.token) ||
      !secretsMatch(request.header("x-browser-tty-nonce"), runtimeState.nonce)
    ) {
      response.status(403).type("text/plain").send("forbidden");
      return;
    }
  }
  response.type("text/plain").send("ok");
});

const newSessionTickets = attachNewSessionEndpoint(app, {
  accessConfig: () => accessConfig,
});
const remoteLaunchTickets = attachRemoteLaunchEndpoint(app, {
  accessConfig: () => accessConfig,
  runtimeCredentials: runtimeState,
});

if (process.env.BROWSER_TTY_E2E_RESTART === "1") {
  app.post("/__browser_tty_e2e/restart", (_request, response) => {
    response.status(202).type("text/plain").send("restarting");
    response.once("finish", () => setImmediate(() => process.exit(75)));
  });
}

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
const socketActivated =
  process.platform === "linux" &&
  process.env.LISTEN_PID === String(process.pid) &&
  process.env.LISTEN_FDS === "1";
await new Promise<void>((resolve, reject) => {
  server.once("error", reject);
  const onListening = () => {
    server.off("error", reject);
    resolve();
  };
  if (socketActivated) server.listen({ fd: 3 }, onListening);
  else server.listen(port, host, onListening);
});
const address = server.address() as AddressInfo;
accessConfig = readAccessConfig(
  { host, port: address.port },
  runtimeState === undefined
    ? process.env
    : { ...process.env, BROWSER_TTY_TOKEN: runtimeState.token },
);
const sessionRuntimeDirectory =
  runtimeState?.directory ??
  process.env.BROWSER_TTY_SESSION_RUNTIME_DIR ??
  join(
    process.env.XDG_RUNTIME_DIR ?? "/tmp",
    `browser-tty-standalone-${process.getuid?.() ?? "user"}-${address.port}`,
  );
await mkdir(sessionRuntimeDirectory, { recursive: true, mode: 0o700 });
const terminalEndpoint = attachTerminalEndpoint(
  server,
  accessConfig,
  sessionRuntimeDirectory,
  newSessionTickets,
  remoteLaunchTickets,
);
let isShuttingDown = false;
const shutdown = (terminateSessions: boolean) => {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;

  const httpServerClosed = new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  void Promise.all([
    httpServerClosed,
    appearanceManager.close(),
    terminalEndpoint.close({ terminateSessions }),
    runtimeState?.close(),
  ]).finally(() => process.exit(0));
};

process.once("SIGINT", () => shutdown(true));
process.once("SIGTERM", () => shutdown(false));

if (runtimeState !== undefined) await runtimeState.publish(address.port);
if (!isShuttingDown) {
  process.stdout.write(`browser-tty listening on ${windowUrl(`http://${host}:${address.port}/`)}\n`);
}
