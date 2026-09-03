import { expect, type Locator, type Page, test } from "@playwright/test";

const PASSTHROUGH_TOGGLE = "Control+Alt+Shift+P";

interface TerminalPage {
  readonly bar: Locator;
  readonly connection: Locator;
  readonly input: Locator;
  readonly sessionContext: Locator;
  readonly terminal: Locator;
}

interface GridSize {
  readonly columns: number;
  readonly rows: number;
}

interface StableLayout {
  readonly barHeight: number;
  readonly grid: GridSize;
  readonly resizeReports: number;
  readonly terminalTop: number;
}

async function openTerminal(page: Page): Promise<TerminalPage> {
  const response = await page.goto("/");
  expect(response?.ok()).toBe(true);

  const result = {
    bar: page.getByTestId("terminal-status-bar"),
    connection: page.getByTestId("connection-status"),
    input: page.getByTestId("terminal-input"),
    sessionContext: page.getByTestId("session-context"),
    terminal: page.getByTestId("terminal"),
  };
  await expect(result.connection).toContainText(/connected/i);
  await expect(result.terminal).toContainText("PTY_READY");
  await expect(result.sessionContext).toBeVisible();
  await expect(result.input).toBeFocused();
  return result;
}

async function sendCommand(
  page: Page,
  input: Locator,
  command: string,
): Promise<void> {
  await input.focus();
  await expect(input).toBeFocused();
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
}

