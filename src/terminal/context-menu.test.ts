import { describe, expect, it } from "vitest";
import { terminalSelectionText } from "./context-menu.js";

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
