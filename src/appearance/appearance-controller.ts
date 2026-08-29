import type {
  PublicAppearanceCatalog,
  PublicAppearanceProfile,
  PublicFont,
  PublicTheme,
} from "../../shared/appearance-protocol.js";
import { SESSION_ID_PATTERN } from "../../shared/session-protocol.js";
import { AppearanceClient, type AppearanceClientPlatform } from "./appearance-client.js";
import {
  BackgroundEngine,
  type BackgroundPlatform,
} from "./background-engine.js";
import {
  FontManager,
  fontFeatureSettings,
  type FontPlatform,
  type PreparedFont,
} from "./font-manager.js";
import {
  clearAppearanceProfilePreference,
  peekAppearanceProfilePreference,
  writeAppearanceProfilePreference,
  type AppearanceProfileStorage,
} from "./profile-preference.js";

export interface AppearanceElements {
  readonly backgroundSource: HTMLElement;
  readonly backgroundShade: HTMLElement;
  readonly profileControl: HTMLElement;
  readonly profileSelect: HTMLSelectElement;
  readonly profileStatus: HTMLElement;
  readonly root: HTMLElement;
}

export interface AppliedAppearance {
  readonly catalog: PublicAppearanceCatalog;
  readonly fontChanged: boolean;
  readonly profile: PublicAppearanceProfile;
}

export interface AppearanceControllerDependencies {
  readonly appearanceClient?: AppearanceClientPlatform;
  readonly background?: BackgroundPlatform;
  readonly font?: FontPlatform;
  readonly onError?: (error: unknown) => void;
  readonly onProfileControlHidden?: () => void;
  /** `null` deliberately disables persistence; omission uses sessionStorage. */
  readonly profileStorage?: AppearanceProfileStorage | null;
}

function browserSessionStorage(document: Document): AppearanceProfileStorage | undefined {
  try {
    return document.defaultView?.sessionStorage;
  } catch {
    return undefined;
  }
}

function fontIdentity(font: PublicFont): string {
  return JSON.stringify({
    preset: font.preset,
    family: font.family,
    size: font.size,
    lineHeight: font.lineHeight,
    features: font.features,
    faces: font.faces.map(({ weight, style, url }) => ({
      weight,
      style,
      // Asset URLs are revision-scoped. The digest identifies the immutable
      // bytes, so an unrelated profile edit need not reload identical faces.
      assetId: url.slice(url.lastIndexOf("/") + 1),
    })),
  });
}

function profilesById(
  catalog: PublicAppearanceCatalog,
): ReadonlyMap<string, PublicAppearanceProfile> {
  return new Map(catalog.profiles.map((profile) => [profile.id, profile]));
}

export function appearanceColorScheme(background: string): "dark" | "light" {
  const red = Number.parseInt(background.slice(1, 3), 16);
  const green = Number.parseInt(background.slice(3, 5), 16);
  const blue = Number.parseInt(background.slice(5, 7), 16);
  return (red * 299 + green * 587 + blue * 114) / 1_000 >= 128
    ? "light"
    : "dark";
}

export class AppearanceController {
  private readonly backgrounds: BackgroundEngine;
  private readonly client: AppearanceClient;
  private readonly fonts: FontManager;
  private readonly reportError: (error: unknown) => void;
  private readonly onProfileControlHidden: (() => void) | undefined;
  private readonly storage: AppearanceProfileStorage | undefined;
  private catalog: PublicAppearanceCatalog | undefined;
  private activeFontIdentity: string | undefined;
  private activeProfile: PublicAppearanceProfile | undefined;
  private desiredProfileId: string | undefined;
  private sessionId: string | undefined;
  private sessionPreferencePending = false;
  private pendingSessionChanged = false;
  private selectedBeforeSession = false;
  private generation = 0;
  private catalogChoiceGeneration = 0;
  private catalogTransitionGeneration: number | undefined;
  private destroyed = false;

