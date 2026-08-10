import type { CellData } from "@wterm/core";

import type { TerminalHistoryRow } from "./history-row.js";

const MAGIC = [0x42, 0x54, 0x48, 0x50] as const; // "BTHP"
const VERSION = 1;
const WIDTH_PRESENT = 1 << 0;
const FG_RGB_PRESENT = 1 << 1;
const BG_RGB_PRESENT = 1 << 2;
const KNOWN_CELL_FIELDS = WIDTH_PRESENT | FG_RGB_PRESENT | BG_RGB_PRESENT;

export const MAX_HISTORY_PAGE_ROWS = 4_096;
export const MAX_HISTORY_ROW_CELLS = 4_096;
export const MAX_HISTORY_PAGE_CELLS = 1_048_576;
export const MAX_HISTORY_PAGE_BYTES = 64 * 1_024 * 1_024;

/**
 * Encode terminal rows into a compact, versioned binary page.
 *
 * Integer cell fields use unsigned LEB128. True-colour values use exactly
 * three bytes and optional fields have explicit presence bits, so absent
 * values remain distinguishable from zero.
 */
export function encodeHistoryPage(
  rows: readonly TerminalHistoryRow[],
): ArrayBuffer {
  if (rows.length > MAX_HISTORY_PAGE_ROWS) {
    throw new RangeError(
      `history page has ${rows.length} rows; maximum is ${MAX_HISTORY_PAGE_ROWS}`,
    );
  }

  const writer = new ByteWriter();
  for (const byte of MAGIC) writer.writeByte(byte);
  writer.writeByte(VERSION);
  writer.writeVarUint(rows.length, "row count");

  let totalCells = 0;
  for (const [rowIndex, row] of rows.entries()) {
    assertUint(
      row.lineLength,
      MAX_HISTORY_ROW_CELLS,
      `row ${rowIndex} line length`,
    );
    if (row.cells.length > MAX_HISTORY_ROW_CELLS) {
      throw new RangeError(
        `row ${rowIndex} has ${row.cells.length} cells; maximum is ${MAX_HISTORY_ROW_CELLS}`,
      );
    }

    totalCells += row.cells.length;
    if (totalCells > MAX_HISTORY_PAGE_CELLS) {
      throw new RangeError(
        `history page has more than ${MAX_HISTORY_PAGE_CELLS} cells`,
      );
    }

    writer.writeVarUint(row.lineLength, `row ${rowIndex} line length`);
    writer.writeVarUint(row.cells.length, `row ${rowIndex} cell count`);
    for (const [cellIndex, cell] of row.cells.entries()) {
      encodeCell(writer, cell, `row ${rowIndex} cell ${cellIndex}`);
    }
  }

  return writer.finish();
}

/** Decode a page produced by {@link encodeHistoryPage}. */
export function decodeHistoryPage(buffer: ArrayBuffer): TerminalHistoryRow[] {
  if (buffer.byteLength > MAX_HISTORY_PAGE_BYTES) {
    throw new RangeError(
      `history page is ${buffer.byteLength} bytes; maximum is ${MAX_HISTORY_PAGE_BYTES}`,
    );
  }

  const reader = new ByteReader(buffer);
  for (const expected of MAGIC) {
    if (reader.readByte("page magic") !== expected) {
      throw new Error("invalid history page magic");
    }
  }

  const version = reader.readByte("page version");
  if (version !== VERSION) {
    throw new Error(`unsupported history page version ${version}`);
  }

  const rowCount = reader.readVarUint("row count");
  if (rowCount > MAX_HISTORY_PAGE_ROWS) {
    throw new RangeError(
      `history page has ${rowCount} rows; maximum is ${MAX_HISTORY_PAGE_ROWS}`,
    );
  }

  const rows: TerminalHistoryRow[] = [];
  let totalCells = 0;
  for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
    const lineLength = reader.readVarUint(`row ${rowIndex} line length`);
    if (lineLength > MAX_HISTORY_ROW_CELLS) {
      throw new RangeError(
        `row ${rowIndex} line length exceeds ${MAX_HISTORY_ROW_CELLS}`,
      );
    }

    const cellCount = reader.readVarUint(`row ${rowIndex} cell count`);
    if (cellCount > MAX_HISTORY_ROW_CELLS) {
      throw new RangeError(
        `row ${rowIndex} has more than ${MAX_HISTORY_ROW_CELLS} cells`,
      );
    }

    totalCells += cellCount;
    if (totalCells > MAX_HISTORY_PAGE_CELLS) {
      throw new RangeError(
        `history page has more than ${MAX_HISTORY_PAGE_CELLS} cells`,
      );
    }

    const cells: CellData[] = [];
    for (let cellIndex = 0; cellIndex < cellCount; cellIndex += 1) {
      cells.push(decodeCell(reader, `row ${rowIndex} cell ${cellIndex}`));
    }
    rows.push({ cells, lineLength });
  }

  if (!reader.atEnd) {
    throw new Error(`history page has ${reader.remaining} trailing bytes`);
  }
  return rows;
}

