import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRuntimeState,
  parseEndpointState,
  RuntimeStateError,
} from "./runtime-state.js";

const states: Array<Awaited<ReturnType<typeof createRuntimeState>>> = [];
afterEach(async () => Promise.all(states.splice(0).map((state) => state.close())));

describe("runtime state", () => {
  it("publishes a private, parseable endpoint atomically", async () => {
    const root = await mkdtemp(join(tmpdir(), "browser-tty-runtime-"));
    const directory = join(root, "browser-tty");
    const runtime = await createRuntimeState(directory);
    states.push(runtime);
    const endpoint = await runtime.publish(49152);

    expect(parseEndpointState(endpoint)).toEqual(endpoint);
    expect(endpoint.host).toBe("127.0.0.1");
    expect(endpoint.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(endpoint.nonce).toMatch(/^[a-f0-9]{32}$/);
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect((await stat(runtime.endpointPath)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(runtime.endpointPath, "utf8"))).toEqual(endpoint);
    expect(
      await (await import("node:fs/promises")).readdir(directory),
    ).not.toContainEqual(expect.stringMatching(/\.tmp$/));
  });

  it("rejects a second owner while the recorded PID is alive", async () => {
    const root = await mkdtemp(join(tmpdir(), "browser-tty-runtime-"));
    const runtime = await createRuntimeState(root);
    states.push(runtime);
    await runtime.publish(49152);
    await expect(createRuntimeState(root)).rejects.toThrow(RuntimeStateError);
  });

  it("reuses validated endpoint credentials during a gateway replacement", async () => {
    const root = await mkdtemp(join(tmpdir(), "browser-tty-runtime-"));
    const secrets = {
      nonce: "0123456789abcdef0123456789abcdef",
      token: "abcdefghijklmnopqrstuvwxyzABCDEFGH012345678",
    };
    const runtime = await createRuntimeState(root, secrets);
    states.push(runtime);

    await expect(runtime.publish(49155)).resolves.toMatchObject(secrets);
  });

  it("rejects malformed replacement credentials", async () => {
    const root = await mkdtemp(join(tmpdir(), "browser-tty-runtime-"));
    await expect(
      createRuntimeState(root, { nonce: "invalid", token: "invalid" }),
    ).rejects.toThrow("Preserved runtime credentials are invalid");
  });

  it("rejects a concurrent owner before endpoint publication", async () => {
    const root = await mkdtemp(join(tmpdir(), "browser-tty-runtime-"));
    const runtime = await createRuntimeState(root);
    states.push(runtime);
    await expect(createRuntimeState(root)).rejects.toThrow(RuntimeStateError);
  });

  it("recovers a stale lock and malformed endpoint", async () => {
    const root = await mkdtemp(join(tmpdir(), "browser-tty-runtime-"));
    await mkdir(join(root, "service.lock"));
    await writeFile(join(root, "endpoint.json"), "not json");
    const runtime = await createRuntimeState(root);
    states.push(runtime);
    await expect(runtime.publish(49153)).resolves.toMatchObject({ port: 49153 });
  });

  it("removes published state when closed", async () => {
    const root = await mkdtemp(join(tmpdir(), "browser-tty-runtime-"));
    const runtime = await createRuntimeState(root);
    await runtime.publish(49154);
    await runtime.close();
    await expect(stat(runtime.endpointPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("finishes an in-flight publication before removing runtime ownership", async () => {
    const root = await mkdtemp(join(tmpdir(), "browser-tty-runtime-"));
    const runtime = await createRuntimeState(root);

    const publication = runtime.publish(49156);
    const firstClose = runtime.close();
    const secondClose = runtime.close();
    await expect(publication).resolves.toMatchObject({ port: 49156 });
    await expect(Promise.all([firstClose, secondClose])).resolves.toEqual([
      undefined,
      undefined,
    ]);
    await expect(stat(runtime.endpointPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(stat(join(root, "service.lock"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("removes a private temporary file when endpoint publication fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "browser-tty-runtime-"));
    const runtime = await createRuntimeState(root);
    states.push(runtime);
    await mkdir(runtime.endpointPath);

    await expect(runtime.publish(49157)).rejects.toMatchObject({
      code: expect.stringMatching(/^(?:EISDIR|ENOTEMPTY)$/),
    });
    expect(await readdir(root)).not.toContainEqual(
      expect.stringMatching(/^\.endpoint-.*\.tmp$/),
    );

    await rm(runtime.endpointPath, { recursive: true });
  });
});