  public constructor(
    private readonly elements: AppearanceElements,
    private readonly onApplied: (appearance: AppliedAppearance) => void,
    dependencies: AppearanceControllerDependencies = {},
  ) {
    this.reportError =
      dependencies.onError ??
      ((error) => console.error("Appearance update failed", error));
    this.backgrounds = new BackgroundEngine(
      elements.backgroundSource,
      elements.backgroundShade,
      dependencies.background,
      (error) => {
        if (!this.destroyed) this.reportError(error);
      },
    );
    this.fonts = new FontManager(elements.root.ownerDocument, dependencies.font);
    this.onProfileControlHidden = dependencies.onProfileControlHidden;
    this.storage =
      dependencies.profileStorage === null
        ? undefined
        : dependencies.profileStorage ??
          browserSessionStorage(elements.root.ownerDocument);
    this.client = new AppearanceClient(
      (catalog) => this.applyCatalog(catalog),
      this.reportError,
      dependencies.appearanceClient,
    );
    elements.profileSelect.addEventListener("change", this.onProfileChange);
    elements.profileSelect.disabled = true;
    elements.profileControl.hidden = true;
  }

  public start(): Promise<void> {
    return this.client.start();
  }

  /** Bind persistence only after the authenticated PTY identifies itself. */
  public async bindSession(sessionId: string): Promise<void> {
    if (this.destroyed || !SESSION_ID_PATTERN.test(sessionId)) return;
    if (this.sessionId === sessionId) return;
    const changedSession = this.sessionId !== undefined;
    this.sessionId = sessionId;
    this.sessionPreferencePending = true;
    this.pendingSessionChanged = changedSession;
    const catalog = this.catalog;

    if (changedSession) {
      if (this.catalogTransitionGeneration === undefined) {
        this.generation += 1;
        this.backgrounds.cancelPending();
      }
      this.selectedBeforeSession = false;
      this.desiredProfileId = catalog?.defaultProfile;
    }
    if (this.catalogTransitionGeneration !== undefined) {
      // A catalog background is prepared off-DOM. Abort that candidate so the
      // same catalog apply can restart with the newly bound session's exact
      // preference; this avoids ever committing an intermediate profile.
      this.catalogChoiceGeneration += 1;
      this.backgrounds.cancelPending();
    }
    if (this.selectedBeforeSession) {
      this.selectedBeforeSession = false;
      this.sessionPreferencePending = false;
      this.pendingSessionChanged = false;
      if (this.catalogTransitionGeneration !== undefined) {
        this.setBusy(true);
        return;
      }
      this.persistActiveProfile();
      return;
    }

    if (catalog === undefined || this.catalogTransitionGeneration !== undefined) {
      if (catalog !== undefined) this.setBusy(true);
      return;
    }

    const preference = this.pendingSessionPreference(catalog);
    const selected = preference?.profileId;
    if (selected !== undefined && selected !== this.activeProfile?.id) {
      this.desiredProfileId = selected;
      if (await this.transitionProfile(selected, preference?.reason ?? "session")) {
        this.completePendingSessionPreference();
      }
      return;
    }
    this.completePendingSessionPreference();
    this.persistActiveProfile();
  }

  /** Clear only the preference belonging to a PTY that has actually ended. */
  public endSession(sessionId: string): void {
    if (this.sessionId !== sessionId) return;
    if (this.storage !== undefined) {
      clearAppearanceProfilePreference(this.storage, sessionId);
    }
    this.sessionId = undefined;
    this.sessionPreferencePending = false;
    this.pendingSessionChanged = false;
  }

  public selectedProfileId(): string | undefined {
    return this.activeProfile?.id;
  }

