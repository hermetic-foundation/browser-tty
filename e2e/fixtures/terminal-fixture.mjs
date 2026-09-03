#!/usr/bin/env node

const READY_COLOR = "\u001b[38;5;114m";
const RESET_ATTRIBUTES = "\u001b[0m";
const ENABLE_BRACKETED_PASTE = "\u001b[?2004h";
const DISABLE_BRACKETED_PASTE = "\u001b[?2004l";
const BRACKETED_PASTE_START = "\u001b[200~";
const BRACKETED_PASTE_END = "\u001b[201~";
const DISABLE_MOUSE_REPORTING =
  "\u001b[?1000l\u001b[?1002l\u001b[?1006l";
const ENABLE_FOCUS_REPORTING = "\u001b[?1004h";
const DISABLE_FOCUS_REPORTING = "\u001b[?1004l";
const DEFAULT_COLOR_REPORTS = [
  "\u001b]10;rgb:d8d8/dede/e9e9\u001b\\",
  "\u001b]11;rgb:0b0b/0e0e/1414\u001b\\",
];
const INPUT_REPORT_PATTERN =
  /\u001b\](?:10|11);rgb:[0-9a-f]{4}\/[0-9a-f]{4}\/[0-9a-f]{4}\u001b\\|\u001b\[\d+;\d+R|\u001b\[<\d+;\d+;\d+[Mm]|\u001b\[[IO]|\u001b\[\?\d+u|\u001b\[\d+(?::\d*){0,2}(?:;\d*(?::\d+)?)?(?:;\d+(?::\d+)*)?u|\u001b\[\d+;\d+(?::\d+)?[~A-DHFPQS]/g;
const WIDE_TEXT = "A界B🙂C café";
const SCENARIO_INTERVAL_MS = 24;
const MAX_HISTORY_ROWS = 2_000;
const SATURATED_HISTORY_ROWS = 1_100;
const ALTERNATE_HISTORY_ROWS = 1_100;
const MAX_PAGED_HISTORY_ROWS = 10_000;
const PAGED_TOKEN_PATTERN = /^[A-Z0-9_-]{1,32}$/;

let input = "";
let exiting = false;
let ignoreLineFeed = false;
let pendingInput = "";
let pastedInput;
let pagedReleaseToken;
let scenarioGeneration = 0;
let saturatedReleaseGeneration;
let alternateHistoryReleaseGeneration;
let synchronizedReleaseGeneration;
let usingAlternateScreen = false;
let usingScrollMargins = false;
let usingSynchronizedOutput = false;
let mouseReportingMode;
let usingSgrMouseReporting = false;
let usingFocusReporting = false;
let waitingForInterrupt = false;
let waitingForDefaultColors = false;
let backspaceProbeCount;
let interruptFlooding = false;
let interruptFloodDrainListener;
const capturedInputReports = [];
const receivedDefaultColorReports = new Set();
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

function disableMouseReporting() {
  process.stdout.write(DISABLE_MOUSE_REPORTING);
  mouseReportingMode = undefined;
  usingSgrMouseReporting = false;
}

function setMouseReporting(mode) {
  if (mouseReportingMode !== undefined && mouseReportingMode !== mode) {
    process.stdout.write(`\u001b[?${mouseReportingMode}l`);
  }
  process.stdout.write(`\u001b[?1006h\u001b[?${mode}h`);
  mouseReportingMode = mode;
  usingSgrMouseReporting = true;
}

function setFocusReporting(enabled) {
  process.stdout.write(
    enabled ? ENABLE_FOCUS_REPORTING : DISABLE_FOCUS_REPORTING,
  );
  usingFocusReporting = enabled;
}

function resetInputReporting() {
  if (mouseReportingMode !== undefined || usingSgrMouseReporting) {
    disableMouseReporting();
  }
  if (usingFocusReporting) {
    setFocusReporting(false);
  }
  capturedInputReports.length = 0;
}

function clearScenarioTimers() {
  scenarioGeneration += 1;
  pagedReleaseToken = undefined;
  saturatedReleaseGeneration = undefined;
  alternateHistoryReleaseGeneration = undefined;
  synchronizedReleaseGeneration = undefined;
  interruptFlooding = false;
  waitingForDefaultColors = false;
  receivedDefaultColorReports.clear();
  for (const timer of scenarioTimers) {
    clearTimeout(timer);
  }
  scenarioTimers.clear();
  if (interruptFloodDrainListener !== undefined) {
    process.stdout.off("drain", interruptFloodDrainListener);
    interruptFloodDrainListener = undefined;
  }
  resetInputReporting();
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

function seamLine(label) {
  return `\u001b[48;2;42;83;117m${label.padEnd(64, " ")}\u001b[0m`;
}

function indexedSeamLine(label) {
  return `\u001b[48;5;24m${label.padEnd(64, " ")}\u001b[0m`;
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

function startSeamScenario() {
  const generation = beginScenario();
  resetScrollMargins();
  fillScreen((index) => seamLine(numberedLabel("SEAM_BASE", index)));
  writeTimedScrolls(
    [
      "SEAM_NEW_001",
      "SEAM_NEW_002",
      "SEAM_NEW_003",
      "SEAM_NEW_004",
      "SEAM_NEW_005",
      "SEAM_DONE",
    ].map(seamLine),
    generation,
  );
}

function startIndexedSeamScenario() {
  const generation = beginScenario();
  resetScrollMargins();
  fillScreen((index) =>
    indexedSeamLine(numberedLabel("INDEXED_SEAM_BASE", index)),
  );
  writeTimedScrolls(
    [
      "INDEXED_SEAM_NEW_001",
      "INDEXED_SEAM_NEW_002",
      "INDEXED_SEAM_NEW_003",
      "INDEXED_SEAM_DONE",
    ].map(indexedSeamLine),
    generation,
  );
}

function startPartialSeamScenario() {
  const generation = beginScenario();
  resetScrollMargins();
  const rows = screenRows();
  if (rows < 4) {
    writeLine("PARTIAL_SEAM_DONE");
    return;
  }

  const scrollTop = 2;
  const scrollBottom = rows - 1;
  fillScreen((index) => {
    if (index === 1) return "PARTIAL_SEAM_HEADER";
    if (index === rows) return "PARTIAL_SEAM_FOOTER";
    return seamLine(numberedLabel("PARTIAL_SEAM_BASE", index - 1));
  });
  process.stdout.write(
    `\u001b[${scrollTop};${scrollBottom}r` +
      `\u001b[${scrollBottom};1H`,
  );
  usingScrollMargins = true;
  writeTimedScrolls(
    [
      "PARTIAL_SEAM_NEW_001",
      "PARTIAL_SEAM_NEW_002",
      "PARTIAL_SEAM_NEW_003",
      "PARTIAL_SEAM_DONE",
    ].map(seamLine),
    generation,
    resetScrollMargins,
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

function alternateHistoryLabel(index) {
  return `ALT_HISTORY_${String(index).padStart(6, "0")}`;
}

function startAlternateHistoryScenario() {
  const generation = beginScenario();
  resetScrollMargins();
  if (!usingAlternateScreen) {
    process.stdout.write("\u001b[?1049h");
    usingAlternateScreen = true;
  }
  setMouseReporting(1000);
  const lines = Array.from(
    { length: ALTERNATE_HISTORY_ROWS },
    (_, index) => alternateHistoryLabel(index + 1),
  );
  lines.push("ALT_HISTORY_READY");
  process.stdout.write(`\u001b[2J\u001b[H${lines.join("\r\n")}`);
  alternateHistoryReleaseGeneration = generation;
}

function releaseAlternateHistoryScenario() {
  if (
    alternateHistoryReleaseGeneration === undefined ||
    alternateHistoryReleaseGeneration !== scenarioGeneration
  ) {
    return;
  }
  alternateHistoryReleaseGeneration = undefined;
  process.stdout.write(
    "\r\nALT_HISTORY_LIVE_001" +
      "\r\nALT_HISTORY_LIVE_002" +
      "\r\nALT_HISTORY_LIVE_003",
  );
}

function clearAlternateHistoryScenario() {
  alternateHistoryReleaseGeneration = undefined;
  process.stdout.write("\u001b[3J\u001b[H\u001b[2KALT_HISTORY_CLEARED");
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

function pagedLabel(token, index) {
  return `PAGED_${token}_${String(index).padStart(6, "0")}`;
}

function startPagedHistoryScenario(token, count) {
  const generation = beginScenario();
  resetScrollMargins();
  pagedReleaseToken = token;
  process.stdout.write(`\u001b[${screenRows()};1H`);

  let index = 1;
  const writeBatch = () => {
    if (exiting || generation !== scenarioGeneration) return;
    const end = Math.min(count + 1, index + 64);
    let output = "";
    while (index < end) {
      const label = pagedLabel(token, index);
      output +=
        index === 1
          ? `\r\n\u001b[38;2;18;171;239;48;2;233;144;169m${label}\u001b[0m`
          : `\r\n${label}`;
      index += 1;
    }
    process.stdout.write(output);
    if (index <= count) {
      const timer = setTimeout(() => {
        scenarioTimers.delete(timer);
        writeBatch();
      }, 8);
      timer.unref();
      scenarioTimers.add(timer);
    } else {
      process.stdout.write(
        `\u001b]0;PAGED_READY:${token}:${count}\u0007`,
      );
    }
  };
  writeBatch();
}

function releasePagedHistoryScenario(token) {
  if (pagedReleaseToken !== token) return;
  pagedReleaseToken = undefined;
  process.stdout.write(
    `\r\nPAGED_LIVE_${token}_001` +
      `\r\nPAGED_LIVE_${token}_002` +
      `\r\nPAGED_LIVE_${token}_003` +
      `\u001b]0;PAGED_LIVE_DONE:${token}:3\u0007`,
  );
}

function clearPagedHistoryScenario(token) {
  pagedReleaseToken = undefined;
  process.stdout.write(
    `\u001b[3J\u001b]0;PAGED_CLEARED:${token}\u0007`,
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

function startInterruptFloodScenario() {
  const generation = beginScenario();
  waitingForInterrupt = true;
  interruptFlooding = true;
  if (process.stdin.isTTY && process.stdin.isRaw) {
    process.stdin.setRawMode(false);
  }
  process.stdout.write("\u001b]0;INTERRUPT_FLOOD_READY\u0007");

  const writeBatch = () => {
    interruptFloodDrainListener = undefined;
    if (
      exiting ||
      !waitingForInterrupt ||
      generation !== scenarioGeneration
    ) {
      return;
    }

    const output = "INTERRUPT_FLOOD_OUTPUT\r\n".repeat(256);
    if (process.stdout.write(output)) {
      const timer = setTimeout(() => {
        scenarioTimers.delete(timer);
        writeBatch();
      }, 0);
      timer.unref();
      scenarioTimers.add(timer);
      return;
    }

    interruptFloodDrainListener = writeBatch;
    process.stdout.once("drain", writeBatch);
  };

  const timer = setTimeout(() => {
    scenarioTimers.delete(timer);
    writeBatch();
  }, SCENARIO_INTERVAL_MS);
  timer.unref();
  scenarioTimers.add(timer);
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

function startMouseHistoryScenario() {
  beginScenario();
  resetScrollMargins();
  const lineCount = Math.max(80, screenRows() * 3);
  const lines = Array.from({ length: lineCount }, (_, index) =>
    numberedLabel("MOUSE_HISTORY", index + 1),
  );
  process.stdout.write(`\r${lines.join("\r\n")}\r\n`);
  setMouseReporting(1000);
  writeLine("MOUSE_HISTORY_READY");
}

function startMouseAnimationScenario() {
  const generation = beginScenario();
  resetScrollMargins();
  const rows = screenRows();
  fillScreen((index) => {
    if (index === rows) return "MOUSE_ANIMATION_READY";
    if (index === Math.max(2, Math.floor(rows / 2))) {
      return "MOUSE_ANIMATION_TARGET";
    }
    return numberedLabel("MOUSE_ANIMATION_ROW", index);
  });
  setMouseReporting(1000);

  const timer = setTimeout(() => {
    scenarioTimers.delete(timer);
    if (exiting || generation !== scenarioGeneration) {
      return;
    }
    process.stdout.write(
      "\u001b]0;MOUSE_ANIMATION_MOVING\u0007\u001b[1;1H\u001bM",
    );
  }, SCENARIO_INTERVAL_MS * 4);
  timer.unref();
  scenarioTimers.add(timer);
}

function writeCapturedInputReports(token) {
  const reports = capturedInputReports.splice(0);
  reports.forEach((hex, index) => {
    writeLine(`PTY_INPUT_REPORT:${token}:${index}:${hex}`);
  });
  writeLine(`PTY_INPUT_REPORTS_DONE:${token}:${reports.length}`);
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

  if (command === "keyboard-on") {
    process.stdout.write("\u001b[>7u\u001b[?u");
    writeLine("KEYBOARD_ON_READY");
    return;
  }

  if (command === "keyboard-all") {
    process.stdout.write("\u001b[>31u\u001b[?u");
    writeLine("KEYBOARD_ALL_READY");
    return;
  }

  if (command === "keyboard-off") {
    process.stdout.write("\u001b[<u\u001b[?u");
    writeLine("KEYBOARD_OFF_READY");
    return;
  }

  if (command === "truecolor") {
    writeLine(
      "\u001b[38;2;18;171;239;48;2;233;144;169mRGB_SEMICOLON\u001b[0m",
    );
    writeLine(
      "\u001b[38:2::246:226:183;48:2::18:171:239mRGB_COLON\u001b[0m",
    );
    writeLine(
      "\u001b[38;2;18;171;239;48;2;233;144;169;7mRGB_INVERSE\u001b[0m",
    );
    writeLine("\u001b[48;2;18;171;239;2m   RGB_DIM\u001b[0m");
    writeLine("\u001b[48;2;233;144;169;8mRGB_CONCEAL\u001b[0m");
    process.stdout.write(
      "\u001b[48;2;18;171;239mRGB_CURSOR\u001b[10D",
    );
    return;
  }

  if (command === "codex-colors") {
    capturedInputReports.length = 0;
    receivedDefaultColorReports.clear();
    waitingForDefaultColors = true;
    process.stdout.write(
      "\u001b[6n\u001b]10;?\u001b\\\u001b]11;?\u001b\\\u001b[?u\u001b[c",
    );
    const timer = setTimeout(() => {
      scenarioTimers.delete(timer);
      if (!waitingForDefaultColors) return;
      waitingForDefaultColors = false;
      writeLine("CODEX_COLOR_PROBE_TIMEOUT");
    }, 100);
    timer.unref();
    scenarioTimers.add(timer);
    return;
  }

  if (command === "interrupt-wait") {
    waitingForInterrupt = true;
    interruptFlooding = false;
    if (process.stdin.isTTY && process.stdin.isRaw) {
      process.stdin.setRawMode(false);
    }
    writeLine("PTY_INTERRUPT_READY");
    return;
  }

  if (command === "dimensions") {
    writeLine(`PTY_DIMENSIONS:${dimensions()}`);
    return;
  }

  if (command === "identity") {
    writeLine(`PTY_PID:${process.pid}`);
    writeLine(`PTY_CWD:${process.cwd()}`);
    writeLine(`PTY_ENV:${process.env.E2E_WORKER_IDENTITY ?? "missing"}`);
    return;
  }

  if (command === "osc-title") {
    process.stdout.write("\u001b]0;APPLICATION_TITLE\u0007");
    writeLine("PTY_OSC_TITLE_SENT");
    return;
  }

  if (command === "chdir-home") {
    process.chdir(process.env.HOME);
    writeLine(`PTY_CWD:${process.cwd()}`);
    return;
  }

  const changeDirectory = /^chdir (.+)$/.exec(command);
  if (changeDirectory !== null) {
    try {
      process.chdir(changeDirectory[1]);
      writeLine(`PTY_CWD:${process.cwd()}`);
    } catch {
      writeLine("PTY_CHDIR_FAILED");
    }
    return;
  }

  if (command === "unicode") {
    writeLine(`PTY_UNICODE:${WIDE_TEXT}`);
    return;
  }

  if (command === "clipboard-lines") {
    process.stdout.write(
      "  CLIPBOARD_ALPHA   \r\n    CLIPBOARD_BETA\t \r\n  CLIPBOARD_GAMMA  \r\n",
    );
    return;
  }

  if (command === "mouse-1000") {
    setMouseReporting(1000);
    writeLine("MOUSE_1000_READY");
    return;
  }

  if (command === "mouse-1002") {
    setMouseReporting(1002);
    writeLine("MOUSE_1002_READY");
    return;
  }

  if (command === "mouse-off") {
    disableMouseReporting();
    writeLine("MOUSE_OFF_READY");
    return;
  }

  if (command === "focus-on") {
    setFocusReporting(true);
    writeLine("FOCUS_ON_READY");
    return;
  }

  if (command === "focus-off") {
    setFocusReporting(false);
    writeLine("FOCUS_OFF_READY");
    return;
  }

  if (command === "backspace-probe") {
    backspaceProbeCount = 0;
    writeLine("BACKSPACE_PROBE_READY");
    return;
  }

  if (command === "mouse-history") {
    startMouseHistoryScenario();
    return;
  }

  if (command === "mouse-animation") {
    startMouseAnimationScenario();
    return;
  }

  const inputReports = /^input-reports\s+(\S+)$/.exec(command);
  if (inputReports !== null) {
    writeCapturedInputReports(inputReports[1]);
    return;
  }

  if (command === "smooth") {
    startSmoothScenario();
    return;
  }

  if (command === "seams") {
    startSeamScenario();
    return;
  }

  if (command === "seams-indexed") {
    startIndexedSeamScenario();
    return;
  }

  if (command === "seams-partial") {
    startPartialSeamScenario();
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

  if (command === "alt-history") {
    startAlternateHistoryScenario();
    return;
  }

  if (command === "alt-history-release") {
    releaseAlternateHistoryScenario();
    return;
  }

  if (command === "alt-history-clear") {
    clearAlternateHistoryScenario();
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

  const pagedHistory = /^paged-history\s+(\S+)\s+(\d+)$/.exec(command);
  if (pagedHistory !== null) {
    const token = pagedHistory[1];
    const count = Number(pagedHistory[2]);
    if (
      PAGED_TOKEN_PATTERN.test(token) &&
      Number.isSafeInteger(count) &&
      count > 0 &&
      count <= MAX_PAGED_HISTORY_ROWS
    ) {
      startPagedHistoryScenario(token, count);
    } else {
      writeLine(`PTY_UNKNOWN:${command}`);
    }
    return;
  }

  const pagedRelease = /^paged-release\s+(\S+)$/.exec(command);
  if (pagedRelease !== null) {
    const token = pagedRelease[1];
    if (PAGED_TOKEN_PATTERN.test(token)) {
      releasePagedHistoryScenario(token);
    } else {
      writeLine(`PTY_UNKNOWN:${command}`);
    }
    return;
  }

  const pagedClear = /^paged-clear\s+(\S+)$/.exec(command);
  if (pagedClear !== null) {
    const token = pagedClear[1];
    if (PAGED_TOKEN_PATTERN.test(token)) {
      clearPagedHistoryScenario(token);
    } else {
      writeLine(`PTY_UNKNOWN:${command}`);
    }
    return;
  }

  if (command === "burst") {
    writeBurst();
    return;
  }

  if (command === "interrupt-flood") {
    startInterruptFloodScenario();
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

function inputReportPrefixLength(value) {
  const escapeIndex = value.lastIndexOf("\u001b");
  if (escapeIndex < 0) {
    return 0;
  }

  const suffix = value.slice(escapeIndex);
  if (
    suffix === "\u001b" ||
    /^\u001b\[\??[0-9;:<]*$/.test(suffix)
  ) {
    return suffix.length;
  }

  return 0;
}

function nextInputReport(value) {
  INPUT_REPORT_PATTERN.lastIndex = 0;
  return INPUT_REPORT_PATTERN.exec(value);
}

function captureInputReport(report) {
  capturedInputReports.push(Buffer.from(report, "ascii").toString("hex"));
  if (!waitingForDefaultColors) return;

  const index = DEFAULT_COLOR_REPORTS.indexOf(report);
  if (index < 0) return;
  receivedDefaultColorReports.add(index);
  if (receivedDefaultColorReports.size !== DEFAULT_COLOR_REPORTS.length) return;

  waitingForDefaultColors = false;
  writeLine("\u001b[39;48;5;235mCODEX_POPUP_BACKGROUND\u001b[0m");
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
    if (backspaceProbeCount !== undefined) {
      const character = pendingInput[0];
      pendingInput = pendingInput.slice(1);
      if (character === "\u007f" || character === "\b") {
        backspaceProbeCount += 1;
      } else if (character === "\r" || character === "\n") {
        writeLine(`PTY_BACKSPACE_COUNT:${backspaceProbeCount}`);
        backspaceProbeCount = undefined;
      }
      continue;
    }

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
    const inputReport = nextInputReport(pendingInput);
    const reportIndex = inputReport?.index ?? -1;

    if (
      markerIndex >= 0 &&
      (reportIndex < 0 || markerIndex < reportIndex)
    ) {
      processCommandInput(pendingInput.slice(0, markerIndex));
      pendingInput = pendingInput.slice(
        markerIndex + BRACKETED_PASTE_START.length,
      );
      pastedInput = "";
      continue;
    }

    if (inputReport !== null) {
      processCommandInput(pendingInput.slice(0, reportIndex));
      captureInputReport(inputReport[0]);
      pendingInput = pendingInput.slice(reportIndex + inputReport[0].length);
      continue;
    }

    const retained = Math.max(
      markerPrefixLength(pendingInput, BRACKETED_PASTE_START),
      inputReportPrefixLength(pendingInput),
      ...DEFAULT_COLOR_REPORTS.map((report) =>
        markerPrefixLength(pendingInput, report),
      ),
    );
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
process.once("SIGINT", () => {
  if (waitingForInterrupt) {
    const wasFlooding = interruptFlooding;
    waitingForInterrupt = false;
    clearScenarioTimers();
    input = "";
    pendingInput = "";
    if (process.stdin.isTTY && !process.stdin.isRaw) {
      process.stdin.setRawMode(true);
    }
    process.stdout.write(
      "\r\nPTY_INTERRUPT:SIGINT" +
        (wasFlooding
          ? "\r\n\u001b]0;INTERRUPT_FLOOD_STOPPED\u0007"
          : "\r\n"),
    );
    return;
  }
  cleanExit(0);
});
process.once("SIGTERM", () => cleanExit(0));
process.once("exit", clearScenarioTimers);

process.stdout.write(ENABLE_BRACKETED_PASTE);
writeLine(`${READY_COLOR}PTY_READY${RESET_ATTRIBUTES}`);
writeLine(`PTY_SIZE:${dimensions()}`);
