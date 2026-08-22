import type { CellData } from "@wterm/core";
import { describe, expect, it } from "vitest";
import type { TerminalHistoryRow } from "./history-row.js";
import {
  PagedScrollback,
  type ScrollbackPageStorage,
  type ScrollbackStorageFailure,
} from "./paged-scrollback.js";

describe("PagedScrollback", () => {
  it("rejects page sizes the codec cannot encode", () => {
    expect(
      () => new PagedScrollback({ pageRows: 4_097, storage: new FakeStorage() }),
    ).toThrow(/pageRows must not exceed 4096/);
  });

  it("moves full pages out of resident memory and reloads exact rows", async () => {
    const storage = new FakeStorage();
    const history = new PagedScrollback({
      cachePages: 2,
      pageRows: 4,
      storage,
    });

    history.append(Array.from({ length: 10 }, (_, index) => row(index)));
    await history.awaitIdle();

    expect(history.count).toBe(10);
    expect(history.getRow(0)).toEqual(row(9));
    expect(history.getRow(2)).toBeUndefined();
    expect(history.stats()).toMatchObject({
      durableRows: 8,
      persistedPages: 2,
      totalRows: 10,
    });

    await history.prepare(2, 5);

    expect(history.getRow(2)).toEqual(row(7));
    expect(history.getRow(6)).toEqual(row(3));
    expect(history.stats().diskReads).toBe(2);
    expect(history.stats().residentRows).toBeLessThanOrEqual(
      history.stats().residentRowLimit,
    );
  });

  it("evicts decoded pages with LRU behavior", async () => {
    const storage = new FakeStorage();
    const history = new PagedScrollback({
      cachePages: 1,
      pageRows: 2,
      storage,
    });
    history.append(Array.from({ length: 7 }, (_, index) => row(index)));
    await history.awaitIdle();

    await history.prepare(5, 2);
    expect(history.getRow(6)).toEqual(row(0));
    await history.prepare(3, 2);
    expect(history.getRow(4)).toEqual(row(2));
    expect(history.getRow(6)).toBeUndefined();
    await history.prepare(5, 2);

    expect(history.getRow(6)).toEqual(row(0));
    expect(history.stats().diskReads).toBe(3);
  });

  it("keeps a bounded newest suffix when the write queue is full", async () => {
    const storage = new FakeStorage();
    storage.holdWrites = true;
    const history = new PagedScrollback({
      maxPendingWrites: 1,
      pageRows: 2,
      storage,
    });

    history.append([row(0), row(1), row(2), row(3)]);
    expect(history.stats().pendingWrites).toBe(1);
    history.append([row(4)]);

    expect(history.count).toBe(2);
    expect(history.getRow(0)).toEqual(row(4));
    expect(history.getRow(1)).toEqual(row(3));
    expect(history.stats().droppedRows).toBe(3);
    expect(history.stats().residentRows).toBeLessThanOrEqual(
      history.stats().residentRowLimit,
    );

    storage.releaseWrites();
    await history.awaitIdle();
    history.append([row(5)]);
    await history.awaitIdle();
    expect(history.count).toBe(3);
    await history.prepare(0, 3);
    expect(history.getRow(0)).toEqual(row(5));
  });

  it("retains multi-page output bursts within the default write backlog", async () => {
    const storage = new FakeStorage();
    storage.holdWrites = true;
    const history = new PagedScrollback({ pageRows: 2, storage });
    const rows = Array.from({ length: 24 }, (_, index) => row(index));

    history.append(rows);

    expect(history.count).toBe(rows.length);
    expect(history.stats()).toMatchObject({
      droppedRows: 0,
      pendingWrites: 12,
      totalRows: rows.length,
    });

    storage.releaseWrites();
    await history.awaitIdle();
    await expect(history.prepare(rows.length - 2, 2)).resolves.toBe(true);
    expect(history.getRow(rows.length - 1)).toEqual(row(0));
  });

  it("invalidates cached generations synchronously on clear", async () => {
    const storage = new FakeStorage();
    const history = new PagedScrollback({ pageRows: 2, storage });
    history.append([row(0), row(1), row(2)]);
    await history.awaitIdle();
    await history.prepare(1, 2);
    const generation = history.stats().generation;
    expect(history.getRow(2)).toEqual(row(0));

    history.clear();

    expect(history.count).toBe(0);
    expect(history.getRow(0)).toBeUndefined();
    expect(history.stats().generation).toBe(generation + 1);
    history.append([row(9)]);
    expect(history.getRow(0)).toEqual(row(9));
  });

  it("does not block an initial replay after an empty startup clear", () => {
    const storage = new FakeStorage();
    storage.holdResets = true;
    const history = new PagedScrollback({ pageRows: 2, storage });

    history.clear();
    history.append(Array.from({ length: 20 }, (_, index) => row(index)));

    expect(storage.resetCalls).toBe(0);
    expect(history.stats()).toMatchObject({
      droppedRows: 0,
      pendingWrites: 10,
      totalRows: 20,
    });
  });

  it("degrades to a bounded in-memory suffix after a write failure", async () => {
    const storage = new FakeStorage();
    storage.failNext("write");
    const history = new PagedScrollback({ pageRows: 3, storage });

    history.append([row(0), row(1), row(2)]);
    await history.awaitIdle();
    expect(history.stats()).toMatchObject({ degraded: true, writeFailures: 1 });

    history.append(Array.from({ length: 10 }, (_, index) => row(10 + index)));

    expect(history.count).toBeLessThanOrEqual(3);
    expect(history.getRow(0)).toEqual(row(19));
    expect(history.stats().residentRows).toBeLessThanOrEqual(
      history.stats().residentRowLimit,
    );
  });

  it("deletes its storage session on destroy", async () => {
    const storage = new FakeStorage();
    const history = new PagedScrollback({ pageRows: 2, storage });
    history.append([row(0), row(1)]);
    await history.awaitIdle();
    expect(await history.listSessionIds()).toContain(storage.sessionId);

    await history.destroy();

    expect(storage.destroyed).toBe(true);
    expect(history.count).toBe(0);
  });

  it("includes storage startup and destruction in its idle barrier", async () => {
    const storage = new FakeStorage();
    storage.holdReady = true;
    const history = new PagedScrollback({ storage });
    let idle = false;
    const startupIdle = history.awaitIdle().then(() => {
      idle = true;
    });
    await Promise.resolve();
    expect(idle).toBe(false);
    storage.releaseReady();
    await startupIdle;
    expect(idle).toBe(true);

    storage.holdDestroy = true;
    idle = false;
    const destruction = history.destroy();
    const destructionIdle = history.awaitIdle().then(() => {
      idle = true;
    });
    await Promise.resolve();
    expect(idle).toBe(false);
    storage.releaseDestroy();
    await Promise.all([destruction, destructionIdle]);
    expect(idle).toBe(true);
  });

  it("coalesces repeated resets into one bounded maintenance lane", async () => {
    const storage = new FakeStorage();
    storage.holdResets = true;
    const history = new PagedScrollback({ pageRows: 2, storage });
    history.append([row(0), row(1)]);
    await history.awaitIdle();

    history.clear();
    await eventually(() => storage.pendingResets === 1);
    for (let index = 0; index < 1_000; index += 1) history.clear();

    expect(history.stats().pendingMaintenance).toBe(1);
    expect(storage.pendingResets).toBe(1);
    expect(storage.maximumPendingResets).toBe(1);

    let idle = false;
    const idlePromise = history.awaitIdle().then(() => {
      idle = true;
    });
    await Promise.resolve();
    expect(idle).toBe(false);

    storage.releaseResets();
    await idlePromise;
    expect(storage.resetCalls).toBe(2);
    expect(history.stats().pendingMaintenance).toBe(0);
  });

  it("accounts for a page until deletion succeeds", async () => {
    const storage = new FakeStorage();
    storage.holdDeletes = true;
    storage.failNext("delete");
    const history = new PagedScrollback({
      maxDiskBytes: 1,
      pageRows: 2,
      storage,
    });

    history.append([row(0), row(1)]);
    await eventually(() => storage.pendingDeletes === 1);
    const beforeFailure = history.stats();
    expect(beforeFailure.diskBytes).toBeGreaterThan(1);
    expect(beforeFailure.totalRows).toBe(2);
    expect(beforeFailure.pendingMaintenance).toBe(1);

    storage.releaseDeletes();
    await history.awaitIdle();
    expect(history.stats()).toMatchObject({
      degraded: true,
      deleteFailures: 1,
      diskBytes: 0,
      pendingMaintenance: 0,
      totalRows: 0,
    });
  });

  it("removes oldest durable pages until the disk cap is satisfied", async () => {
    const storage = new FakeStorage();
    const history = new PagedScrollback({
      maxDiskBytes: 1,
      pageRows: 2,
      storage,
    });

    history.append([row(0), row(1), row(2), row(3)]);
    await history.awaitIdle();

    expect(history.stats()).toMatchObject({
      degraded: false,
      deleteFailures: 0,
      diskBytes: 0,
      droppedRows: 4,
      pendingMaintenance: 0,
      totalRows: 0,
    });
    expect(storage.deleteCalls).toBe(2);
    expect(storage.storedPages).toBe(0);
  });

  it("bounds page metadata independently of encoded byte size", async () => {
    const storage = new FakeStorage();
    const history = new PagedScrollback({
      maxPersistedPages: 2,
      pageRows: 2,
      storage,
    });

    history.append(Array.from({ length: 6 }, (_, index) => row(index)));
    await history.awaitIdle();

    expect(history.stats()).toMatchObject({
      degraded: false,
      droppedRows: 2,
      persistedPageLimit: 2,
      persistedPages: 2,
      totalRows: 4,
    });
    await expect(history.prepare(0, 4)).resolves.toBe(true);
    expect(history.getRow(3)).toEqual(row(2));
  });

  it("stops storage growth if page deletion and reset both fail", async () => {
    const storage = new FakeStorage();
    storage.failNext("delete");
    storage.failNext("delete");
    const history = new PagedScrollback({
      maxDiskBytes: 1,
      pageRows: 2,
      storage,
    });

    history.append([row(0), row(1)]);
    await history.awaitIdle();
    const failed = history.stats();
    expect(failed).toMatchObject({
      degraded: true,
      deleteFailures: 2,
      pendingMaintenance: 0,
    });
    expect(failed.diskBytes).toBeGreaterThan(1);
    const writes = storage.writeCalls;

    history.append(Array.from({ length: 100 }, (_, index) => row(index + 10)));
    await history.awaitIdle();
    expect(storage.writeCalls).toBe(writes);
    expect(history.count).toBeLessThanOrEqual(2);
    expect(history.stats().diskBytes).toBe(failed.diskBytes);
  });

  it("resets pages after an older physical write finishes", async () => {
    const storage = new FakeStorage();
    storage.holdWrites = true;
    const history = new PagedScrollback({ pageRows: 2, storage });
    history.append([row(0), row(1)]);

    history.clear();
    expect(history.stats().pendingMaintenance).toBe(1);
    storage.releaseWrites();
    await history.awaitIdle();

    expect(history.stats().diskBytes).toBe(0);
    expect(storage.storedPages).toBe(0);
  });

  it("drops unreadable cold history instead of exposing blank rows", async () => {
    const storage = new FakeStorage();
    const history = new PagedScrollback({ pageRows: 2, storage });
    history.append([row(0), row(1), row(2)]);
    await history.awaitIdle();
    storage.failNext("read");

    await expect(history.prepare(1, 2)).resolves.toBe(false);
    await history.awaitIdle();

    expect(history.stats()).toMatchObject({
      degraded: true,
      readFailures: 1,
      totalRows: 1,
    });
    expect(history.getRow(0)).toEqual(row(2));
  });
});

