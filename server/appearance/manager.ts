import { watch, type FSWatcher } from "node:fs";
import { lstat, realpath, stat, type FileHandle } from "node:fs/promises";
import { dirname, join, parse as parsePath, relative, sep } from "node:path";
import { Readable } from "node:stream";
import {
  MAX_PUBLIC_APPEARANCE_PROFILES,
  type PublicAppearanceCatalog,
  type PublicAppearanceSnapshot,
} from "../../shared/appearance-protocol.js";
import {
  AppearanceAssetRegistry,
  buildAppearanceAssetRegistry,
  openVerifiedAppearanceAsset,
  type RegisteredAppearanceAsset,
} from "./asset-registry.js";
import {
  loadResolvedAppearanceConfig,
  type LoadedAppearanceConfig,
} from "./config-loader.js";
import {
  legacyAppearanceSnapshot,
  resolveLoadedAppearanceCatalog,
} from "./resolver.js";
import type { ResolvedAppearancePaths } from "./xdg-paths.js";

const DEFAULT_RELOAD_DEBOUNCE_MILLISECONDS = 75;
const MAX_APPEARANCE_WATCHERS = 256;
export const MAX_STALE_APPEARANCE_REVISIONS = 4;
// Every profile may select at most a video plus poster. Inline programs retain
// no server-side file descriptor; their bounded source lives in the catalog.
export const MAX_APPEARANCE_ASSETS_PER_REVISION =
  4 + 2 * MAX_PUBLIC_APPEARANCE_PROFILES;
export const MAX_CONCURRENT_APPEARANCE_ASSET_LEASES = 256;

export interface AppearanceRuntimeState {
  readonly config: LoadedAppearanceConfig;
  readonly registry: AppearanceAssetRegistry;
  readonly catalog: PublicAppearanceCatalog;
  readonly snapshot: PublicAppearanceSnapshot;
}

export type AppearanceSnapshotListener = (
  snapshot: PublicAppearanceSnapshot,
) => void;

export type AppearanceCatalogListener = (
  catalog: PublicAppearanceCatalog,
) => void;

export interface AppearanceManagerOptions {
  readonly debounceMilliseconds?: number;
  readonly load?: (
    paths: ResolvedAppearancePaths,
  ) => Promise<AppearanceRuntimeState>;
  readonly onError?: (error: unknown) => void;
  /** Reject an empty configuration stack instead of using compiled defaults. */
  readonly requireConfigLayer?: boolean;
  readonly watch?: boolean;
}

interface WatchTarget {
  readonly path: string;
  readonly recursive: boolean;
}

export interface AppearanceAssetLease {
  readonly asset: RegisteredAppearanceAsset;
  createReadStream(start: number, end: number): Readable;
  release(): void;
}

interface RetainedAssetEntry {
  readonly asset: RegisteredAppearanceAsset;
  readonly handle: FileHandle;
  readonly closed: Promise<void>;
  resolveClosed(): void;
  closing: boolean;
  leases: number;
}

function catalogAssetIds(catalog: PublicAppearanceCatalog): string[] {
  const urls = catalog.font.faces.map((face) => face.url);
  for (const profile of catalog.profiles) {
    if (profile.background.kind === "image") {
      urls.push(profile.background.url);
    } else if (profile.background.kind === "video") {
      urls.push(profile.background.url);
      if (profile.background.posterUrl !== undefined) {
        urls.push(profile.background.posterUrl);
      }
    }
  }
  return [
    ...new Set(
      urls.map((url) => {
        const identifier = url.slice(url.lastIndexOf("/") + 1);
        if (!/^[a-f0-9]{64}$/u.test(identifier)) {
          throw new Error("resolved appearance contains an invalid asset ID");
        }
        return identifier;
      }),
    ),
  ];
}

class RetainedAppearanceAssets {
  readonly #entries: ReadonlyMap<string, RetainedAssetEntry>;
  #retired = false;

  private constructor(entries: Map<string, RetainedAssetEntry>) {
    this.#entries = entries;
  }

