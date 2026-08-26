import { stringify } from "smol-toml";
import type { AppearanceSettings } from "./schema.js";

/** Convert internal camelCase settings to the public TOML/JSON schema. */
export function appearanceSettingsDocument(settings: AppearanceSettings): object {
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
      theme: settings.appearance.theme,
      background: {
        preset: settings.appearance.background.preset,
        shade: settings.appearance.background.shade,
        fps: settings.appearance.background.fps,
        render_scale: settings.appearance.background.renderScale,
      },
    },
  };
}

export function serializeAppearanceSettings(settings: AppearanceSettings): string {
  return stringify(appearanceSettingsDocument(settings));
}
