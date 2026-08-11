# browser-tty

`browser-tty` is a focused terminal emulator for the browser. Each page owns one
real PTY session: there are no tabs, splits, panes, or session-management UI.

Scrolling is presentation animation, not stepped line movement or browser
container scrolling. The terminal core remains authoritative while retained DOM
rows move through fractional positions with an exact critically damped spring.
Rapid output retargets rows without discarding their momentum, and partial
scroll regions are clipped to their terminal margins. Manual wheel scrollback
uses the same animation. When `prefers-reduced-motion: reduce` is active, rows
snap directly to their targets instead.

## Run

The flake supports `x86_64-linux` and `aarch64-linux`.

```sh
nix run .
```

Open <http://127.0.0.1:3000>. The packaged application launches Bash by
default. To select another command or working directory:

```sh
BROWSER_TTY_COMMAND=/path/to/zsh \
BROWSER_TTY_CWD=/path/to/project \
nix run .
```

To build the same production package first:

```sh
nix build .
./result/bin/browser-tty
```

## Develop and test

Enter the development shell, install the locked JavaScript dependencies, and
start the Vite-backed server:

```sh
nix develop
npm ci
npm run dev
```

The development server also listens at <http://127.0.0.1:3000> by default.

```sh
npm test              # TypeScript and unit/integration tests
npm run test:e2e      # Production build and Playwright tests against a real PTY
nix flake check --print-build-logs
```

`nix flake check` performs the package build, unit suite, and production browser
E2E suite in the flake environment. The E2E suite uses a deterministic PTY
fixture and Chromium supplied by Nix.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | HTTP and WebSocket listen address. |
| `PORT` | `3000` | Listen port, from `0` through `65535`. |
| `BROWSER_TTY_COMMAND` | Packaged Bash; otherwise `$SHELL` or `/bin/sh` | Executable launched for every connection. |
| `BROWSER_TTY_ARGS` | `[]` | JSON array of argument strings; it is not parsed by a shell. |
| `BROWSER_TTY_CWD` | Server working directory | Initial PTY working directory. |
| `BROWSER_TTY_MAX_SESSIONS` | `4` | Concurrent PTY limit; must be an integer from `1` through `32`. |
| `BROWSER_TTY_ALLOWED_ORIGINS` | Exact local listen origin on loopback | Nonempty JSON array of canonical HTTP/HTTPS origins. Required off loopback. |
| `BROWSER_TTY_TOKEN` | Unset | Shared terminal-access token, 16–8192 UTF-8 bytes when set. Required off loopback. |
| `BROWSER_TTY_PUBLIC_DIR` | Bundled `dist/client` | Production web asset directory. The Nix package sets this automatically. |

The child process inherits the server environment after all
`BROWSER_TTY_*` variables and `COLORTERM` are removed. Its `TERM` is forced to
`xterm-256color`.

### External binding

An external terminal is remote code execution as the account running the
server. `browser-tty` deliberately refuses a non-loopback bind unless an origin
allowlist and token are both present:

```sh
HOST=0.0.0.0 \
BROWSER_TTY_ALLOWED_ORIGINS='["https://tty.example.com"]' \
BROWSER_TTY_TOKEN='replace-with-at-least-16-random-bytes' \
nix run .
```

Put the service behind an HTTPS reverse proxy, preserve the public `Host`
header for WebSocket upgrades, and restrict network access. The configured
origin must be canonical—for example `https://tty.example.com`, with no
credentials, trailing slash, path, query, or fragment—and must exactly match
the browser origin and request host.

Give the browser the shared token once in the URL fragment:

```text
https://tty.example.com/#token=replace-with-at-least-16-random-bytes
```

Use a URL-safe random token, or percent-encode it. The browser removes the
fragment from history, retains the token in session storage, and supplies it to
the terminal WebSocket. Because that upgrade carries the token in its query
string, configure reverse-proxy access logs to redact query parameters. The
server validates origin, host, token, initial grid size, and session capacity
before spawning a process. The token protects the PTY upgrade; it is not a
general user/account system. Use independent proxy authentication and isolation
where the deployment requires them.

For loopback use, open the exact origin printed by the server. Accessing the
same listener through a different hostname requires an explicit
`BROWSER_TTY_ALLOWED_ORIGINS` value.

## Architecture

- `@wterm/core` is the canonical WASM VT grid, cursor, and modes. The flake
  reproducibly builds its pinned Zig source with a 256-row native scrollback
  ring, which is the recent in-memory tier.
- `BrowserTerminal` connects input, resize observation, primary-screen
  scrollback, and the WebSocket transport.
- Rows evicted from the native ring are encoded with their complete cell style
  data and transferred to a dedicated IndexedDB worker in 64-row pages. A
  bounded decoded-page LRU makes older pages available to the same smooth
  viewport animation without retaining the full transcript in JavaScript or
  WASM memory. Pending I/O, decoded pages, disk-maintenance work, and disk usage
  (64 MiB per live session) are capped; storage failure falls back to a bounded
  recent suffix without painting unavailable rows. The on-heap page index is
  independently capped at 8,192 entries so highly compressible blank history
  cannot trade a small disk footprint for unbounded metadata.
- An ordered VT event layer isolates line motion, autowrap, and explicit scroll
  commands across transport chunks. Emulator dirty rows provide exact full or
  partial regions, so repeated content can move while look-alike redraws remain
  still. Printable runs and repeated semantic scroll shapes are processed in
  bulk without rescanning the full grid for every line.
- The compositor keeps stable visual rows with independent spring position,
  target, and velocity. Canonical DOM reconciliation happens only for new
  terminal state; animation frames update motion styles without rebuilding row
  order. Superseded WebSocket updates defer and coalesce their full-grid
  snapshots until the next paint frame.
- DEC synchronized-output transactions paint atomically, with a bounded timeout
  fallback. Pending snapshots, semantic shifts, debug frames, and outgoing DOM
  rows are all capped for sustained or background-tab output.
- The Node server serves the application, validates `/terminal` WebSocket
  upgrades, and connects each accepted socket to one `node-pty` process. Binary
  frames carry PTY bytes; text frames carry bounded control messages. The
  browser acknowledges output only after the emulator processes it, allowing
  the server to pause and resume the PTY at a 64 KiB in-flight high-water mark
  so interrupt input remains responsive during unbounded output.
- Disconnect and shutdown paths terminate their PTYs and remove their
  ephemeral scrollback stores. Each live store holds a Web Lock, allowing a
  later terminal to distinguish active tabs from abandoned crash/reload data
  and sweep only the latter. Buffered output, incoming message size,
  dimensions, resident history, stored history, and concurrent sessions are
  bounded.

Appending `?debug=1` exposes a capped `window.__browserTtyDebug.frames` trace
and read-only scrollback statistics for E2E diagnostics; it is absent during
normal use.

## Intentional limits

- One terminal per page, with no tabs, splits, multiplexer, or saved sessions.
- Sessions are ephemeral. Reloading or disconnecting terminates the PTY; there
  is no reconnection, transcript persistence, or process persistence.
- This is a local process bridge, not an SSH client, shell sandbox, TLS
  terminator, or multi-user authorization service.
- The current core advertises `xterm-256color` and limits the grid to 256
  columns by 200 rows. Complete parity with every terminal extension is not a
  goal.
- Normal history is unavailable in the alternate screen. Typing or pasting
  while viewing primary-screen history returns to the live bottom.
- Text selection is supported, but application mouse-reporting protocols are
  not currently wired to the PTY.
