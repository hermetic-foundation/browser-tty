import { describe, expect, it } from "vitest";
import {
  composeClipboardPaste,
  isAppearanceProfileShortcut,
  shellQuotePath,
  terminalDocumentTitle,
  terminalShellLabel,
} from "./browser-terminal.js";

function appearanceShortcut(
  overrides: Partial<KeyboardEvent> = {},
): KeyboardEvent {
  return {
    altKey: true,
    code: "KeyA",
    ctrlKey: true,
    defaultPrevented: false,
    getModifierState: () => false,
    key: "A",
    metaKey: false,
    repeat: false,
    shiftKey: true,
    ...overrides,
  } as KeyboardEvent;
}

describe("appearance profile shortcut", () => {
  it("recognizes the browser-owned chord without stealing AltGraph input", () => {
    expect(isAppearanceProfileShortcut(appearanceShortcut())).toBe(true);
    expect(
      isAppearanceProfileShortcut(
        appearanceShortcut({ code: "KeyQ", key: "a" }),
      ),
    ).toBe(true);
    expect(
      isAppearanceProfileShortcut(
        appearanceShortcut({ code: "KeyA", key: "q" }),
      ),
    ).toBe(false);
    expect(
      isAppearanceProfileShortcut(
        appearanceShortcut({ getModifierState: (key) => key === "AltGraph" }),
      ),
    ).toBe(false);
    expect(isAppearanceProfileShortcut(appearanceShortcut({ repeat: true }))).toBe(
      false,
    );
    expect(
      isAppearanceProfileShortcut(
        appearanceShortcut({ defaultPrevented: true }),
      ),
    ).toBe(false);
  });
});

describe("clipboard path composition", () => {
  it("shell-quotes private paths and preserves text-only paste exactly", () => {
    expect(shellQuotePath("/tmp/a path/it's.png")).toBe(
      "'/tmp/a path/it'\\''s.png'",
    );
    expect(composeClipboardPaste("first\nsecond", [])).toBe("first\nsecond");
  });

  it("orders clipboard text before image paths deterministically", () => {
    expect(composeClipboardPaste("caption", ["/tmp/one.png", "/tmp/two.jpg"])).toBe(
      "caption '/tmp/one.png' '/tmp/two.jpg'",
    );
    expect(composeClipboardPaste("caption\n", ["/tmp/one.png"])).toBe(
      "caption\n'/tmp/one.png'",
    );
  });
});

describe("terminal document title", () => {
  it("uses only the directory name while neutralizing title controls", () => {
    expect(terminalDocumentTitle("/home/user/project")).toBe("project");
    expect(terminalDocumentTitle("/home/user/project///")).toBe("project");
    expect(terminalDocumentTitle("/tmp/line\n\u202ename")).toBe("line��name");
    expect(terminalDocumentTitle("/")).toBe("/");
    expect(terminalDocumentTitle("/home/user", "/home/user")).toBe("~");
    expect(terminalDocumentTitle("/home/user", "/home/user/")).toBe("~");
    expect(terminalDocumentTitle("/home/user/project", "/home/user")).toBe(
      "project",
    );
  });

  it("derives a bounded, control-safe shell label for the status bar", () => {
    expect(terminalShellLabel("/run/current-system/sw/bin/zsh")).toBe("zsh");
    expect(terminalShellLabel("bash")).toBe("bash");
    expect(terminalShellLabel("   ")).toBe("Shell");
    expect(terminalShellLabel("/tmp/line\n\u202ename")).toBe("line��name");
    expect(terminalShellLabel(`/tmp/${"a".repeat(400)}`)).toBe(
      `${"a".repeat(255)}…`,
    );
  });
});