  public static async create(
    state: AppearanceRuntimeState,
  ): Promise<RetainedAppearanceAssets> {
    const entries = new Map<string, RetainedAssetEntry>();
    try {
      const ids = catalogAssetIds(state.catalog);
      if (ids.length > MAX_APPEARANCE_ASSETS_PER_REVISION) {
        throw new Error(
          `resolved appearance exceeds ${MAX_APPEARANCE_ASSETS_PER_REVISION} selected assets`,
        );
      }
      for (const id of ids) {
        const asset = state.registry.getAsset(id);
        if (asset === undefined) {
          throw new Error(`resolved appearance asset is not registered: ${id}`);
        }
        const handle = await openVerifiedAppearanceAsset(asset);
        let resolveClosed: () => void = () => undefined;
        const closed = new Promise<void>((resolve) => {
          resolveClosed = resolve;
        });
        entries.set(id, {
          asset,
          handle,
          closed,
          resolveClosed,
          closing: false,
          leases: 0,
        });
      }
      return new RetainedAppearanceAssets(entries);
    } catch (error) {
      await Promise.all(
        [...entries.values()].map((entry) =>
          entry.handle.close().catch(() => undefined),
        ),
      );
      throw error;
    }
  }

  #closeEntry(entry: RetainedAssetEntry): void {
    if (entry.closing) return;
    entry.closing = true;
    void entry.handle
      .close()
      .catch(() => undefined)
      .finally(entry.resolveClosed);
  }

  public acquire(id: string): AppearanceAssetLease | undefined {
    if (this.#retired) return undefined;
    const entry = this.#entries.get(id);
    if (entry === undefined || entry.closing) return undefined;
    entry.leases += 1;
    let released = false;
    return Object.freeze({
      asset: entry.asset,
      createReadStream: (start: number, end: number) => {
        const handle = entry.handle;
        return Readable.from(
          (async function* () {
            let position = start;
            while (position <= end) {
              const buffer = Buffer.allocUnsafe(
                Math.min(64 * 1024, end - position + 1),
              );
              const { bytesRead } = await handle.read(
                buffer,
                0,
                buffer.length,
                position,
              );
              if (bytesRead === 0) {
                throw new Error("retained appearance asset ended unexpectedly");
              }
              position += bytesRead;
              yield buffer.subarray(0, bytesRead);
            }
          })(),
        );
      },
      release: () => {
        if (released) return;
        released = true;
        entry.leases -= 1;
        if (this.#retired && entry.leases === 0) this.#closeEntry(entry);
      },
    });
  }

  public retire(): Promise<void> {
    this.#retired = true;
    for (const entry of this.#entries.values()) {
      if (entry.leases === 0) this.#closeEntry(entry);
    }
    return Promise.all([...this.#entries.values()].map((entry) => entry.closed)).then(
      () => undefined,
    );
  }

  public close(): Promise<void> {
    this.#retired = true;
    for (const entry of this.#entries.values()) this.#closeEntry(entry);
    return Promise.all([...this.#entries.values()].map((entry) => entry.closed)).then(
      () => undefined,
    );
  }
}

function immutableRuntimeState(
  config: LoadedAppearanceConfig,
  registry: AppearanceAssetRegistry,
): AppearanceRuntimeState {
  const catalog = resolveLoadedAppearanceCatalog(config, registry);
  return Object.freeze({
    config,
    registry,
    catalog,
    snapshot: legacyAppearanceSnapshot(catalog),
  });
}

export async function loadAppearanceRuntimeState(
  paths: ResolvedAppearancePaths,
): Promise<AppearanceRuntimeState> {
  const config = await loadResolvedAppearanceConfig(paths);
  const registry = await buildAppearanceAssetRegistry(config.dataRoots);
  return immutableRuntimeState(config, registry);
}

function requireLoadedConfigLayer(state: AppearanceRuntimeState): void {
  if (state.config.provenance.layers.length === 0) {
    throw new Error(
      "browser-tty requires a readable appearance configuration file; " +
        "an existing path may be dangling or may have disappeared",
    );
  }
}

async function nearestExistingDirectory(path: string): Promise<string | undefined> {
  let candidate = path;
  const filesystemRoot = parsePath(path).root;
  while (true) {
    try {
      const status = await stat(candidate);
      if (status.isDirectory()) return candidate;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
    if (candidate === filesystemRoot) return undefined;
    const parent = dirname(candidate);
    if (parent === candidate) return undefined;
    candidate = parent;
  }
}

async function symlinkParentDirectories(path: string): Promise<string[]> {
  const filesystemRoot = parsePath(path).root;
  const components = relative(filesystemRoot, path)
    .split(sep)
    .filter((component) => component.length > 0);
  const parents: string[] = [];
  let candidate = filesystemRoot;
  for (const component of components) {
    candidate = join(candidate, component);
    try {
      if ((await lstat(candidate)).isSymbolicLink()) {
        parents.push(dirname(candidate));
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") break;
      throw error;
    }
  }
  return parents;
}

async function appearanceWatchTargets(
  paths: ResolvedAppearancePaths,
): Promise<WatchTarget[]> {
  const desired: { readonly path: string; readonly recursive: boolean }[] = [
    ...paths.configCandidates.map((candidate) => ({
      path: dirname(candidate.path),
      recursive: false,
    })),
    ...paths.dataRoots.map((path) => ({ path, recursive: true })),
  ];
  const targets = new Map<string, WatchTarget>();
  for (const target of desired) {
    const existing = await nearestExistingDirectory(target.path);
    if (existing === undefined) continue;
    // Only recurse inside the intended data root. Watching a broad ancestor
    // recursively when the root is absent can exhaust inotify resources.
    const recursive = target.recursive && existing === target.path;
    let watchedPath = existing;
    try {
      watchedPath = await realpath(existing);
    } catch {
      // nearestExistingDirectory already proved this path watchable. Falling
      // back preserves reload coverage during a concurrent symlink swap.
    }
    const prior = targets.get(watchedPath);
    targets.set(watchedPath, {
      path: watchedPath,
      recursive: recursive || prior?.recursive === true,
    });
    // fs.watch follows symlinks and stays attached to the old target inode.
    // Watching each lexical symlink's parent catches atomic generation/profile
    // replacement so the target watchers can be rebuilt against the new tree.
    for (const parent of await symlinkParentDirectories(target.path)) {
      const priorParent = targets.get(parent);
      targets.set(parent, {
        path: parent,
        recursive: priorParent?.recursive === true,
      });
    }
  }
  if (targets.size > MAX_APPEARANCE_WATCHERS) {
    throw new Error(
      `appearance discovery requires more than ${MAX_APPEARANCE_WATCHERS} filesystem watchers`,
    );
  }
  return [...targets.values()];
}

export class AppearanceManager {
  #activeAssetLeases = 0;
  #closed = false;
  readonly #closeListeners = new Set<() => void>();
  readonly #debounceMilliseconds: number;
  readonly #catalogListeners = new Set<AppearanceCatalogListener>();
  readonly #listeners = new Set<AppearanceSnapshotListener>();
  readonly #load: (
    paths: ResolvedAppearancePaths,
  ) => Promise<AppearanceRuntimeState>;
  readonly #onError: (error: unknown) => void;
  #reloadAgain = false;
  #reloadPromise: Promise<boolean> | undefined;
  #reloadTimer: NodeJS.Timeout | undefined;
  readonly #retiringAssets = new Set<RetainedAppearanceAssets>();
  #retainedAssets: RetainedAppearanceAssets;
  readonly #staleRevisions = new Map<string, RetainedAppearanceAssets>();
  #state: AppearanceRuntimeState;
  #watchers: FSWatcher[] = [];
  #watching = false;

  private constructor(
    readonly paths: ResolvedAppearancePaths,
    initial: AppearanceRuntimeState,
    retainedAssets: RetainedAppearanceAssets,
    options: AppearanceManagerOptions,
  ) {
    this.#state = initial;
    this.#retainedAssets = retainedAssets;
    const load = options.load ?? loadAppearanceRuntimeState;
    const requireConfigLayer = options.requireConfigLayer === true;
    this.#load = async (paths) => {
      const state = await load(paths);
      if (requireConfigLayer) requireLoadedConfigLayer(state);
      return state;
    };
    this.#onError =
      options.onError ??
      ((error) => {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`browser-tty appearance reload rejected: ${message}\n`);
      });
    const debounce =
      options.debounceMilliseconds ?? DEFAULT_RELOAD_DEBOUNCE_MILLISECONDS;
    if (!Number.isInteger(debounce) || debounce < 0 || debounce > 60_000) {
      throw new RangeError(
        "appearance reload debounce must be an integer from 0 to 60000 milliseconds",
      );
    }
    this.#debounceMilliseconds = debounce;
  }

  public static async create(
    paths: ResolvedAppearancePaths,
    options: AppearanceManagerOptions = {},
  ): Promise<AppearanceManager> {
    const load = options.load ?? loadAppearanceRuntimeState;
    const initial = await load(paths);
    if (options.requireConfigLayer === true) requireLoadedConfigLayer(initial);
    const retainedAssets = await RetainedAppearanceAssets.create(initial);
    try {
      const manager = new AppearanceManager(
        paths,
        initial,
        retainedAssets,
        options,
      );
      if (options.watch !== false) await manager.startWatching();
      return manager;
    } catch (error) {
      await retainedAssets.close();
      throw error;
    }
  }

  public get snapshot(): PublicAppearanceSnapshot {
    return this.#state.snapshot;
  }

  public get catalog(): PublicAppearanceCatalog {
    return this.#state.catalog;
  }

  public get config(): LoadedAppearanceConfig {
    return this.#state.config;
  }

  public get lastGoodState(): AppearanceRuntimeState {
    return this.#state;
  }

  public acquireAsset(
    revision: string,
    assetId: string,
  ): AppearanceAssetLease | undefined {
    if (
      this.#closed ||
      this.#activeAssetLeases >= MAX_CONCURRENT_APPEARANCE_ASSET_LEASES
    ) {
      return undefined;
    }
    const assets =
      revision === this.#state.catalog.revision
        ? this.#retainedAssets
        : this.#staleRevisions.get(revision);
    const lease = assets?.acquire(assetId);
    if (lease === undefined) return undefined;
    this.#activeAssetLeases += 1;
    let released = false;
    return Object.freeze({
      asset: lease.asset,
      createReadStream: (start: number, end: number) =>
        lease.createReadStream(start, end),
      release: () => {
        if (released) return;
        released = true;
        this.#activeAssetLeases -= 1;
        lease.release();
      },
    });
  }

  #retireAssets(assets: RetainedAppearanceAssets): void {
    if (this.#retiringAssets.has(assets)) return;
    this.#retiringAssets.add(assets);
    void assets.retire().finally(() => {
      this.#retiringAssets.delete(assets);
    });
  }

  #publishAssets(
    previousRevision: string,
    previousAssets: RetainedAppearanceAssets,
    candidateRevision: string,
  ): void {
    const supersededCandidate = this.#staleRevisions.get(candidateRevision);
    if (supersededCandidate !== undefined) {
      this.#staleRevisions.delete(candidateRevision);
      this.#retireAssets(supersededCandidate);
    }
    if (previousRevision === candidateRevision) {
      this.#retireAssets(previousAssets);
      return;
    }
    const supersededPrevious = this.#staleRevisions.get(previousRevision);
    if (supersededPrevious !== undefined) {
      this.#retireAssets(supersededPrevious);
    }
    this.#staleRevisions.delete(previousRevision);
    this.#staleRevisions.set(previousRevision, previousAssets);
    while (this.#staleRevisions.size > MAX_STALE_APPEARANCE_REVISIONS) {
      const oldestRevision = this.#staleRevisions.keys().next().value as
        | string
        | undefined;
      if (oldestRevision === undefined) break;
      const expired = this.#staleRevisions.get(oldestRevision);
      this.#staleRevisions.delete(oldestRevision);
      if (expired !== undefined) this.#retireAssets(expired);
    }
  }

  public subscribe(
    listener: AppearanceSnapshotListener,
    emitCurrent = false,
  ): () => void {
    if (this.#closed) throw new Error("appearance manager is closed");
    this.#listeners.add(listener);
    if (emitCurrent) listener(this.#state.snapshot);
    return () => this.#listeners.delete(listener);
  }

  public subscribeCatalog(
    listener: AppearanceCatalogListener,
    emitCurrent = false,
  ): () => void {
    if (this.#closed) throw new Error("appearance manager is closed");
    this.#catalogListeners.add(listener);
    if (emitCurrent) listener(this.#state.catalog);
    return () => this.#catalogListeners.delete(listener);
  }

  public onClose(listener: () => void): () => void {
    if (this.#closed) {
      listener();
      return () => undefined;
    }
    this.#closeListeners.add(listener);
    return () => this.#closeListeners.delete(listener);
  }

  public async startWatching(): Promise<void> {
    if (this.#closed) throw new Error("appearance manager is closed");
    if (this.#watching) return;
    this.#watching = true;
    try {
      await this.#replaceWatchers();
    } catch (error) {
      this.#watching = false;
      throw error;
    }
  }

  #scheduleReload(): void {
    if (this.#closed) return;
    if (this.#reloadTimer !== undefined) clearTimeout(this.#reloadTimer);
    this.#reloadTimer = setTimeout(() => {
      this.#reloadTimer = undefined;
      void this.reload();
    }, this.#debounceMilliseconds);
    this.#reloadTimer.unref?.();
  }

  async #replaceWatchers(): Promise<void> {
    const targets = await appearanceWatchTargets(this.paths);
    if (this.#closed) return;
    const replacements: FSWatcher[] = [];
    try {
      for (const target of targets) {
        const watcher = watch(
          target.path,
          { persistent: false, recursive: target.recursive },
          () => this.#scheduleReload(),
        );
        watcher.on("error", (error) => {
          this.#onError(error);
          this.#scheduleReload();
        });
        replacements.push(watcher);
      }
    } catch (error) {
      for (const watcher of replacements) watcher.close();
      throw error;
    }
    const previous = this.#watchers;
    this.#watchers = replacements;
    for (const watcher of previous) watcher.close();
  }

  public reload(): Promise<boolean> {
    if (this.#closed) return Promise.resolve(false);
    if (this.#reloadPromise !== undefined) {
      this.#reloadAgain = true;
      return this.#reloadPromise;
    }
    this.#reloadPromise = this.#reloadLoop().finally(() => {
      this.#reloadPromise = undefined;
    });
    return this.#reloadPromise;
  }

  async #reloadLoop(): Promise<boolean> {
    let lastAttemptSucceeded = false;
    do {
      this.#reloadAgain = false;
      let watchersReplaced = false;
      let candidateAssets: RetainedAppearanceAssets | undefined;
      try {
        const candidate = await this.#load(this.paths);
        if (this.#closed) return false;
        candidateAssets = await RetainedAppearanceAssets.create(candidate);
        if (this.#closed) {
          await candidateAssets.close();
          return false;
        }
        if (this.#watching) {
          await this.#replaceWatchers();
          watchersReplaced = true;
        }
        if (this.#closed) {
          await candidateAssets.close();
          return false;
        }
        const previousRevision = this.#state.catalog.revision;
        const previousAssets = this.#retainedAssets;
        // These assignments are synchronous, after the candidate and its
        // retained assets have both loaded and validated successfully.
        this.#state = candidate;
        this.#retainedAssets = candidateAssets;
        candidateAssets = undefined;
        this.#publishAssets(
          previousRevision,
          previousAssets,
          candidate.catalog.revision,
        );
        lastAttemptSucceeded = true;
        if (candidate.catalog.revision !== previousRevision) {
          for (const listener of [...this.#listeners]) {
            try {
              listener(candidate.snapshot);
            } catch (error) {
              this.#onError(error);
            }
          }
          for (const listener of [...this.#catalogListeners]) {
            try {
              listener(candidate.catalog);
            } catch (error) {
              this.#onError(error);
            }
          }
        }
      } catch (error) {
        await candidateAssets?.close();
        lastAttemptSucceeded = false;
        this.#onError(error);
      }
      if (this.#watching && !this.#closed && !watchersReplaced) {
        try {
          await this.#replaceWatchers();
        } catch (error) {
          this.#onError(error);
        }
      }
    } while (this.#reloadAgain && !this.#closed);
    return lastAttemptSucceeded;
  }

  public async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#reloadTimer !== undefined) clearTimeout(this.#reloadTimer);
    this.#reloadTimer = undefined;
    for (const watcher of this.#watchers) watcher.close();
    this.#watchers = [];
    for (const listener of [...this.#closeListeners]) listener();
    this.#closeListeners.clear();
    this.#catalogListeners.clear();
    this.#listeners.clear();
    await this.#reloadPromise;
    for (const watcher of this.#watchers) watcher.close();
    this.#watchers = [];
    await Promise.all([
      this.#retainedAssets.close(),
      ...[...this.#staleRevisions.values()].map((assets) => assets.close()),
      ...[...this.#retiringAssets].map((assets) => assets.close()),
    ]);
    this.#staleRevisions.clear();
    this.#retiringAssets.clear();
  }
}
