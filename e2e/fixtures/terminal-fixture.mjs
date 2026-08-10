#!/usr/bin/env node

const READY_COLOR = "\u001b[38;5;114m";
const RESET_ATTRIBUTES = "\u001b[0m";
const ENABLE_BRACKETED_PASTE = "\u001b[?2004h";
const DISABLE_BRACKETED_PASTE = "\u001b[?2004l";
const BRACKETED_PASTE_START = "\u001b[200~";
const BRACKETED_PASTE_END = "\u001b[201~";
const WIDE_TEXT = "A界B🙂C café";
const SCENARIO_INTERVAL_MS = 24;
const MAX_HISTORY_ROWS = 2_000;
const SATURATED_HISTORY_ROWS = 1_100;

let input = "";
let exiting = false;
let ignoreLineFeed = false;
let pendingInput = "";
let pastedInput;
let scenarioGeneration = 0;
let saturatedReleaseGeneration;
let synchronizedReleaseGeneration;
let usingAlternateScreen = false;
let usingScrollMargins = false;
let usingSynchronizedOutput = false;
const scenarioTimers = new Set();

function writeLine(value) {
  process.stdout.write(`${value}\r\n`);
}

function dimensions() {
  return `${process.stdout.columns ?? 0}x${process.stdout.rows ?? 0}`;
}

function screenRows() {
  return Math.max(2, process.stdout.rows ?? 24);
}

function clearScenarioTimers() {
  scenarioGeneration += 1;
  saturatedReleaseGeneration = undefined;
  synchronizedReleaseGeneration = undefined;
  for (const timer of scenarioTimers) {
    clearTimeout(timer);
  }
  scenarioTimers.clear();
}

function beginScenario() {
  clearScenarioTimers();
  endSynchronizedOutput();
  return scenarioGeneration;
}

function endSynchronizedOutput() {
  if (!usingSynchronizedOutput) {
    return;
  }
  process.stdout.write("\u001b[?2026l");
  usingSynchronizedOutput = false;
}

function resetScrollMargins() {
  if (!usingScrollMargins) {
    return;
  }
  process.stdout.write("\u001b[r");
  usingScrollMargins = false;
}

function leaveAlternateScreen() {
  resetScrollMargins();
  if (!usingAlternateScreen) {
    return;
  }
  process.stdout.write("\u001b[?1049l");
  usingAlternateScreen = false;
}

function numberedLabel(prefix, index) {
  return `${prefix}_${String(index).padStart(3, "0")}`;
}

function fillScreen(rowForIndex) {
  const rows = screenRows();
  const contents = Array.from({ length: rows }, (_, index) =>
    rowForIndex(index + 1, rows),
  );
  process.stdout.write(`\u001b[2J\u001b[H${contents.join("\r\n")}`);
  return rows;
}

function writeScrollingLine(label) {
  process.stdout.write(`\r\n${label}`);
}

function writeTimedScrolls(labels, generation, onComplete) {
  let index = 0;

  const scheduleNext = () => {
    const timer = setTimeout(() => {
      scenarioTimers.delete(timer);
      if (exiting || generation !== scenarioGeneration) {
        return;
      }

      writeScrollingLine(labels[index]);
      index += 1;
      if (index < labels.length) {
        scheduleNext();
      } else {
        onComplete?.();
      }
    }, SCENARIO_INTERVAL_MS);
    timer.unref();
    scenarioTimers.add(timer);
  };

  scheduleNext();
}

function startSmoothScenario() {
  const generation = beginScenario();
  resetScrollMargins();
  fillScreen((index) => numberedLabel("BASE", index));
  writeTimedScrolls(
    [
      "SMOOTH_NEW_001",
      "SMOOTH_NEW_002",
      "SMOOTH_NEW_003",
      "SMOOTH_NEW_004",
      "SMOOTH_NEW_005",
      "SMOOTH_DONE",
    ],
    generation,
  );
}

function startPartialScenario() {
  const generation = beginScenario();
  resetScrollMargins();
  const rows = screenRows();

  if (rows < 4) {
    writeLine("PARTIAL_DONE");
    return;
  }

  const scrollTop = 2;
  const scrollBottom = rows - 1;
  fillScreen((index) => {
    if (index === 1) return "PARTIAL_HEADER";
    if (index === rows) return "PARTIAL_FOOTER";
    return numberedLabel("PARTIAL_BASE", index - 1);
  });
  process.stdout.write(
    `\u001b[${scrollTop};${scrollBottom}r` +
      `\u001b[${scrollBottom};1H`,
  );
  usingScrollMargins = true;

  writeTimedScrolls(
    [
      "PARTIAL_NEW_001",
      "PARTIAL_NEW_002",
      "PARTIAL_NEW_003",
      "PARTIAL_NEW_004",
      "PARTIAL_DONE",
    ],
    generation,
    resetScrollMargins,
  );
}

