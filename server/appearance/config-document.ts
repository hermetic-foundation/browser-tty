import { stringify } from "smol-toml";
import type { AppearanceSettings } from "./schema.js";

/** Convert internal camelCase settings to the public TOML/JSON schema. */
export function appearanceSettingsDocument(settings: AppearanceSettings): object {
  const profiles = Object.fromEntries(
    Object.entries(settings.appearance.profiles).map(([id, profile]) => [
      id,
      {
        ...(profile.label === undefined ? {} : { label: profile.label }),
        ...(profile.theme === undefined ? {} : { theme: profile.theme }),
        ...(profile.background === undefined
          ? {}
          : {
              background: {
                ...(profile.background.preset === undefined
                  ? {}
                  : { preset: profile.background.preset }),
                ...(profile.background.program === undefined
                  ? {}
                  : {
                      program: {
                        backend: profile.background.program.backend,
                        code: profile.background.program.code,
                      },
                    }),
                ...(profile.background.shade === undefined
                  ? {}
                  : { shade: profile.background.shade }),
                ...(profile.background.fps === undefined
                  ? {}
                  : { fps: profile.background.fps }),
                ...(profile.background.renderScale === undefined
                  ? {}
                  : { render_scale: profile.background.renderScale }),
              },
            }),
      },
    ]),
  );
  return {
    version: settings.version,
    terminal: {
      font: {
        preset: settings.terminal.font.preset,
        size: settings.terminal.font.size,
        line_height: settings.terminal.font.lineHeight,
        features: [...settings.terminal.font.features],
      },
    },
    appearance: {
      default_profile: settings.appearance.defaultProfile,
      theme: settings.appearance.theme,
      background: {
        preset: settings.appearance.background.preset,
        shade: settings.appearance.background.shade,
        fps: settings.appearance.background.fps,
        render_scale: settings.appearance.background.renderScale,
      },
      profiles,
    },
  };
}

export function serializeAppearanceSettings(settings: AppearanceSettings): string {
  return stringify(appearanceSettingsDocument(settings));
}
