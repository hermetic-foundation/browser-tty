import WebSocket from "ws";

export function watchSocketHealth(socket: WebSocket): () => void {
  let awaitingPong = false;
  const pong = () => { awaitingPong = false; };
  socket.on("pong", pong);
  const timer = setInterval(() => {
    if (awaitingPong) {
      socket.terminate();
    } else if (socket.readyState === WebSocket.OPEN) {
      awaitingPong = true;
      socket.ping();
    }
  }, 10_000);
  timer.unref();
  const stop = () => {
    clearInterval(timer);
    socket.off("pong", pong);
    socket.off("close", stop);
  };
  socket.once("close", stop);
  return stop;
}
