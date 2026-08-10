const ESC = 0x1b;
const BEL = 0x07;
const CAN = 0x18;
const SUB = 0x1a;

/** Long control strings are streamed without losing their parser state. */
export const MAX_OUTPUT_SEGMENT_BYTES = 64 * 1024;
const MAX_CSI_PARAMETER_BYTES = 256;

export type ForwardLineCommand = "LF" | "VT" | "FF" | "IND" | "NEL";
export type CountedScrollCommand = "SU" | "SD" | "IL" | "DL";

export type TerminalOutputHint =
  | { readonly kind: "print" }
  | {
      readonly kind: "forward-line";
      readonly command: ForwardLineCommand;
    }
  | { readonly kind: "reverse-index"; readonly command: "RI" }
  | {
      readonly kind: "counted-scroll";
      readonly command: CountedScrollCommand;
      readonly count: number;
    }
  | { readonly kind: "clear-scrollback" }
  | { readonly kind: "autowrap-mode"; readonly enabled: boolean }
  | { readonly kind: "other" };

export interface TerminalOutputUnit {
  /** Exact bytes to pass to the terminal core, in transport order. */
  readonly bytes: Uint8Array;
  readonly hint: TerminalOutputHint;
  /** Present for a coalesced production print run. */
  readonly scalarCount?: number;
}

type ParserState =
  | "ground"
  | "escape"
  | "escape-intermediate"
  | "csi"
  | "osc"
  | "control-string"
  | "string-escape"
  | "utf8";

type StringState = "osc" | "control-string";

/**
 * Incremental VT byte segmenter.
 *
 * Printable data is emitted one Unicode scalar at a time. This deliberately
 * trades some throughput for an unambiguous autowrap boundary. Escape and UTF-8
 * state is retained across calls, so transport packet boundaries have no
 * semantic meaning.
 */
export class TerminalOutputSegmenter {
  private state: ParserState = "ground";
  private bytes: number[] = [];
  private csiParameters = "";
  private csiParametersOverflowed = false;
  private csiHasIntermediate = false;
  private escapeHasIntermediate = false;
  private utf8ExpectedLength = 0;

  public get pendingByteLength(): number {
    return this.bytes.length;
  }

  public push(data: Uint8Array | string): TerminalOutputUnit[] {
    return this.pushInternal(data, false);
  }

  /**
   * Production variant that emits maximal printable runs while preserving the
   * same parser state and control boundaries as `push`.
   */
  public pushRuns(data: Uint8Array | string): TerminalOutputUnit[] {
    return this.pushInternal(data, true);
  }

  private pushInternal(
    data: Uint8Array | string,
    coalescePrintable: boolean,
  ): TerminalOutputUnit[] {
    const input =
      typeof data === "string" ? new TextEncoder().encode(data) : data;
    const units: TerminalOutputUnit[] = [];
    for (let index = 0; index < input.length; index += 1) {
      if (coalescePrintable && this.state === "ground") {
        const run = scanPrintableRun(input, index);
        if (run.end > index) {
          units.push({
            bytes: input.subarray(index, run.end),
            hint: { kind: "print" },
            scalarCount: run.scalarCount,
          });
          index = run.end - 1;
          continue;
        }
      }
      this.consume(input[index] ?? 0, units);
    }
    return units;
  }

  /** Flush an incomplete final parser unit when the byte stream ends. */
  public finish(): TerminalOutputUnit[] {
    const units: TerminalOutputUnit[] = [];
    if (this.bytes.length > 0) {
      this.emit(
        units,
        this.state === "utf8" ? { kind: "print" } : { kind: "other" },
      );
    }
    this.resetToGround();
    return units;
  }

