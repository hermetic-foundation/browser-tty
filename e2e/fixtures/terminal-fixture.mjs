#!/usr/bin/env node

const READY_COLOR = "\u001b[38;5;114m";
const RESET_ATTRIBUTES = "\u001b[0m";

let input = "";
let exiting = false;
let ignoreLineFeed = false;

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

if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
}
process.stdin.setEncoding("utf8");
process.stdin.resume();

process.stdin.on("data", (chunk) => {
  for (const character of chunk) {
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
});

process.on("SIGWINCH", () => {
  // Node updates stream dimensions in its own SIGWINCH listener. Defer one
  // turn so this report observes the new PTY size, independent of listener
  // registration order.
  setImmediate(() => writeLine(`PTY_RESIZE:${dimensions()}`));
});
process.once("SIGINT", () => cleanExit(0));
process.once("SIGTERM", () => cleanExit(0));

writeLine(`${READY_COLOR}PTY_READY${RESET_ATTRIBUTES}`);
writeLine(`PTY_SIZE:${dimensions()}`);
