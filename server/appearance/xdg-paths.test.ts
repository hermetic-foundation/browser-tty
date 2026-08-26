import { describe, expect, it } from "vitest";
import {
  AppearancePathError,
  resolveAppearancePaths,
} from "./xdg-paths.js";

describe("resolveAppearancePaths", () => {
  it("uses XDG defaults and returns configuration in merge order", () => {
    const paths = resolveAppearancePaths({ environment: { HOME: "/home/test" } });

    expect(paths.configCandidates).toEqual([
      {
        origin: "system",
        path: "/etc/xdg/browser-tty/config.toml",
        required: false,
      },
      {
        origin: "user",
        path: "/home/test/.config/browser-tty/config.toml",
        required: false,
      },
    ]);
    expect(paths.dataRoots).toEqual([
      "/home/test/.local/share/browser-tty",
      "/usr/local/share/browser-tty",
      "/usr/share/browser-tty",
    ]);
    expect(paths.warnings).toEqual([]);
  });

  it("honors XDG order, explicit precedence, and packaged fallbacks", () => {
    const paths = resolveAppearancePaths({
      environment: {
        HOME: "/ignored-home",
        XDG_CONFIG_DIRS: "/config/high:/config/low",
        XDG_CONFIG_HOME: "/config/user",
        XDG_DATA_DIRS: "/data/high:/data/low",
        XDG_DATA_HOME: "/data/user",
      },
      explicitConfigPath: "/config/explicit.toml",
      explicitDataRoots: ["/data/explicit"],
      systemDataRoots: ["/run/current-system/sw/share/browser-tty"],
      builtinDataRoots: ["/nix/store/browser-tty/share/browser-tty"],
    });

    expect(paths.configCandidates.map(({ path }) => path)).toEqual([
      "/config/low/browser-tty/config.toml",
      "/config/high/browser-tty/config.toml",
      "/config/user/browser-tty/config.toml",
      "/config/explicit.toml",
    ]);
    expect(paths.dataRoots).toEqual([
      "/data/explicit",
      "/data/user/browser-tty",
      "/data/high/browser-tty",
      "/data/low/browser-tty",
      "/run/current-system/sw/share/browser-tty",
      "/nix/store/browser-tty/share/browser-tty",
    ]);
    expect(paths.configCandidates.at(-1)?.required).toBe(true);
  });

  it("warns about invalid environment paths and uses safe defaults", () => {
    const paths = resolveAppearancePaths({
      environment: {
        HOME: "/home/test",
        XDG_CONFIG_DIRS: "relative::/valid/config",
        XDG_CONFIG_HOME: "relative-config",
        XDG_DATA_DIRS: "relative-data:/valid/data",
        XDG_DATA_HOME: "relative-user-data",
      },
    });

    expect(paths.configCandidates.map(({ path }) => path)).toEqual([
      "/valid/config/browser-tty/config.toml",
      "/home/test/.config/browser-tty/config.toml",
    ]);
    expect(paths.dataRoots).toEqual([
      "/home/test/.local/share/browser-tty",
      "/valid/data/browser-tty",
    ]);
    expect(paths.warnings.map(({ code, variable }) => ({ code, variable })))
      .toEqual([
        { code: "relative-path", variable: "XDG_CONFIG_DIRS" },
        { code: "empty-path-entry", variable: "XDG_CONFIG_DIRS" },
        { code: "relative-path", variable: "XDG_CONFIG_HOME" },
        { code: "relative-path", variable: "XDG_DATA_HOME" },
        { code: "relative-path", variable: "XDG_DATA_DIRS" },
      ]);
  });

  it("does not inspect HOME or XDG variables in isolated mode", () => {
    const paths = resolveAppearancePaths({
      environment: {
        HOME: "relative-home",
        XDG_CONFIG_DIRS: "relative-config",
        XDG_CONFIG_HOME: "relative-user-config",
        XDG_DATA_DIRS: "relative-data",
        XDG_DATA_HOME: "relative-user-data",
      },
      isolated: true,
      explicitConfigPath: "/test/config.toml",
      explicitDataRoots: ["/test/data"],
      systemDataRoots: ["/test/system-data"],
      builtinDataRoots: ["/package/data"],
    });

    expect(paths.configCandidates).toEqual([
      {
        origin: "explicit",
        path: "/test/config.toml",
        required: true,
      },
    ]);
    expect(paths.dataRoots).toEqual(["/test/data", "/package/data"]);
    expect(paths.warnings).toEqual([]);
  });

  it("requires every explicit or built-in root to be absolute", () => {
    expect(() =>
      resolveAppearancePaths({ explicitConfigPath: "config.toml" }),
    ).toThrow(AppearancePathError);
    expect(() =>
      resolveAppearancePaths({ explicitDataRoots: ["assets"] }),
    ).toThrow(AppearancePathError);
    expect(() =>
      resolveAppearancePaths({ builtinDataRoots: ["share/browser-tty"] }),
    ).toThrow(AppearancePathError);
    expect(() =>
      resolveAppearancePaths({ systemDataRoots: ["run/current-system"] }),
    ).toThrow(AppearancePathError);
    expect(() =>
      resolveAppearancePaths({ explicitConfigPath: "/config\nspoof.toml" }),
    ).toThrow(AppearancePathError);
  });

  it("retains the required explicit candidate when paths coincide", () => {
    const paths = resolveAppearancePaths({
      environment: {
        HOME: "/home/test",
        XDG_CONFIG_HOME: "/config",
      },
      explicitConfigPath: "/config/browser-tty/config.toml",
    });

    expect(paths.configCandidates.at(-1)).toEqual({
      origin: "explicit",
      path: "/config/browser-tty/config.toml",
      required: true,
    });
    expect(
      paths.configCandidates.filter(
        ({ path }) => path === "/config/browser-tty/config.toml",
      ),
    ).toHaveLength(1);
  });
});
