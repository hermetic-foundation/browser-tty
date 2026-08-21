import { describe, expect, it } from "vitest";
import {
  composeClipboardPaste,
  shellQuotePath,
  terminalDocumentTitle,
} from "./browser-terminal.js";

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
  it("uses the working directory while neutralizing title control characters", () => {
    expect(terminalDocumentTitle("/home/user/project")).toBe(
      "/home/user/project — browser-tty",
    );
    expect(terminalDocumentTitle("/tmp/line\n\u202ename")).toBe(
      "/tmp/line��name — browser-tty",
    );
    expect(terminalDocumentTitle("/tmp", "task\u202e title")).toBe(
      "/tmp — task� title — browser-tty",
    );
  });
});
