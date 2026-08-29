/// <reference types="node" />

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const stylesheet = readFileSync(new URL("./style.css", import.meta.url), "utf8");

describe("terminal cell and cursor styling", () => {
  it("keeps the renderer font-independent and enables configured ligatures", () => {
    expect(stylesheet).not.toMatch(/@font-face\s*\{/);
    expect(stylesheet).toMatch(
      /:root\s*\{[^}]*--terminal-font-family:\s*ui-monospace,[^;]*monospace;/s,
    );
    expect(stylesheet).toMatch(
      /\.terminal-screen\s*\{[^}]*font-family:\s*var\(--terminal-font-family\);[^}]*font-variant-ligatures:\s*var\(--terminal-font-ligatures\);[^}]*font-feature-settings:\s*var\(--terminal-font-features\);/s,
    );
    expect(stylesheet).not.toMatch(/font-feature-settings:\s*"liga" 0/);
  });

  it("keeps browser-native backgrounds behind an interactive opaque terminal layer", () => {
    expect(stylesheet).toMatch(
      /\.terminal-background\s*\{[^}]*z-index:\s*0;[^}]*contain:\s*paint;[^}]*pointer-events:\s*none;[^}]*user-select:\s*none;/s,
    );
    expect(stylesheet).toMatch(
      /\.terminal-background-shade\s*\{[^}]*z-index:\s*1;[^}]*background:\s*var\(--terminal-bg\);/s,
    );
    expect(stylesheet).toMatch(
      /\.terminal-background-media\s*\{[^}]*border:\s*0;[^}]*pointer-events:\s*none;/s,
    );
    expect(stylesheet).toMatch(
      /\.terminal-background-program\[data-background-stage\]\s*\{[^}]*visibility:\s*hidden;/s,
    );
    expect(stylesheet).toMatch(
      /\.terminal-screen\s*\{[^}]*position:\s*relative;[^}]*z-index:\s*1;/s,
    );
    expect(stylesheet).toMatch(
      /\.terminal\s*\{[^}]*background:\s*transparent;/s,
    );
  });

  it("reserves one normal-flow status slice above the terminal", () => {
    expect(stylesheet).toMatch(
      /\.terminal-shell\s*\{[^}]*display:\s*grid;[^}]*grid-template-rows:\s*var\(--terminal-status-bar-height\) minmax\(0, 1fr\);[^}]*overflow:\s*hidden;/s,
    );
    expect(stylesheet).toMatch(
      /\.terminal-status-bar\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*max-content minmax\(0, 1fr\) max-content;[^}]*block-size:\s*var\(--terminal-status-bar-height\);[^}]*overflow:\s*hidden;[^}]*white-space:\s*nowrap;/s,
    );
    expect(stylesheet).toMatch(
      /\.terminal\s*\{[^}]*min-width:\s*0;[^}]*min-height:\s*0;[^}]*height:\s*100%;/s,
    );
    expect(stylesheet).toMatch(
      /\.appearance-profile-control\[hidden\]\s*\{[^}]*display:\s*none;/s,
    );
    expect(stylesheet).not.toMatch(
      /\.(?:connection-status|paste-status|passthrough-indicator|appearance-profile-control)\s*\{[^}]*(?:position:\s*(?:absolute|fixed)|backdrop-filter|box-shadow)/s,
    );
  });

  it("keeps status controls accessible and selection theme-opaque", () => {
    expect(stylesheet).toMatch(
      /\.appearance-profile-control select:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--terminal-cursor\);/s,
    );
    expect(stylesheet).toMatch(
      /\.terminal-rows ::selection\s*\{[^}]*color:\s*var\(--terminal-selection-fg,[^;]+;[^}]*background:\s*var\(--terminal-selection-bg,[^;]+;/s,
    );
    expect(stylesheet).not.toMatch(
      /\.(?:terminal|terminal-screen|terminal-rows)\s*\{[^}]*\bopacity\s*:/s,
    );
    const forcedColors = stylesheet.match(
      /@media \(forced-colors: active\)\s*\{[\s\S]*?\n\}/u,
    )?.[0];
    expect(forcedColors).toContain(".terminal-status-bar");
    expect(forcedColors).not.toMatch(
      /(?:connection-status|passthrough-indicator)[^{]*\{[^}]*forced-color-adjust:\s*none/s,
    );
    expect(stylesheet).toMatch(
      /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\.terminal-status-bar,[\s\S]*?animation:\s*none !important;[\s\S]*?transition:\s*none !important;/u,
    );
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
