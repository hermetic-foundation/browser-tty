import { describe, expect, it } from "vitest";
import {
  isContextMenuNavigationKey,
  terminalSelectionText,
} from "./context-menu.js";

const menuKey = (
  key: string,
  overrides: Partial<
    Pick<KeyboardEvent, "altKey" | "ctrlKey" | "metaKey" | "shiftKey">
  > = {},
): Pick<
  KeyboardEvent,
  "altKey" | "ctrlKey" | "key" | "metaKey" | "shiftKey"
> => ({
  altKey: false,
  ctrlKey: false,
  key,
  metaKey: false,
  shiftKey: false,
  ...overrides,
});

describe("terminal context-menu keyboard ownership", () => {
  it.each(["Escape", "ArrowDown", "ArrowUp"])(
    "handles unmodified and Shift-only %s menu navigation",
    (key) => {
      expect(isContextMenuNavigationKey(menuKey(key))).toBe(true);
      expect(
        isContextMenuNavigationKey(menuKey(key, { shiftKey: true })),
      ).toBe(true);
    },
  );

  it.each(["Escape", "ArrowDown", "ArrowUp"])(
    "leaves shortcut-modified %s for the browser or terminal router",
    (key) => {
      expect(
        isContextMenuNavigationKey(menuKey(key, { ctrlKey: true })),
      ).toBe(false);
      expect(
        isContextMenuNavigationKey(menuKey(key, { altKey: true })),
      ).toBe(false);
      expect(
        isContextMenuNavigationKey(menuKey(key, { metaKey: true })),
      ).toBe(false);
    },
  );

  it("ignores keys that are not menu navigation", () => {
    expect(isContextMenuNavigationKey(menuKey("Enter"))).toBe(false);
  });
});

describe("terminal selection extraction", () => {
  const inside = {} as Node;
  const outside = {} as Node;
  const root = {
    contains: (node: Node | null) => node === inside,
  } as Pick<HTMLElement, "contains">;

  it("preserves Unicode and line breaks while removing renderer padding", () => {
    const selection = {
      anchorNode: inside,
      focusNode: inside,
      isCollapsed: false,
      toString: () => "wide 界🙂   \r\n styled text    ",
    } as Pick<Selection, "anchorNode" | "focusNode" | "isCollapsed" | "toString">;

    expect(terminalSelectionText(root, selection)).toBe(
      "wide 界🙂\n styled text",
    );
  });

  it("rejects collapsed and non-terminal selections", () => {
    expect(
      terminalSelectionText(root, {
        anchorNode: inside,
        focusNode: inside,
        isCollapsed: true,
        toString: () => "ignored",
      }),
    ).toBeUndefined();
    expect(
      terminalSelectionText(root, {
        anchorNode: inside,
        focusNode: outside,
        isCollapsed: false,
        toString: () => "ignored",
      }),
    ).toBeUndefined();
  });
});
