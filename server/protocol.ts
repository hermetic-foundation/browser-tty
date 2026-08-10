export const MIN_TERMINAL_COLUMNS = 2;
export const MAX_TERMINAL_COLUMNS = 500;
export const MIN_TERMINAL_ROWS = 2;
export const MAX_TERMINAL_ROWS = 200;
export const INITIAL_TERMINAL_COLUMNS = 80;
export const INITIAL_TERMINAL_ROWS = 24;

export interface ResizeControl {
  type: "resize";
  cols: number;
  rows: number;
}

export type ClientControl = ResizeControl;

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

  if (!isRecord(value) || value.type !== "resize") {
    return { ok: false, message: "Unsupported control message." };
  }

  if (
    !isIntegerInRange(
      value.cols,
      MIN_TERMINAL_COLUMNS,
      MAX_TERMINAL_COLUMNS,
    ) ||
    !isIntegerInRange(value.rows, MIN_TERMINAL_ROWS, MAX_TERMINAL_ROWS)
  ) {
    return {
      ok: false,
      message: `Resize must use integer cols ${MIN_TERMINAL_COLUMNS}..${MAX_TERMINAL_COLUMNS} and rows ${MIN_TERMINAL_ROWS}..${MAX_TERMINAL_ROWS}.`,
    };
  }

  return {
    ok: true,
    control: { type: "resize", cols: value.cols, rows: value.rows },
  };
}

export function serializeServerControl(control: ServerControl): string {
  return JSON.stringify(control);
}
