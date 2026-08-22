import type {
  CellData,
  CursorState,
  TerminalCore,
  UnhandledSequence,
} from "@wterm/core";

const WRITE_BUFFER_SIZE = 8192;
const DIRTY_ROW_CAPACITY = 256;
const MINIMUM_CELL_SIZE = 10;
const TRUECOLOR_CELL_SIZE = 20;
const FG_RGB_PRESENT = 0x01;
const BG_RGB_PRESENT = 0x02;

export interface BrowserTerminalCore extends TerminalCore {
  clearScrollback(): void;
  keyboardEnhancementFlags(): number;
  setDefaultColors(foreground: number, background: number): void;
}

interface BrowserTerminalWasmExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  init(cols: number, rows: number): void;
  resizeTerminal(cols: number, rows: number): void;
  writeBytes(length: number): void;
  clearDirty(): void;
  clearResponse(): void;
  getGridPtr(): number;
  getDirtyPtr(): number;
  getWriteBuffer(): number;
  getCellSize(): number;
  getMaxCols(): number;
  getCursorRow(): number;
  getCursorCol(): number;
  getCursorVisible(): number;
  getCols(): number;
  getRows(): number;
  getCursorKeysApp(): number;
  getBracketedPaste(): number;
  getUsingAltScreen(): number;
  getMouseTracking(): number;
  getMouseSgr(): number;
  getFocusEvents(): number;
  getSynchronizedOutput(): number;
  getSynchronizedOutputGeneration(): number;
  getKeyboardEnhancementFlags(): number;
  setDefaultColors(foreground: number, background: number): void;
  getTitleChanged(): number;
  getTitlePtr(): number;
  getTitleLen(): number;
  getResponsePtr(): number;
  getResponseLen(): number;
  getScrollbackCount(): number;
  clearScrollback(): void;
  getScrollbackLine(offset: number): number;
  getScrollbackLineLen(offset: number): number;
  getDebugLogCount(): number;
  getDebugLogPtr(): number;
  getDebugLogEntrySize(): number;
  getDebugLogMax(): number;
}

const REQUIRED_FUNCTION_EXPORTS = [
  "init",
  "resizeTerminal",
  "writeBytes",
  "clearDirty",
  "clearResponse",
  "getGridPtr",
  "getDirtyPtr",
  "getWriteBuffer",
  "getCellSize",
  "getMaxCols",
  "getCursorRow",
  "getCursorCol",
  "getCursorVisible",
  "getCols",
  "getRows",
  "getCursorKeysApp",
  "getBracketedPaste",
  "getUsingAltScreen",
  "getMouseTracking",
  "getMouseSgr",
  "getFocusEvents",
  "getSynchronizedOutput",
  "getSynchronizedOutputGeneration",
  "getKeyboardEnhancementFlags",
  "setDefaultColors",
  "getTitleChanged",
  "getTitlePtr",
  "getTitleLen",
  "getResponsePtr",
  "getResponseLen",
  "getScrollbackCount",
  "clearScrollback",
  "getScrollbackLine",
  "getScrollbackLineLen",
  "getDebugLogCount",
  "getDebugLogPtr",
  "getDebugLogEntrySize",
  "getDebugLogMax",
] as const;

function terminalExports(
  exports: WebAssembly.Exports,
): BrowserTerminalWasmExports {
  if (!(exports.memory instanceof WebAssembly.Memory)) {
    throw new Error("[browser-tty] WASM module does not export memory");
  }
  for (const name of REQUIRED_FUNCTION_EXPORTS) {
    if (typeof exports[name] !== "function") {
      throw new Error(`[browser-tty] WASM module does not export ${name}`);
    }
  }
  return exports as BrowserTerminalWasmExports;
}

