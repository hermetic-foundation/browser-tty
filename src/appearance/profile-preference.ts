import { SESSION_ID_PATTERN } from "../../shared/session-protocol.js";

export const APPEARANCE_PROFILE_STORAGE_KEY =
  "browser-tty.appearance-profile.v1";

const PROFILE_ID_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,63})$/u;
const MAX_STORED_PREFERENCE_BYTES = 512;

export interface AppearanceProfileStorage {
  getItem(key: string): string | null;
  removeItem(key: string): void;
  setItem(key: string, value: string): void;
}

interface StoredAppearanceProfile {
  readonly version: 1;
  readonly sessionId: string;
  readonly profileId: string;
}

function parseStoredPreference(value: string): StoredAppearanceProfile | undefined {
  if (new TextEncoder().encode(value).byteLength > MAX_STORED_PREFERENCE_BYTES) {
    return undefined;
  }
  let input: unknown;
  try {
    input = JSON.parse(value);
  } catch {
    return undefined;
  }
  if (
    typeof input !== "object" ||
    input === null ||
    Array.isArray(input) ||
    Object.getPrototypeOf(input) !== Object.prototype
  ) {
    return undefined;
  }
  const record = input as Record<string, unknown>;
  if (
    Object.keys(record).length !== 3 ||
    record.version !== 1 ||
    typeof record.sessionId !== "string" ||
    !SESSION_ID_PATTERN.test(record.sessionId) ||
    typeof record.profileId !== "string" ||
    !PROFILE_ID_PATTERN.test(record.profileId)
  ) {
    return undefined;
  }
  return {
    version: 1,
    sessionId: record.sessionId,
    profileId: record.profileId,
  };
}

function removeStoredPreference(storage: AppearanceProfileStorage): void {
  try {
    storage.removeItem(APPEARANCE_PROFILE_STORAGE_KEY);
  } catch {
    // Session storage is optional in privacy-restricted browser contexts.
  }
}

/**
 * Restore a choice only for the exact PTY session that wrote it. A copied or
 * newly opened tab can inherit sessionStorage in some browsers, so mismatched
 * records are deliberately discarded instead of becoming a cross-session
 * default.
 */
export function readAppearanceProfilePreference(
  storage: AppearanceProfileStorage,
  sessionId: string,
  availableProfiles: ReadonlySet<string>,
): string | undefined {
  const profileId = peekAppearanceProfilePreference(storage, sessionId);
  if (profileId === undefined) return undefined;
  if (!availableProfiles.has(profileId)) {
    removeStoredPreference(storage);
    return undefined;
  }
  return profileId;
}

/** Read a structurally valid exact-session choice without catalog side effects. */
export function peekAppearanceProfilePreference(
  storage: AppearanceProfileStorage,
  sessionId: string,
): string | undefined {
  let serialized: string | null;
  try {
    serialized = storage.getItem(APPEARANCE_PROFILE_STORAGE_KEY);
  } catch {
    return undefined;
  }
  if (serialized === null) return undefined;
  const record = parseStoredPreference(serialized);
  if (record === undefined || record.sessionId !== sessionId) {
    removeStoredPreference(storage);
    return undefined;
  }
  return record.profileId;
}

export function writeAppearanceProfilePreference(
  storage: AppearanceProfileStorage,
  sessionId: string,
  profileId: string,
): void {
  if (!SESSION_ID_PATTERN.test(sessionId) || !PROFILE_ID_PATTERN.test(profileId)) {
    return;
  }
  try {
    storage.setItem(
      APPEARANCE_PROFILE_STORAGE_KEY,
      JSON.stringify({ version: 1, sessionId, profileId }),
    );
  } catch {
    // The selected profile remains active in memory when storage is disabled.
  }
}

export function clearAppearanceProfilePreference(
  storage: AppearanceProfileStorage,
  sessionId: string,
): void {
  let serialized: string | null;
  try {
    serialized = storage.getItem(APPEARANCE_PROFILE_STORAGE_KEY);
  } catch {
    return;
  }
  if (serialized === null) return;
  const record = parseStoredPreference(serialized);
  if (record === undefined || record.sessionId === sessionId) {
    removeStoredPreference(storage);
  }
}
