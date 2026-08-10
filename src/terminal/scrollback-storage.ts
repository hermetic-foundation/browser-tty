export type ScrollbackStorageFailureOperation = "read" | "write" | "delete";

export interface StoredScrollbackPage {
  buffer: ArrayBuffer;
  rowCount: number;
}

export interface SerializedStorageError {
  name: string;
  message: string;
  stack?: string;
}

/** @internal Protocol shared with the dedicated storage worker. */
export type ScrollbackStorageOperation =
  | { type: "init"; sessionId: string }
  | {
      type: "writePage";
      sessionId: string;
      generation: number;
      pageId: number;
      rowCount: number;
      buffer: ArrayBuffer;
    }
  | {
      type: "readPage";
      sessionId: string;
      generation: number;
      pageId: number;
    }
  | {
      type: "deletePage";
      sessionId: string;
      generation: number;
      pageId: number;
    }
  | { type: "resetPages"; sessionId: string }
  | { type: "listSessionIds" }
  | { type: "deleteSession"; sessionId: string };

/** @internal Protocol shared with the dedicated storage worker. */
export type ScrollbackStorageRequest = ScrollbackStorageOperation & {
  requestId: number;
};

/** @internal Protocol shared with the dedicated storage worker. */
export type ScrollbackStorageControl = {
  type: "failNext";
  operation: ScrollbackStorageFailureOperation;
};

/** @internal Protocol shared with the dedicated storage worker. */
export type ScrollbackStorageResponse =
  | { requestId: number; ok: true; value?: unknown }
  | { requestId: number; ok: false; error: SerializedStorageError };

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

/**
 * Asynchronous, session-scoped access to paged scrollback in IndexedDB.
 * Page buffers are transferred to and from a dedicated module worker.
 */
export class ScrollbackStorageClient {
  readonly sessionId: string;

  private readonly worker: Worker;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly ready: Promise<void>;
  private nextRequestId = 1;
  private closing = false;
  private terminated = false;
  private destroyPromise: Promise<void> | undefined;

  constructor(sessionId = createSessionId()) {
    if (sessionId.length === 0) throw new TypeError("sessionId must not be empty");
    if (globalThis.navigator?.locks === undefined) {
      throw new Error("Web Locks are required for safe scrollback storage");
    }
    this.sessionId = sessionId;
    this.worker = new Worker(
      new URL("./scrollback-storage.worker.ts", import.meta.url),
      {
        type: "module",
        name: "browser-tty-scrollback-storage",
      },
    );
    this.worker.onmessage = (event: MessageEvent<ScrollbackStorageResponse>) => {
      this.handleResponse(event.data);
    };
    this.worker.onerror = (event) => {
      event.preventDefault();
      this.failOutstanding(
        new Error(event.message || "scrollback storage worker failed"),
      );
    };
    this.worker.onmessageerror = () => {
      this.failOutstanding(
        new Error("scrollback storage worker sent an unreadable message"),
      );
    };
    this.ready = this.request<void>({ type: "init", sessionId });
  }

  async writePage(
    generation: number,
    pageId: number,
    buffer: ArrayBuffer,
    rowCount: number,
  ): Promise<void> {
    assertStorageIndex(generation, "generation");
    assertStorageIndex(pageId, "pageId");
    assertStorageIndex(rowCount, "rowCount");
    this.assertUsable();
    await this.ready;
    this.assertUsable();
    await this.request<void>(
      {
        type: "writePage",
        sessionId: this.sessionId,
        generation,
        pageId,
        rowCount,
        buffer,
      },
      [buffer],
    );
  }

  async readPage(
    generation: number,
    pageId: number,
  ): Promise<StoredScrollbackPage | undefined> {
    assertStorageIndex(generation, "generation");
    assertStorageIndex(pageId, "pageId");
    this.assertUsable();
    await this.ready;
    this.assertUsable();
    return this.request<StoredScrollbackPage | undefined>({
      type: "readPage",
      sessionId: this.sessionId,
      generation,
      pageId,
    });
  }