export class WasmTerminalCore implements BrowserTerminalCore {
  private readonly exports: BrowserTerminalWasmExports;
  private readonly memory: WebAssembly.Memory;
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();
  private gridPtr = 0;
  private dirtyPtr = 0;
  private writeBufferPtr = 0;
  private cellSize = 0;
  private maxCols = 0;
  private currentDataView: DataView | undefined;
  private currentMemoryBuffer: ArrayBuffer | undefined;

  public constructor(instance: WebAssembly.Instance) {
    this.exports = terminalExports(instance.exports);
    this.memory = this.exports.memory;
  }

  public static async load(
    url = "/wterm.wasm",
  ): Promise<WasmTerminalCore> {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(
        `[browser-tty] Failed to load WASM from ${url}: ${response.status} ${response.statusText}`,
      );
    }
    const { instance } = await WebAssembly.instantiate(
      await response.arrayBuffer(),
    );
    return new WasmTerminalCore(instance);
  }

  private get dataView(): DataView {
    if (
      this.currentDataView === undefined ||
      this.currentMemoryBuffer !== this.memory.buffer
    ) {
      this.currentMemoryBuffer = this.memory.buffer;
      this.currentDataView = new DataView(this.memory.buffer);
    }
    return this.currentDataView;
  }

  public init(cols: number, rows: number): void {
    this.exports.init(cols, rows);
    this.updatePointers();
  }

  public resize(cols: number, rows: number): void {
    this.exports.resizeTerminal(cols, rows);
    this.updatePointers();
  }

  private updatePointers(): void {
    this.gridPtr = this.exports.getGridPtr();
    this.dirtyPtr = this.exports.getDirtyPtr();
    this.writeBufferPtr = this.exports.getWriteBuffer();
    this.cellSize = this.exports.getCellSize();
    this.maxCols = this.exports.getMaxCols();
    if (!Number.isInteger(this.cellSize) || this.cellSize < MINIMUM_CELL_SIZE) {
      throw new Error(
        `[browser-tty] WASM core returned invalid cell size ${this.cellSize}`,
      );
    }
    if (!Number.isInteger(this.maxCols) || this.maxCols <= 0) {
      throw new Error(
        `[browser-tty] WASM core returned invalid column capacity ${this.maxCols}`,
      );
    }
  }

  public writeString(str: string, afterChunk?: () => void): void {
    this.writeRaw(this.encoder.encode(str), afterChunk);
  }

  public writeRaw(data: Uint8Array, afterChunk?: () => void): void {
    let offset = 0;
    while (offset < data.length) {
      const chunkLength = Math.min(
        data.length - offset,
        WRITE_BUFFER_SIZE,
      );
      const buffer = new Uint8Array(
        this.memory.buffer,
        this.writeBufferPtr,
        WRITE_BUFFER_SIZE,
      );
      buffer.set(data.subarray(offset, offset + chunkLength));
      this.exports.writeBytes(chunkLength);
      offset += chunkLength;
      afterChunk?.();
    }
  }

  public getCell(row: number, col: number): CellData {
    const offset =
      this.gridPtr + (row * this.maxCols + col) * this.cellSize;
    return this.readCell(offset);
  }

  public getScrollbackCell(offset: number, col: number): CellData {
    const linePtr = this.exports.getScrollbackLine(offset);
    return this.readCell(linePtr + col * this.cellSize);
  }

  private readCell(offset: number): CellData {
    const view = this.dataView;
    const cell: CellData = {
      char: view.getUint32(offset, true),
      fg: view.getUint16(offset + 4, true),
      bg: view.getUint16(offset + 6, true),
      flags: view.getUint8(offset + 8),
      width: view.getUint8(offset + 9),
    };
    if (this.cellSize < TRUECOLOR_CELL_SIZE) return cell;

    const colorFlags = view.getUint8(offset + 10);
    if ((colorFlags & FG_RGB_PRESENT) !== 0) {
      cell.fgRgb = view.getUint32(offset + 12, true) & 0xff_ffff;
    }
    if ((colorFlags & BG_RGB_PRESENT) !== 0) {
      cell.bgRgb = view.getUint32(offset + 16, true) & 0xff_ffff;
    }
    return cell;
  }

  public isDirtyRow(row: number): boolean {
    return (
      new Uint8Array(
        this.memory.buffer,
        this.dirtyPtr,
        DIRTY_ROW_CAPACITY,
      )[row] !== 0
    );
  }

  public clearDirty(): void {
    this.exports.clearDirty();
  }

  public getCursor(): CursorState {
    return {
      row: this.exports.getCursorRow(),
      col: this.exports.getCursorCol(),
      visible: this.exports.getCursorVisible() !== 0,
    };
  }

  public getCols(): number {
    return this.exports.getCols();
  }

  public getRows(): number {
    return this.exports.getRows();
  }

  public cursorKeysApp(): boolean {
    return this.exports.getCursorKeysApp() !== 0;
  }

  public bracketedPaste(): boolean {
    return this.exports.getBracketedPaste() !== 0;
  }

  public usingAltScreen(): boolean {
    return this.exports.getUsingAltScreen() !== 0;
  }

  public mouseTracking(): 0 | 1000 | 1002 {
    const mode = this.exports.getMouseTracking();
    return mode === 1000 || mode === 1002 ? mode : 0;
  }

  public mouseSgr(): boolean {
    return this.exports.getMouseSgr() !== 0;
  }

  public focusEvents(): boolean {
    return this.exports.getFocusEvents() !== 0;
  }

  public synchronizedOutput(): boolean {
    return this.exports.getSynchronizedOutput() !== 0;
  }

  public synchronizedOutputGeneration(): number {
    return this.exports.getSynchronizedOutputGeneration();
  }

  public keyboardEnhancementFlags(): number {
    return this.exports.getKeyboardEnhancementFlags();
  }

  public setDefaultColors(foreground: number, background: number): void {
    this.exports.setDefaultColors(foreground, background);
  }

  public getTitle(): string | null {
    if (this.exports.getTitleChanged() === 0) return null;
    return this.decode(this.exports.getTitlePtr(), this.exports.getTitleLen());
  }

  public getResponse(): string | null {
    const length = this.exports.getResponseLen();
    if (length === 0) return null;
    const response = this.decode(this.exports.getResponsePtr(), length);
    this.exports.clearResponse();
    return response;
  }

  private decode(pointer: number, length: number): string {
    return this.decoder.decode(
      new Uint8Array(this.memory.buffer, pointer, length),
    );
  }

  public getScrollbackCount(): number {
    return this.exports.getScrollbackCount();
  }

  public clearScrollback(): void {
    this.exports.clearScrollback();
  }

  public getScrollbackLineLen(offset: number): number {
    return this.exports.getScrollbackLineLen(offset);
  }

  public getUnhandledSequences(): UnhandledSequence[] {
    const count = this.exports.getDebugLogCount();
    if (count === 0) return [];

    const pointer = this.exports.getDebugLogPtr();
    const entrySize = this.exports.getDebugLogEntrySize();
    const capacity = this.exports.getDebugLogMax();
    const total = Math.min(count, capacity);
    const entries: UnhandledSequence[] = [];
    const startIndex = count >= capacity ? count % capacity : 0;
    const view = this.dataView;

    for (let index = 0; index < total; index += 1) {
      const entryIndex = (startIndex + index) % capacity;
      const offset = pointer + entryIndex * entrySize;
      const finalByte = view.getUint8(offset);
      if (finalByte === 0) continue;

      const privateByte = view.getUint8(offset + 1);
      const paramCount = view.getUint8(offset + 2);
      const params: number[] = [];
      for (let param = 0; param < Math.min(paramCount, 4); param += 1) {
        params.push(view.getUint16(offset + 4 + param * 2, true));
      }
      entries.push({
        final: String.fromCharCode(finalByte),
        private: privateByte === 0 ? "" : String.fromCharCode(privateByte),
        paramCount,
        params,
      });
    }
    return entries;
  }
}
