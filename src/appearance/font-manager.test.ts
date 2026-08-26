import { describe, expect, it } from "vitest";
import type { PublicFont } from "../../shared/appearance-protocol.js";
import {
  FontManager,
  fontFeatureSettings,
  type FontPlatform,
} from "./font-manager.js";

class FakeFace {
  public loaded = false;
  public constructor(
    public readonly family: string,
    public readonly source: string,
    public readonly descriptors: FontFaceDescriptors,
  ) {}
  public async load(): Promise<FontFace> {
    this.loaded = true;
    return this as unknown as FontFace;
  }
}

function font(family: string): PublicFont {
  return {
    preset: "test-font",
    family,
    size: 16,
    lineHeight: 1.4,
    features: ["liga", "calt"],
    faces: [
      { weight: 400, style: "normal", url: "/regular.woff2" },
      { weight: 700, style: "normal", url: "/bold.woff2" },
      { weight: 400, style: "italic", url: "/italic.woff2" },
      { weight: 700, style: "italic", url: "/bold-italic.woff2" },
    ],
  };
}

describe("FontManager", () => {
  it("loads every face before atomically replacing the active set", async () => {
    const active = new Set<FontFace>();
    const created: FakeFace[] = [];
    const platform: FontPlatform = {
      fonts: {
        add(face) {
          active.add(face);
          return this;
        },
        delete: (face) => active.delete(face),
      },
      createFace: (family, source, descriptors) => {
        const face = new FakeFace(family, source, descriptors);
        created.push(face);
        return face as unknown as FontFace;
      },
    };
    const manager = new FontManager({} as Document, platform);
    const first = await manager.prepare(font("BrowserTTY-first"));
    expect(active.size).toBe(0);
    expect(created.every((face) => face.loaded)).toBe(true);
    first.commit();
    expect(active.size).toBe(4);

    const second = await manager.prepare(font("BrowserTTY-second"));
    expect(active.size).toBe(4);
    second.commit();
    expect(active.size).toBe(4);
    expect(
      [...active].every(
        (face) =>
          (face as unknown as FakeFace).family === "BrowserTTY-second",
      ),
    ).toBe(true);
    manager.destroy();
    expect(active.size).toBe(0);
  });

  it("constructs feature settings without accepting raw CSS syntax", () => {
    expect(fontFeatureSettings(["liga", "ss01"])).toBe('"liga" 1, "ss01" 1');
    expect(fontFeatureSettings([])).toBe("normal");
  });
});
