import { describe, expect, it } from "vitest";
import {
  childEnvironment,
  defaultPtyCommand,
  readPtyLaunchConfig,
} from "./pty-config.js";

describe("readPtyLaunchConfig", () => {
  it("uses an explicitly configured command, arguments, and directory", () => {
    expect(
      readPtyLaunchConfig(
        {
          BROWSER_TTY_COMMAND: "/usr/bin/node",
          BROWSER_TTY_ARGS: '["fixture.mjs","--color"]',
          BROWSER_TTY_CWD: "/workspace",
          PATH: "/usr/bin",
        },
        "/fallback",
      ),
    ).toMatchObject({
      command: "/usr/bin/node",
      args: ["fixture.mjs", "--color"],
      cwd: "/workspace",
    });
  });

  it("uses the current directory and empty argument defaults", () => {
    expect(readPtyLaunchConfig({}, "/workspace")).toMatchObject({
      args: [],
      cwd: "/workspace",
    });
  });

  it.each(["not json", "{}", '["ok",42]'])(
    "rejects invalid BROWSER_TTY_ARGS: %s",
    (args) => {
      expect(() =>
        readPtyLaunchConfig({ BROWSER_TTY_ARGS: args }, "/workspace"),
      ).toThrow("BROWSER_TTY_ARGS must be a JSON array of strings.");
    },
  );
});

describe("defaultPtyCommand", () => {
  const linuxRuntime = (accountShell: () => string | undefined) => ({
    platform: "linux" as const,
    accountShell,
  });

  it("prefers an explicitly configured command", () => {
    expect(
      defaultPtyCommand(
        { BROWSER_TTY_COMMAND: "/opt/custom-shell", SHELL: "/bin/bash" },
        linuxRuntime(() => "/bin/zsh"),
      ),
    ).toBe("/opt/custom-shell");
  });

  it("uses the user account's configured shell instead of SHELL", () => {
    expect(
      defaultPtyCommand(
        { SHELL: "/bin/bash" },
        linuxRuntime(() => "/run/current-system/sw/bin/zsh"),
      ),
    ).toBe("/run/current-system/sw/bin/zsh");
  });

  it("falls back safely when the account shell is unavailable or invalid", () => {
    expect(
      defaultPtyCommand(
        { SHELL: "/bin/fish" },
        linuxRuntime(() => undefined),
      ),
    ).toBe("/bin/fish");
    expect(
      defaultPtyCommand(
        { SHELL: "relative-shell" },
        linuxRuntime(() => "also-relative"),
      ),
    ).toBe("/bin/sh");
    expect(
      defaultPtyCommand(
        { SHELL: "/bin/bash" },
        linuxRuntime(() => {
          throw new Error("account lookup failed");
        }),
      ),
    ).toBe("/bin/bash");
  });

  it("uses ComSpec on Windows", () => {
    expect(
      defaultPtyCommand(
        { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
        { platform: "win32", accountShell: () => undefined },
      ),
    ).toBe("C:\\Windows\\System32\\cmd.exe");
  });
});

describe("childEnvironment", () => {
  it("removes server configuration and advertises truecolor", () => {
    expect(
      childEnvironment({
        PATH: "/usr/bin",
        BROWSER_TTY_COMMAND: "secret-command",
        BROWSER_TTY_ARGS: "[]",
        BROWSER_TTY_CWD: "/private",
        TERM: "dumb",
        COLORTERM: "false",
        UNDEFINED: undefined,
      }),
    ).toEqual({
      COLORTERM: "truecolor",
      PATH: "/usr/bin",
      TERM: "xterm-256color",
    });
  });

  it("preserves PATH exactly when an internal gateway command is configured", () => {
    expect(
      childEnvironment({
        BROWSER_TTY_GATEWAY_COMMAND: "/run/current-system/sw/bin/browser-tty",
        PATH: ":/custom/bin:/custom/bin:",
      }),
    ).toEqual({
      COLORTERM: "truecolor",
      PATH: ":/custom/bin:/custom/bin:",
      TERM: "xterm-256color",
    });
  });

  it("does not create PATH when the parent environment omits it", () => {
    expect(
      childEnvironment({
        BROWSER_TTY_GATEWAY_COMMAND: "/opt/browser-tty/bin/browser-tty",
      }),
    ).toEqual({
      COLORTERM: "truecolor",
      TERM: "xterm-256color",
    });
  });
});
