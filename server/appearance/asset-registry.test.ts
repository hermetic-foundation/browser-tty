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
  APPEARANCE_ASSET_URL_PREFIX,
  MAX_APPEARANCE_DATA_ROOTS,
  MAX_APPEARANCE_MANIFEST_BYTES,
  AppearanceAssetRegistryError,
  buildAppearanceAssetRegistry,
} from "./asset-registry.js";

const temporaryRoots: string[] = [];
const PALETTE = Array.from({ length: 16 }, (_, index) =>
  `"#${index.toString(16).padStart(6, "0")}"`,
).join(", ");
const STATIC_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAFElEQVR4nGPstlnGgA2wYBUdtBIAJsIBi6p2X/8AAAAASUVORK5CYII=",
  "base64",
);
const STATIC_GIF = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
  "base64",
);

function staticJpeg(width = 1, height = 1): Buffer {
  const frame = Buffer.alloc(11);
  frame.writeUInt16BE(11, 0);
  frame[2] = 8;
  frame.writeUInt16BE(height, 3);
  frame.writeUInt16BE(width, 5);
  frame[7] = 1;
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xc0]),
    frame,
    Buffer.from([0xff, 0xd9]),
  ]);
}

function staticWebp(width = 1, height = 1): Buffer {
  const extended = Buffer.alloc(10);
  extended.writeUIntLE(width - 1, 4, 3);
  extended.writeUIntLE(height - 1, 7, 3);
  const body = Buffer.concat([
    Buffer.from("WEBPVP8X", "ascii"),
    Buffer.from([10, 0, 0, 0]),
    extended,
  ]);
  const header = Buffer.alloc(8);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

function metadataPng(width: number, height: number, animated = false): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(data.length, 0);
    header.write(type, 4, 4, "ascii");
    return Buffer.concat([header, data, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    ...(animated ? [chunk("acTL", Buffer.alloc(8))] : []),
    chunk("IDAT", Buffer.alloc(0)),
  ]);
}

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "browser-tty-assets-"));
  temporaryRoots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((root) =>
      rm(root, { recursive: true, force: true }),
    ),
  );
});

function binary(signature: readonly number[] | string, marker = ""): Buffer {
  const prefix =
    typeof signature === "string" ? Buffer.from(signature, "ascii") : Buffer.from(signature);
  return Buffer.concat([prefix, Buffer.from(marker, "utf8")]);
}

async function fontBundle(root: string, id: string, marker: string): Promise<string> {
  const directory = join(root, "fonts", id);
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
    await writeFile(join(directory, `${face}.woff2`), binary("wOF2", `${marker}-${face}`));
  }
  return directory;
}

async function backgroundBundle(
  root: string,
  id: string,
  manifest: string,
): Promise<string> {
  const directory = join(root, "backgrounds", id);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "background.toml"), manifest);
  return directory;
}

