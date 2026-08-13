export interface TerminalResponseSource {
  getResponse(): string | null;
}

export function drainTerminalResponses(
  source: TerminalResponseSource,
  send: (response: string) => void,
): number {
  let count = 0;
  for (let response = source.getResponse(); response !== null; ) {
    send(response);
    count += 1;
    response = source.getResponse();
  }
  return count;
}
