import type { PublicAppearanceSnapshot } from "../../shared/appearance-protocol.js";
import { AppearanceClient, type AppearanceClientPlatform } from "./appearance-client.js";
import {
  BackgroundEngine,
  type BackgroundPlatform,
} from "./background-engine.js";
import {
  FontManager,
  fontFeatureSettings,
  type FontPlatform,
} from "./font-manager.js";

export interface AppearanceElements {
  readonly backgroundSource: HTMLElement;
  readonly backgroundShade: HTMLElement;
  readonly root: HTMLElement;
}

export interface AppearanceControllerDependencies {
  readonly appearanceClient?: AppearanceClientPlatform;
  readonly background?: BackgroundPlatform;
  readonly font?: FontPlatform;
  readonly onError?: (error: unknown) => void;
}

export class AppearanceController {
  private readonly backgrounds: BackgroundEngine;
  private readonly client: AppearanceClient;
  private readonly fonts: FontManager;
  private readonly reportError: (error: unknown) => void;
  private generation = 0;
  private destroyed = false;

  public constructor(
    private readonly elements: AppearanceElements,
    private readonly onApplied: (snapshot: PublicAppearanceSnapshot) => void,
    dependencies: AppearanceControllerDependencies = {},
  ) {
    this.backgrounds = new BackgroundEngine(
      elements.backgroundSource,
      elements.backgroundShade,
      dependencies.background,
    );
    this.fonts = new FontManager(elements.root.ownerDocument, dependencies.font);
    this.reportError =
      dependencies.onError ??
      ((error) => console.error("Appearance update failed", error));
    this.client = new AppearanceClient(
      (snapshot) => this.apply(snapshot),
      this.reportError,
      dependencies.appearanceClient,
    );
  }

  public start(): Promise<void> {
    return this.client.start();
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.generation += 1;
    this.client.destroy();
    this.backgrounds.destroy();
    this.fonts.destroy();
  }

  private async apply(snapshot: PublicAppearanceSnapshot): Promise<boolean> {
    if (this.destroyed) return false;
    const generation = ++this.generation;
    this.backgrounds.cancelPending();
    const preparedFont = await this.fonts.prepare(snapshot.font);
    if (this.destroyed || generation !== this.generation) {
      preparedFont.dispose();
      return false;
    }
    try {
      if (!(await this.backgrounds.replace(snapshot.background))) {
        preparedFont.dispose();
        return false;
      }
      if (this.destroyed || generation !== this.generation) {
        preparedFont.dispose();
        return false;
      }
      preparedFont.commit();
      this.commitStyles(snapshot);
      this.elements.root.dataset.appearanceRevision = snapshot.revision;
      try {
        this.onApplied(snapshot);
      } catch (error) {
        // Styling has already committed and cannot be rolled back safely. A
        // remeasurement failure must not cause this revision to replay.
        this.reportError(error);
      }
      return true;
    } catch (error) {
      preparedFont.dispose();
      throw error;
    }
  }

  private commitStyles(snapshot: PublicAppearanceSnapshot): void {
    const { font, theme } = snapshot;
    const style = this.elements.root.style;
    style.setProperty("--terminal-font-family", `${JSON.stringify(font.family)}, monospace`);
    style.setProperty("--terminal-font-size", `${font.size}px`);
    style.setProperty("--terminal-row-height", `${font.lineHeight}em`);
    style.setProperty("--terminal-font-features", fontFeatureSettings(font.features));
    style.setProperty(
      "--terminal-font-ligatures",
      font.features.includes("liga") || font.features.includes("calt")
        ? "contextual common-ligatures"
        : "none",
    );
    style.setProperty("--terminal-fg", theme.foreground);
    style.setProperty("--terminal-bg", theme.background);
    style.setProperty("--terminal-cursor", theme.cursor);
    style.setProperty("--terminal-muted", theme.muted);
    style.setProperty("--terminal-border", theme.border);
    theme.palette.forEach((color, index) => {
      style.setProperty(`--terminal-color-${index}`, color);
    });
  }
}
