import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "smol-toml";
import { runAppearanceConfigCli, type AppearanceCliIo } from "./cli.js";
import {
  writeSolidBackground,
  writeTestFont,
  writeTestTheme,
} from "./runtime-test-helpers.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "browser-tty-config-cli-"));
  roots.push(root);
  return root;
}

function capturedIo(): AppearanceCliIo & {
  readonly output: () => { stdout: string; stderr: string };
} {
  let stdout = "";
  let stderr = "";
  return {
    stdout: { write: (value) => (stdout += value) },
    stderr: { write: (value) => (stderr += value) },
    output: () => ({ stdout, stderr }),
  };
}

describe("appearance config CLI", () => {
  it("reports only explicit inputs in isolated mode", async () => {
    const root = await temporaryRoot();
    const config = join(root, "config.toml");
    const data = join(root, "data");
    const builtin = join(root, "builtin");
    const io = capturedIo();
    const exitCode = await runAppearanceConfigCli(
      [
        "paths",
        "--json",
        "--isolated",
        "--config",
        config,
        "--data-dir",
        data,
      ],
      {
        HOME: join(root, "hostile-home"),
        XDG_CONFIG_DIRS: join(root, "hostile-system"),
        BROWSER_TTY_BUILTIN_DATA_ROOT: builtin,
      },
      io,
    );

    expect(exitCode).toBe(0);
    expect(io.output().stderr).toBe("");
    expect(JSON.parse(io.output().stdout)).toEqual({
      isolated: true,
      configCandidates: [
        { path: config, origin: "explicit", required: true },
      ],
      dataRoots: [data, builtin],
      warnings: [],
    });
  });

  it("checks and dumps a normalized explicit configuration", async () => {
    const root = await temporaryRoot();
    const config = join(root, "config.toml");
    const data = join(root, "data");
    await Promise.all([
      writeTestFont(data, "test-font"),
      writeTestTheme(data),
      writeSolidBackground(data, "night-sky"),
    ]);
    await writeFile(
      config,
      `version = 1

[terminal.font]
preset = "test-font"
size = 17.5
features = ["liga", "zero"]

[appearance.background]
preset = "night-sky"
shade = 0.7
fps = 24
render_scale = 0.5
`,
    );

    const checkIo = capturedIo();
    expect(
      await runAppearanceConfigCli(
        ["check", "--isolated", "--config", config, "--data-dir", data],
        {},
        checkIo,
      ),
    ).toBe(0);
    expect(checkIo.output()).toEqual({
      stdout:
        "browser-tty configuration and referenced bundles are valid (1 layer).\n",
      stderr: "",
    });

    const dumpIo = capturedIo();
    expect(
      await runAppearanceConfigCli(
        ["dump", "--isolated", "--config", config, "--data-dir", data],
        {},
        dumpIo,
      ),
    ).toBe(0);
    expect(parse(dumpIo.output().stdout)).toMatchObject({
      version: 3,
      terminal: {
        font: {
          preset: "test-font",
          size: 17.5,
          line_height: 1.4,
          features: ["liga", "zero"],
        },
      },
      appearance: {
        default_profile: "default",
        theme: "default",
        background: {
          preset: "night-sky",
          shade: 0.7,
          fps: 24,
          render_scale: 0.5,
        },
        profiles: { default: { label: "Default" } },
      },
    });
  });

  it("accepts isolated discovery from environment variables", async () => {
    const root = await temporaryRoot();
    const config = join(root, " config.toml ");
    const data = join(root, "data");
    await Promise.all([
      writeTestFont(data),
      writeTestTheme(data),
      writeSolidBackground(data),
    ]);
    await writeFile(config, "version = 1\n");
    const io = capturedIo();

    expect(
      await runAppearanceConfigCli(
        ["check", "--json"],
        {
          BROWSER_TTY_CONFIG: config,
          BROWSER_TTY_CONFIG_ISOLATED: "1",
          BROWSER_TTY_DATA_DIRS: JSON.stringify([data]),
        },
        io,
      ),
    ).toBe(0);
    const output = JSON.parse(io.output().stdout) as {
      valid: boolean;
      layerCount: number;
      dataRootCount: number;
    };
    expect(output.valid).toBe(true);
    expect(output.layerCount).toBe(1);
    expect(output.dataRootCount).toBe(1);
  });

  it("round-trips exact multiline profile program code", async () => {
    const root = await temporaryRoot();
    const config = join(root, "config.toml");
    const data = join(root, "data");
    const code = `export default ({ canvas }) => ({
  frame() { canvas.width += 0; },
});\n`;
    await Promise.all([writeTestFont(data), writeTestTheme(data)]);
    await writeFile(
      config,
      `version = 3
[appearance]
default_profile = "code"
[appearance.profiles.code]
label = "Code"
[appearance.profiles.code.background]
shade = 0.4
fps = 24
render_scale = 0.5
[appearance.profiles.code.background.program]
backend = "canvas2d"
code = ${JSON.stringify(code)}
`,
    );

    const io = capturedIo();
    expect(
      await runAppearanceConfigCli(
        ["dump", "--json", "--isolated", "--config", config, "--data-dir", data],
        {},
        io,
      ),
    ).toBe(0);
    expect(io.output().stderr).toBe("");
    expect(JSON.parse(io.output().stdout)).toMatchObject({
      version: 3,
      appearance: {
        default_profile: "code",
        profiles: {
          code: {
            label: "Code",
            background: {
              shade: 0.4,
              fps: 24,
              render_scale: 0.5,
              program: { backend: "canvas2d", code },
            },
          },
        },
      },
    });
  });

  it("gives command-line data roots priority over environment roots", async () => {
    const root = await temporaryRoot();
    const config = join(root, "config.toml");
    const commandLineData = join(root, "command-line-data");
    const environmentData = join(root, "environment-data");
    await Promise.all([
      writeTestFont(commandLineData, "jetbrains-mono-nerd", "command-line"),
      writeTestTheme(commandLineData, "default", "#abcdef"),
      writeSolidBackground(commandLineData, "solid", "#123456"),
      writeTestFont(environmentData, "jetbrains-mono-nerd", "environment"),
      writeTestTheme(environmentData, "default", "#fedcba"),
      writeSolidBackground(environmentData, "solid", "#654321"),
    ]);
    await writeFile(config, "version = 1\n");

    const revisionFor = async (
      dataRoots: readonly string[],
      environmentRoots: readonly string[] = [],
    ): Promise<string> => {
      const io = capturedIo();
      const arguments_ = [
        "check",
        "--json",
        "--isolated",
        "--config",
        config,
        ...dataRoots.flatMap((dataRoot) => ["--data-dir", dataRoot]),
      ];
      expect(
        await runAppearanceConfigCli(
          arguments_,
          environmentRoots.length === 0
            ? {}
            : {
                BROWSER_TTY_DATA_DIRS: JSON.stringify(environmentRoots),
              },
          io,
        ),
      ).toBe(0);
      expect(io.output().stderr).toBe("");
      return (JSON.parse(io.output().stdout) as { revision: string }).revision;
    };

    const commandLineRevision = await revisionFor([commandLineData]);
    const environmentRevision = await revisionFor([], [environmentData]);
    const combinedRevision = await revisionFor(
      [commandLineData],
      [environmentData],
    );

    expect(commandLineRevision).not.toBe(environmentRevision);
    expect(combinedRevision).toBe(commandLineRevision);
  });

  it("reports schema errors without starting the gateway", async () => {
    const root = await temporaryRoot();
    const config = join(root, "config.toml");
    await writeFile(config, "version = 1\nunknown = true\n");
    const io = capturedIo();

    expect(
      await runAppearanceConfigCli(
        ["check", "--isolated", "--config", config],
        {},
        io,
      ),
    ).toBe(1);
    expect(io.output().stdout).toBe("");
    expect(io.output().stderr).toContain(config);
    expect(io.output().stderr).toContain("unknown key: unknown");
  });

  it.each(["check", "dump"] as const)(
    "%s rejects a configuration that references an absent bundle",
    async (command) => {
      const root = await temporaryRoot();
      const config = join(root, "config.toml");
      const data = join(root, "data");
      await Promise.all([
        writeTestFont(data),
        writeTestTheme(data),
        writeSolidBackground(data),
      ]);
      await writeFile(
        config,
        'version = 1\n[terminal.font]\npreset = "missing-font"\n',
      );
      const io = capturedIo();
      expect(
        await runAppearanceConfigCli(
          [command, "--isolated", "--config", config, "--data-dir", data],
          {},
          io,
        ),
      ).toBe(1);
      expect(io.output().stdout).toBe("");
      expect(io.output().stderr).toContain("terminal.font.preset");
      expect(io.output().stderr).toContain("missing-font");
    },
  );

  it("uses exit code two for invalid command syntax", async () => {
    const io = capturedIo();
    expect(await runAppearanceConfigCli(["wat"], {}, io)).toBe(2);
    expect(io.output().stderr).toContain("Unknown config command: wat");
    expect(io.output().stderr).toContain("Usage:");
  });

  it("shows top-level config help without requiring a subcommand", async () => {
    const io = capturedIo();
    expect(await runAppearanceConfigCli(["--help"], {}, io)).toBe(0);
    expect(io.output().stdout).toContain("browser-tty config check");
    expect(io.output().stderr).toBe("");
  });
});