  /** Public for keyboard/UI adapters and deterministic browser tests. */
  public async selectProfile(profileId: string): Promise<boolean> {
    if (this.destroyed) return false;
    const catalog = this.catalog;
    if (catalog === undefined || !profilesById(catalog).has(profileId)) {
      return false;
    }
    // An explicit choice always outranks a restore queued by a concurrent PTY
    // bind. Otherwise the catalog retry would re-read storage and silently
    // replace the user's newer selection.
    this.completePendingSessionPreference();
    this.desiredProfileId = profileId;
    if (this.sessionId === undefined) this.selectedBeforeSession = true;
    if (this.catalogTransitionGeneration !== undefined) {
      // Supersede the detached catalog candidate. applyCatalog observes the
      // choice generation and retries without exposing the superseded layer.
      this.catalogChoiceGeneration += 1;
      this.backgrounds.cancelPending();
      this.setBusy(true);
      return false;
    }
    return this.transitionProfile(profileId, "user");
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.generation += 1;
    this.elements.profileSelect.removeEventListener(
      "change",
      this.onProfileChange,
    );
    this.elements.profileSelect.disabled = true;
    this.client.destroy();
    this.backgrounds.destroy();
    this.fonts.destroy();
  }

  private readonly onProfileChange = (): void => {
    void this.selectProfile(this.elements.profileSelect.value).catch((error) => {
      if (!this.destroyed) this.reportError(error);
    });
  };

  private async applyCatalog(catalog: PublicAppearanceCatalog): Promise<boolean> {
    if (this.destroyed) return false;
    const generation = ++this.generation;
    this.catalogTransitionGeneration = generation;
    this.backgrounds.cancelPending();
    this.setBusy(true);
    const nextFontIdentity = fontIdentity(catalog.font);
    const fontChanged = nextFontIdentity !== this.activeFontIdentity;
    let preparedFont: PreparedFont | undefined;
    let fontCommitted = false;
    const previousProfile = this.activeProfile;
    let attemptedProfileId: string | undefined;
    try {
      if (fontChanged) preparedFont = await this.fonts.prepare(catalog.font);
      if (this.destroyed || generation !== this.generation) return false;

      const profiles = profilesById(catalog);
      let sessionPreference = this.pendingSessionPreference(catalog);
      const resolveSelected = (): PublicAppearanceProfile => {
        sessionPreference = this.pendingSessionPreference(catalog);
        if (sessionPreference?.profileId !== undefined) {
          this.desiredProfileId = sessionPreference.profileId;
        }
        const selectedId =
          sessionPreference?.profileId ??
          (this.desiredProfileId !== undefined && profiles.has(this.desiredProfileId)
            ? this.desiredProfileId
            : previousProfile !== undefined && profiles.has(previousProfile.id)
              ? previousProfile.id
              : catalog.defaultProfile);
        const selectedProfile = profiles.get(selectedId);
        if (selectedProfile === undefined) {
          throw new Error("The appearance catalog has no selectable default profile.");
        }
        return selectedProfile;
      };
      let selected: PublicAppearanceProfile;
      while (true) {
        const choiceGeneration = this.catalogChoiceGeneration;
        selected = resolveSelected();
        attemptedProfileId = selected.id;
        const replaced = await this.backgrounds.replace(
          selected.background,
          selected.theme,
        );
        if (this.destroyed || generation !== this.generation) return false;
        if (choiceGeneration !== this.catalogChoiceGeneration) continue;
        if (!replaced) return false;
        break;
      }

      preparedFont?.commit();
      fontCommitted = preparedFont !== undefined;
      this.commitFontStyles(catalog.font);
      this.commitThemeStyles(selected.theme);
      this.catalog = catalog;
      this.activeFontIdentity = nextFontIdentity;
      this.activeProfile = selected;
      if (
        this.desiredProfileId === undefined ||
        this.desiredProfileId === attemptedProfileId ||
        !profiles.has(this.desiredProfileId)
      ) {
        this.desiredProfileId = selected.id;
      }
      this.commitSelection(catalog, selected);
      if (
        previousProfile !== undefined &&
        !profiles.has(previousProfile.id)
      ) {
        this.announce(
          `${previousProfile.label} is no longer available. Switched to ${selected.label}.`,
        );
      }
      this.notifyApplied({ catalog, fontChanged, profile: selected });
      if (sessionPreference !== undefined) {
        this.completePendingSessionPreference();
        if (sessionPreference.reason === "restore") {
          this.announce(`Restored appearance profile ${selected.label}.`);
        }
      }
      this.persistActiveProfile();
      return true;
    } catch (error) {
      if (!this.destroyed && generation === this.generation) {
        this.elements.profileSelect.value = this.activeProfile?.id ?? "";
        this.announce(
          "Could not apply the latest appearance. The previous appearance remains active.",
        );
        this.reportError(error);
      }
      return false;
    } finally {
      if (!fontCommitted) preparedFont?.dispose();
      if (this.catalogTransitionGeneration === generation) {
        this.catalogTransitionGeneration = undefined;
      }
      if (!this.destroyed && generation === this.generation) {
        this.setBusy(false);
      }
      const desired = this.desiredProfileId;
      if (
        !this.destroyed &&
        generation === this.generation &&
        this.catalogTransitionGeneration === undefined &&
        desired !== undefined &&
        desired !== this.activeProfile?.id &&
        desired !== attemptedProfileId &&
        this.catalog !== undefined &&
        profilesById(this.catalog).has(desired)
      ) {
        void this.transitionProfile(desired, "user");
      }
    }
  }