function encodeCell(writer: ByteWriter, cell: CellData, label: string): void {
  assertUint(cell.char, 0xffff_ffff, `${label} character`);
  assertUint(cell.fg, 0xffff_ffff, `${label} foreground`);
  assertUint(cell.bg, 0xffff_ffff, `${label} background`);
  assertUint(cell.flags, 0xffff_ffff, `${label} flags`);

  let fields = 0;
  if (cell.width !== undefined) {
    assertUint(cell.width, 0xffff_ffff, `${label} width`);
    fields |= WIDTH_PRESENT;
  }
  if (cell.fgRgb !== undefined) {
    assertUint(cell.fgRgb, 0xff_ffff, `${label} foreground RGB`);
    fields |= FG_RGB_PRESENT;
  }
  if (cell.bgRgb !== undefined) {
    assertUint(cell.bgRgb, 0xff_ffff, `${label} background RGB`);
    fields |= BG_RGB_PRESENT;
  }

  writer.writeByte(fields);
  writer.writeVarUint(cell.char, `${label} character`);
  writer.writeVarUint(cell.fg, `${label} foreground`);
  writer.writeVarUint(cell.bg, `${label} background`);
  writer.writeVarUint(cell.flags, `${label} flags`);
  if (cell.width !== undefined) writer.writeVarUint(cell.width, `${label} width`);
  if (cell.fgRgb !== undefined) writer.writeUint24(cell.fgRgb);
  if (cell.bgRgb !== undefined) writer.writeUint24(cell.bgRgb);
}

function decodeCell(reader: ByteReader, label: string): CellData {
  const fields = reader.readByte(`${label} fields`);
  if ((fields & ~KNOWN_CELL_FIELDS) !== 0) {
    throw new Error(`${label} has unknown field bits 0x${fields.toString(16)}`);
  }

  const char = reader.readVarUint(`${label} character`);
  const fg = reader.readVarUint(`${label} foreground`);
  const bg = reader.readVarUint(`${label} background`);
  const flags = reader.readVarUint(`${label} flags`);
  const width =
    (fields & WIDTH_PRESENT) === 0
      ? undefined
      : reader.readVarUint(`${label} width`);
  const fgRgb =
    (fields & FG_RGB_PRESENT) === 0
      ? undefined
      : reader.readUint24(`${label} foreground RGB`);
  const bgRgb =
    (fields & BG_RGB_PRESENT) === 0
      ? undefined
      : reader.readUint24(`${label} background RGB`);

  return {
    char,
    fg,
    bg,
    flags,
    ...(width === undefined ? {} : { width }),
    ...(fgRgb === undefined ? {} : { fgRgb }),
    ...(bgRgb === undefined ? {} : { bgRgb }),
  };
}

function assertUint(value: number, maximum: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) {
    throw new RangeError(`${label} must be an integer from 0 to ${maximum}`);
  }
}

class ByteWriter {
  private bytes = new Uint8Array(256);
  private length = 0;

  writeByte(value: number): void {
    this.ensureCapacity(1);
    this.bytes[this.length] = value;
    this.length += 1;
  }

  writeVarUint(value: number, label: string): void {
    assertUint(value, 0xffff_ffff, label);
    let remaining = value;
    do {
      let byte = remaining % 128;
      remaining = Math.floor(remaining / 128);
      if (remaining !== 0) byte |= 0x80;
      this.writeByte(byte);
    } while (remaining !== 0);
  }

  writeUint24(value: number): void {
    this.ensureCapacity(3);
    this.bytes[this.length] = value & 0xff;
    this.bytes[this.length + 1] = (value >>> 8) & 0xff;
    this.bytes[this.length + 2] = (value >>> 16) & 0xff;
    this.length += 3;
  }

  finish(): ArrayBuffer {
    const buffer = new ArrayBuffer(this.length);
    new Uint8Array(buffer).set(this.bytes.subarray(0, this.length));
    return buffer;
  }

  private ensureCapacity(additionalBytes: number): void {
    const required = this.length + additionalBytes;
    if (required > MAX_HISTORY_PAGE_BYTES) {
      throw new RangeError(
        `encoded history page exceeds ${MAX_HISTORY_PAGE_BYTES} bytes`,
      );
    }
    if (required <= this.bytes.length) return;

    const nextLength = Math.min(
      MAX_HISTORY_PAGE_BYTES,
      Math.max(required, this.bytes.length * 2),
    );
    const next = new Uint8Array(nextLength);
    next.set(this.bytes);
    this.bytes = next;
  }
}

class ByteReader {
  private readonly bytes: Uint8Array;
  private offset = 0;

  constructor(buffer: ArrayBuffer) {
    this.bytes = new Uint8Array(buffer);
  }

  get atEnd(): boolean {
    return this.offset === this.bytes.length;
  }

  get remaining(): number {
    return this.bytes.length - this.offset;
  }

  readByte(label: string): number {
    const byte = this.bytes[this.offset];
    if (byte === undefined) throw new Error(`truncated history page at ${label}`);
    this.offset += 1;
    return byte;
  }

  readVarUint(label: string): number {
    let value = 0;
    let multiplier = 1;
    for (let index = 0; index < 5; index += 1) {
      const byte = this.readByte(label);
      const chunk = byte & 0x7f;
      if (index === 4 && chunk > 0x0f) {
        throw new Error(`${label} exceeds an unsigned 32-bit integer`);
      }
      value += chunk * multiplier;
      if ((byte & 0x80) === 0) return value;
      multiplier *= 128;
    }
    throw new Error(`${label} has an invalid unsigned integer encoding`);
  }

  readUint24(label: string): number {
    const low = this.readByte(label);
    const middle = this.readByte(label);
    const high = this.readByte(label);
    return low | (middle << 8) | (high << 16);
  }
}
