import { describe, expect, it } from "vitest";
import {
  isContextMenuNavigationKey,
  normalizeClipboardText,
  terminalSelectionText,
  unalteredTerminalSelectionText,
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

  it("preserves Unicode and logical line breaks while removing renderer padding", () => {
    const selection = {
      anchorNode: inside,
      focusNode: inside,
      isCollapsed: false,
      toString: () => "wide 界🙂   \r\n styled text    ",
    } as Pick<Selection, "anchorNode" | "focusNode" | "isCollapsed" | "toString">;

    expect(terminalSelectionText(root, selection)).toBe(
      "wide 界🙂\n styled text",
    );
    expect(unalteredTerminalSelectionText(root, selection)).toBe(
      "wide 界🙂   \r\n styled text    ",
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
    expect(
      unalteredTerminalSelectionText(root, {
        anchorNode: inside,
        focusNode: outside,
        isCollapsed: false,
        toString: () => "ignored",
      }),
    ).toBeUndefined();
  });
});

describe("clipboard whitespace normalization", () => {
  it.each([
    {
      input: "    alpha   \n      beta\t \n    gamma",
      output: "alpha\n  beta\ngamma",
    },
    {
      input: "\talpha\t\n\t\tbeta \n\tgamma\n",
      output: "alpha\n\tbeta\ngamma\n",
    },
    {
      input: "  alpha\n \t \n    beta\n\n  gamma",
      output: "alpha\n\n  beta\n\ngamma",
    },
    {
      input: "alpha  \n  beta\t",
      output: "alpha\n  beta",
    },
    {
      input: " \talpha\n \t  beta",
      output: "alpha\n  beta",
    },
    {
      input: " \talpha\n\t beta",
      output: "alpha\nbeta",
    },
    {
      input: "  a \r\n    b\t\r  c  \n",
      output: "a\n  b\nc\n",
    },
    {
      input: "\u00a0alpha\u00a0\n\u00a0beta\u2003",
      output: "\u00a0alpha\n\u00a0beta",
    },
    {
      input: " \t\r\n\t\n",
      output: "\n\n",
    },
    {
      input: "\r \n",
      output: "\n\n",
    },
    {
      input: "a\r\t\nb",
      output: "a\n\nb",
    },
    {
      input: "alpha\u000b\nbeta\u000c\ngamma\u0085\ndelta\u2028\nepsilon\u2029",
      output: "alpha\u000b\nbeta\u000c\ngamma\u0085\ndelta\u2028\nepsilon\u2029",
    },
    { input: "", output: "" },
  ])("strips only the shared margin and line-end padding", ({ input, output }) => {
    expect(normalizeClipboardText(input)).toBe(output);
    expect(normalizeClipboardText(output)).toBe(output);
  });
});