async function waitForLayoutFrames(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

async function readGrid(terminal: Locator): Promise<GridSize> {
  return terminal.locator(".terminal-rows").evaluate((rows) => {
    const style = getComputedStyle(rows);
    return {
      columns: Number(style.getPropertyValue("--terminal-cols")),
      rows: Number(style.getPropertyValue("--terminal-rows")),
    };
  });
}

function resizeReportCount(text: string): number {
  return [...text.matchAll(/PTY_RESIZE:\d+x\d+/gu)].length;
}

async function stableLayout(terminalPage: TerminalPage): Promise<StableLayout> {
  const barBounds = await terminalPage.bar.boundingBox();
  const terminalBounds = await terminalPage.terminal.boundingBox();
  if (barBounds === null || terminalBounds === null) {
    throw new Error("The status bar or terminal has no rendered bounds");
  }
  return {
    barHeight: barBounds.height,
    grid: await readGrid(terminalPage.terminal),
    resizeReports: resizeReportCount(
      (await terminalPage.terminal.textContent()) ?? "",
    ),
    terminalTop: terminalBounds.y,
  };
}

async function expectStableLayout(
  page: Page,
  terminalPage: TerminalPage,
  baseline: StableLayout,
): Promise<void> {
  await waitForLayoutFrames(page);
  const current = await stableLayout(terminalPage);
  expect(current.barHeight).toBeCloseTo(baseline.barHeight, 3);
  expect(current.terminalTop).toBeCloseTo(baseline.terminalTop, 3);
  expect(current.grid).toEqual(baseline.grid);
  expect(current.resizeReports).toBe(baseline.resizeReports);
  await expect(terminalPage.input).toBeFocused();
}

test("consolidates status and controls into one named non-overlapping bar", async ({
  page,
}) => {
  const terminalPage = await openTerminal(page);
  const namedBar = page.getByRole("region", {
    name: "Terminal status and controls",
  });
  await expect(namedBar).toHaveCount(1);
  await expect(terminalPage.bar).toHaveAttribute(
    "aria-label",
    "Terminal status and controls",
  );

  for (const testId of [
    "connection-status",
    "session-context",
    "paste-status",
    "appearance-profile-control",
    "appearance-profile-status",
    "keyboard-mode-status",
    "passthrough-toggle",
    "passthrough-announcement",
  ]) {
    const element = page.getByTestId(testId);
    await expect(element).toHaveCount(1);
    expect(
      await element.evaluate((node) =>
        node.closest("[data-testid='terminal-status-bar']") !== null,
      ),
    ).toBe(true);
  }

  await expect(terminalPage.connection).toHaveAttribute("role", "status");
  await expect(terminalPage.connection).toHaveAttribute("aria-live", "polite");
  await expect(terminalPage.connection).toHaveAttribute("aria-atomic", "true");
  await expect(terminalPage.sessionContext).toHaveAttribute(
    "aria-label",
    /^PID: \d+$/u,
  );
  await expect(page.getByTestId("session-pid")).toHaveText(/^PID \d+$/u);
  await expect(page.getByTestId("session-shell")).toHaveCount(0);
  await expect(page.getByTestId("session-location")).toHaveCount(0);
  await expect(terminalPage.bar).not.toContainText("Browser keys");
  await expect(page.locator(".keyboard-mode-browser")).toHaveCount(0);
  const profileControl = page.getByTestId("appearance-profile-control");
  const profileSelect = page.getByTestId("appearance-profile-select");
  await expect(profileControl).toBeVisible();
  await expect(profileSelect).toBeEnabled();
  await expect(profileSelect).toHaveValue("default");
  await expect(profileSelect.locator("option:checked")).toHaveText("Default");
  const passthroughToggle = page.getByTestId("passthrough-toggle");
  await expect(passthroughToggle).toBeVisible();
  await expect(passthroughToggle).toBeEnabled();
  await expect(passthroughToggle).toHaveAccessibleName(
    "Enter terminal passthrough mode",
  );
  await expect(passthroughToggle).toHaveText("Enter passthrough");
  await expect(page.getByTestId("passthrough-indicator")).toHaveCount(0);
  await expect(page.getByTestId("paste-status")).toHaveAttribute(
    "aria-atomic",
    "true",
  );
  await expect(
    page.getByRole("group", { name: "Terminal controls" }),
  ).toHaveCount(1);

  const relationship = await terminalPage.bar.evaluate((bar) => {
    const terminal = bar.nextElementSibling;
    const barBounds = bar.getBoundingClientRect();
    const terminalBounds = terminal?.getBoundingClientRect();
    return {
      nextIsTerminal: terminal?.matches(".terminal") ?? false,
      overlaps:
        terminalBounds === undefined
          ? true
          : barBounds.bottom > terminalBounds.top + 0.5,
    };
  });
  expect(relationship).toEqual({ nextIsTerminal: true, overlaps: false });

  await terminalPage.terminal.click({
    button: "right",
    position: { x: 40, y: 40 },
  });
  const menu = page.getByTestId("terminal-context-menu");
  await expect(menu).toBeVisible();
  expect(
    await menu.evaluate(
      (element) =>
        element.parentElement?.matches(".terminal") === true &&
        element.closest(".terminal-status-bar") === null,
    ),
  ).toBe(true);
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(terminalPage.input).toBeFocused();
});

test("shows PID and application title while keeping the directory in the tab title", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1_280, height: 720 });
  const terminalPage = await openTerminal(page);
  const sessionPid = page.getByTestId("session-pid");
  const sessionTitle = page.getByTestId("session-title");
  const keyboardMode = page.getByTestId("keyboard-mode-status");
  const passthroughToggle = page.getByTestId("passthrough-toggle");

  await sendCommand(page, terminalPage.input, "identity");
  await expect(terminalPage.terminal).toContainText(/PTY_PID:\d+/u);
  await expect(terminalPage.terminal).toContainText(/PTY_CWD:\/.+/u);
  const identityText = (await terminalPage.terminal.textContent()) ?? "";
  const pid = [...identityText.matchAll(/PTY_PID:(\d+)/gu)].at(-1)?.[1];
  const cwdRow = terminalPage.terminal
    .locator(".terminal-row", { hasText: "PTY_CWD:" })
    .last();
  const cwd = /PTY_CWD:(\/.*)$/u.exec((await cwdRow.innerText()).trimEnd())?.[1];
  expect(pid).toBeDefined();
  expect(cwd).toBeDefined();
  await expect(sessionPid).toHaveText(`PID ${pid}`);
  await expect(terminalPage.sessionContext).toHaveText(`PID ${pid}`);
  await expect(terminalPage.sessionContext).toHaveAttribute(
    "aria-label",
    `PID: ${pid}`,
  );
  await expect(page.getByTestId("session-shell")).toHaveCount(0);
  await expect(page.getByTestId("session-location")).toHaveCount(0);

  await sendCommand(page, terminalPage.input, "dimensions");
  await expect(terminalPage.terminal).toContainText(/PTY_DIMENSIONS:\d+x\d+/u);
  const baseline = await stableLayout(terminalPage);

  await sendCommand(page, terminalPage.input, "chdir /tmp");
  await expect(page).toHaveTitle("tmp");
  await expect(terminalPage.sessionContext).toHaveText(`PID ${pid}`);
  await expectStableLayout(page, terminalPage, baseline);

  await sendCommand(page, terminalPage.input, "osc-title");
  await expect(sessionTitle).toBeVisible();
  await expect(sessionTitle).toContainText("APPLICATION_TITLE");
  await expect(terminalPage.sessionContext).toHaveAttribute(
    "aria-label",
    /Application title: APPLICATION_TITLE/u,
  );
  await expect(page).toHaveTitle("tmp");
  await expectStableLayout(page, terminalPage, baseline);

  await page.keyboard.press(PASSTHROUGH_TOGGLE);
  await expect(keyboardMode).toHaveAttribute("data-mode", "passthrough");
  await expect(passthroughToggle).toHaveText("Exit passthrough");
  await expectStableLayout(page, terminalPage, baseline);
  await page.keyboard.press(PASSTHROUGH_TOGGLE);
  await expect(keyboardMode).toHaveAttribute("data-mode", "browser");
  await expect(passthroughToggle).toHaveText("Enter passthrough");
  await expectStableLayout(page, terminalPage, baseline);

  await terminalPage.input.evaluate((element) => {
    const clipboard = new DataTransfer();
    clipboard.items.add(
      new File([new Uint8Array(8 * 1024 * 1024 + 1)], "large.png", {
        type: "image/png",
      }),
    );
    element.dispatchEvent(
      new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: clipboard,
      }),
    );
  });
  await expect(page.getByTestId("paste-status")).toContainText("at most 8 MiB");
  await expect(terminalPage.bar).toHaveAttribute("data-message-active", "true");
  await expectStableLayout(page, terminalPage, baseline);

  const restart = await page.request.post("/__browser_tty_e2e/restart");
  expect(restart.status()).toBe(202);
  await expect(terminalPage.connection).toContainText(/^Reconnecting/u, {
    timeout: 15_000,
  });
  await expectStableLayout(page, terminalPage, baseline);
  await expect(terminalPage.connection).toContainText(/^Connected/u, {
    timeout: 15_000,
  });
  await expect(sessionPid).toHaveText(`PID ${pid}`);
  await expect(page).toHaveTitle("tmp");
  await expect(sessionTitle).toContainText("APPLICATION_TITLE");
  await expect(terminalPage.sessionContext).toHaveAttribute(
    "aria-label",
    `PID: ${pid} · Application title: APPLICATION_TITLE`,
  );
  await expectStableLayout(page, terminalPage, baseline);
});

