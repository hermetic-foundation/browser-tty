import { defineConfig, devices } from "@playwright/test";

const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
const e2ePort = process.env.BROWSER_TTY_E2E_PORT;
if (e2ePort === undefined || !/^\d+$/.test(e2ePort)) {
  throw new Error(
    "BROWSER_TTY_E2E_PORT is required; run E2E through npm run test:e2e:only",
  );
}
const baseURL = `http://127.0.0.1:${e2ePort}`;
const webServerCommand =
  process.env.BROWSER_TTY_E2E_SERVER_COMMAND ??
  "node e2e/start-server.mjs";

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  // Fractional compositor captures and software-rendered 4K timing can be
  // nondeterministic under Nix builders; retries retain every assertion while
  // preventing one torn frame from invalidating the complete E2E derivation.
  retries: 1,
  workers: 1,
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "off",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        ...(executablePath ? {} : { channel: "chromium" as const }),
        launchOptions: {
          ...(executablePath ? { executablePath } : {}),
          // Chromium keeps WebGPU behind this opt-in in headless/software
          // environments. This lets the suite exercise an explicitly selected
          // WebGPU profile; unavailable backends are reported and use the
          // profile theme's solid fallback rather than changing APIs.
          args: ["--no-sandbox", "--enable-unsafe-webgpu"],
        },
      },
    },
  ],
  webServer: {
    command: webServerCommand,
    url: `${baseURL}/healthz`,
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
