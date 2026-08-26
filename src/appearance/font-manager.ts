import type { PublicFont } from "../../shared/appearance-protocol.js";

interface FontFaceSetLike {
  add(font: FontFace): FontFaceSetLike;
  delete(font: FontFace): boolean;
}

export interface FontPlatform {
  readonly fonts: FontFaceSetLike;
  readonly createFace: (
    family: string,
    source: string,
    descriptors: FontFaceDescriptors,
  ) => FontFace;
}

export interface PreparedFont {
  readonly family: string;
  commit(): void;
  dispose(): void;
}

function browserPlatform(document: Document): FontPlatform {
  return {
    fonts: document.fonts,
    createFace: (family, source, descriptors) =>
      new FontFace(family, source, descriptors),
  };
}

function quotedUrl(url: string): string {
  return `url(${JSON.stringify(url)}) format("woff2")`;
}

export function fontFeatureSettings(features: readonly string[]): string {
  return features.length === 0
    ? "normal"
    : features.map((feature) => `${JSON.stringify(feature)} 1`).join(", ");
}

export class FontManager {
  private readonly platform: FontPlatform;
  private active: FontFace[] = [];
  private destroyed = false;

  public constructor(document: Document, platform?: FontPlatform) {
    this.platform = platform ?? browserPlatform(document);
  }

  public async prepare(font: PublicFont): Promise<PreparedFont> {
    if (this.destroyed) throw new Error("The font manager has been destroyed.");
    const faces = font.faces.map((face) =>
      this.platform.createFace(font.family, quotedUrl(face.url), {
        display: "block",
        style: face.style,
        weight: String(face.weight),
      }),
    );
    try {
      await Promise.all(faces.map((face) => face.load()));
    } catch (error) {
      for (const face of faces) this.platform.fonts.delete(face);
      throw error;
    }
    let committed = false;
    let disposed = false;
    return {
      family: font.family,
      commit: () => {
        if (disposed || committed || this.destroyed) return;
        committed = true;
        for (const face of faces) this.platform.fonts.add(face);
        const previous = this.active;
        this.active = faces;
        for (const face of previous) this.platform.fonts.delete(face);
      },
      dispose: () => {
        if (disposed) return;
        disposed = true;
        if (!committed) {
          for (const face of faces) this.platform.fonts.delete(face);
        }
      },
    };
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const face of this.active) this.platform.fonts.delete(face);
    this.active = [];
  }
}
