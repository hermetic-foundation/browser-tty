import type {
  ScrollbackStorageControl,
  ScrollbackStorageFailureOperation,
  ScrollbackStorageRequest,
  ScrollbackStorageResponse,
  SerializedStorageError,
  StoredScrollbackPage,
} from "./scrollback-storage.js";

const DATABASE_NAME = "browser-tty-scrollback-v1";
const DATABASE_VERSION = 1;
const PAGE_STORE = "pages";
const SESSION_STORE = "sessions";
const SESSION_INDEX = "by-session";
const SESSION_GENERATION_INDEX = "by-session-generation";
const SESSION_LOCK_PREFIX = "browser-tty-scrollback-session:";
const ORPHAN_RETRY_INITIAL_MS = 250;
const ORPHAN_RETRY_MAX_MS = 30_000;

interface PageRecord extends StoredScrollbackPage {
  sessionId: string;
  generation: number;
  pageId: number;
}

interface SessionRecord {
  sessionId: string;
  createdAt: number;
}

interface WorkerScope {
  onmessage: ((event: MessageEvent<ScrollbackStorageRequest | ScrollbackStorageControl>) => void) | null;
  postMessage(message: ScrollbackStorageResponse, transfer?: Transferable[]): void;
}

const workerScope = globalThis as unknown as WorkerScope;
let databasePromise: Promise<IDBDatabase> | undefined;
let operationQueue = Promise.resolve();
const failureCounts = new Map<ScrollbackStorageFailureOperation, number>();
let ownedSessionId: string | undefined;
let releaseOwnedSessionLock: (() => void) | undefined;
let ownedSessionLockRequest: Promise<unknown> | undefined;
let orphanRetryDelay = ORPHAN_RETRY_INITIAL_MS;
let orphanRetryTimer: ReturnType<typeof setTimeout> | undefined;

workerScope.onmessage = (event) => {
  const message = event.data;
  operationQueue = operationQueue.then(async () => {
    if (message.type === "failNext") {
      failureCounts.set(
        message.operation,
        (failureCounts.get(message.operation) ?? 0) + 1,
      );
      return;
    }

    try {
      maybeFail(message.type);
      const value = await execute(message);
      const response: ScrollbackStorageResponse = {
        requestId: message.requestId,
        ok: true,
        ...(value === undefined ? {} : { value }),
      };
      const transfer = isStoredPage(value) ? [value.buffer] : [];
      workerScope.postMessage(response, transfer);
    } catch (error) {
      workerScope.postMessage({
        requestId: message.requestId,
        ok: false,
        error: serializeError(error),
      });
    }
  });
};

async function execute(request: ScrollbackStorageRequest): Promise<unknown> {
  const database = await getDatabase();
  switch (request.type) {
    case "init":
      await initializeSession(database, request.sessionId);
      return undefined;
    case "writePage":
      await writePage(database, request);
      return undefined;
    case "readPage":
      return readPage(
        database,
        request.sessionId,
        request.generation,
        request.pageId,
      );
    case "deletePage":
      await deletePage(
        database,
        request.sessionId,
        request.generation,
        request.pageId,
      );
      return undefined;
    case "resetPages":
      await resetPages(database, request.sessionId);
      return undefined;
    case "listSessionIds":
      return listSessionIds(database);
    case "deleteSession":
      await deleteSession(database, request.sessionId);
      return undefined;
  }
}

function getDatabase(): Promise<IDBDatabase> {
  databasePromise ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      const pages = database.createObjectStore(PAGE_STORE, {
        keyPath: ["sessionId", "generation", "pageId"],
      });
      pages.createIndex(SESSION_INDEX, "sessionId", { unique: false });
      pages.createIndex(
        SESSION_GENERATION_INDEX,
        ["sessionId", "generation"],
        { unique: false },
      );
      database.createObjectStore(SESSION_STORE, { keyPath: "sessionId" });
    };
    request.onerror = () => reject(request.error ?? new Error("failed to open IndexedDB"));
    request.onblocked = () => reject(new Error("opening scrollback IndexedDB was blocked"));
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => database.close();
      resolve(database);
    };
  });
  return databasePromise;
}

