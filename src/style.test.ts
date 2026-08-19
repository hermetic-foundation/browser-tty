/// <reference types="node" />

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const stylesheet = readFileSync(new URL("./style.css", import.meta.url), "utf8");

describe("terminal cell and cursor styling", () => {
  it("bundles JetBrains Mono Nerd Font and enables its terminal ligatures", () => {
    expect(stylesheet.match(/@font-face\s*\{/g)).toHaveLength(4);
    expect(stylesheet).toMatch(
      /:root\s*\{[^}]*--terminal-font-family:\s*"Browser TTY JetBrainsMono Nerd Font", monospace;/s,
    );
    expect(stylesheet).toMatch(
      /\.terminal-screen\s*\{[^}]*font-family:\s*var\(--terminal-font-family\);[^}]*font-variant-ligatures:\s*contextual common-ligatures;[^}]*font-feature-settings:\s*"liga" 1, "calt" 1;/s,
    );
    expect(stylesheet).not.toMatch(/font-feature-settings:\s*"liga" 0/);
  });

  it("paints each run through the full row height", () => {
    expect(stylesheet).toMatch(
      /\.terminal-cell-run\s*\{[^}]*display:\s*inline-block;[^}]*height:\s*100%;[^}]*vertical-align:\s*top;/s,
    );
    expect(stylesheet).toMatch(
      /\.terminal-cell-run\.terminal-cell-background::before\s*\{[^}]*inset:\s*calc\(-1 \* var\(--terminal-device-pixel, 1px\)\) 0;[^}]*background:\s*var\(--terminal-cell-background, transparent\);/s,
    );
  });

  it("blinks only a cursor overlay and leaves the styled cell untouched", () => {
    expect(stylesheet).toMatch(
      /\.terminal-cursor::after\s*\{[^}]*position:\s*absolute;[^}]*inset:\s*0;[^}]*mix-blend-mode:\s*difference;/s,
    );
    expect(stylesheet).toMatch(
      /\.terminal\.is-focused \.terminal-cursor::after\s*\{[^}]*animation:\s*cursor-blink/s,
    );
    expect(stylesheet).toMatch(
      /\.terminal:not\(\.is-focused\) \.terminal-cursor::after\s*\{[^}]*background:\s*transparent;[^}]*mix-blend-mode:\s*normal;/s,
    );
    expect(stylesheet).not.toMatch(
      /\.terminal-cursor\s*\{[^}]*(?:color|background|opacity)\s*:/s,
    );
  });
});
