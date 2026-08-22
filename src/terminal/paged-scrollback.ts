import {
  decodeHistoryPage,
  encodeHistoryPage,
  MAX_HISTORY_PAGE_ROWS,
} from "./history-page-codec.js";
import type { TerminalHistoryRow } from "./history-row.js";
import { ScrollbackStorageClient } from "./scrollback-storage.js";

export const DEFAULT_HISTORY_PAGE_ROWS = 64;
export const DEFAULT_HISTORY_CACHE_PAGES = 5;
// IndexedDB commits are intentionally off-thread, but terminal output can
// evict several pages during one browser task before any commit can finish.
// Keep a bounded transient backlog large enough for ordinary PTY bursts so a
// momentary storage delay does not invalidate otherwise durable history.
export const DEFAULT_HISTORY_PENDING_WRITES = 32;
export const DEFAULT_HISTORY_PENDING_READS = 5;
export const DEFAULT_HISTORY_DISK_BYTES = 64 * 1024 * 1024;
export const DEFAULT_HISTORY_DISK_PAGES = 8_192;

export type ScrollbackStorageFailure = "delete" | "read" | "write";

export interface ScrollbackPageStorage {
  readonly sessionId: string;
  writePage(
    generation: number,
    pageId: number,
    buffer: ArrayBuffer,
    rowCount: number,
  ): Promise<void>;
  readPage(
    generation: number,
    pageId: number,
  ): Promise<{ buffer: ArrayBuffer; rowCount: number } | undefined>;
  deletePage(generation: number, pageId: number): Promise<void>;
  resetPages(): Promise<void>;
  whenReady(): Promise<void>;
  listSessionIds(): Promise<string[]>;
  failNext(operation: ScrollbackStorageFailure): void;
  destroy(): Promise<void>;
  terminate(): void;
}

export interface PagedScrollbackOptions {
  readonly cachePages?: number;
  readonly maxDiskBytes?: number;
  readonly maxPersistedPages?: number;
  readonly maxPendingReads?: number;
  readonly maxPendingWrites?: number;
  readonly onChange?: () => void;
  readonly pageRows?: number;
  readonly storage?: ScrollbackPageStorage;
}

export interface PagedScrollbackStats {
  readonly degraded: boolean;
  readonly deleteFailures: number;
  readonly diskBytes: number;
  readonly diskReads: number;
  readonly diskWrites: number;
  readonly droppedRows: number;
  readonly durableRows: number;
  readonly generation: number;
  readonly pageRows: number;
  readonly peakResidentRows: number;
  readonly pendingReads: number;
  readonly pendingMaintenance: number;
  readonly pendingWrites: number;
  readonly persistedPageLimit: number;
  readonly persistedPages: number;
  readonly readFailures: number;
  readonly residentRowLimit: number;
  readonly residentRows: number;
  readonly sessionId: string;
  readonly totalRows: number;
  readonly writeFailures: number;
}

interface PageDescriptor {
  readonly byteLength: number;
  deleting: boolean;
  durable: boolean;
  readonly generation: number;
  readonly pageId: number;
  readonly rowCount: number;
}

interface CachedPage {
  lastUsed: number;
  readonly rows: readonly TerminalHistoryRow[];
}

interface PhysicalWrite {
  readonly generation: number;
  readonly pageId: number;
  readonly rowCount: number;
  readonly promise: Promise<void>;
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return Number.isSafeInteger(value) && (value ?? 0) > 0
    ? (value as number)
    : fallback;
}

/**
 * A bounded, append-only cold-history tier.
 *
 * Offsets are newest-first, matching Wterm. Full pages are transferred to a
 * storage worker immediately; only a partial tail and a small decoded LRU stay
 * on the main thread. If storage cannot keep up, older cold rows are discarded
 * as one generation so the retained suffix always remains contiguous with the
 * native hot ring.
 */
export class PagedScrollback {
  readonly #cachePages: number;
  readonly #maxDiskBytes: number;
  readonly #maxPersistedPages: number;
  readonly #maxPendingReads: number;
  readonly #maxPendingWrites: number;
  readonly #onChange: (() => void) | undefined;
  readonly #pageRows: number;
  readonly #storage: ScrollbackPageStorage | undefined;
  readonly #sessionId: string;

