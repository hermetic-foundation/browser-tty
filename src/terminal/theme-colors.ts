export const DEFAULT_TERMINAL_FOREGROUND = 0xd8dee9;
export const DEFAULT_TERMINAL_BACKGROUND = 0x0b0e14;

export interface TerminalThemeColors {
  readonly foreground: number;
  readonly background: number;
}

function parseChannel(value: string): number | undefined {
  const percentage = value.endsWith("%");
  const parsed = Number(percentage ? value.slice(0, -1) : value);
  if (!Number.isFinite(parsed)) return undefined;
  const channel = percentage ? (parsed * 255) / 100 : parsed;
  if (channel < 0 || channel > 255) return undefined;
  return Math.round(channel);
}

export function parseCssColor(value: string): number | undefined {
  const normalized = value.trim().toLowerCase();
  const shortHex = /^#([0-9a-f])([0-9a-f])([0-9a-f])(?:[0-9a-f])?$/.exec(
    normalized,
  );
  if (shortHex !== null) {
    const [, red = "0", green = "0", blue = "0"] = shortHex;
    return Number.parseInt(`${red}${red}${green}${green}${blue}${blue}`, 16);
  }

  const longHex = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/.exec(normalized);
  if (longHex !== null) return Number.parseInt(longHex[1] ?? "0", 16);

  const functional = /^rgba?\((.*)\)$/.exec(normalized);
  if (functional === null) return undefined;
  const components = (functional[1] ?? "")
    .split("/", 1)[0]
    ?.replaceAll(",", " ")
    .trim()
    .split(/\s+/);
  if (components === undefined || components.length < 3) return undefined;
  const channels = components.slice(0, 3).map(parseChannel);
  if (channels.some((channel) => channel === undefined)) return undefined;
  const [red = 0, green = 0, blue = 0] = channels as number[];
  return (red << 16) | (green << 8) | blue;
}

export function terminalThemeColors(
  style: Pick<CSSStyleDeclaration, "getPropertyValue">,
): TerminalThemeColors {
  return {
    foreground:
      parseCssColor(style.getPropertyValue("--terminal-fg")) ??
      DEFAULT_TERMINAL_FOREGROUND,
    background:
      parseCssColor(style.getPropertyValue("--terminal-bg")) ??
      DEFAULT_TERMINAL_BACKGROUND,
  };
}

export function readTerminalThemeColors(
  element: HTMLElement,
): TerminalThemeColors {
  const view = element.ownerDocument.defaultView;
  if (view === null) {
    return {
      foreground: DEFAULT_TERMINAL_FOREGROUND,
      background: DEFAULT_TERMINAL_BACKGROUND,
    };
  }
  return terminalThemeColors(view.getComputedStyle(element));
}