async function recordSession(
  database: IDBDatabase,
  sessionId: string,
): Promise<void> {
  const transaction = database.transaction(SESSION_STORE, "readwrite");
  const complete = transactionComplete(transaction);
  const record: SessionRecord = { sessionId, createdAt: Date.now() };
  transaction.objectStore(SESSION_STORE).put(record);
  await complete;
}

async function initializeSession(
  database: IDBDatabase,
  sessionId: string,
): Promise<void> {
  await acquireSessionLock(sessionId);
  let sweepComplete = false;
  try {
    sweepComplete = await sweepAbandonedSessions(database, sessionId);
  } catch {
    // Orphan cleanup is best effort; it must not disable the current session.
  }
  await recordSession(database, sessionId);
  if (!sweepComplete) scheduleOrphanSweepRetry(sessionId);
}

async function acquireSessionLock(sessionId: string): Promise<void> {
  if (ownedSessionId !== undefined) {
    if (ownedSessionId !== sessionId) {
      throw new Error("scrollback worker already owns another session");
    }
    return;
  }

  const locks = getLockManager();
  let resolveAcquired!: () => void;
  let rejectAcquired!: (reason: unknown) => void;
  let acquired = false;
  const acquiredPromise = new Promise<void>((resolve, reject) => {
    resolveAcquired = resolve;
    rejectAcquired = reject;
  });
  ownedSessionLockRequest = locks
    .request(sessionLockName(sessionId), { mode: "exclusive" }, async (lock) => {
      if (lock === null) throw new Error("failed to acquire scrollback session lock");
      acquired = true;
      ownedSessionId = sessionId;
      resolveAcquired();
      await new Promise<void>((resolve) => {
        releaseOwnedSessionLock = resolve;
      });
    })
    .catch((error: unknown) => {
      if (!acquired) rejectAcquired(error);
    });
  await acquiredPromise;
}

async function sweepAbandonedSessions(
  database: IDBDatabase,
  currentSessionId: string,
): Promise<boolean> {
  const locks = getLockManager();
  const sessionIds = await listSessionIds(database);
  let complete = true;
  for (const sessionId of sessionIds) {
    if (sessionId === currentSessionId) continue;
    try {
      await locks.request(
        sessionLockName(sessionId),
        { ifAvailable: true, mode: "exclusive" },
        async (lock) => {
          if (lock !== null) await deleteSession(database, sessionId);
        },
      );
    } catch {
      // Keep sweeping other abandoned sessions after one cleanup failure.
      complete = false;
    }
  }
  return complete;
}

function scheduleOrphanSweepRetry(sessionId: string): void {
  if (orphanRetryTimer !== undefined || ownedSessionId !== sessionId) return;
  const delay = orphanRetryDelay;
  orphanRetryTimer = setTimeout(() => {
    orphanRetryTimer = undefined;
    operationQueue = operationQueue.then(async () => {
      if (ownedSessionId !== sessionId) return;
      let complete = false;
      try {
        complete = await sweepAbandonedSessions(
          await getDatabase(),
          sessionId,
        );
      } catch {
        // Retry below with bounded exponential backoff.
      }
      if (complete) {
        orphanRetryDelay = ORPHAN_RETRY_INITIAL_MS;
        return;
      }
      orphanRetryDelay = Math.min(ORPHAN_RETRY_MAX_MS, delay * 2);
      scheduleOrphanSweepRetry(sessionId);
    });
  }, delay);
}

function cancelOrphanSweepRetry(): void {
  if (orphanRetryTimer !== undefined) clearTimeout(orphanRetryTimer);
  orphanRetryTimer = undefined;
  orphanRetryDelay = ORPHAN_RETRY_INITIAL_MS;
}

async function writePage(
  database: IDBDatabase,
  request: Extract<ScrollbackStorageRequest, { type: "writePage" }>,
): Promise<void> {
  const transaction = database.transaction(PAGE_STORE, "readwrite");
  const complete = transactionComplete(transaction);
  const record: PageRecord = {
    sessionId: request.sessionId,
    generation: request.generation,
    pageId: request.pageId,
    rowCount: request.rowCount,
    buffer: request.buffer,
  };
  transaction.objectStore(PAGE_STORE).put(record);
  await complete;
}