function startAlternateScenario() {
  const generation = beginScenario();
  resetScrollMargins();
  if (!usingAlternateScreen) {
    process.stdout.write("\u001b[?1049h");
    usingAlternateScreen = true;
  }
  fillScreen((index) => numberedLabel("ALT_BASE", index));
  writeTimedScrolls(
    [
      "ALT_NEW_001",
      "ALT_NEW_002",
      "ALT_NEW_003",
      "ALT_NEW_004",
      "ALT_DONE",
    ],
    generation,
  );
}

function startRepeatedPartialScenario() {
  const generation = beginScenario();
  resetScrollMargins();
  const rows = screenRows();

  if (rows < 4) {
    writeLine("PARTIAL_REPEAT_DONE");
    return;
  }

  const scrollTop = 2;
  const scrollBottom = rows - 1;
  fillScreen((index) => {
    if (index === 1) return "PARTIAL_REPEAT_HEADER";
    if (index === rows) return "PARTIAL_REPEAT_FOOTER";
    return "PARTIAL_REPEAT";
  });
  process.stdout.write(
    `\u001b[${scrollTop};${scrollBottom}r` +
      `\u001b[${scrollBottom};1H`,
  );
  usingScrollMargins = true;

  writeTimedScrolls(
    [
      "PARTIAL_REPEAT",
      "PARTIAL_REPEAT",
      "PARTIAL_REPEAT",
      "PARTIAL_REPEAT_DONE",
    ],
    generation,
    resetScrollMargins,
  );
}

function startRepeatedAlternateScenario() {
  const generation = beginScenario();
  resetScrollMargins();
  if (!usingAlternateScreen) {
    process.stdout.write("\u001b[?1049h");
    usingAlternateScreen = true;
  }
  fillScreen(() => "ALT_REPEAT");
  writeTimedScrolls(
    ["ALT_REPEAT", "ALT_REPEAT", "ALT_REPEAT", "ALT_REPEAT_DONE"],
    generation,
  );
}

function startAbsoluteRedrawScenario() {
  const generation = beginScenario();
  resetScrollMargins();
  const rows = fillScreen((index) => numberedLabel("REDRAW_SOURCE", index));
  const timer = setTimeout(() => {
    scenarioTimers.delete(timer);
    if (exiting || generation !== scenarioGeneration) {
      return;
    }

    const redraw = Array.from({ length: rows }, (_, index) => {
      const row = index + 1;
      const text =
        row === rows
          ? "REDRAW_DONE"
          : numberedLabel("REDRAW_SOURCE", row + 1);
      return `\u001b[${row};1H\u001b[2K${text}`;
    });
    process.stdout.write(redraw.join(""));
  }, SCENARIO_INTERVAL_MS * 3);
  timer.unref();
  scenarioTimers.add(timer);
}

function startScrollThenRedrawScenario() {
  const generation = beginScenario();
  resetScrollMargins();
  const rows = fillScreen((index) => numberedLabel("SCROLL_REDRAW_BASE", index));
  const timer = setTimeout(() => {
    scenarioTimers.delete(timer);
    if (exiting || generation !== scenarioGeneration) {
      return;
    }

    const redraw = Array.from({ length: rows }, (_, index) => {
      const row = index + 1;
      const text =
        row === rows
          ? "SCROLL_REDRAW_DONE"
          : numberedLabel("SCROLL_REDRAW_FINAL", row);
      return `\u001b[${row};1H\u001b[2K${text}`;
    }).join("");
    process.stdout.write(`\r\nSCROLL_REDRAW_TRANSIENT${redraw}`);
  }, SCENARIO_INTERVAL_MS * 3);
  timer.unref();
  scenarioTimers.add(timer);
}

function startSynchronizedScenario() {
  const generation = beginScenario();
  resetScrollMargins();
  fillScreen((index) => numberedLabel("SYNC_BASE", index));
  synchronizedReleaseGeneration = generation;

  const timer = setTimeout(() => {
    scenarioTimers.delete(timer);
    if (exiting || generation !== scenarioGeneration) {
      return;
    }
    usingSynchronizedOutput = true;
    process.stdout.write(
      "\u001b[?2026h" +
        "\u001b]0;SYNC_HOLDING\u0007" +
        "\u001b[1;1H\u001b[2KSYNC_PARTIAL_ONE" +
        "\u001b[2;1H\u001b[2KSYNC_PARTIAL_TWO",
    );
  }, SCENARIO_INTERVAL_MS * 2);
  timer.unref();
  scenarioTimers.add(timer);
}

function releaseSynchronizedScenario() {
  if (
    synchronizedReleaseGeneration === undefined ||
    synchronizedReleaseGeneration !== scenarioGeneration
  ) {
    return;
  }

  synchronizedReleaseGeneration = undefined;
  const rows = screenRows();
  const final = Array.from({ length: rows }, (_, index) => {
    const row = index + 1;
    const text =
      row === rows ? "SYNC_DONE" : numberedLabel("SYNC_FINAL", row);
    return `\u001b[${row};1H\u001b[2K${text}`;
  }).join("");
  process.stdout.write(`${final}\u001b[?2026l`);
  usingSynchronizedOutput = false;
}