function row(value: number): TerminalHistoryRow {
  const cell: CellData = {
    bg: 256,
    char: 65 + value,
    fg: value,
    flags: value % 4,
    width: 1,
  };
  return { cells: [cell], lineLength: 1 };
}

class FakeStorage implements ScrollbackPageStorage {
  readonly sessionId = "fake-session";
  readonly #pages = new Map<
    string,
    { buffer: ArrayBuffer; rowCount: number }
  >();
  readonly #failures = new Map<ScrollbackStorageFailure, number>();
  readonly #deleteWaiters: Array<() => void> = [];
  readonly #destroyWaiters: Array<() => void> = [];
  readonly #readyWaiters: Array<() => void> = [];
  readonly #resetWaiters: Array<() => void> = [];
  readonly #writeWaiters: Array<() => void> = [];
  destroyed = false;
  deleteCalls = 0;
  holdDeletes = false;
  holdDestroy = false;
  holdReady = false;
  holdResets = false;
  holdWrites = false;
  maximumPendingResets = 0;
  pendingDeletes = 0;
  pendingResets = 0;
  resetCalls = 0;
  writeCalls = 0;

  get storedPages(): number {
    return this.#pages.size;
  }

  async writePage(
    generation: number,
    pageId: number,
    buffer: ArrayBuffer,
    rowCount: number,
  ): Promise<void> {
    this.writeCalls += 1;
    this.maybeFail("write");
    if (this.holdWrites) {
      await new Promise<void>((resolve) => this.#writeWaiters.push(resolve));
    }
    this.#pages.set(this.key(generation, pageId), {
      buffer: buffer.slice(0),
      rowCount,
    });
  }

  async readPage(generation: number, pageId: number) {
    this.maybeFail("read");
    const page = this.#pages.get(this.key(generation, pageId));
    return page === undefined
      ? undefined
      : { buffer: page.buffer.slice(0), rowCount: page.rowCount };
  }

  async deletePage(generation: number, pageId: number): Promise<void> {
    this.deleteCalls += 1;
    this.pendingDeletes += 1;
    try {
      if (this.holdDeletes) {
        await new Promise<void>((resolve) => this.#deleteWaiters.push(resolve));
      }
      this.maybeFail("delete");
      this.#pages.delete(this.key(generation, pageId));
    } finally {
      this.pendingDeletes -= 1;
    }
  }

  async resetPages(): Promise<void> {
    this.resetCalls += 1;
    this.pendingResets += 1;
    this.maximumPendingResets = Math.max(
      this.maximumPendingResets,
      this.pendingResets,
    );
    try {
      if (this.holdResets) {
        await new Promise<void>((resolve) => this.#resetWaiters.push(resolve));
      }
      this.maybeFail("delete");
      this.#pages.clear();
    } finally {
      this.pendingResets -= 1;
    }
  }

  listSessionIds(): Promise<string[]> {
    return Promise.resolve(this.destroyed ? [] : [this.sessionId]);
  }

  whenReady(): Promise<void> {
    return this.holdReady
      ? new Promise<void>((resolve) => this.#readyWaiters.push(resolve))
      : Promise.resolve();
  }

  failNext(operation: ScrollbackStorageFailure): void {
    this.#failures.set(operation, (this.#failures.get(operation) ?? 0) + 1);
  }

  async destroy(): Promise<void> {
    if (this.holdDestroy) {
      await new Promise<void>((resolve) => this.#destroyWaiters.push(resolve));
    }
    this.destroyed = true;
    this.#pages.clear();
  }

  terminate(): void {
    this.destroyed = true;
  }

  releaseWrites(): void {
    this.holdWrites = false;
    for (const resolve of this.#writeWaiters.splice(0)) resolve();
  }

  releaseReady(): void {
    this.holdReady = false;
    for (const resolve of this.#readyWaiters.splice(0)) resolve();
  }

  releaseDestroy(): void {
    this.holdDestroy = false;
    for (const resolve of this.#destroyWaiters.splice(0)) resolve();
  }

  releaseDeletes(): void {
    this.holdDeletes = false;
    for (const resolve of this.#deleteWaiters.splice(0)) resolve();
  }

  releaseResets(): void {
    this.holdResets = false;
    for (const resolve of this.#resetWaiters.splice(0)) resolve();
  }

  private key(generation: number, pageId: number): string {
    return `${generation}:${pageId}`;
  }

  private maybeFail(operation: ScrollbackStorageFailure): void {
    const remaining = this.#failures.get(operation) ?? 0;
    if (remaining === 0) return;
    if (remaining === 1) this.#failures.delete(operation);
    else this.#failures.set(operation, remaining - 1);
    throw new Error(`failed ${operation}`);
  }
}

async function eventually(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error("condition did not become true");
}