test("keeps every visible item in one responsive bar slice without viewport overflow", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1_280, height: 720 });
  const terminalPage = await openTerminal(page);
  const profileControl = page.getByTestId("appearance-profile-control");
  const profileSelect = page.getByTestId("appearance-profile-select");
  await expect(profileControl).toBeVisible();
  await expect(profileSelect).toBeEnabled();
  await expect(profileSelect).toHaveValue("default");
  let expectedHeight: number | undefined;
  const keyboardMode = page.getByTestId("keyboard-mode-status");
  const passthroughToggle = page.getByTestId("passthrough-toggle");
  await expect(page.getByTestId("passthrough-indicator")).toHaveCount(0);
  for (const passthroughActive of [false, true]) {
    if (passthroughActive) {
      await page.keyboard.press(PASSTHROUGH_TOGGLE);
      await expect(keyboardMode).toHaveAttribute("data-mode", "passthrough");
      await expect(passthroughToggle).toHaveText("Exit passthrough");
    } else {
      await expect(keyboardMode).toHaveAttribute("data-mode", "browser");
      await expect(passthroughToggle).toHaveText("Enter passthrough");
    }

    for (const viewport of [
      { width: 1_280, height: 720 },
      { width: 640, height: 520 },
      { width: 320, height: 480 },
    ]) {
      await page.setViewportSize(viewport);
      await waitForLayoutFrames(page);
      const layout = await page.evaluate(() => {
        const bar = document.querySelector<HTMLElement>(
          "[data-testid='terminal-status-bar']",
        );
        const terminal = document.querySelector<HTMLElement>(
          "[data-testid='terminal']",
        );
        if (bar === null || terminal === null) {
          throw new Error("The status bar layout is unavailable");
        }
        const rectangle = (element: Element) => {
          const bounds = element.getBoundingClientRect();
          return {
            bottom: bounds.bottom,
            height: bounds.height,
            left: bounds.left,
            right: bounds.right,
            top: bounds.top,
            width: bounds.width,
          };
        };
        const visibleItems = [
          "connection-status",
          "session-context",
          "paste-status",
          "appearance-profile-control",
          "keyboard-mode-status",
          "passthrough-toggle",
        ]
          .map((testId) =>
            document.querySelector<HTMLElement>(`[data-testid='${testId}']`),
          )
          .filter((element): element is HTMLElement => {
            if (element === null) return false;
            const style = getComputedStyle(element);
            return (
              !element.hidden &&
              style.display !== "none" &&
              style.visibility !== "hidden" &&
              element.getBoundingClientRect().width > 0
            );
          })
          .map((element) => ({
            id: element.dataset.testid ?? element.className,
            ...rectangle(element),
          }));
        const barStyle = getComputedStyle(bar);
        return {
          bar: rectangle(bar),
          barOverflowX: barStyle.overflowX,
          barWhiteSpace: barStyle.whiteSpace,
          bodyScrollWidth: document.body.scrollWidth,
          documentClientWidth: document.documentElement.clientWidth,
          documentScrollWidth: document.documentElement.scrollWidth,
          terminal: rectangle(terminal),
          viewportWidth: window.innerWidth,
          visibleItems,
        };
      });

      expectedHeight ??= layout.bar.height;
      expect(layout.bar.height).toBeCloseTo(expectedHeight, 3);
      expect(layout.bar.left).toBeCloseTo(0, 3);
      expect(layout.bar.right).toBeCloseTo(layout.viewportWidth, 3);
      expect(layout.bar.bottom).toBeCloseTo(layout.terminal.top, 3);
      expect(layout.barWhiteSpace).toBe("nowrap");
      expect(layout.barOverflowX).toBe("hidden");
      expect(layout.documentScrollWidth).toBeLessThanOrEqual(
        layout.documentClientWidth,
      );
      expect(layout.bodyScrollWidth).toBeLessThanOrEqual(layout.viewportWidth);
      const visibleIds = layout.visibleItems.map(({ id }) => id);
      expect(visibleIds).toEqual(
        expect.arrayContaining([
          "connection-status",
          "session-context",
          "keyboard-mode-status",
          "passthrough-toggle",
          "appearance-profile-control",
        ]),
      );
      for (const item of layout.visibleItems) {
        expect(item.top, `${item.id} starts above the bar`).toBeGreaterThanOrEqual(
          layout.bar.top - 0.5,
        );
        expect(item.bottom, `${item.id} ends below the bar`).toBeLessThanOrEqual(
          layout.bar.bottom + 0.5,
        );
        expect(item.left, `${item.id} starts left of the bar`).toBeGreaterThanOrEqual(
          layout.bar.left - 0.5,
        );
        expect(item.right, `${item.id} ends right of the bar`).toBeLessThanOrEqual(
          layout.bar.right + 0.5,
        );
      }
    }
  }
});