function startSynchronizedTimeoutScenario() {
  const generation = beginScenario();
  resetScrollMargins();
  fillScreen((index) => numberedLabel("SYNC_TIMEOUT_BASE", index));
  const timer = setTimeout(() => {
    scenarioTimers.delete(timer);
    if (exiting || generation !== scenarioGeneration) {
      return;
    }
    usingSynchronizedOutput = true;
    process.stdout.write(
      "\u001b[?2026h" +
        "\u001b]0;SYNC_TIMEOUT_HOLDING\u0007" +
        "\u001b[1;1H\u001b[2KSYNC_TIMEOUT_VISIBLE",
    );
  }, SCENARIO_INTERVAL_MS * 2);
  timer.unref();
  scenarioTimers.add(timer);
}

function startSplitScrollSequenceScenario() {
  const generation = beginScenario();
  resetScrollMargins();
  if (!usingAlternateScreen) {
    process.stdout.write("\u001b[?1049h");
    usingAlternateScreen = true;
  }
  fillScreen((index) => numberedLabel("SPLIT_BASE", index));

  ["\u001b", "[", "2", "S", "\u001b[1;1HSPLIT_DONE"].forEach(
    (value, index) => {
      const timer = setTimeout(() => {
        scenarioTimers.delete(timer);
        if (exiting || generation !== scenarioGeneration) {
          return;
        }
        process.stdout.write(value);
      }, SCENARIO_INTERVAL_MS * (index + 2));
      timer.unref();
      scenarioTimers.add(timer);
    },
  );
}

function startSaturatedHistoryScenario() {
  const generation = beginScenario();
  resetScrollMargins();
  const lines = Array.from({ length: SATURATED_HISTORY_ROWS }, (_, index) =>
    numberedLabel("SATURATED", index + 1),
  );
  lines.push("SATURATED_READY");
  process.stdout.write(`\r${lines.join("\r\n")}\r\n`);
  saturatedReleaseGeneration = generation;
}

function releaseSaturatedHistoryScenario() {
  if (
    saturatedReleaseGeneration === undefined ||
    saturatedReleaseGeneration !== scenarioGeneration
  ) {
    return;
  }

  saturatedReleaseGeneration = undefined;
  process.stdout.write(
    "SATURATED_LIVE_001\r\n" +
      "SATURATED_LIVE_002\r\n" +
      "SATURATED_LIVE_003\r\n",
  );
}

function writeBurst() {
  clearScenarioTimers();
  resetScrollMargins();
  const lines = Array.from({ length: 5_000 }, (_, index) =>
    numberedLabel("BURST", index + 1),
  );
  lines.push("BURST_DONE");
  process.stdout.write(`\r${lines.join("\r\n")}\r\n`);
}

function restorePrimaryScreen() {
  clearScenarioTimers();
  leaveAlternateScreen();
  writeLine("ALT_EXITED");
}

function writeHistory(count) {
  clearScenarioTimers();
  resetScrollMargins();
  const lines = Array.from({ length: count }, (_, index) =>
    numberedLabel("HISTORY", index + 1),
  );
  lines.push("HISTORY_DONE");
  process.stdout.write(`\r${lines.join("\r\n")}\r\n`);
}

function cleanExit(code = 0) {
  if (exiting) {
    return;
  }

  exiting = true;
  clearScenarioTimers();
  endSynchronizedOutput();
  leaveAlternateScreen();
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

  if (command === "smooth") {
    startSmoothScenario();
    return;
  }

  if (command === "partial") {
    startPartialScenario();
    return;
  }

  if (command === "alt-smooth") {
    startAlternateScenario();
    return;
  }

  if (command === "partial-repeated") {
    startRepeatedPartialScenario();
    return;
  }

  if (command === "alt-repeated") {
    startRepeatedAlternateScenario();
    return;
  }

  if (command === "absolute-redraw") {
    startAbsoluteRedrawScenario();
    return;
  }

  if (command === "scroll-redraw") {
    startScrollThenRedrawScenario();
    return;
  }

  if (command === "synchronized") {
    startSynchronizedScenario();
    return;
  }

  if (command === "synchronized-release") {
    releaseSynchronizedScenario();
    return;
  }

  if (command === "synchronized-timeout") {
    startSynchronizedTimeoutScenario();
    return;
  }

  if (command === "split-scroll") {
    startSplitScrollSequenceScenario();
    return;
  }

  if (command === "saturated-history") {
    startSaturatedHistoryScenario();
    return;
  }

  if (command === "saturated-release") {
    releaseSaturatedHistoryScenario();
    return;
  }

  if (command === "burst") {
    writeBurst();
    return;
  }

  if (command === "alt-exit") {
    restorePrimaryScreen();
    return;
  }

  const history = /^history\s+(\d+)$/.exec(command);
  if (history !== null) {
    const count = Number(history[1]);
    if (Number.isSafeInteger(count) && count <= MAX_HISTORY_ROWS) {
      writeHistory(count);
    } else {
      writeLine(`PTY_UNKNOWN:${command}`);
    }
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
process.once("exit", clearScenarioTimers);

process.stdout.write(ENABLE_BRACKETED_PASTE);
writeLine(`${READY_COLOR}PTY_READY${RESET_ATTRIBUTES}`);
writeLine(`PTY_SIZE:${dimensions()}`);