  private consume(byte: number, units: TerminalOutputUnit[]): void {
    let reprocess = true;
    while (reprocess) {
      reprocess = false;
      switch (this.state) {
        case "ground":
          this.consumeGround(byte, units);
          break;
        case "escape":
          reprocess = this.consumeEscape(byte, units);
          break;
        case "escape-intermediate":
          reprocess = this.consumeEscapeIntermediate(byte, units);
          break;
        case "csi":
          reprocess = this.consumeCsi(byte, units);
          break;
        case "osc":
        case "control-string":
          this.consumeString(byte, units);
          break;
        case "string-escape":
          reprocess = this.consumeStringEscape(byte, units);
          break;
        case "utf8":
          reprocess = this.consumeUtf8(byte, units);
          break;
      }
    }
  }

  private consumeGround(byte: number, units: TerminalOutputUnit[]): void {
    if (byte === ESC) {
      this.state = "escape";
      this.bytes.push(byte);
      return;
    }
    // Wterm operates in UTF-8 mode and treats standalone 8-bit C1 bytes as
    // opaque bytes. Do the same here: recognizing them as introducers would
    // withhold following printable output from the core until a terminator.
    const control = controlHint(byte);
    if (control !== undefined || byte < 0x20 || (byte >= 0x7f && byte <= 0x9f)) {
      this.emitBytes(units, [byte], control ?? { kind: "other" });
      return;
    }

    const expectedLength = utf8SequenceLength(byte);
    if (expectedLength > 1) {
      this.state = "utf8";
      this.utf8ExpectedLength = expectedLength;
      this.bytes.push(byte);
      return;
    }
    this.emitBytes(units, [byte], { kind: "print" });
  }

  private consumeEscape(byte: number, units: TerminalOutputUnit[]): boolean {
    if (byte === ESC) {
      this.flushOpaque(units);
      this.bytes.push(byte);
      this.escapeHasIntermediate = false;
      return false;
    }
    if (byte < 0x20 || byte === 0x7f) {
      this.flushOpaque(units);
      this.emitBytes(units, [byte], controlHint(byte) ?? { kind: "other" });
      if (byte === CAN || byte === SUB) this.resetToGround();
      return false;
    }
    if (byte === 0x5b) {
      this.bytes.push(byte);
      this.state = "csi";
      this.csiParameters = "";
      this.csiParametersOverflowed = false;
      this.csiHasIntermediate = false;
      return false;
    }
    if (byte === 0x5d) {
      this.bytes.push(byte);
      this.state = "osc";
      return false;
    }
    if ([0x50, 0x58, 0x5e, 0x5f].includes(byte)) {
      this.bytes.push(byte);
      this.state = "control-string";
      return false;
    }
    if (byte >= 0x20 && byte <= 0x2f) {
      this.bytes.push(byte);
      this.escapeHasIntermediate = true;
      this.state = "escape-intermediate";
      this.flushIfLarge(units);
      return false;
    }
    if (byte >= 0x30 && byte <= 0x7e) {
      this.bytes.push(byte);
      const hint = this.escapeHasIntermediate
        ? { kind: "other" as const }
        : escapeHint(byte);
      this.emit(units, hint);
      this.resetToGround();
      return false;
    }

    this.bytes.push(byte);
    this.emit(units, { kind: "other" });
    this.resetToGround();
    return false;
  }

  private consumeEscapeIntermediate(
    byte: number,
    units: TerminalOutputUnit[],
  ): boolean {
    if (byte === ESC) {
      this.flushOpaque(units);
      this.state = "escape";
      this.escapeHasIntermediate = false;
      this.bytes.push(byte);
      return false;
    }
    if (byte < 0x20 || byte === 0x7f) {
      this.flushOpaque(units);
      this.emitBytes(units, [byte], controlHint(byte) ?? { kind: "other" });
      if (byte === CAN || byte === SUB) this.resetToGround();
      return false;
    }
    if (byte >= 0x20 && byte <= 0x2f) {
      this.bytes.push(byte);
      this.flushIfLarge(units);
      return false;
    }
    this.bytes.push(byte);
    this.emit(units, { kind: "other" });
    this.resetToGround();
    return false;
  }

