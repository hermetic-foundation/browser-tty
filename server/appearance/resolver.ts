import { createHash } from "node:crypto";
import {
  APPEARANCE_PROTOCOL_VERSION,
  parsePublicAppearanceSnapshot,
  type PublicAppearanceSnapshot,
} from "../../shared/appearance-protocol.js";
import {
  APPEARANCE_ASSET_URL_PREFIX,
  type AppearanceAssetRegistry,
  type PublicAppearanceAsset,
  type PublicBackgroundBundle,
  type PublicFontBundle,
  type PublicThemeBundle,
} from "./asset-registry.js";
import type { LoadedAppearanceConfig } from "./config-loader.js";
import type { AppearanceSettings } from "./schema.js";

export type AppearanceResolutionErrorCode =
  | "background-not-found"
  | "font-not-found"
  | "theme-not-found";

export class AppearanceResolutionError extends Error {
  override readonly name = "AppearanceResolutionError";

  public constructor(
    readonly code: AppearanceResolutionErrorCode,
    readonly preset: string,
    readonly keyPath: string,
  ) {
    super(`${keyPath}: preset is not registered: ${preset}`);
  }
}

function requiredBundle<T extends { readonly id: string }>(
  bundles: readonly T[],
  id: string,
  code: AppearanceResolutionErrorCode,
  keyPath: string,
): T {
  const bundle = bundles.find((candidate) => candidate.id === id);
  if (bundle === undefined) {
    throw new AppearanceResolutionError(code, id, keyPath);
  }
  return bundle;
}

function assetMaterial(asset: PublicAppearanceAsset): object {
  return {
    id: asset.id,
    mimeType: asset.mimeType,
    bytes: asset.bytes,
  };
}

function fontMaterial(font: PublicFontBundle): object {
  return {
    id: font.id,
    faces: {
      regular: assetMaterial(font.faces.regular),
      bold: assetMaterial(font.faces.bold),
      italic: assetMaterial(font.faces.italic),
      boldItalic: assetMaterial(font.faces.boldItalic),
    },
  };
}

function backgroundMaterial(background: PublicBackgroundBundle): object {
  if (background.type === "solid") {
    return { id: background.id, type: background.type, color: background.color };
  }
  if (background.type === "image") {
    return {
      id: background.id,
      type: background.type,
      asset: assetMaterial(background.asset),
    };
  }
  if (background.type === "video") {
    return {
      id: background.id,
      type: background.type,
      asset: assetMaterial(background.asset),
      ...(background.poster === undefined
        ? {}
        : { poster: assetMaterial(background.poster) }),
      muted: true,
    };
  }
  return {
    id: background.id,
    type: background.type,
    preset: background.preset,
  };
}

function themeMaterial(theme: PublicThemeBundle): object {
  return {
    id: theme.id,
    foreground: theme.foreground,
    background: theme.background,
    cursor: theme.cursor,
    muted: theme.muted,
    border: theme.border,
    palette: [...theme.palette],
  };
}

function digest(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(value), "utf8")
    .digest("hex");
}

function assetUrl(revision: string, asset: PublicAppearanceAsset): string {
  return `${APPEARANCE_ASSET_URL_PREFIX}${revision}/${asset.id}`;
}

function backgroundSnapshot(
  revision: string,
  settings: AppearanceSettings,
  bundle: PublicBackgroundBundle,
): object {
  const shade = settings.appearance.background.shade;
  if (bundle.type === "solid") {
    return {
      kind: "solid",
      preset: bundle.id,
      shade,
      color: bundle.color,
    };
  }
  if (bundle.type === "image") {
    return {
      kind: "image",
      preset: bundle.id,
      shade,
      url: assetUrl(revision, bundle.asset),
      fit: "cover",
      position: "center",
    };
  }
  if (bundle.type === "video") {
    return {
      kind: "video",
      preset: bundle.id,
      shade,
      url: assetUrl(revision, bundle.asset),
      ...(bundle.poster === undefined
        ? {}
        : { posterUrl: assetUrl(revision, bundle.poster) }),
      fit: "cover",
      position: "center",
      muted: true,
    };
  }
  return {
    kind: "procedural",
    preset: "aurora",
    shade,
    seed: Number.parseInt(digest(backgroundMaterial(bundle)).slice(0, 8), 16),
    fps: settings.appearance.background.fps,
    renderScale: settings.appearance.background.renderScale,
  };
}

/** Resolve logical preset IDs into one complete, browser-safe appearance. */
export function resolveAppearanceSettings(
  settings: AppearanceSettings,
  registry: AppearanceAssetRegistry,
): PublicAppearanceSnapshot {
  const font = requiredBundle(
    registry.publicSnapshot.fonts,
    settings.terminal.font.preset,
    "font-not-found",
    "terminal.font.preset",
  );
  const theme = requiredBundle(
    registry.publicSnapshot.themes,
    settings.appearance.theme,
    "theme-not-found",
    "appearance.theme",
  );
  const background = requiredBundle(
    registry.publicSnapshot.backgrounds,
    settings.appearance.background.preset,
    "background-not-found",
    "appearance.background.preset",
  );
  const material = {
    version: APPEARANCE_PROTOCOL_VERSION,
    settings,
    font: fontMaterial(font),
    theme: themeMaterial(theme),
    background: backgroundMaterial(background),
  };
  const revision = digest(material);
  const familyRevision = digest(fontMaterial(font)).slice(0, 24);
  const candidate = {
    version: APPEARANCE_PROTOCOL_VERSION,
    revision,
    font: {
      preset: font.id,
      family: `BrowserTTY-${familyRevision}`,
      size: settings.terminal.font.size,
      lineHeight: settings.terminal.font.lineHeight,
      features: [...settings.terminal.font.features],
      faces: [
        {
          weight: 400,
          style: "normal",
          url: assetUrl(revision, font.faces.regular),
        },
        {
          weight: 700,
          style: "normal",
          url: assetUrl(revision, font.faces.bold),
        },
        {
          weight: 400,
          style: "italic",
          url: assetUrl(revision, font.faces.italic),
        },
        {
          weight: 700,
          style: "italic",
          url: assetUrl(revision, font.faces.boldItalic),
        },
      ],
    },
    theme: {
      preset: theme.id,
      foreground: theme.foreground,
      background: theme.background,
      cursor: theme.cursor,
      muted: theme.muted,
      border: theme.border,
      palette: [...theme.palette],
    },
    background: backgroundSnapshot(revision, settings, background),
  };
  // This final strict pass is the security boundary for server-to-browser data.
  return parsePublicAppearanceSnapshot(candidate, "http://127.0.0.1/");
}

export function resolveLoadedAppearance(
  config: LoadedAppearanceConfig,
  registry: AppearanceAssetRegistry,
): PublicAppearanceSnapshot {
  return resolveAppearanceSettings(config.settings, registry);
}