describe("appearance asset registry", () => {
  it("discovers all bundle kinds and exposes only opaque same-origin assets", async () => {
    const root = await temporaryRoot();
    await fontBundle(root, "terminal-font", "font");
    const image = await backgroundBundle(
      root,
      "still",
      'version = 1\ntype = "image"\nfile = "wallpaper.png"\n',
    );
    await writeFile(
      join(image, "wallpaper.png"),
      STATIC_PNG,
    );
    const video = await backgroundBundle(
      root,
      "motion",
      'version = 1\ntype = "video"\nfile = "ambient.webm"\nposter = "poster.jpg"\n',
    );
    await writeFile(join(video, "ambient.webm"), binary([0x1a, 0x45, 0xdf, 0xa3], "video"));
    await writeFile(join(video, "poster.jpg"), staticJpeg());
    await backgroundBundle(
      root,
      "flat",
      'version = 1\ntype = "solid"\ncolor = "#101820"\n',
    );
    const theme = join(root, "themes", "night");
    await mkdir(theme, { recursive: true });
    await writeFile(
      join(theme, "theme.toml"),
      `version = 1
foreground = "#ddeeff"
background = "#010203"
cursor = "#ffffff"
muted = "#334455"
border = "#667788"
palette = [${PALETTE}]
`,
    );

    const registry = await buildAppearanceAssetRegistry([root]);
    expect(registry.publicSnapshot.fonts.map(({ id }) => id)).toEqual([
      "terminal-font",
    ]);
    expect(registry.publicSnapshot.backgrounds.map(({ id }) => id)).toEqual([
      "flat",
      "motion",
      "still",
    ]);
    expect(registry.publicSnapshot.themes).toHaveLength(1);
    const motion = registry.publicSnapshot.backgrounds.find(
      ({ id }) => id === "motion",
    );
    expect(motion).toMatchObject({ type: "video", muted: true });
    const serialized = JSON.stringify(registry.publicSnapshot);
    expect(serialized).not.toContain(root);
    expect(serialized).not.toContain("canonicalPath");
    for (const match of serialized.matchAll(/"url":"([^"]+)"/gu)) {
      expect(match[1]).toMatch(
        new RegExp(
          `^${APPEARANCE_ASSET_URL_PREFIX}[a-f0-9]{64}/[a-f0-9]{64}$`,
          "u",
        ),
      );
    }
    const face = registry.publicSnapshot.fonts[0]?.faces.regular;
    expect(face).toBeDefined();
    expect(registry.getAsset(face!.id)?.canonicalPath).toContain(root);
    expect(registry.assetCount).toBe(7);
  });

  it("rejects legacy procedural manifests instead of registering baked code", async () => {
    const root = await temporaryRoot();
    await backgroundBundle(
      root,
      "legacy-procedural",
      'version = 2\ntype = "procedural"\npreset = "aurora"\nbackend = "webgpu"\n',
    );

    await expect(buildAppearanceAssetRegistry([root])).rejects.toMatchObject({
      code: "bundle-invalid",
    });
  });

  it("uses the first complete bundle without merging lower-root files", async () => {
    const high = await temporaryRoot();
    const low = await temporaryRoot();
    const highBundle = await fontBundle(high, "shared", "high");
    await fontBundle(low, "shared", "low");

    const registry = await buildAppearanceAssetRegistry([high, low]);
    const face = registry.publicSnapshot.fonts[0]!.faces.regular;
    expect(registry.getAsset(face.id)?.canonicalPath).toBe(
      join(highBundle, "regular.woff2"),
    );
    expect(registry.publicSnapshot.fonts).toHaveLength(1);
  });

  it("allows a manifest-less directory to fall through but rejects an incomplete higher bundle", async () => {
    const high = await temporaryRoot();
    const low = await temporaryRoot();
    await mkdir(join(high, "fonts", "shared"), { recursive: true });
    await fontBundle(low, "shared", "low");
    expect((await buildAppearanceAssetRegistry([high, low])).publicSnapshot.fonts)
      .toHaveLength(1);

    await writeFile(
      join(high, "fonts", "shared", "font.toml"),
      `version = 1
[faces]
regular = "missing.woff2"
bold = "missing.woff2"
italic = "missing.woff2"
bold_italic = "missing.woff2"
`,
    );
    await expect(buildAppearanceAssetRegistry([high, low])).rejects.toMatchObject({
      code: "asset-invalid",
    });
  });

  it("accepts store-style bundle and asset symlinks but still requires regular files", async () => {
    const root = await temporaryRoot();
    const store = await temporaryRoot();
    const storeBundle = await fontBundle(store, "linked-font", "store");
    const externalFace = join(store, "external-face.woff2");
    await writeFile(externalFace, binary("wOF2", "external"));
    await rm(join(storeBundle, "regular.woff2"));
    await symlink(externalFace, join(storeBundle, "regular.woff2"));
    await mkdir(join(root, "fonts"), { recursive: true });
    await symlink(storeBundle, join(root, "fonts", "linked-font"));

    const registry = await buildAppearanceAssetRegistry([root]);
    const regular = registry.publicSnapshot.fonts[0]!.faces.regular;
    expect(registry.getAsset(regular.id)?.canonicalPath).toBe(externalFace);
    expect(JSON.stringify(registry.publicSnapshot)).not.toContain(store);

    const categoryRoot = await temporaryRoot();
    await symlink(join(store, "fonts"), join(categoryRoot, "fonts"));
    expect((await buildAppearanceAssetRegistry([categoryRoot])).publicSnapshot.fonts)
      .toHaveLength(1);

    await rm(join(storeBundle, "regular.woff2"));
    await mkdir(join(storeBundle, "regular.woff2"));
    await expect(buildAppearanceAssetRegistry([root])).rejects.toMatchObject({
      code: "asset-invalid",
    });
  });

  it("validates content signatures instead of trusting extensions", async () => {
    const root = await temporaryRoot();
    const bundle = await backgroundBundle(
      root,
      "fake-image",
      'version = 1\ntype = "image"\nfile = "not-really.png"\n',
    );
    await writeFile(join(bundle, "not-really.png"), "<script>alert(1)</script>");
    await expect(buildAppearanceAssetRegistry([root])).rejects.toMatchObject({
      code: "asset-invalid",
    });
  });

  it("rejects oversized decoded dimensions and animated raster assets", async () => {
    for (const [id, contents, code] of [
      ["oversized", metadataPng(8_192, 8_192), "asset-limit"],
      ["animated", metadataPng(8, 8, true), "asset-invalid"],
    ] as const) {
      const root = await temporaryRoot();
      const bundle = await backgroundBundle(
        root,
        id,
        `version = 1\ntype = "image"\nfile = "background.png"\n`,
      );
      await writeFile(join(bundle, "background.png"), contents);
      await expect(buildAppearanceAssetRegistry([root])).rejects.toMatchObject({
        code,
      });
    }
  });

  it("accepts each allowlisted raster and video container signature", async () => {
    const root = await temporaryRoot();
    const fixtures: readonly [string, string, Buffer][] = [
      [
        "png",
        "image.png",
        STATIC_PNG,
      ],
      ["jpeg", "image.jpeg", staticJpeg()],
      ["webp", "image.webp", staticWebp()],
      ["gif", "image.gif", STATIC_GIF],
      ["webm", "video.webm", binary([0x1a, 0x45, 0xdf, 0xa3])],
      [
        "mp4",
        "video.mp4",
        Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom")]),
      ],
    ];
    for (const [id, file, contents] of fixtures) {
      const type = file.endsWith(".webm") || file.endsWith(".mp4")
        ? "video"
        : "image";
      const bundle = await backgroundBundle(
        root,
        id,
        `version = 1\ntype = "${type}"\nfile = "${file}"\n`,
      );
      await writeFile(join(bundle, file), contents);
    }

    const registry = await buildAppearanceAssetRegistry([root]);
    expect(registry.publicSnapshot.backgrounds).toHaveLength(fixtures.length);
    expect(registry.assetCount).toBe(fixtures.length);
    expect(registry.publicSnapshot.revision).toMatch(/^[a-f0-9]{64}$/u);
    for (const background of registry.publicSnapshot.backgrounds) {
      if (background.type === "image" || background.type === "video") {
        expect(background.asset.url).toContain(
          `/${registry.publicSnapshot.revision}/`,
        );
      }
    }
  });

  it("caps roots and bounded manifest reads", async () => {
    await expect(
      buildAppearanceAssetRegistry(
        Array.from({ length: MAX_APPEARANCE_DATA_ROOTS + 1 }, () => "/missing"),
      ),
    ).rejects.toMatchObject({ code: "bundle-limit" });

    const root = await temporaryRoot();
    const bundle = join(root, "backgrounds", "oversized");
    await mkdir(bundle, { recursive: true });
    await writeFile(
      join(bundle, "background.toml"),
      Buffer.alloc(MAX_APPEARANCE_MANIFEST_BYTES + 1, 32),
    );
    await expect(buildAppearanceAssetRegistry([root])).rejects.toMatchObject({
      code: "manifest-invalid",
    });
  });

  it("rejects relative roots without exposing them in a public registry", async () => {
    await expect(buildAppearanceAssetRegistry(["relative/data"])).rejects.toBeInstanceOf(
      AppearanceAssetRegistryError,
    );
  });
});
