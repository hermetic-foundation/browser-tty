import {
  parsePublicAppearanceSnapshot,
  type PublicAppearanceSnapshot,
} from "../../shared/appearance-protocol.js";

export const APPEARANCE_ENDPOINT = "/api/v1/appearance";
export const APPEARANCE_EVENTS_ENDPOINT = "/api/v1/appearance/events";

interface AppearanceEventStream {
  addEventListener(type: "appearance", listener: EventListener): void;
  close(): void;
}

export interface AppearanceClientPlatform {
  readonly baseUrl: string;
  readonly fetch: typeof fetch;
  readonly createEventStream: (url: string) => AppearanceEventStream;
}

function browserPlatform(): AppearanceClientPlatform {
  return {
    baseUrl: window.location.href,
    fetch: window.fetch.bind(window),
    createEventStream: (url) => new EventSource(url),
  };
}

export class AppearanceClient {
  private readonly platform: AppearanceClientPlatform;
  private stream: AppearanceEventStream | undefined;
  private request: AbortController | undefined;
  private started = false;
  private destroyed = false;
  private acceptedRevision: string | undefined;
  private readonly inFlight = new Set<string>();

  public constructor(
    private readonly apply: (
      snapshot: PublicAppearanceSnapshot,
    ) => Promise<boolean>,
    private readonly onError: (error: unknown) => void = console.error,
    platform?: AppearanceClientPlatform,
  ) {
    this.platform = platform ?? browserPlatform();
  }

  public async start(): Promise<void> {
    if (this.destroyed || this.started) return;
    this.started = true;
    const request = new AbortController();
    this.request = request;
    try {
      const response = await this.platform.fetch(APPEARANCE_ENDPOINT, {
        cache: "no-store",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
        signal: request.signal,
      });
      if (!response.ok) {
        throw new Error(`Appearance request failed (${response.status}).`);
      }
      await this.accept(await response.json());
    } catch (error) {
      if (!this.destroyed) this.onError(error);
    }
    if (this.request === request) this.request = undefined;
    if (this.destroyed) return;
    this.stream = this.platform.createEventStream(APPEARANCE_EVENTS_ENDPOINT);
    this.stream.addEventListener("appearance", this.onAppearance);
  }

  public destroy(): void {
    this.destroyed = true;
    this.request?.abort();
    this.request = undefined;
    this.stream?.close();
    this.stream = undefined;
    this.inFlight.clear();
  }

  private readonly onAppearance = (event: Event): void => {
    if (!(event instanceof MessageEvent) && !("data" in event)) return;
    const data = (event as MessageEvent<unknown>).data;
    try {
      void this.accept(typeof data === "string" ? JSON.parse(data) : data).catch(
        (error: unknown) => {
          if (!this.destroyed) this.onError(error);
        },
      );
    } catch (error) {
      this.onError(error);
    }
  };

  private async accept(input: unknown): Promise<void> {
    if (this.destroyed) return;
    const snapshot = parsePublicAppearanceSnapshot(input, this.platform.baseUrl);
    if (
      snapshot.revision === this.acceptedRevision ||
      this.inFlight.has(snapshot.revision)
    ) {
      return;
    }
    this.inFlight.add(snapshot.revision);
    try {
      if (await this.apply(snapshot)) this.acceptedRevision = snapshot.revision;
    } finally {
      this.inFlight.delete(snapshot.revision);
    }
  }
}
