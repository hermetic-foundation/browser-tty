import { lstat, readFile } from "node:fs/promises";
import {
  parseEndpointState,
  type EndpointState,
} from "../server/runtime-state.js";
import {
  requestLoopback,
  type LoopbackRequester,
} from "./loopback-request.js";

export async function readPrivateEndpoint(
  endpointPath: string,
): Promise<EndpointState | undefined> {
  try {
    const status = await lstat(endpointPath);
    if (
      !status.isFile() ||
      status.isSymbolicLink() ||
      status.uid !== process.getuid?.() ||
      (status.mode & 0o077) !== 0 ||
      status.size > 16 * 1024
    ) {
      return undefined;
    }
    return parseEndpointState(
      JSON.parse(await readFile(endpointPath, "utf8")) as unknown,
    );
  } catch {
    return undefined;
  }
}

export async function probeEndpoint(
  endpoint: EndpointState,
  request: LoopbackRequester = requestLoopback,
): Promise<boolean> {
  try {
    const response = await request({
      host: endpoint.host,
      port: endpoint.port,
      path: "/healthz",
      method: "GET",
      headers: {
        Authorization: `Bearer ${endpoint.token}`,
        "X-Browser-TTY-Nonce": endpoint.nonce,
      },
    });
    return response.statusCode === 200 && response.body === "ok";
  } catch {
    return false;
  }
}
