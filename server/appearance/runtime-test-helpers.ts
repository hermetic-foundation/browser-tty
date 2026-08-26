import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAppearancePaths, type ResolvedAppearancePaths } from "./xdg-paths.js";

const STATIC_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAFElEQVR4nGPstlnGgA2wYBUdtBIAJsIBi6p2X/8AAAAASUVORK5CYII=",
  "base64",
);

export interface AppearanceRuntimeFixture {
  readonly root: string;
  readonly configPath: string;
  readonly dataRoot: string;
  readonly paths: ResolvedAppearancePaths;
}

export async function writeTestConfig(
  path: string,
  options: {
    readonly font?: string;
    readonly theme?: string;
    readonly background?: string;
    readonly size?: number;
    readonly shade?: number;
    readonly fps?: number;
    readonly renderScale?: number;
  } = {},
): Promise<void> {
  await writeFile(
    path,
    `version = 1
[terminal.font]
preset = "${options.font ?? "jetbrains-mono-nerd"}"
size = ${options.size ?? 14}
features = ["liga", "calt"]

[appearance]
theme = "${options.theme ?? "default"}"

[appearance.background]
preset = "${options.background ?? "solid"}"
shade = ${options.shade ?? 0.55}
fps = ${options.fps ?? 30}
render_scale = ${options.renderScale ?? 0.75}
`,
  );
}

export async function writeTestFont(
  dataRoot: string,
  id = "jetbrains-mono-nerd",
  marker = "font-v1",
): Promise<string> {
  const directory = join(dataRoot, "fonts", id);
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "font.toml"),
    `version = 1
[faces]
regular = "regular.woff2"
bold = "bold.woff2"
italic = "italic.woff2"
bold_italic = "bold-italic.woff2"
`,
  );
  for (const face of ["regular", "bold", "italic", "bold-italic"]) {
    await writeFile(
      join(directory, `${face}.woff2`),
      Buffer.concat([Buffer.from("wOF2", "ascii"), Buffer.from(`${marker}-${face}`)]),
    );
  }
  return directory;
}

export async function writeTestTheme(
  dataRoot: string,
  id = "default",
  foreground = "#d8dee9",
): Promise<string> {
  const directory = join(dataRoot, "themes", id);
  await mkdir(directory, { recursive: true });
  const palette = Array.from({ length: 16 }, (_, index) =>
    `"#${index.toString(16).padStart(6, "0")}"`,
  ).join(", ");
  await writeFile(
    join(directory, "theme.toml"),
    `version = 1
foreground = "${foreground}"
background = "#0b0e14"
cursor = "#e6edf3"
muted = "#738091"
border = "#1d2430"
palette = [${palette}]
`,
  );
  return directory;
}

export async function writeSolidBackground(
  dataRoot: string,
  id = "solid",
  color = "#0b0e14",
): Promise<string> {
  const directory = join(dataRoot, "backgrounds", id);
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "background.toml"),
    `version = 1\ntype = "solid"\ncolor = "${color}"\n`,
  );
  return directory;
}

export async function writeVideoBackground(
  dataRoot: string,
  id = "motion",
  marker = "video-v1",
): Promise<string> {
  const directory = join(dataRoot, "backgrounds", id);
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "background.toml"),
    'version = 1\ntype = "video"\nfile = "ambient.webm"\nposter = "poster.png"\n',
  );
  await writeFile(
    join(directory, "ambient.webm"),
    Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from(marker)]),
  );
  await writeFile(
    join(directory, "poster.png"),
    STATIC_PNG,
  );
  return directory;
}

export async function createAppearanceRuntimeFixture(): Promise<AppearanceRuntimeFixture> {
  const root = await mkdtemp(join(tmpdir(), "browser-tty-runtime-"));
  const configPath = join(root, "config.toml");
  const dataRoot = join(root, "data");
  await mkdir(dataRoot);
  await Promise.all([
    writeTestConfig(configPath),
    writeTestFont(dataRoot),
    writeTestTheme(dataRoot),
    writeSolidBackground(dataRoot),
  ]);
  return {
    root,
    configPath,
    dataRoot,
    paths: resolveAppearancePaths({
      environment: {},
      isolated: true,
      explicitConfigPath: configPath,
      explicitDataRoots: [dataRoot],
    }),
  };
}
