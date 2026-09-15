import { EventEmitter } from "node:events";
import WebSocket from "ws";
import { afterEach, expect, it, vi } from "vitest";
import { watchSocketHealth } from "./socket-heartbeat.js";

afterEach(() => vi.useRealTimers());
function fixture() {
  vi.useFakeTimers();
  const socket = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN,
    ping: vi.fn(),
    terminate: vi.fn(() => socket.emit("close")),
  });
  const stop = watchSocketHealth(socket as unknown as WebSocket);
  return { socket, stop };
}
it("terminates an unreachable peer after an unanswered ping and stops its timer", () => {
  const { socket } = fixture();
  vi.advanceTimersByTime(10_000);
  expect(socket.ping).toHaveBeenCalledTimes(1);
  expect(socket.terminate).not.toHaveBeenCalled();
  vi.advanceTimersByTime(10_000);
  expect(socket.terminate).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(60_000);
  expect(socket.terminate).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});
it("keeps an idle responsive peer alive and disposes the monitor", () => {
  const { socket, stop } = fixture();
  for (let index = 0; index < 6; index++) {
    vi.advanceTimersByTime(10_000);
    socket.emit("pong");
  }
  expect(socket.terminate).not.toHaveBeenCalled();
  expect(socket.ping).toHaveBeenCalledTimes(6);
  stop();
  expect(vi.getTimerCount()).toBe(0);
  expect(socket.listenerCount("pong")).toBe(0);
});