  private consumeCsi(byte: number, units: TerminalOutputUnit[]): boolean {
    if (byte === ESC) {
      this.flushOpaque(units);
      this.state = "escape";
      this.escapeHasIntermediate = false;
      this.bytes.push(byte);
      return false;
    }
    if (byte < 0x20 || byte === 0x7f) {
      this.flushOpaque(units);
      this.emitBytes(units, [byte], controlHint(byte) ?? { kind: "other" });
      if (byte === CAN || byte === SUB) this.resetToGround();
      return false;
    }
    if (byte >= 0x30 && byte <= 0x3f && !this.csiHasIntermediate) {
      this.bytes.push(byte);
      if (this.csiParameters.length < MAX_CSI_PARAMETER_BYTES) {
        this.csiParameters += String.fromCharCode(byte);
      } else {
        this.csiParametersOverflowed = true;
      }
      this.flushIfLarge(units);
      return false;
    }
    if (byte >= 0x20 && byte <= 0x2f) {
      this.bytes.push(byte);
      this.csiHasIntermediate = true;
      this.flushIfLarge(units);
      return false;
    }
    if (byte >= 0x40 && byte <= 0x7e) {
      this.bytes.push(byte);
      this.emit(
        units,
        csiHint(
          byte,
          this.csiParameters,
          this.csiHasIntermediate || this.csiParametersOverflowed,
        ),
      );
      this.resetToGround();
      return false;
    }

    this.bytes.push(byte);
    this.emit(units, { kind: "other" });
    this.resetToGround();
    return false;
  }

  private consumeString(byte: number, units: TerminalOutputUnit[]): void {
    if (byte === CAN || byte === SUB) {
      this.bytes.push(byte);
      this.emit(units, { kind: "other" });
      this.resetToGround();
      return;
    }
    if (this.state === "osc" && byte === BEL) {
      this.bytes.push(byte);
      this.emit(units, { kind: "other" });
      this.resetToGround();
      return;
    }
    if (byte === ESC) {
      this.bytes.push(byte);
      this.state = "string-escape";
      this.flushIfLarge(units);
      return;
    }
    this.bytes.push(byte);
    this.flushIfLarge(units);
  }

  private consumeStringEscape(
    byte: number,
    units: TerminalOutputUnit[],
  ): boolean {
    if (byte === 0x5c) {
      this.bytes.push(byte);
      this.emit(units, { kind: "other" });
      this.resetToGround();
      return false;
    }

    // ESC leaves a control string and starts a new escape sequence. The ESC is
    // already the last byte of the opaque unit flushed here.
    this.flushOpaque(units);
    this.state = "escape";
    this.escapeHasIntermediate = false;
    return true;
  }

  private consumeUtf8(byte: number, units: TerminalOutputUnit[]): boolean {
    const position = this.bytes.length;
    if (!isValidUtf8Continuation(this.bytes[0] ?? 0, position, byte)) {
      this.emit(units, { kind: "print" });
      this.resetToGround();
      return true;
    }

    this.bytes.push(byte);
    if (this.bytes.length === this.utf8ExpectedLength) {
      this.emit(units, { kind: "print" });
      this.resetToGround();
    }
    return false;
  }

  private beginCsi(prefix: number): void {
    this.state = "csi";
    this.bytes.push(prefix);
    this.csiParameters = "";
    this.csiParametersOverflowed = false;
    this.csiHasIntermediate = false;
  }

  private beginString(state: StringState, prefix: number): void {
    this.state = state;
    this.bytes.push(prefix);
  }

  private flushIfLarge(units: TerminalOutputUnit[]): void {
    if (this.bytes.length >= MAX_OUTPUT_SEGMENT_BYTES) this.flushOpaque(units);
  }

  private flushOpaque(units: TerminalOutputUnit[]): void {
    if (this.bytes.length > 0) this.emit(units, { kind: "other" });
  }

  private emit(units: TerminalOutputUnit[], hint: TerminalOutputHint): void {
    this.emitBytes(units, this.bytes, hint);
    this.bytes = [];
  }