async function readPage(
  database: IDBDatabase,
  sessionId: string,
  generation: number,
  pageId: number,
): Promise<StoredScrollbackPage | undefined> {
  const transaction = database.transaction(PAGE_STORE, "readonly");
  const record = await requestResult<PageRecord | undefined>(
    transaction.objectStore(PAGE_STORE).get([sessionId, generation, pageId]),
  );
  if (record === undefined) return undefined;
  return { buffer: record.buffer, rowCount: record.rowCount };
}

async function deletePage(
  database: IDBDatabase,
  sessionId: string,
  generation: number,
  pageId: number,
): Promise<void> {
  const transaction = database.transaction(PAGE_STORE, "readwrite");
  const complete = transactionComplete(transaction);
  transaction.objectStore(PAGE_STORE).delete([sessionId, generation, pageId]);
  await complete;
}

async function resetPages(
  database: IDBDatabase,
  sessionId: string,
): Promise<void> {
  const transaction = database.transaction(PAGE_STORE, "readwrite");
  const complete = transactionComplete(transaction);
  const index = transaction.objectStore(PAGE_STORE).index(SESSION_INDEX);
  await deleteCursorMatches(index, IDBKeyRange.only(sessionId));
  await complete;
}

async function listSessionIds(database: IDBDatabase): Promise<string[]> {
  const transaction = database.transaction(SESSION_STORE, "readonly");
  const keys = await requestResult<IDBValidKey[]>(
    transaction.objectStore(SESSION_STORE).getAllKeys(),
  );
  return keys.filter((key): key is string => typeof key === "string");
}

async function deleteSession(
  database: IDBDatabase,
  sessionId: string,
): Promise<void> {
  const transaction = database.transaction(
    [PAGE_STORE, SESSION_STORE],
    "readwrite",
  );
  const complete = transactionComplete(transaction);
  const index = transaction.objectStore(PAGE_STORE).index(SESSION_INDEX);
  await deleteCursorMatches(index, IDBKeyRange.only(sessionId));
  transaction.objectStore(SESSION_STORE).delete(sessionId);
  await complete;
  if (sessionId === ownedSessionId) {
    cancelOrphanSweepRetry();
    ownedSessionId = undefined;
    releaseOwnedSessionLock?.();
    releaseOwnedSessionLock = undefined;
    void ownedSessionLockRequest;
    ownedSessionLockRequest = undefined;
  }
}

function deleteCursorMatches(
  index: IDBIndex,
  range: IDBKeyRange,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = index.openCursor(range);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB cursor failed"));
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor === null) {
        resolve();
        return;
      }
      cursor.delete();
      cursor.continue();
    };
  });
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
    request.onsuccess = () => resolve(request.result);
  });
}

function transactionComplete(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed"));
  });
}

function maybeFail(type: ScrollbackStorageRequest["type"]): void {
  const operation = operationForRequest(type);
  if (operation === undefined) return;
  const remaining = failureCounts.get(operation) ?? 0;
  if (remaining === 0) return;
  if (remaining === 1) failureCounts.delete(operation);
  else failureCounts.set(operation, remaining - 1);
  throw new Error(`debug failure for next scrollback ${operation}`);
}

function operationForRequest(
  type: ScrollbackStorageRequest["type"],
): ScrollbackStorageFailureOperation | undefined {
  if (type === "readPage") return "read";
  if (type === "writePage") return "write";
  if (
    type === "deletePage" ||
    type === "resetPages" ||
    type === "deleteSession"
  ) {
    return "delete";
  }
  return undefined;
}

function getLockManager(): LockManager {
  const locks = globalThis.navigator?.locks;
  if (locks === undefined) {
    throw new Error("Web Locks are required for safe scrollback storage");
  }
  return locks;
}

function sessionLockName(sessionId: string): string {
  return `${SESSION_LOCK_PREFIX}${sessionId}`;
}

function isStoredPage(value: unknown): value is StoredScrollbackPage {
  return (
    typeof value === "object" &&
    value !== null &&
    "buffer" in value &&
    value.buffer instanceof ArrayBuffer
  );
}

function serializeError(value: unknown): SerializedStorageError {
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      ...(value.stack === undefined ? {} : { stack: value.stack }),
    };
  }
  return { name: "Error", message: String(value) };
}
