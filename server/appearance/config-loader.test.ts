import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_APPEARANCE_CONFIG_BYTES,
  AppearanceConfigError,
  loadAppearanceConfig,
  parseAppearanceConfigText,
} from "./config-loader.js";

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "browser-tty-config-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function writeXdgConfig(root: string, contents: string): Promise<string> {
  const directory = join(root, "browser-tty");
  await mkdir(directory, { recursive: true });
  const path = join(directory, "config.toml");
  await writeFile(path, contents, "utf8");
  return path;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("loadAppearanceConfig", () => {
  it("merges system, user, and explicit files from low to high precedence", async () => {
    const root = await temporaryDirectory();
    const systemLow = join(root, "system-low");
    const systemHigh = join(root, "system-high");
    const user = join(root, "user");
    const explicit = join(root, "explicit.toml");
    const lowPath = await writeXdgConfig(
      systemLow,
      `version = 1
[terminal.font]
size = 11
features = []
[appearance.background]
fps = 12
`,
    );
    const highPath = await writeXdgConfig(
      systemHigh,
      `version = 1
[terminal.font]
preset = "system-font"
size = 13
`,
    );
    const userPath = await writeXdgConfig(
      user,
      `version = 1
[terminal.font]
size = 17
[appearance]
theme = "user-theme"
`,
    );
    await writeFile(
      explicit,
      `version = 1
[appearance.background]
shade = 0.7
`,
      "utf8",
    );

    const loaded = await loadAppearanceConfig({
      environment: {
        HOME: join(root, "home"),
        XDG_CONFIG_DIRS: `${systemHigh}:${systemLow}`,
        XDG_CONFIG_HOME: user,
        XDG_DATA_DIRS: join(root, "data-system"),
        XDG_DATA_HOME: join(root, "data-user"),
      },
      explicitConfigPath: explicit,
    });

    expect(loaded.settings.terminal.font).toEqual({
      preset: "system-font",
      size: 17,
      lineHeight: 1.4,
      features: [],
    });
    expect(loaded.settings.appearance).toEqual({
      theme: "user-theme",
      background: {
        preset: "solid",
        shade: 0.7,
        fps: 12,
        renderScale: 0.75,
      },
      defaultProfile: "default",
      profiles: { default: { label: "Default" } },
      profilesExplicit: false,
    });
    expect(loaded.provenance.layers.map(({ path }) => path)).toEqual([
      lowPath,
      highPath,
      userPath,
      explicit,
    ]);
    expect(loaded.provenance.values["terminal.font.preset"]).toMatchObject({
      kind: "file",
      path: highPath,
    });
    expect(loaded.provenance.values["terminal.font.size"]).toMatchObject({
      kind: "file",
      path: userPath,
    });
    expect(
      loaded.provenance.values["appearance.background.shade"],
    ).toMatchObject({ kind: "file", path: explicit });
    expect(
      loaded.provenance.values["appearance.background.render_scale"],
    ).toEqual({ kind: "default" });
    expect(Object.isFrozen(loaded)).toBe(true);
    expect(Object.isFrozen(loaded.provenance.values)).toBe(true);
  });

  it("merges mixed v1 and v2 layers and rejects a missing configured default", async () => {
    const root = await temporaryDirectory();
    const system = join(root, "system");
    const user = join(root, "user");
    await writeXdgConfig(
      system,
      `version = 1
[appearance]
theme = "system-theme"
[appearance.background]
shade = 0.8
`,
    );
    const userPath = await writeXdgConfig(
      user,
      `version = 2
[appearance]
default_profile = "work"
[appearance.profiles.work]
label = "Work"
theme = "work-theme"
[appearance.profiles.work.background]
preset = "work-motion"
`,
    );
    const options = {
      environment: {
        HOME: join(root, "home"),
        XDG_CONFIG_DIRS: system,
        XDG_CONFIG_HOME: user,
        XDG_DATA_DIRS: join(root, "data-system"),
        XDG_DATA_HOME: join(root, "data-user"),
      },
    };
    const loaded = await loadAppearanceConfig(options);
    expect(loaded.settings).toMatchObject({
      version: 3,
      appearance: {
        theme: "system-theme",
        background: { shade: 0.8 },
        defaultProfile: "work",
        profiles: {
          work: {
            label: "Work",
            theme: "work-theme",
            background: { preset: "work-motion" },
          },
        },
        profilesExplicit: true,
      },
    });
    expect(
      loaded.provenance.values["appearance.profiles.work.background.preset"],
    ).toMatchObject({ path: userPath });

    await writeXdgConfig(
      user,
      `version = 2
[appearance]
default_profile = "missing"
`,
    );
    await expect(loadAppearanceConfig(options)).rejects.toMatchObject({
      code: "invalid-schema",
      configPath: userPath,
      keyPath: "config.appearance.default_profile",
    });

    await writeXdgConfig(
      user,
      `version = 2
[appearance.profiles]
`,
    );
    await expect(loadAppearanceConfig(options)).rejects.toMatchObject({
      code: "invalid-schema",
      configPath: userPath,
      keyPath: "config.appearance.default_profile",
    });
  });

  it("attributes an atomic version 3 program and independent numeric override", async () => {
    const root = await temporaryDirectory();
    const system = join(root, "system");
    const user = join(root, "user");
    const code = "export default () => ({ frame() {} });\n";
    const systemPath = await writeXdgConfig(
      system,
      `version = 3
[appearance]
default_profile = "gpu"
[appearance.profiles.gpu]
label = "GPU"
[appearance.profiles.gpu.background]
fps = 24
[appearance.profiles.gpu.background.program]
backend = "webgpu"
code = ${JSON.stringify(code)}
`,
    );
    const userPath = await writeXdgConfig(
      user,
      `version = 3
[appearance.profiles.gpu.background]
shade = 0.72
`,
    );

    const loaded = await loadAppearanceConfig({
      environment: {
        HOME: join(root, "home"),
        XDG_CONFIG_DIRS: system,
        XDG_CONFIG_HOME: user,
        XDG_DATA_DIRS: join(root, "data-system"),
        XDG_DATA_HOME: join(root, "data-user"),
      },
    });
    expect(loaded.settings.appearance.profiles.gpu?.background).toEqual({
      program: { backend: "webgpu", code },
      shade: 0.72,
      fps: 24,
    });
    expect(
      loaded.provenance.values[
        "appearance.profiles.gpu.background.program.backend"
      ],
    ).toMatchObject({ path: systemPath });
    expect(
      loaded.provenance.values[
        "appearance.profiles.gpu.background.program.code"
      ],
    ).toMatchObject({ path: systemPath });
    expect(
      loaded.provenance.values["appearance.profiles.gpu.background.shade"],
    ).toMatchObject({ path: userPath });
  });

  it("ignores every ordinary XDG layer in isolated mode", async () => {
    const root = await temporaryDirectory();
    const poisoned = join(root, "poisoned-config");
    await writeXdgConfig(poisoned, "this is not TOML");
    const explicit = join(root, "isolated.toml");
    await writeFile(
      explicit,
      `version = 1
[terminal.font]
preset = "isolated-font"
`,
      "utf8",
    );

    const loaded = await loadAppearanceConfig({
      environment: {
        HOME: join(root, "poisoned-home"),
        XDG_CONFIG_DIRS: poisoned,
        XDG_CONFIG_HOME: poisoned,
        XDG_DATA_DIRS: "relative-poison",
        XDG_DATA_HOME: "relative-poison",
      },
      isolated: true,
      explicitConfigPath: explicit,
      explicitDataRoots: [join(root, "data")],
    });

    expect(loaded.settings.terminal.font.preset).toBe("isolated-font");
    expect(loaded.provenance.layers).toHaveLength(1);
    expect(loaded.dataRoots).toEqual([join(root, "data")]);
    expect(loaded.warnings).toEqual([]);
  });

  it("accepts a symlink to an immutable regular config file", async () => {
    const root = await temporaryDirectory();
    const target = join(root, "store-config.toml");
    const link = join(root, "config.toml");
    await writeFile(target, "version = 1\n[appearance]\ntheme = \"linked\"\n");
    await symlink(target, link);

    const loaded = await loadAppearanceConfig({
      isolated: true,
      explicitConfigPath: link,
    });

    expect(loaded.settings.appearance.theme).toBe("linked");
  });

  it("fails when an explicit config file is absent", async () => {
    const root = await temporaryDirectory();

    await expect(
      loadAppearanceConfig({
        isolated: true,
        explicitConfigPath: join(root, "missing.toml"),
      }),
    ).rejects.toMatchObject({
      code: "not-found",
      configPath: join(root, "missing.toml"),
    });
  });

  it("bounds config reads even when a file is larger than its schema", async () => {
    const root = await temporaryDirectory();
    const config = join(root, "large.toml");
    await writeFile(config, Buffer.alloc(MAX_APPEARANCE_CONFIG_BYTES + 1, 32));

    await expect(
      loadAppearanceConfig({ isolated: true, explicitConfigPath: config }),
    ).rejects.toMatchObject({ code: "too-large", configPath: config });
  });

  it("rejects malformed UTF-8 before parsing TOML", async () => {
    const root = await temporaryDirectory();
    const config = join(root, "invalid-utf8.toml");
    await writeFile(config, Buffer.from([0xff, 0xfe, 0xfd]));

    await expect(
      loadAppearanceConfig({ isolated: true, explicitConfigPath: config }),
    ).rejects.toMatchObject({ code: "invalid-utf8", configPath: config });
  });

  it.skipIf(process.platform === "win32")(
    "rejects a FIFO without waiting for a writer",
    async () => {
      const root = await temporaryDirectory();
      const config = join(root, "config.toml");
      const created = spawnSync("mkfifo", [config], { encoding: "utf8" });
      expect(created).toMatchObject({ signal: null, status: 0 });

      await expect(
        loadAppearanceConfig({ isolated: true, explicitConfigPath: config }),
      ).rejects.toMatchObject({ code: "not-regular", configPath: config });

      const linked = join(root, "linked.toml");
      await symlink(config, linked);
      await expect(
        loadAppearanceConfig({ isolated: true, explicitConfigPath: linked }),
      ).rejects.toMatchObject({ code: "not-regular", configPath: linked });
    },
  );
});

describe("parseAppearanceConfigText", () => {
  it("reports TOML line and column without discarding parser diagnostics", () => {
    let thrown: unknown;
    try {
      parseAppearanceConfigText("version = 1\n[appearance\n", "/config.toml");
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(AppearanceConfigError);
    expect(thrown).toMatchObject({
      code: "invalid-toml",
      configPath: "/config.toml",
      line: 2,
    });
    expect((thrown as Error).message).toMatch(/^\/config\.toml:2:\d+:/u);
  });

  it("rejects duplicate TOML declarations", () => {
    expect(() =>
      parseAppearanceConfigText("version = 1\nversion = 1\n"),
    ).toThrow(AppearanceConfigError);
  });

  it("reports the strict schema path", () => {
    expect(() =>
      parseAppearanceConfigText(
        "version = 1\n[appearance.background]\nremote_url = \"https://example.test\"\n",
        "/config.toml",
      ),
    ).toThrow(/config\.appearance\.background.*unknown key/u);
  });
});