test("keeps shortcuts and passive pointer interaction focus-safe", async ({
  page,
}) => {
  const terminalPage = await openTerminal(page);
  const keyboardMode = page.getByTestId("keyboard-mode-status");
  const toggle = page.getByTestId("passthrough-toggle");

  await expect(keyboardMode).toHaveAttribute("data-mode", "browser");
  await expect(keyboardMode).toHaveAttribute(
    "aria-label",
    "Terminal passthrough inactive",
  );
  await expect(toggle).toBeVisible();
  await expect(toggle).toBeEnabled();
  await expect(toggle).toHaveAccessibleName("Enter terminal passthrough mode");
  await expect(toggle).toHaveText("Enter passthrough");
  await expect(toggle).toHaveAttribute(
    "aria-keyshortcuts",
    PASSTHROUGH_TOGGLE,
  );
  await expect(page.locator(".keyboard-mode-browser")).toHaveCount(0);
  await expect(terminalPage.bar).not.toContainText("Browser keys");
  await sendCommand(page, terminalPage.input, "interrupt-wait");
  await expect(terminalPage.terminal).toContainText("PTY_INTERRUPT_READY");
  await toggle.click();
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAccessibleName("Exit terminal passthrough mode");
  await expect(toggle).toHaveText("Exit passthrough");
  await expect(keyboardMode).toHaveAttribute("data-mode", "passthrough");
  await expect(keyboardMode).toHaveAttribute(
    "aria-label",
    "Terminal passthrough active",
  );
  await expect(
    page.getByRole("group", { name: "Terminal passthrough active" }),
  ).toBeVisible();
  await expect(page.getByTestId("passthrough-announcement")).toHaveText(
    "Terminal passthrough mode active.",
  );
  await expect(terminalPage.input).toBeFocused();

  const profileControl = page.getByTestId("appearance-profile-control");
  const profileSelect = page.getByTestId("appearance-profile-select");
  await expect(profileControl).toBeVisible();
  await expect(profileSelect).toBeEnabled();
  await profileSelect.focus();
  await expect(profileSelect).toBeFocused();
  await page.keyboard.press("Control+c");
  await expect(terminalPage.terminal).toContainText("PTY_INTERRUPT:SIGINT");
  await expect(terminalPage.input).toBeFocused();

  await toggle.focus();
  await expect(toggle).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAccessibleName("Enter terminal passthrough mode");
  await expect(toggle).toHaveText("Enter passthrough");
  await expect(keyboardMode).toHaveAttribute("data-mode", "browser");
  await expect(page.getByTestId("passthrough-announcement")).toHaveText(
    "Terminal passthrough mode inactive.",
  );
  await expect(terminalPage.input).toBeFocused();

  const contextBounds = await terminalPage.sessionContext.boundingBox();
  expect(contextBounds).not.toBeNull();
  if (contextBounds === null) return;
  await page.mouse.click(
    contextBounds.x + contextBounds.width / 2,
    contextBounds.y + contextBounds.height / 2,
  );
  await expect(terminalPage.input).toBeFocused();
  await sendCommand(page, terminalPage.input, "ping");
  await expect(terminalPage.terminal).toContainText("PTY_RESPONSE:pong");
});

