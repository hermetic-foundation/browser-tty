import { describe, expect, it } from "vitest";
import { childEnvironment, readPtyLaunchConfig } from "./pty-config.js";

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

  it("uses the shell and current directory defaults", () => {
    expect(readPtyLaunchConfig({ SHELL: "/bin/zsh" }, "/workspace")).toMatchObject(
      {
        command: process.platform === "win32" ? "cmd.exe" : "/bin/zsh",
        args: [],
        cwd: "/workspace",
      },
    );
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
});
