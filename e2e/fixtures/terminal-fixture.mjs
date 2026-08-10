#!/usr/bin/env node

const READY_COLOR = "\u001b[38;5;114m";
const RESET_ATTRIBUTES = "\u001b[0m";
const ENABLE_BRACKETED_PASTE = "\u001b[?2004h";
const DISABLE_BRACKETED_PASTE = "\u001b[?2004l";
const BRACKETED_PASTE_START = "\u001b[200~";
const BRACKETED_PASTE_END = "\u001b[201~";
const WIDE_TEXT = "A界B🙂C café";

let input = "";
let exiting = false;
let ignoreLineFeed = false;
let pendingInput = "";
let pastedInput;

function writeLine(value) {
  process.stdout.write(`${value}\r\n`);
}

function dimensions() {
  return `${process.stdout.columns ?? 0}x${process.stdout.rows ?? 0}`;
}

function cleanExit(code = 0) {
  if (exiting) {
    return;
  }

  exiting = true;
  if (process.stdin.isTTY && process.stdin.isRaw) {
    process.stdin.setRawMode(false);
  }
  writeLine(`PTY_EXIT:${code}`);
  process.stdout.write(DISABLE_BRACKETED_PASTE);
  setImmediate(() => process.exit(code));
}

function respond(line) {
  const command = line.trim();

  if (command === "ping") {
    writeLine("PTY_RESPONSE:pong");
    return;
  }

  if (command === "dimensions") {
    writeLine(`PTY_DIMENSIONS:${dimensions()}`);
    return;
  }

  if (command === "unicode") {
    writeLine(`PTY_UNICODE:${WIDE_TEXT}`);
    return;
  }

  if (command === "exit") {
    cleanExit();
    return;
  }

  if (command.startsWith("echo ")) {
    writeLine(`PTY_ECHO:${command.slice(5)}`);
    return;
  }

  if (command.length > 0) {
    writeLine(`PTY_UNKNOWN:${command}`);
  }
}

function markerPrefixLength(value, marker) {
  const maximum = Math.min(value.length, marker.length - 1);
  for (let length = maximum; length > 0; length -= 1) {
    if (value.endsWith(marker.slice(0, length))) {
      return length;
    }
  }
  return 0;
}

function processCommandInput(value) {
  for (const character of value) {
    if (character === "\r") {
      respond(input);
      input = "";
      ignoreLineFeed = true;
      continue;
    }

    if (character === "\n") {
      if (ignoreLineFeed) {
        ignoreLineFeed = false;
      } else {
        respond(input);
        input = "";
      }
      continue;
    }

    ignoreLineFeed = false;

    if (character === "\u0004") {
      cleanExit();
      return;
    }

    if (character === "\u007f" || character === "\b") {
      input = input.slice(0, -1);
      continue;
    }

    input += character;
  }
}

function processPendingInput() {
  while (pendingInput.length > 0 && !exiting) {
    if (pastedInput !== undefined) {
      const markerIndex = pendingInput.indexOf(BRACKETED_PASTE_END);
      if (markerIndex >= 0) {
        pastedInput += pendingInput.slice(0, markerIndex);
        pendingInput = pendingInput.slice(
          markerIndex + BRACKETED_PASTE_END.length,
        );
        writeLine(`PTY_PASTE:${JSON.stringify(pastedInput)}`);
        pastedInput = undefined;
        continue;
      }

      const retained = markerPrefixLength(pendingInput, BRACKETED_PASTE_END);
      pastedInput += pendingInput.slice(0, pendingInput.length - retained);
      pendingInput = pendingInput.slice(pendingInput.length - retained);
      return;
    }

    const markerIndex = pendingInput.indexOf(BRACKETED_PASTE_START);
    if (markerIndex >= 0) {
      processCommandInput(pendingInput.slice(0, markerIndex));
      pendingInput = pendingInput.slice(
        markerIndex + BRACKETED_PASTE_START.length,
      );
      pastedInput = "";
      continue;
    }

    const retained = markerPrefixLength(pendingInput, BRACKETED_PASTE_START);
    processCommandInput(pendingInput.slice(0, pendingInput.length - retained));
    pendingInput = pendingInput.slice(pendingInput.length - retained);
    return;
  }
}

if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
}
process.stdin.setEncoding("utf8");
process.stdin.resume();

process.stdin.on("data", (chunk) => {
  pendingInput += chunk;
  processPendingInput();
});

process.on("SIGWINCH", () => {
  // Node updates stream dimensions in its own SIGWINCH listener. Defer one
  // turn so this report observes the new PTY size, independent of listener
  // registration order.
  setImmediate(() => writeLine(`PTY_RESIZE:${dimensions()}`));
});
process.once("SIGINT", () => cleanExit(0));
process.once("SIGTERM", () => cleanExit(0));

process.stdout.write(ENABLE_BRACKETED_PASTE);
writeLine(`${READY_COLOR}PTY_READY${RESET_ATTRIBUTES}`);
writeLine(`PTY_SIZE:${dimensions()}`);