  private async transitionProfile(
    profileId: string,
    reason: "restore" | "session" | "user",
  ): Promise<boolean> {
    const catalog = this.catalog;
    if (this.destroyed || catalog === undefined) return false;
    const profile = profilesById(catalog).get(profileId);
    if (profile === undefined) return false;
    if (this.activeProfile?.id === profile.id) {
      this.generation += 1;
      this.backgrounds.cancelPending();
      this.desiredProfileId = profile.id;
      this.elements.profileSelect.value = profile.id;
      this.persistActiveProfile();
      this.setBusy(false);
      return true;
    }

    const generation = ++this.generation;
    const attemptedProfileId = profile.id;
    this.backgrounds.cancelPending();
    this.setBusy(true);
    try {
      if (
        !(await this.backgrounds.replace(
          profile.background,
          profile.theme,
        ))
      ) {
        return false;
      }
      if (this.destroyed || generation !== this.generation) return false;
      this.commitThemeStyles(profile.theme);
      this.activeProfile = profile;
      this.desiredProfileId = profile.id;
      this.commitSelection(catalog, profile);
      this.announce(
        reason === "restore"
          ? `Restored appearance profile ${profile.label}.`
          : `Appearance profile changed to ${profile.label}.`,
      );
      this.notifyApplied({ catalog, fontChanged: false, profile });
      this.persistActiveProfile();
      return true;
    } catch (error) {
      if (!this.destroyed && generation === this.generation) {
        this.elements.profileSelect.value = this.activeProfile?.id ?? "";
        this.announce(
          `Could not switch to ${profile.label}. The previous appearance remains active.`,
        );
        this.reportError(error);
      }
      return false;
    } finally {
      if (!this.destroyed && generation === this.generation) {
        this.setBusy(false);
      }
      const desired = this.desiredProfileId;
      if (
        !this.destroyed &&
        generation === this.generation &&
        this.catalogTransitionGeneration === undefined &&
        desired !== undefined &&
        desired !== this.activeProfile?.id &&
        desired !== attemptedProfileId
      ) {
        void this.transitionProfile(desired, "user");
      }
    }
  }

  private pendingSessionPreference(
    catalog: PublicAppearanceCatalog,
  ): { readonly profileId: string | undefined; readonly reason: "restore" | "session" } | undefined {
    if (!this.sessionPreferencePending || this.sessionId === undefined) {
      return undefined;
    }
    const stored = this.storage === undefined
      ? undefined
      : peekAppearanceProfilePreference(this.storage, this.sessionId);
    const available = profilesById(catalog);
    return {
      profileId: stored !== undefined && available.has(stored)
        ? stored
        : this.pendingSessionChanged
          ? catalog.defaultProfile
          : undefined,
      reason: stored !== undefined && available.has(stored) ? "restore" : "session",
    };
  }

  private completePendingSessionPreference(): void {
    this.sessionPreferencePending = false;
    this.pendingSessionChanged = false;
  }