  private emitBytes(
    units: TerminalOutputUnit[],
    bytes: readonly number[],
    hint: TerminalOutputHint,
  ): void {
    units.push({ bytes: Uint8Array.from(bytes), hint });
  }

  private resetToGround(): void {
    this.state = "ground";
    this.bytes = [];
    this.csiParameters = "";
    this.csiParametersOverflowed = false;
    this.csiHasIntermediate = false;
    this.escapeHasIntermediate = false;
    this.utf8ExpectedLength = 0;
  }
}

interface PrintableRun {
  readonly end: number;
  readonly scalarCount: number;
}

function scanPrintableRun(input: Uint8Array, start: number): PrintableRun {
  let end = start;
  let scalarCount = 0;

  while (end < input.length) {
    const first = input[end] ?? 0;
    if (first >= 0x20 && first <= 0x7e) {
      end += 1;
      scalarCount += 1;
      continue;
    }

    const length = utf8SequenceLength(first);
    if (length <= 1 || end + length > input.length) break;
    let valid = true;
    for (let position = 1; position < length; position += 1) {
      if (
        !isValidUtf8Continuation(
          first,
          position,
          input[end + position] ?? 0,
        )
      ) {
        valid = false;
        break;
      }
    }
    if (!valid) break;
    end += length;
    scalarCount += 1;
  }

  return { end, scalarCount };
}

function controlHint(byte: number): TerminalOutputHint | undefined {
  switch (byte) {
    case 0x0a:
      return { kind: "forward-line", command: "LF" };
    case 0x0b:
      return { kind: "forward-line", command: "VT" };
    case 0x0c:
      return { kind: "forward-line", command: "FF" };
    default:
      return undefined;
  }
}

function escapeHint(byte: number): TerminalOutputHint {
  switch (byte) {
    case 0x44:
      return { kind: "forward-line", command: "IND" };
    case 0x45:
      return { kind: "forward-line", command: "NEL" };
    case 0x4d:
      return { kind: "reverse-index", command: "RI" };
    default:
      return { kind: "other" };
  }
}

function csiHint(
  finalByte: number,
  parameters: string,
  hasIntermediate: boolean,
): TerminalOutputHint {
  if (hasIntermediate) return { kind: "other" };

  const final = String.fromCharCode(finalByte);
  if ((final === "h" || final === "l") && parameters === "?7") {
    return { kind: "autowrap-mode", enabled: final === "h" };
  }
  if (!/^[0-9;]*$/.test(parameters)) return { kind: "other" };

  const firstParameter = parameters.split(";", 1)[0] ?? "";
  const parsed = firstParameter === "" ? 1 : Number(firstParameter);
  if (final === "J" && parsed === 3) {
    return { kind: "clear-scrollback" };
  }
  const count =
    Number.isSafeInteger(parsed) && parsed > 0 ? parsed : parsed === 0 ? 1 : 1;
  const command = ({ S: "SU", T: "SD", L: "IL", M: "DL" } as const)[
    final as "S" | "T" | "L" | "M"
  ];
  return command === undefined
    ? { kind: "other" }
    : { kind: "counted-scroll", command, count };
}

function utf8SequenceLength(firstByte: number): number {
  if (firstByte >= 0xc2 && firstByte <= 0xdf) return 2;
  if (firstByte >= 0xe0 && firstByte <= 0xef) return 3;
  if (firstByte >= 0xf0 && firstByte <= 0xf4) return 4;
  return 1;
}

function isValidUtf8Continuation(
  firstByte: number,
  position: number,
  byte: number,
): boolean {
  if (byte < 0x80 || byte > 0xbf) return false;
  if (position !== 1) return true;
  if (firstByte === 0xe0) return byte >= 0xa0;
  if (firstByte === 0xed) return byte <= 0x9f;
  if (firstByte === 0xf0) return byte >= 0x90;
  if (firstByte === 0xf4) return byte <= 0x8f;
  return true;
}
