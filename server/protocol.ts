export const MIN_TERMINAL_COLUMNS = 2;
// @wterm/core's WASM grid is compiled with 256 columns. Keep the PTY and the
// canonical browser grid on the same limit so applications wrap identically.
export const MAX_TERMINAL_COLUMNS = 256;
export const MIN_TERMINAL_ROWS = 2;
export const MAX_TERMINAL_ROWS = 200;
export const INITIAL_TERMINAL_COLUMNS = 80;
export const INITIAL_TERMINAL_ROWS = 24;

export interface TerminalSize {
  cols: number;
  rows: number;
}

export interface ResizeControl {
  type: "resize";
  cols: TerminalSize["cols"];
  rows: TerminalSize["rows"];
}

export interface OutputAckControl {
  type: "output-ack";
  bytes: number;
}

export type ClientControl = ResizeControl | OutputAckControl;

const MAX_OUTPUT_ACK_BYTES = 16 * 1024 * 1024;

export type ServerControl =
  | {
      type: "ready";
      pid: number;
      shell: string;
      cols: number;
      rows: number;
    }
  | {
      type: "exit";
      exitCode: number;
      signal?: number;
    }
  | {
      type: "error";
      code: "invalid-control" | "spawn-failed" | "output-overflow";
      message: string;
    };

export type ParseClientControlResult =
  | { ok: true; control: ClientControl }
  | { ok: false; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIntegerInRange(
  value: unknown,
  minimum: number,
  maximum: number,
): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= minimum &&
    value <= maximum
  );
}

export function parseClientControl(text: string): ParseClientControlResult {
  let value: unknown;

  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return { ok: false, message: "Control message must be valid JSON." };
  }

  if (!isRecord(value)) {
    return { ok: false, message: "Unsupported control message." };
  }

  if (value.type === "output-ack") {
    if (!isIntegerInRange(value.bytes, 1, MAX_OUTPUT_ACK_BYTES)) {
      return {
        ok: false,
        message: `Output acknowledgement must use integer bytes 1..${MAX_OUTPUT_ACK_BYTES}.`,
      };
    }
    return {
      ok: true,
      control: { type: "output-ack", bytes: value.bytes },
    };
  }

  if (value.type !== "resize") {
    return { ok: false, message: "Unsupported control message." };
  }

  const size = terminalSize(value.cols, value.rows);
  if (size === null) {
    return {
      ok: false,
      message: `Resize must use integer cols ${MIN_TERMINAL_COLUMNS}..${MAX_TERMINAL_COLUMNS} and rows ${MIN_TERMINAL_ROWS}..${MAX_TERMINAL_ROWS}.`,
    };
  }

  return {
    ok: true,
    control: { type: "resize", ...size },
  };
}

export function terminalSize(cols: unknown, rows: unknown): TerminalSize | null {
  return isIntegerInRange(
    cols,
    MIN_TERMINAL_COLUMNS,
    MAX_TERMINAL_COLUMNS,
  ) && isIntegerInRange(rows, MIN_TERMINAL_ROWS, MAX_TERMINAL_ROWS)
    ? { cols, rows }
    : null;
}

/** Parse the required initial PTY size carried by the WebSocket URL. */
export function parseInitialTerminalSize(
  parameters: URLSearchParams,
): TerminalSize | null {
  const cols = parameters.get("cols");
  const rows = parameters.get("rows");
  if (!cols || !rows || !/^\d+$/.test(cols) || !/^\d+$/.test(rows)) {
    return null;
  }

  return terminalSize(Number(cols), Number(rows));
}

export function serializeServerControl(control: ServerControl): string {
  return JSON.stringify(control);
}
