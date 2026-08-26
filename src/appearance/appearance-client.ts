import {
  parsePublicAppearanceCatalog,
  type PublicAppearanceCatalog,
} from "../../shared/appearance-protocol.js";
import {
  peekTerminalToken,
  tokenWebSocketProtocol,
} from "../transport/terminal-socket.js";

export const APPEARANCE_AUTH_ENDPOINT = "/api/v1/appearance/auth";
export const APPEARANCE_ENDPOINT = "/api/v1/appearance/catalog";
export const APPEARANCE_EVENTS_ENDPOINT =
  "/api/v1/appearance/catalog/events";

/** Encode arbitrary UTF-8 gateway credentials into an HTTP-header-safe form. */
export function appearanceAuthorizationHeader(token: string): string {
  return `Bearer ${tokenWebSocketProtocol(token)}`;
}

interface AppearanceEventStream {
  addEventListener(type: "appearance-catalog", listener: EventListener): void;
  close(): void;
}

export interface AppearanceClientPlatform {
  readonly baseUrl: string;
  readonly fetch: typeof fetch;
  readonly authenticate?: () => Promise<void>;
  readonly createEventStream: (url: string) => AppearanceEventStream;
}

function browserPlatform(): AppearanceClientPlatform {
  const request = window.fetch.bind(window);
  return {
    baseUrl: window.location.href,
    fetch: request,
    authenticate: async () => {
      const token = peekTerminalToken(window.location, window.sessionStorage);
      const response = await request(APPEARANCE_AUTH_ENDPOINT, {
        method: "POST",
        cache: "no-store",
        credentials: "same-origin",
        headers: token === undefined
          ? {}
          : { Authorization: appearanceAuthorizationHeader(token) },
        redirect: "error",
      });
      if (!response.ok) {
        throw new Error(`Appearance authentication failed (${response.status}).`);
      }
    },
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
  private activeApplies = 0;
  private latestArrival = 0;

  public constructor(
    private readonly apply: (
      catalog: PublicAppearanceCatalog,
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
      await this.platform.authenticate?.();
      const response = await this.platform.fetch(APPEARANCE_ENDPOINT, {
        cache: "no-store",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
        signal: request.signal,
      });
      if (!response.ok) {
        throw new Error(`Appearance catalog request failed (${response.status}).`);
      }
      await this.accept(await response.json());
    } catch (error) {
      if (!this.destroyed) this.onError(error);
    }
    if (this.request === request) this.request = undefined;
    if (this.destroyed) return;
    this.stream = this.platform.createEventStream(APPEARANCE_EVENTS_ENDPOINT);
    this.stream.addEventListener("appearance-catalog", this.onAppearance);
  }

  public destroy(): void {
    this.destroyed = true;
    this.request?.abort();
    this.request = undefined;
    this.stream?.close();
    this.stream = undefined;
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
    const catalog = parsePublicAppearanceCatalog(input, this.platform.baseUrl);
    if (catalog.revision === this.acceptedRevision && this.activeApplies === 0) {
      return;
    }
    const arrival = ++this.latestArrival;
    this.activeApplies += 1;
    try {
      if (await this.apply(catalog)) {
        if (!this.destroyed && arrival === this.latestArrival) {
          this.acceptedRevision = catalog.revision;
        }
      }
    } finally {
      this.activeApplies -= 1;
    }
  }
}