test("honors forced colors and reduced motion throughout the bar", async ({
  page,
}) => {
  await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" });
  const terminalPage = await openTerminal(page);
  const toggle = page.getByTestId("passthrough-toggle");
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAccessibleName("Enter terminal passthrough mode");
  await page.keyboard.press(PASSTHROUGH_TOGGLE);
  await expect(toggle).toHaveAccessibleName("Exit terminal passthrough mode");
  await expect(toggle).toHaveText("Exit passthrough");
  await toggle.focus();
  await expect(toggle).toBeFocused();

  const rendering = await terminalPage.bar.evaluate((bar) => {
    const barStyle = getComputedStyle(bar);
    const connection = bar.querySelector<HTMLElement>(".connection-status");
    const toggleButton = bar.querySelector<HTMLElement>(".passthrough-toggle");
    if (connection === null || toggleButton === null) {
      throw new Error("The forced-color controls are unavailable");
    }
    const connectionMarker = getComputedStyle(connection, "::before");
    const toggleStyle = getComputedStyle(toggleButton);
    const motion = [bar, ...bar.querySelectorAll<HTMLElement>("*")].map(
      (element) => {
        const style = getComputedStyle(element);
        return {
          animationDuration: style.animationDuration,
          transitionDuration: style.transitionDuration,
        };
      },
    );
    return {
      backgroundColor: barStyle.backgroundColor,
      borderBottomStyle: barStyle.borderBottomStyle,
      color: barStyle.color,
      forcedColorAdjust: barStyle.forcedColorAdjust,
      markerBorderStyle: connectionMarker.borderStyle,
      markerBoxShadow: connectionMarker.boxShadow,
      motion,
      reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
      toggleOutlineStyle: toggleStyle.outlineStyle,
      toggleOutlineWidth: Number.parseFloat(toggleStyle.outlineWidth),
      usesForcedColors: matchMedia("(forced-colors: active)").matches,
    };
  });

  expect(rendering.usesForcedColors).toBe(true);
  expect(rendering.reducedMotion).toBe(true);
  expect(rendering.forcedColorAdjust).toBe("auto");
  expect(rendering.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
  expect(rendering.color).not.toBe("rgba(0, 0, 0, 0)");
  expect(rendering.borderBottomStyle).not.toBe("none");
  expect(rendering.markerBorderStyle).toBe("solid");
  expect(rendering.markerBoxShadow).toBe("none");
  expect(rendering.toggleOutlineStyle).not.toBe("none");
  expect(rendering.toggleOutlineWidth).toBeGreaterThanOrEqual(1);
  for (const motion of rendering.motion) {
    expect(motion.animationDuration).toMatch(/^(?:0s)(?:, 0s)*$/u);
    expect(motion.transitionDuration).toMatch(/^(?:0s)(?:, 0s)*$/u);
  }

  await page.keyboard.press("Enter");
  await expect(toggle).toBeVisible();
  await expect(page.getByTestId("keyboard-mode-status")).toHaveAttribute(
    "data-mode",
    "browser",
  );
  await expect(toggle).toHaveAccessibleName("Enter terminal passthrough mode");
  await expect(toggle).toHaveText("Enter passthrough");
  await expect(terminalPage.input).toBeFocused();
});
