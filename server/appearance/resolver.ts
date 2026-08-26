import { createHash } from "node:crypto";
import {
  APPEARANCE_CATALOG_PROTOCOL_VERSION,
  APPEARANCE_PROTOCOL_VERSION,
  parsePublicAppearanceCatalog,
  parsePublicAppearanceSnapshot,
  type PublicAppearanceCatalog,
  type PublicAppearanceSnapshot,
  type PublicProfileBackground,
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
import type {
  AppearanceProfileSettings,
  AppearanceSettings,
  BackgroundSettings,
} from "./schema.js";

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
    backend: background.backend,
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

function resolvedProfileSettings(
  settings: AppearanceSettings,
  profile: AppearanceProfileSettings,
): { readonly theme: string; readonly background: BackgroundSettings } {
  return {
    theme: profile.theme ?? settings.appearance.theme,
    background: {
      ...settings.appearance.background,
      ...profile.background,
    },
  };
}

function backgroundSnapshot(
  revision: string,
  settings: BackgroundSettings,
  bundle: PublicBackgroundBundle,
): PublicProfileBackground {
  const shade = settings.shade;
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
    preset: bundle.id,
    scene: "aurora",
    backend: bundle.backend,
    shade,
    seed: Number.parseInt(digest(backgroundMaterial(bundle)).slice(0, 8), 16),
    fps: settings.fps,
    renderScale: settings.renderScale,
  };
}

function publicTheme(theme: PublicThemeBundle): object {
  return {
    preset: theme.id,
    foreground: theme.foreground,
    background: theme.background,
    cursor: theme.cursor,
    muted: theme.muted,
    border: theme.border,
    palette: [...theme.palette],
  };
}

function publicFont(
  revision: string,
  settings: AppearanceSettings,
  font: PublicFontBundle,
): object {
  const familyRevision = digest(fontMaterial(font)).slice(0, 24);
  return {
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
  };
}

/** Resolve all configured profiles into one strict browser-safe catalog. */
export function resolveAppearanceCatalog(
  settings: AppearanceSettings,
  registry: AppearanceAssetRegistry,
): PublicAppearanceCatalog {
  const font = requiredBundle(
    registry.publicSnapshot.fonts,
    settings.terminal.font.preset,
    "font-not-found",
    "terminal.font.preset",
  );
  const resolved = Object.entries(settings.appearance.profiles).map(
    ([id, profile]) => {
      const inherited = resolvedProfileSettings(settings, profile);
      const theme = requiredBundle(
        registry.publicSnapshot.themes,
        inherited.theme,
        "theme-not-found",
        profile.theme === undefined
          ? "appearance.theme"
          : `appearance.profiles.${id}.theme`,
      );
      const background = requiredBundle(
        registry.publicSnapshot.backgrounds,
        inherited.background.preset,
        "background-not-found",
        profile.background?.preset === undefined
          ? "appearance.background.preset"
          : `appearance.profiles.${id}.background.preset`,
      );
      return {
        id,
        label: profile.label ?? id,
        inherited,
        theme,
        background,
      };
    },
  );
  const material = {
    version: APPEARANCE_CATALOG_PROTOCOL_VERSION,
    defaultProfile: settings.appearance.defaultProfile,
    font: {
      settings: settings.terminal.font,
      bundle: fontMaterial(font),
    },
    profiles: resolved.map((profile) => ({
      id: profile.id,
      label: profile.label,
      settings: profile.inherited,
      theme: themeMaterial(profile.theme),
      background: backgroundMaterial(profile.background),
    })),
  };
  const revision = digest(material);
  const candidate = {
    version: APPEARANCE_CATALOG_PROTOCOL_VERSION,
    revision,
    defaultProfile: settings.appearance.defaultProfile,
    font: publicFont(revision, settings, font),
    profiles: resolved.map((profile) => ({
      id: profile.id,
      label: profile.label,
      theme: publicTheme(profile.theme),
      background: backgroundSnapshot(
        revision,
        profile.inherited.background,
        profile.background,
      ),
    })),
  };
  return parsePublicAppearanceCatalog(candidate, "http://127.0.0.1/");
}

/** Project a catalog's configured default into the legacy single-snapshot API. */
export function legacyAppearanceSnapshot(
  catalog: PublicAppearanceCatalog,
): PublicAppearanceSnapshot {
  const selected = catalog.profiles.find(
    (profile) => profile.id === catalog.defaultProfile,
  );
  if (selected === undefined) {
    throw new Error("resolved appearance catalog has no default profile");
  }
  const background =
    selected.background.kind !== "procedural"
      ? selected.background
      : {
          kind: "procedural" as const,
          preset: "aurora" as const,
          shade: selected.background.shade,
          seed: selected.background.seed,
          fps: selected.background.fps,
          renderScale: selected.background.renderScale,
        };
  return parsePublicAppearanceSnapshot(
    {
      version: APPEARANCE_PROTOCOL_VERSION,
      revision: catalog.revision,
      font: catalog.font,
      theme: selected.theme,
      background,
    },
    "http://127.0.0.1/",
  );
}

/** Preserve the original one-snapshot resolver for compatibility callers. */
export function resolveAppearanceSettings(
  settings: AppearanceSettings,
  registry: AppearanceAssetRegistry,
): PublicAppearanceSnapshot {
  return legacyAppearanceSnapshot(resolveAppearanceCatalog(settings, registry));
}

export function resolveLoadedAppearanceCatalog(
  config: LoadedAppearanceConfig,
  registry: AppearanceAssetRegistry,
): PublicAppearanceCatalog {
  return resolveAppearanceCatalog(config.settings, registry);
}

export function resolveLoadedAppearance(
  config: LoadedAppearanceConfig,
  registry: AppearanceAssetRegistry,
): PublicAppearanceSnapshot {
  return resolveAppearanceSettings(config.settings, registry);
}
