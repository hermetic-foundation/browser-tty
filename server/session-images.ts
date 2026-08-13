import { randomBytes } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  rename,
  rm,
  type FileHandle,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  IMAGE_MIME_EXTENSIONS,
  IMAGE_UPLOAD_CHUNK_BYTES,
  MAX_IMAGE_UPLOADS_PER_SESSION,
  MAX_IMAGE_UPLOAD_BYTES,
  MAX_IMAGE_UPLOAD_SESSION_BYTES,
  isImageUploadRequestId,
  isSupportedImageMimeType,
  type SupportedImageMimeType,
} from "../shared/image-upload.js";

interface ActiveUpload {
  readonly requestId: string;
  readonly mimeType: SupportedImageMimeType;
  readonly expectedBytes: number;
  readonly finalPath: string;
  readonly temporaryPath: string;
  readonly file: FileHandle;
  readonly firstBytes: Buffer;
  readonly lastBytes: Buffer;
  receivedBytes: number;
}

export class ImageUploadError extends Error {
  override readonly name = "ImageUploadError";

  public constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function imageUploadRoot(environment: NodeJS.ProcessEnv): {
  path: string;
  privateParent: boolean;
} {
  const runtimeDirectory = environment.BROWSER_TTY_RUNTIME_DIR?.trim();
  return runtimeDirectory
    ? { path: join(runtimeDirectory, "images"), privateParent: true }
    : { path: tmpdir(), privateParent: false };
}

async function ensurePrivateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const status = await lstat(path);
  if (!status.isDirectory() || status.isSymbolicLink()) {
    throw new ImageUploadError(
      "storage-unavailable",
      "Clipboard image storage is unavailable.",
    );
  }
  await chmod(path, 0o700);
}

function decodedChunk(data: string): Buffer {
  if (data.length % 4 !== 0) {
    throw new ImageUploadError("invalid-image", "Clipboard image data is invalid.");
  }
  const decoded = Buffer.from(data, "base64");
  if (
    decoded.byteLength === 0 ||
    decoded.byteLength > IMAGE_UPLOAD_CHUNK_BYTES ||
    decoded.toString("base64") !== data
  ) {
    throw new ImageUploadError("invalid-image", "Clipboard image data is invalid.");
  }
  return decoded;
}

function startsWith(bytes: Buffer, signature: readonly number[]): boolean {
  return signature.every((value, index) => bytes[index] === value);
}

function validImageBytes(upload: ActiveUpload): boolean {
  const first = upload.firstBytes;
  const last = upload.lastBytes;
  switch (upload.mimeType) {
    case "image/png":
      return (
        startsWith(first, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) &&
        first.subarray(12, 16).toString("ascii") === "IHDR" &&
        last.subarray(-8, -4).toString("ascii") === "IEND"
      );
    case "image/jpeg":
      return startsWith(first, [0xff, 0xd8, 0xff]) && startsWith(last.subarray(-2), [0xff, 0xd9]);
    case "image/gif":
      return (
        (first.subarray(0, 6).toString("ascii") === "GIF87a" ||
          first.subarray(0, 6).toString("ascii") === "GIF89a") &&
        last.at(-1) === 0x3b
      );
    case "image/webp": {
      const declaredSize = first.byteLength >= 8 ? first.readUInt32LE(4) + 8 : 0;
      return (
        first.subarray(0, 4).toString("ascii") === "RIFF" &&
        first.subarray(8, 12).toString("ascii") === "WEBP" &&
        declaredSize === upload.expectedBytes
      );
    }
  }
}

export class SessionImageStore {
  readonly #environment: NodeJS.ProcessEnv;
  #directory: string | undefined;
  #active: ActiveUpload | undefined;
  #storedBytes = 0;
  #storedCount = 0;
  #closed = false;

  public constructor(environment: NodeJS.ProcessEnv = process.env) {
    this.#environment = environment;
  }