  async deletePage(generation: number, pageId: number): Promise<void> {
    assertStorageIndex(generation, "generation");
    assertStorageIndex(pageId, "pageId");
    this.assertUsable();
    await this.ready;
    this.assertUsable();
    await this.request<void>({
      type: "deletePage",
      sessionId: this.sessionId,
      generation,
      pageId,
    });
  }

  async resetPages(): Promise<void> {
    this.assertUsable();
    await this.ready;
    this.assertUsable();
    await this.request<void>({
      type: "resetPages",
      sessionId: this.sessionId,
    });
  }

  whenReady(): Promise<void> {
    return this.ready;
  }

  async listSessionIds(): Promise<string[]> {
    this.assertUsable();
    await this.ready;
    this.assertUsable();
    return this.request<string[]>({ type: "listSessionIds" });
  }

  /** Cause the next matching worker operation to reject deterministically. */
  failNext(operation: ScrollbackStorageFailureOperation): void {
    this.assertUsable();
    const control: ScrollbackStorageControl = { type: "failNext", operation };
    this.worker.postMessage(control);
  }

  /** Delete every page owned by this session, remove its record, and stop. */
  destroy(): Promise<void> {
    if (this.destroyPromise !== undefined) return this.destroyPromise;
    if (this.terminated) return Promise.resolve();
    this.closing = true;
    this.destroyPromise = this.destroySession();
    return this.destroyPromise;
  }

  /** Immediately stop the worker and reject every unresolved operation. */
  terminate(): void {
    if (this.terminated) return;
    this.terminated = true;
    this.closing = true;
    this.worker.terminate();
    this.rejectPending(new Error("scrollback storage client terminated"));
  }

  private async destroySession(): Promise<void> {
    try {
      await this.ready;
      await this.request<void>({
        type: "deleteSession",
        sessionId: this.sessionId,
      });
    } finally {
      this.terminate();
    }
  }

  private request<T>(
    operation: ScrollbackStorageOperation,
    transfer: Transferable[] = [],
  ): Promise<T> {
    if (this.terminated) {
      return Promise.reject(new Error("scrollback storage client terminated"));
    }

    const requestId = this.nextRequestId;
    this.nextRequestId += 1;
    const request: ScrollbackStorageRequest = { ...operation, requestId };
    return new Promise<T>((resolve, reject) => {
      this.pending.set(requestId, {
        resolve: (value) => resolve(value as T),
        reject,
      });
      try {
        this.worker.postMessage(request, transfer);
      } catch (error) {
        this.pending.delete(requestId);
        reject(asError(error));
      }
    });
  }

  private handleResponse(response: ScrollbackStorageResponse): void {
    const pending = this.pending.get(response.requestId);
    if (pending === undefined) return;
    this.pending.delete(response.requestId);
    if (response.ok) {
      pending.resolve(response.value);
    } else {
      pending.reject(deserializeError(response.error));
    }
  }

  private assertUsable(): void {
    if (this.closing || this.terminated) {
      throw new Error("scrollback storage client is closing");
    }
  }

  private failOutstanding(error: Error): void {
    if (this.terminated) return;
    this.terminated = true;
    this.closing = true;
    this.worker.terminate();
    this.rejectPending(error);
  }

  private rejectPending(error: Error): void {
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
  }
}

function createSessionId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  const random = Math.floor(Math.random() * Number.MAX_SAFE_INTEGER).toString(36);
  return `scrollback-${Date.now().toString(36)}-${random}`;
}

function assertStorageIndex(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer`);
  }
}

function deserializeError(serialized: SerializedStorageError): Error {
  const error = new Error(serialized.message);
  error.name = serialized.name;
  if (serialized.stack !== undefined) error.stack = serialized.stack;
  return error;
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}
