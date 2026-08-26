import { describe, expect, it } from "vitest";
import {
  APPEARANCE_PROFILE_STORAGE_KEY,
  clearAppearanceProfilePreference,
  readAppearanceProfilePreference,
  writeAppearanceProfilePreference,
  type AppearanceProfileStorage,
} from "./profile-preference.js";

class MemoryStorage implements AppearanceProfileStorage {
  readonly values = new Map<string, string>();
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

const sessionA = "a".repeat(32);
const sessionB = "b".repeat(32);

describe("appearance profile session preference", () => {
  it("round-trips only an available profile for the exact PTY session", () => {
    const storage = new MemoryStorage();
    writeAppearanceProfilePreference(storage, sessionA, "night-video");
    expect(
      readAppearanceProfilePreference(
        storage,
        sessionA,
        new Set(["default", "night-video"]),
      ),
    ).toBe("night-video");
    expect(JSON.parse(storage.getItem(APPEARANCE_PROFILE_STORAGE_KEY)!)).toEqual({
      version: 1,
      sessionId: sessionA,
      profileId: "night-video",
    });
  });

  it("discards a cloned-tab record instead of applying it to a new session", () => {
    const storage = new MemoryStorage();
    writeAppearanceProfilePreference(storage, sessionA, "night-video");
    expect(
      readAppearanceProfilePreference(
        storage,
        sessionB,
        new Set(["night-video"]),
      ),
    ).toBeUndefined();
    expect(storage.getItem(APPEARANCE_PROFILE_STORAGE_KEY)).toBeNull();
  });

  it("discards malformed, oversized, and removed-profile records", () => {
    for (const value of [
      "not json",
      JSON.stringify({ version: 1, sessionId: sessionA, profileId: "gone" }),
      JSON.stringify({
        version: 1,
        sessionId: sessionA,
        profileId: "default",
        capability: "must-not-be-stored",
      }),
      "x".repeat(513),
    ]) {
      const storage = new MemoryStorage();
      storage.setItem(APPEARANCE_PROFILE_STORAGE_KEY, value);
      expect(
        readAppearanceProfilePreference(
          storage,
          sessionA,
          new Set(["default"]),
        ),
      ).toBeUndefined();
      expect(storage.getItem(APPEARANCE_PROFILE_STORAGE_KEY)).toBeNull();
    }
  });

  it("clears only the record owned by the ended session", () => {
    const storage = new MemoryStorage();
    writeAppearanceProfilePreference(storage, sessionA, "default");
    clearAppearanceProfilePreference(storage, sessionB);
    expect(storage.getItem(APPEARANCE_PROFILE_STORAGE_KEY)).not.toBeNull();
    clearAppearanceProfilePreference(storage, sessionA);
    expect(storage.getItem(APPEARANCE_PROFILE_STORAGE_KEY)).toBeNull();
  });

  it("falls back safely when storage is unavailable", () => {
    const storage: AppearanceProfileStorage = {
      getItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    expect(
      readAppearanceProfilePreference(storage, sessionA, new Set(["default"])),
    ).toBeUndefined();
    expect(() =>
      writeAppearanceProfilePreference(storage, sessionA, "default"),
    ).not.toThrow();
    expect(() => clearAppearanceProfilePreference(storage, sessionA)).not.toThrow();
  });
});