  readonly #cache = new Map<number, CachedPage>();
  readonly #descriptors = new Map<number, PageDescriptor>();
  readonly #pendingReads = new Map<
    string,
    Promise<readonly TerminalHistoryRow[] | undefined>
  >();
  readonly #physicalWrites = new Set<PhysicalWrite>();
  #tail: TerminalHistoryRow[] = [];
  #generation = 0;
  #nextRow = 0;
  #oldestRow = 0;
  #useClock = 0;
  #destroyed = false;
  #degraded = false;
  #diskBytes = 0;
  #diskReads = 0;
  #diskWrites = 0;
  #droppedRows = 0;
  #deleteFailures = 0;
  #readFailures = 0;
  #writeFailures = 0;
  #peakResidentRows = 0;
  #maintenance: Promise<void> | undefined;
  #maintenanceDisabled = false;
  #diskTrimBlocksWrites = false;
  #resetBlocksWrites = false;
  #resetRequested = false;
  #storageInitializing = false;
  #storageReady: Promise<void> | undefined;
  #destruction: Promise<void> | undefined;
  #destroying = false;

  public constructor(options: PagedScrollbackOptions = {}) {
    this.#pageRows = positiveInteger(options.pageRows, DEFAULT_HISTORY_PAGE_ROWS);
    if (this.#pageRows > MAX_HISTORY_PAGE_ROWS) {
      throw new RangeError(
        `pageRows must not exceed ${MAX_HISTORY_PAGE_ROWS}`,
      );
    }
    this.#cachePages = positiveInteger(
      options.cachePages,
      DEFAULT_HISTORY_CACHE_PAGES,
    );
    this.#maxPendingReads = positiveInteger(
      options.maxPendingReads,
      DEFAULT_HISTORY_PENDING_READS,
    );
    this.#maxPendingWrites = positiveInteger(
      options.maxPendingWrites,
      DEFAULT_HISTORY_PENDING_WRITES,
    );
    this.#maxDiskBytes = positiveInteger(
      options.maxDiskBytes,
      DEFAULT_HISTORY_DISK_BYTES,
    );
    this.#maxPersistedPages = positiveInteger(
      options.maxPersistedPages,
      DEFAULT_HISTORY_DISK_PAGES,
    );
    this.#onChange = options.onChange;

    let storage = options.storage;
    if (storage === undefined) {
      try {
        storage = new ScrollbackStorageClient();
      } catch {
        this.#degraded = true;
      }
    }
    this.#storage = storage;
    this.#sessionId = storage?.sessionId ?? `memory-${crypto.randomUUID()}`;
    if (storage !== undefined) {
      this.#storageInitializing = true;
      this.#storageReady = storage
        .whenReady()
        .catch(() => {
          if (this.#destroyed) return;
          this.#degraded = true;
          this.#maintenanceDisabled = true;
          this.#resetBlocksWrites = true;
          storage.terminate();
          this.#onChange?.();
        })
        .finally(() => {
          this.#storageInitializing = false;
        });
    }
    this.updatePeak();
  }

  public get count(): number {
    return this.#nextRow - this.#oldestRow;
  }

  public get pageRows(): number {
    return this.#pageRows;
  }

  public append(rows: readonly TerminalHistoryRow[]): void {
    if (this.#destroyed || rows.length === 0) return;

    for (const row of rows) {
      if (this.#tail.length === this.#pageRows) {
        if (this.canStartWrite()) {
          this.flushFullTail();
        } else {
          if (!this.#degraded && !this.#resetBlocksWrites) {
            this.resetColdHistory({ keepTail: true });
          }
          this.dropOldestTailRow();
        }
      }

      this.#tail.push(row);
      this.#nextRow += 1;
      if (this.#tail.length === this.#pageRows && this.canStartWrite()) {
        this.flushFullTail();
      }
    }

    this.updatePeak();
    this.#onChange?.();
  }

  /** Return a resident row, or undefined until its page has been prepared. */
  public getRow(offsetFromNewest: number): TerminalHistoryRow | undefined {
    if (
      !Number.isSafeInteger(offsetFromNewest) ||
      offsetFromNewest < 0 ||
      offsetFromNewest >= this.count
    ) {
      return undefined;
    }

    const absoluteRow = this.#nextRow - 1 - offsetFromNewest;
    const tailStart = this.#nextRow - this.#tail.length;
    if (absoluteRow >= tailStart) {
      return this.#tail[absoluteRow - tailStart];
    }

    const pageId = Math.floor(absoluteRow / this.#pageRows);
    const cached = this.#cache.get(pageId);
    if (cached === undefined) return undefined;
    cached.lastUsed = ++this.#useClock;
    return cached.rows[absoluteRow - pageId * this.#pageRows];
  }

  /**
   * Load a newest-first range. `rowCount` extends toward older history.
   * Duplicate and concurrent reads of the same page are coalesced.
   */
  public async prepare(
    offsetFromNewest: number,
    rowCount: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (
      this.#destroyed ||
      signal?.aborted ||
      rowCount <= 0 ||
      this.count === 0 ||
      !Number.isFinite(offsetFromNewest)
    ) {
      return false;
    }

    const newestOffset = Math.max(0, Math.trunc(offsetFromNewest));
    // A range that starts at the last row of a page can span one more page
    // than its row count suggests. Clamp so every required page can coexist in
    // the configured LRU while one viewport snapshot consumes it.
    const maximumPreparedRows =
      (this.#cachePages - 1) * this.#pageRows + 1;
    const oldestOffset = Math.min(
      this.count - 1,
      newestOffset +
        Math.min(maximumPreparedRows, Math.max(0, Math.trunc(rowCount))) -
        1,
    );
    if (newestOffset > oldestOffset) return false;

    const newestAbsolute = this.#nextRow - 1 - newestOffset;
    const oldestAbsolute = this.#nextRow - 1 - oldestOffset;
    const tailStart = this.#nextRow - this.#tail.length;
    const firstPage = Math.floor(oldestAbsolute / this.#pageRows);
    const lastPage = Math.floor(
      Math.min(newestAbsolute, tailStart - 1) / this.#pageRows,
    );
    if (lastPage < firstPage) return true;

    const required = new Set<number>();
    const generation = this.#generation;
    for (let pageId = firstPage; pageId <= lastPage; pageId += 1) {
      const descriptor = this.#descriptors.get(pageId);
      if (descriptor?.deleting) return false;
      if (descriptor !== undefined) required.add(pageId);
    }

    for (const pageId of required) {
      if (signal?.aborted || this.#destroyed) return false;
      if (this.#cache.has(pageId)) continue;
      while (
        this.#pendingReads.size >= this.#maxPendingReads &&
        !this.#pendingReads.has(this.readKey(pageId))
      ) {
        await Promise.race(this.#pendingReads.values());
        if (signal?.aborted || this.#destroyed) return false;
      }
      const rows = await this.loadPage(pageId);
      const descriptor = this.#descriptors.get(pageId);
      if (
        signal?.aborted ||
        this.#destroyed ||
        generation !== this.#generation ||
        descriptor === undefined ||
        descriptor.deleting ||
        rows === undefined
      ) {
        return false;
      }
      this.#cache.set(pageId, { lastUsed: ++this.#useClock, rows });
      this.evictCache(required);
    }
    this.evictCache(required);
    this.updatePeak();
    return [...required].every((pageId) => this.#cache.has(pageId));
  }

  public clear(): void {
    if (this.#destroyed) return;
    // A newly-created session owns a fresh storage namespace. Startup probes
    // commonly send CSI 3 J before producing any history; scheduling an empty
    // reset would block page writes until IndexedDB yields back to the event
    // loop and can drop a large replay delivered in the same browser task.
    if (this.#generation === 0 && this.count === 0) return;
    this.resetColdHistory({ countAsDropped: false, keepTail: false });
    this.#onChange?.();
  }

  public async awaitIdle(): Promise<void> {
    while (
      this.#physicalWrites.size > 0 ||
      this.#pendingReads.size > 0 ||
      this.#maintenance !== undefined ||
      this.#storageInitializing ||
      this.#destroying
    ) {
      const pending = [
        ...[...this.#physicalWrites].map((write) => write.promise),
        ...this.#pendingReads.values(),
        ...(this.#maintenance === undefined ? [] : [this.#maintenance]),
        ...(!this.#storageInitializing || this.#storageReady === undefined
          ? []
          : [this.#storageReady]),
        ...(!this.#destroying || this.#destruction === undefined
          ? []
          : [this.#destruction]),
      ];
      if (pending.length === 0) return;
      await Promise.allSettled(pending);
    }
  }

  public stats(): PagedScrollbackStats {
    const durableRows = [...this.#descriptors.values()].reduce(
      (sum, page) => sum + (page.durable ? page.rowCount : 0),
      0,
    );
    const residentRows = this.residentRows();
    this.#peakResidentRows = Math.max(this.#peakResidentRows, residentRows);
    return {
      degraded: this.#degraded,
      deleteFailures: this.#deleteFailures,
      diskBytes: this.#diskBytes,
      diskReads: this.#diskReads,
      diskWrites: this.#diskWrites,
      droppedRows: this.#droppedRows,
      durableRows,
      generation: this.#generation,
      pageRows: this.#pageRows,
      peakResidentRows: this.#peakResidentRows,
      pendingReads: this.#pendingReads.size,
      pendingMaintenance: this.#maintenance === undefined ? 0 : 1,
      pendingWrites: this.#physicalWrites.size,
      persistedPageLimit: this.#maxPersistedPages,
      persistedPages: [...this.#descriptors.values()].filter(
        (page) => page.durable,
      ).length,
      readFailures: this.#readFailures,
      residentRowLimit:
        this.#pageRows *
        (1 +
          this.#cachePages +
          this.#maxPendingReads +
          this.#maxPendingWrites),
      residentRows,
      sessionId: this.#sessionId,
      totalRows: this.count,
      writeFailures: this.#writeFailures,
    };
  }

  public listSessionIds(): Promise<string[]> {
    return this.#storage?.listSessionIds() ?? Promise.resolve([]);
  }

  public failNext(operation: ScrollbackStorageFailure): void {
    this.#storage?.failNext(operation);
  }

  public destroy(): Promise<void> {
    if (this.#destruction !== undefined) return this.#destruction;
    if (this.#destroyed) return Promise.resolve();
    this.#destroyed = true;
    this.#destroying = true;
    this.#maintenanceDisabled = true;
    this.#generation += 1;
    this.#droppedRows += this.count;
    this.#cache.clear();
    this.#descriptors.clear();
    this.#tail = [];
    this.#nextRow = 0;
    this.#oldestRow = 0;
    this.#resetRequested = false;
    this.#resetBlocksWrites = true;
    this.#onChange?.();
    this.#destruction = this.destroyStorage();
    return this.#destruction;
  }

  private async destroyStorage(): Promise<void> {
    try {
      await this.#storage?.destroy();
      this.#diskBytes = 0;
    } catch {
      this.#deleteFailures += 1;
      this.#storage?.terminate();
    } finally {
      this.#destroying = false;
    }
  }

  private canStartWrite(): boolean {
    return (
      this.#storage !== undefined &&
      !this.#degraded &&
      !this.#diskTrimBlocksWrites &&
      !this.#resetBlocksWrites &&
      this.#physicalWrites.size < this.#maxPendingWrites
    );
  }

  private flushFullTail(): void {
    if (this.#tail.length !== this.#pageRows || !this.canStartWrite()) return;
    const rows = this.#tail;
    this.#tail = [];
    const pageId = Math.floor((this.#nextRow - rows.length) / this.#pageRows);
    const generation = this.#generation;
    const buffer = encodeHistoryPage(rows);
    const byteLength = buffer.byteLength;
    const descriptor: PageDescriptor = {
      byteLength,
      deleting: false,
      durable: false,
      generation,
      pageId,
      rowCount: rows.length,
    };
    this.#descriptors.set(pageId, descriptor);

    const storage = this.#storage;
    if (storage === undefined) return;
    let write!: PhysicalWrite;
    const promise = storage
      .writePage(generation, pageId, buffer, rows.length)
      .then(() => {
        this.#diskWrites += 1;
        this.#diskBytes += byteLength;
        if (
          !this.#destroyed &&
          generation === this.#generation &&
          this.#descriptors.get(pageId) === descriptor
        ) {
          descriptor.durable = true;
          this.#onChange?.();
        }
        this.scheduleMaintenance();
      })
      .catch(() => {
        this.#writeFailures += 1;
        this.#degraded = true;
        if (
          !this.#destroyed &&
          generation === this.#generation &&
          this.#descriptors.get(pageId) === descriptor
        ) {
          this.resetColdHistory({ keepTail: true });
          this.#onChange?.();
        }
      })
      .finally(() => {
        this.#physicalWrites.delete(write);
        if (
          !this.#destroyed &&
          this.#tail.length === this.#pageRows &&
          this.canStartWrite()
        ) {
          this.flushFullTail();
        }
        this.scheduleMaintenance();
        this.updatePeak();
      });
    write = {
      generation,
      pageId,
      promise,
      rowCount: rows.length,
    };
    this.#physicalWrites.add(write);
    this.updatePeak();
  }

  private async loadPage(
    pageId: number,
  ): Promise<readonly TerminalHistoryRow[] | undefined> {
    const cached = this.#cache.get(pageId);
    if (cached !== undefined) return cached.rows;
    const key = this.readKey(pageId);
    const existing = this.#pendingReads.get(key);
    if (existing !== undefined) {
      return existing;
    }

    const descriptor = this.#descriptors.get(pageId);
    const storage = this.#storage;
    if (
      descriptor === undefined ||
      descriptor.deleting ||
      storage === undefined
    ) {
      return undefined;
    }
    const generation = this.#generation;
    let read!: Promise<readonly TerminalHistoryRow[] | undefined>;
    read = (async () => {
      try {
        const pendingWrite = [...this.#physicalWrites].find(
          (write) =>
            write.generation === generation && write.pageId === pageId,
        );
        if (pendingWrite !== undefined) await pendingWrite.promise;
        if (
          generation !== this.#generation ||
          this.#destroyed ||
          descriptor.deleting ||
          this.#descriptors.get(pageId) !== descriptor
        ) {
          return undefined;
        }

        const stored = await storage.readPage(generation, pageId);
        if (
          generation !== this.#generation ||
          this.#destroyed ||
          descriptor.deleting ||
          this.#descriptors.get(pageId) !== descriptor
        ) {
          return undefined;
        }
        if (stored === undefined) {
          throw new Error("stored history page is missing");
        }
        const rows = decodeHistoryPage(stored.buffer);
        if (
          rows.length !== descriptor.rowCount ||
          stored.rowCount !== descriptor.rowCount
        ) {
          throw new Error("stored history page row count changed");
        }
        this.#diskReads += 1;
        return rows;
      } catch {
        if (
          !this.#destroyed &&
          generation === this.#generation &&
          !descriptor.deleting &&
          this.#descriptors.get(pageId) === descriptor
        ) {
          this.#readFailures += 1;
          this.#degraded = true;
          this.resetColdHistory({ keepTail: true });
          this.#onChange?.();
        }
        return undefined;
      }
    })().finally(() => {
      if (this.#pendingReads.get(key) === read) this.#pendingReads.delete(key);
      this.updatePeak();
    });
    this.#pendingReads.set(key, read);
    this.updatePeak();
    return read;
  }

  private evictCache(protectedPages: ReadonlySet<number>): void {
    while (this.#cache.size > this.#cachePages) {
      const candidate = [...this.#cache.entries()]
        .filter(([pageId]) => !protectedPages.has(pageId))
        .sort((left, right) => left[1].lastUsed - right[1].lastUsed)[0];
      if (candidate === undefined) return;
      this.#cache.delete(candidate[0]);
    }
  }

  private scheduleMaintenance(): void {
    if (
      this.#destroyed ||
      this.#maintenanceDisabled ||
      this.#storage === undefined ||
      this.#maintenance !== undefined ||
      (!this.#resetRequested && !this.overStorageLimit())
    ) {
      return;
    }
    if (this.overStorageLimit()) this.#diskTrimBlocksWrites = true;

    let maintenance!: Promise<void>;
    maintenance = this.runMaintenance().finally(() => {
      if (this.#maintenance === maintenance) this.#maintenance = undefined;
      if (this.#destroyed) return;
      if (this.#resetRequested || this.overStorageLimit()) {
        this.scheduleMaintenance();
        return;
      }
      this.#diskTrimBlocksWrites = false;
      this.#resetBlocksWrites = false;
      this.normalizeTailCoordinates();
      if (this.#tail.length === this.#pageRows && this.canStartWrite()) {
        this.flushFullTail();
      }
      this.updatePeak();
    });
    this.#maintenance = maintenance;
  }

  private async runMaintenance(): Promise<void> {
    const storage = this.#storage;
    if (storage === undefined) return;

    while (!this.#destroyed) {
      if (this.#resetRequested) {
        this.#resetRequested = false;
        await Promise.allSettled(
          [...this.#physicalWrites].map((write) => write.promise),
        );
        if (this.#destroyed) return;
        try {
          await storage.resetPages();
          this.#diskBytes = 0;
          this.#onChange?.();
        } catch {
          this.#deleteFailures += 1;
          this.#degraded = true;
          this.#resetRequested = false;
          this.#resetBlocksWrites = true;
          this.#maintenanceDisabled = true;
          storage.terminate();
          return;
        }
        continue;
      }

      if (!this.overStorageLimit()) return;
      const page = [...this.#descriptors.values()].find(
        (candidate) =>
          candidate.durable &&
          !candidate.deleting &&
          !this.#pendingReads.has(
            `${candidate.generation}:${candidate.pageId}`,
          ),
      );
      if (page === undefined) {
        if (this.#pendingReads.size === 0) return;
        await Promise.race(this.#pendingReads.values());
        continue;
      }
      page.deleting = true;

      try {
        await storage.deletePage(page.generation, page.pageId);
      } catch {
        this.#deleteFailures += 1;
        this.#degraded = true;
        this.resetColdHistory({ keepTail: true });
        this.#onChange?.();
        continue;
      }

      this.#diskBytes = Math.max(0, this.#diskBytes - page.byteLength);
      if (
        page.generation === this.#generation &&
        this.#descriptors.get(page.pageId) === page
      ) {
        this.#descriptors.delete(page.pageId);
        this.#cache.delete(page.pageId);
        this.#oldestRow = Math.max(
          this.#oldestRow,
          page.pageId * this.#pageRows + page.rowCount,
        );
        this.#droppedRows += page.rowCount;
        this.#onChange?.();
      }
    }
  }

  private resetColdHistory(
    options: { countAsDropped?: boolean; keepTail: boolean },
  ): void {
    const previousCount = this.count;
    const retainedTail = options.keepTail ? this.#tail : [];
    const retainedRows = retainedTail.length;
    this.#generation += 1;
    this.#cache.clear();
    this.#descriptors.clear();
    this.#tail = retainedTail;
    this.#nextRow = retainedRows;
    this.#oldestRow = 0;
    if (options.countAsDropped ?? true) {
      this.#droppedRows += previousCount - retainedRows;
    }
    this.#resetRequested = true;
    this.#resetBlocksWrites = true;
    this.scheduleMaintenance();
    this.updatePeak();
  }

  private overStorageLimit(): boolean {
    return (
      this.#diskBytes > this.#maxDiskBytes ||
      this.persistedPageCount() > this.#maxPersistedPages
    );
  }

  private persistedPageCount(): number {
    let count = 0;
    for (const page of this.#descriptors.values()) {
      if (page.durable) count += 1;
    }
    return count;
  }

  private dropOldestTailRow(): void {
    if (this.#tail.length === 0) return;
    this.#tail.shift();
    this.#droppedRows += 1;
    this.normalizeTailCoordinates();
  }

  private normalizeTailCoordinates(): void {
    if (this.#descriptors.size > 0) return;
    this.#oldestRow = 0;
    this.#nextRow = this.#tail.length;
  }

  private residentRows(): number {
    const cachedRows = [...this.#cache.values()].reduce(
      (sum, page) => sum + page.rows.length,
      0,
    );
    const pendingWriteRows = [...this.#physicalWrites].reduce(
      (sum, write) => sum + write.rowCount,
      0,
    );
    return (
      this.#tail.length +
      cachedRows +
      pendingWriteRows +
      this.#pendingReads.size * this.#pageRows
    );
  }

  private updatePeak(): void {
    this.#peakResidentRows = Math.max(
      this.#peakResidentRows,
      this.residentRows(),
    );
  }

  private readKey(pageId: number): string {
    return `${this.#generation}:${pageId}`;
  }
}