  public async start(
    requestId: string,
    mimeType: SupportedImageMimeType,
    expectedBytes: number,
  ): Promise<void> {
    if (this.#closed) {
      throw new ImageUploadError("session-closed", "The terminal session is closed.");
    }
    if (this.#active !== undefined) {
      throw new ImageUploadError(
        "upload-in-progress",
        "Another clipboard image is still being saved.",
      );
    }
    if (
      !isImageUploadRequestId(requestId) ||
      !isSupportedImageMimeType(mimeType) ||
      !Number.isSafeInteger(expectedBytes) ||
      expectedBytes <= 0 ||
      expectedBytes > MAX_IMAGE_UPLOAD_BYTES
    ) {
      throw new ImageUploadError("invalid-image", "Clipboard image metadata is invalid.");
    }
    if (this.#storedCount >= MAX_IMAGE_UPLOADS_PER_SESSION) {
      throw new ImageUploadError(
        "session-limit",
        "This terminal has reached its clipboard image count limit.",
      );
    }
    if (this.#storedBytes + expectedBytes > MAX_IMAGE_UPLOAD_SESSION_BYTES) {
      throw new ImageUploadError(
        "session-limit",
        "This terminal has reached its clipboard image storage limit.",
      );
    }

    const directory = await this.#sessionDirectory();
    const extension = IMAGE_MIME_EXTENSIONS[mimeType];
    const basename = `clipboard-${randomBytes(16).toString("hex")}.${extension}`;
    const finalPath = join(directory, basename);
    const temporaryPath = join(
      directory,
      `.${basename}.${randomBytes(8).toString("hex")}.part`,
    );
    const file = await open(temporaryPath, "wx", 0o600);
    this.#active = {
      requestId,
      mimeType,
      expectedBytes,
      finalPath,
      temporaryPath,
      file,
      firstBytes: Buffer.alloc(32),
      lastBytes: Buffer.alloc(16),
      receivedBytes: 0,
    };
  }

  public async append(
    requestId: string,
    offset: number,
    data: string,
  ): Promise<number> {
    const upload = this.#matchingUpload(requestId);
    if (offset !== upload.receivedBytes) {
      await this.#abortActive();
      throw new ImageUploadError("invalid-offset", "Clipboard image chunks arrived out of order.");
    }
    const bytes = decodedChunk(data);
    if (upload.receivedBytes + bytes.byteLength > upload.expectedBytes) {
      await this.#abortActive();
      throw new ImageUploadError(
        "invalid-size",
        "Clipboard image data exceeded its declared size.",
      );
    }

    const firstRemaining = Math.max(0, upload.firstBytes.byteLength - upload.receivedBytes);
    if (firstRemaining > 0) {
      bytes.copy(
        upload.firstBytes,
        upload.receivedBytes,
        0,
        Math.min(firstRemaining, bytes.byteLength),
      );
    }
    if (bytes.byteLength >= upload.lastBytes.byteLength) {
      bytes.copy(upload.lastBytes, 0, bytes.byteLength - upload.lastBytes.byteLength);
    } else {
      upload.lastBytes.copy(upload.lastBytes, 0, bytes.byteLength);
      bytes.copy(upload.lastBytes, upload.lastBytes.byteLength - bytes.byteLength);
    }
    await upload.file.write(bytes, 0, bytes.byteLength, upload.receivedBytes);
    upload.receivedBytes += bytes.byteLength;
    return upload.receivedBytes;
  }

  public async finish(requestId: string): Promise<string> {
    const upload = this.#matchingUpload(requestId);
    if (upload.receivedBytes !== upload.expectedBytes || !validImageBytes(upload)) {
      await this.#abortActive();
      throw new ImageUploadError("invalid-image", "Clipboard image data is malformed.");
    }

    try {
      await upload.file.sync();
      await upload.file.close();
      await rename(upload.temporaryPath, upload.finalPath);
      await chmod(upload.finalPath, 0o600);
    } catch {
      await rm(upload.temporaryPath, { force: true });
      this.#active = undefined;
      throw new ImageUploadError("write-failed", "The clipboard image could not be saved.");
    }
    this.#active = undefined;
    this.#storedBytes += upload.expectedBytes;
    this.#storedCount += 1;
    return upload.finalPath;
  }

  public async cancel(requestId: string): Promise<void> {
    if (this.#active?.requestId === requestId) await this.#abortActive();
  }

  public async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#abortActive();
    const directory = this.#directory;
    this.#directory = undefined;
    if (directory !== undefined) {
      await rm(directory, { recursive: true, force: true });
    }
  }

  #matchingUpload(requestId: string): ActiveUpload {
    const upload = this.#active;
    if (upload === undefined || upload.requestId !== requestId) {
      throw new ImageUploadError(
        "unknown-upload",
        "The clipboard image upload is no longer active.",
      );
    }
    return upload;
  }

  async #abortActive(): Promise<void> {
    const upload = this.#active;
    this.#active = undefined;
    if (upload === undefined) return;
    await upload.file.close().catch(() => undefined);
    await rm(upload.temporaryPath, { force: true }).catch(() => undefined);
  }

  async #sessionDirectory(): Promise<string> {
    if (this.#directory !== undefined) return this.#directory;
    const root = imageUploadRoot(this.#environment);
    if (root.privateParent) await ensurePrivateDirectory(root.path);
    const directory = await mkdtemp(join(root.path, "browser-tty-images-"));
    await chmod(directory, 0o700);
    this.#directory = directory;
    return directory;
  }
}
