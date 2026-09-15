export const SESSION_PROTOCOL_VERSION = 2;
export const SESSION_ID_PATTERN = /^[a-f0-9]{32}$/;
export const SESSION_CAPABILITY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const SESSION_RESUME_PROTOCOL_PREFIX = "browser-tty.resume.";

export function sessionResumeCapability(header: string | string[] | undefined): string | null {
  if (typeof header !== "string") return null;
  const candidates = header.split(",").map((value) => value.trim())
    .filter((value) => value.startsWith(SESSION_RESUME_PROTOCOL_PREFIX));
  if (candidates.length !== 1) return null;
  const capability = candidates[0]!.slice(SESSION_RESUME_PROTOCOL_PREFIX.length);
  return SESSION_CAPABILITY_PATTERN.test(capability) ? capability : null;
}
export const SEQUENCE_HEADER_BYTES = 8;
// Private browser-to-gateway close codes. Browser scripts may send only 1000
// or private codes from 3000 through 4999.
export const TERMINAL_RECONNECT_CLOSE_CODE = 4000;
export const TERMINAL_PROTOCOL_ERROR_CLOSE_CODE = 4001;

export function encodeSequencedBytes(
  sequence: number,
  payload: Uint8Array,
): Uint8Array<ArrayBuffer> {
  if (!Number.isSafeInteger(sequence) || sequence < 0) {
    throw new RangeError("Sequence must be a non-negative safe integer.");
  }
  const framed = new Uint8Array(SEQUENCE_HEADER_BYTES + payload.byteLength);
  new DataView(framed.buffer).setBigUint64(0, BigInt(sequence), false);
  framed.set(payload, SEQUENCE_HEADER_BYTES);
  return framed;
}

export function decodeSequencedBytes(data: Uint8Array): {
  readonly sequence: number;
  readonly payload: Uint8Array;
} | null {
  if (data.byteLength < SEQUENCE_HEADER_BYTES) return null;
  const sequence = Number(
    new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(
      0,
      false,
    ),
  );
  if (!Number.isSafeInteger(sequence)) return null;
  return {
    sequence,
    payload: data.subarray(SEQUENCE_HEADER_BYTES),
  };
}
