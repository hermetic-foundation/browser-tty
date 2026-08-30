import { Agent, request } from "node:http";
import { createConnection } from "node:net";

const DEFAULT_TIMEOUT_MS = 1_000;
const DEFAULT_MAX_REQUEST_BYTES = 16 * 1024;
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024;

export interface LoopbackRequestOptions {
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly path: string;
  readonly method: "GET" | "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export interface LoopbackResponse {
  readonly statusCode: number;
  readonly body: string;
}

export type LoopbackRequester = (
  options: LoopbackRequestOptions,
) => Promise<LoopbackResponse>;

/**
 * Send one direct request to the discovered IPv4 loopback listener. Using
 * node:http deliberately avoids global fetch's NODE_USE_ENV_PROXY behavior,
 * so private runtime credentials can never be forwarded to HTTP_PROXY.
 */
export async function requestLoopback(
  options: LoopbackRequestOptions,
): Promise<LoopbackResponse> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes =
    options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const requestBytes = Buffer.byteLength(options.body ?? "", "utf8");
  if (
    options.host !== "127.0.0.1" ||
    !Number.isInteger(options.port) ||
    options.port < 1 ||
    options.port > 65_535 ||
    !options.path.startsWith("/") ||
    options.path.startsWith("//") ||
    options.path.includes("\r") ||
    options.path.includes("\n") ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    !Number.isSafeInteger(maxResponseBytes) ||
    maxResponseBytes < 1 ||
    requestBytes > DEFAULT_MAX_REQUEST_BYTES
  ) {
    throw new Error("The private loopback request is invalid.");
  }

  return new Promise<LoopbackResponse>((resolveResponse, reject) => {
    const directAgent = new Agent({ keepAlive: false, maxSockets: 1 });
    // The default Agent forwards the complete HTTP request options to
    // net.createConnection(). With NODE_DEBUG=net that includes our private
    // headers. Pass only the literal socket destination across that boundary.
    directAgent.createConnection = () =>
      createConnection({ host: "127.0.0.1", port: options.port });
    let settled = false;
    const finish = (response: LoopbackResponse): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      directAgent.destroy();
      resolveResponse(response);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      directAgent.destroy();
      reject(error);
    };
    const outgoing = request(
      {
        agent: directAgent,
        host: options.host,
        port: options.port,
        path: options.path,
        method: options.method,
        headers: { Connection: "close", ...options.headers },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on("data", (chunk: Buffer) => {
          if (settled) return;
          bytes += chunk.byteLength;
          if (bytes > maxResponseBytes) {
            const error = new Error(
              "The private loopback response is too large.",
            );
            fail(error);
            response.destroy(error);
            return;
          }
          chunks.push(chunk);
        });
        response.once("error", fail);
        response.once("end", () => {
          finish({
            statusCode: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    const deadline = setTimeout(() => {
      const error = new Error("The private loopback request timed out.");
      fail(error);
      outgoing.destroy(error);
    }, timeoutMs);
    deadline.unref();
    outgoing.once("error", fail);
    outgoing.end(options.body);
  });
}