  private commitFontStyles(font: PublicFont): void {
    const style = this.elements.root.style;
    style.setProperty(
      "--terminal-font-family",
      `${JSON.stringify(font.family)}, monospace`,
    );
    style.setProperty("--terminal-font-size", `${font.size}px`);
    style.setProperty("--terminal-row-height", `${font.lineHeight}em`);
    style.setProperty(
      "--terminal-font-features",
      fontFeatureSettings(font.features),
    );
    style.setProperty(
      "--terminal-font-ligatures",
      font.features.includes("liga") || font.features.includes("calt")
        ? "contextual common-ligatures"
        : "none",
    );
  }

  private commitThemeStyles(theme: PublicTheme): void {
    const style = this.elements.root.style;
    style.setProperty("--terminal-fg", theme.foreground);
    style.setProperty("--terminal-bg", theme.background);
    style.setProperty("--terminal-cursor", theme.cursor);
    style.setProperty("--terminal-muted", theme.muted);
    style.setProperty("--terminal-border", theme.border);
    style.setProperty("color-scheme", appearanceColorScheme(theme.background));
    // Inverting the theme's own foreground/background preserves its normal
    // text contrast without letting animated media show through selection.
    style.setProperty("--terminal-selection-fg", theme.background);
    style.setProperty("--terminal-selection-bg", theme.foreground);
    theme.palette.forEach((color, index) => {
      style.setProperty(`--terminal-color-${index}`, color);
    });
  }

  private commitSelection(
    catalog: PublicAppearanceCatalog,
    profile: PublicAppearanceProfile,
  ): void {
    this.renderOptions(catalog, profile.id);
    this.elements.root.dataset.appearanceRevision = catalog.revision;
    this.elements.root.dataset.appearanceProfile = profile.id;
    this.elements.profileControl.dataset.appearanceProfile = profile.id;
  }

  private renderOptions(
    catalog: PublicAppearanceCatalog,
    selectedProfileId: string,
  ): void {
    const options = catalog.profiles.map((profile) => {
      const option = this.elements.profileSelect.ownerDocument.createElement("option");
      option.value = profile.id;
      option.textContent = profile.label;
      return option;
    });
    const hideControl = catalog.profiles.length < 2;
    const controlOwnedFocus =
      this.elements.profileSelect.ownerDocument.activeElement ===
      this.elements.profileSelect;
    this.elements.profileSelect.replaceChildren(...options);
    this.elements.profileSelect.value = selectedProfileId;
    this.elements.profileControl.hidden = hideControl;
    this.elements.profileSelect.disabled = hideControl;
    if (hideControl && controlOwnedFocus) this.onProfileControlHidden?.();
  }

  private setBusy(busy: boolean): void {
    if (busy) {
      this.elements.profileSelect.setAttribute("aria-busy", "true");
      // Keep an established multi-profile picker interactive so a newer real
      // user choice can supersede slow image/video/GPU preparation. Initial
      // loading remains disabled because no catalog is selectable yet.
      this.elements.profileSelect.disabled =
        (this.catalog?.profiles.length ?? 0) < 2;
      return;
    }
    this.elements.profileSelect.removeAttribute("aria-busy");
    this.elements.profileSelect.disabled =
      (this.catalog?.profiles.length ?? 0) < 2;
  }

  private announce(message: string): void {
    this.elements.profileStatus.textContent = message;
  }

  private notifyApplied(appearance: AppliedAppearance): void {
    try {
      this.onApplied(appearance);
    } catch (error) {
      // The atomic visual commit is already complete. A consumer-side repaint
      // failure must not replay or roll back the accepted catalog revision.
      this.reportError(error);
    }
  }

  private persistActiveProfile(): void {
    if (
      this.storage === undefined ||
      this.sessionId === undefined ||
      this.activeProfile === undefined
    ) {
      return;
    }
    writeAppearanceProfilePreference(
      this.storage,
      this.sessionId,
      this.activeProfile.id,
    );
  }
}
