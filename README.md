# browser-tty

## Window-local browser zoom

Desktop launches, SSH launches, and the new-session actions use distinct
`browser-tty-<id>.localhost` hosts. Chromium/Helium key native browser zoom by
hostname, ignoring ports; distinct hosts keep terminal windows independent
from each other, browser-nvim, and other local apps. The browser resolves
`.localhost` to loopback without DNS or hosts-file changes. Listening addresses,
bearer authentication, and exact SSH ticket origin binding are unchanged.
Reload preserves a window's zoom. Use a new launch/new-session action for an
independent window; duplicating a URL shares its site's zoom. Legacy
`127.0.0.1` URLs remain usable but retain shared-host zoom. Public/reverse-proxy
URLs are not rewritten, and explicit origin allowlists are not expanded.
An explicit loopback-only allowlist redirects new window addresses back to
its permitted loopback URL, retaining shared zoom under that restrictive policy.

`browser-tty` is a focused terminal emulator for the browser. Each page owns one
real PTY session: there are no tabs, splits, panes, or session-management UI.

Scrolling is presentation animation, not stepped line movement or browser
container scrolling. The terminal core remains authoritative while retained DOM
rows move through fractional positions with an exact critically damped spring.
Rapid output retargets rows without discarding their momentum, and partial
scroll regions are clipped to their terminal margins. Manual wheel scrollback
uses the same animation. When `prefers-reduced-motion: reduce` is active, rows
snap directly to their targets instead.

Full-screen applications receive an independent scrollback history. Rows that
genuinely scroll off the full alternate screen—including history replayed when
an application such as Codex resumes—are retained by the same bounded,
disk-backed pager without entering the shell's primary history. Use
**Shift+wheel** to browse this terminal-owned history while ordinary wheel
events remain available to applications that enable mouse reporting. Clearing
history affects the active screen, and leaving the application restores the
untouched primary screen and its scrollback. Cursor-addressed redraws are not
recorded as history frames.

The packaged appearance data includes the monospace JetBrains Mono Nerd Font in
regular, bold, italic, and bold-italic faces. It is the default font preset, not
a renderer requirement. Common and contextual programming ligatures are shaped
inside compatible terminal style runs while their total advance remains fixed
to the terminal cell grid. No host font installation is required, and another
validated XDG font bundle can replace it.

Rendered `http://` and `https://` addresses are native links and open in a new
browser tab. Link detection spans terminal color and style changes, while
sentence punctuation outside an address remains ordinary selectable text.

## Keyboard control

Browser shortcuts are in control by default. Browser-tty neither prevents nor
forwards keydown combinations containing Ctrl, Alt, or Super/Meta, while
unmodified keys and Shift-only terminal input continue to reach the PTY.
Ctrl/Meta+C invokes the browser's copy command and copies selected terminal
output instead of sending an interrupt. Ctrl/Meta+V invokes the browser's paste
command and sends its text or images through the terminal paste path instead of
sending a raw Ctrl+V byte. These default copy and paste paths remove trailing
horizontal whitespace from every line, then remove the smallest leading
space/tab margin present on every nonblank line. Line boundaries, blank lines,
and indentation beyond that common margin are preserved; normalized text uses
LF line endings.

The terminal's right-click **Copy** and **Paste** actions use the same normalized
behavior. **Copy without formatting** and **Paste without formatting** preserve
the clipboard text without whitespace normalization. Safe bracketed-paste
framing still applies to both paste actions. **Choose appearance profile…**
opens the same live profile picker from that menu, including when only the
implicit **Default** profile is available.

Press **Ctrl+Shift+P** or use the status bar's **Enter passthrough** button
to enter terminal passthrough. Modified keys that reach the page are then
encoded for the PTY, so Ctrl+C sends an interrupt. Press the same shortcut
again or use the bar's **Exit passthrough** button to return to browser shortcut
mode. The single Enter/Exit control is always local and never reaches the PTY.
Passthrough is page-local and starts off after every reload, navigation, new
tab, and new terminal session.

Browser- or operating-system-reserved shortcuts that are never delivered to a
web page cannot be forwarded even in passthrough. AltGraph remains native
layout input rather than being treated as a Ctrl+Alt terminal shortcut.

## Status bar

A single fixed-height bar above the terminal keeps connection state, PID,
optional application title, transient paste feedback, the appearance selector,
and passthrough controls in one consistent row. The working directory appears
in the browser title instead of the bar. Status and control changes never float
over terminal output or change the terminal grid. Long session details are
truncated visually while their complete bounded value remains available to
assistive technology and as a tooltip. The terminal's right-click menu remains
contextual to the cell where it was opened and is the only intentional popup.

## Run

The flake supports `x86_64-linux` and `aarch64-linux`.

```sh
nix run .
```

The standalone server binds `127.0.0.1` on an OS-assigned port and prints the
selected address. Without `BROWSER_TTY_TOKEN`, this standalone mode deliberately
trusts local clients that can reach the exact listener, including access to
configured appearance assets; the desktop/user-service flow uses a random
capability instead. The packaged application launches the shell configured on
the current user account by default. To select another command or working
directory:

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

Set `PORT=3000` while developing if you want a stable address; otherwise the
server asks the OS for an available port.

```sh
npm test              # TypeScript and unit/integration tests
npm run test:e2e      # Production build and Playwright tests against a real PTY
nix flake check --print-build-logs
```

`nix flake check` performs the package build, unit suite, and production browser
E2E suite in the flake environment. The E2E suite uses a deterministic PTY
fixture and Chromium supplied by Nix. Every E2E invocation starts a fresh
test-only server on a dynamically allocated loopback port with private
temporary XDG directories; it never discovers, reuses, restarts, or stops an
installed browser-tty user service.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | HTTP and WebSocket listen address. |
| `PORT` | `0` | Listen port, from `0` through `65535`; `0` asks the OS for an available port. |
| `BROWSER_TTY_COMMAND` | Account-configured shell, then `$SHELL` or `/bin/sh` | Optional executable override launched for every connection. |
| `BROWSER_TTY_ARGS` | `[]` | JSON array of argument strings; it is not parsed by a shell. |
| `BROWSER_TTY_CWD` | Server working directory | Initial PTY working directory. |
| `BROWSER_TTY_ALLOWED_ORIGINS` | Exact local listen origin on loopback | Nonempty JSON array of canonical HTTP/HTTPS origins. Required off loopback. |
| `BROWSER_TTY_TOKEN` | Unset | Shared terminal-access token, 16–8192 UTF-8 bytes when set. Required off loopback. |
| `BROWSER_TTY_PUBLIC_DIR` | Bundled `dist/client` | Production web asset directory. The Nix package sets this automatically. |
| `BROWSER_TTY_RUNTIME_DIR` | Unset | Enables private endpoint discovery. Requires exactly `HOST=127.0.0.1` and `PORT=0`. |
| `BROWSER_TTY_CONFIG` | XDG discovery | Absolute configuration file applied above the ordinary XDG layers. |
| `BROWSER_TTY_CONFIG_ISOLATED` | `0` | Set to `1` to ignore HOME and XDG discovery; explicit and packaged inputs remain. |
| `BROWSER_TTY_DATA_DIRS` | `[]` | JSON array of absolute appearance-data roots at highest priority. |

### Appearance and XDG data

Preferences and reusable assets follow the XDG Base Directory split:

```text
$XDG_CONFIG_HOME/browser-tty/config.toml
$XDG_DATA_HOME/browser-tty/
  fonts/<preset>/font.toml
  backgrounds/<preset>/background.toml
  themes/<preset>/theme.toml
```

With the normal defaults these are `~/.config/browser-tty/config.toml` and
`~/.local/share/browser-tty`. System configuration is read from
`$XDG_CONFIG_DIRS` and system assets from `$XDG_DATA_DIRS`; user files take
precedence, and immutable assets shipped by the package are the final fallback.
On an ordinary gateway start, browser-tty creates the complete starter
configuration at the user path when no user, system, or explicit configuration
layer already exists. A newly created application directory is mode `0700` and
the file is mode `0600`. Publication is atomic and refuses to replace any path
that appears concurrently, so an existing configuration is never truncated or
reset. A failure to create or validate an eligible starter is a startup error
instead of silently continuing with settings that exist only in process memory.

The `config paths`, `config check`, and `config dump` inspection commands never
create files, including when their `--isolated` option is used. Gateway
creation is disabled by `BROWSER_TTY_CONFIG_ISOLATED=1` or an explicit
`BROWSER_TTY_CONFIG`. A system XDG layer also suppresses creation. The NixOS
module supplies `/etc/xdg/browser-tty/config.toml` only when
`services.browser-tty.settings` is explicitly set; when it is omitted, the
first user-service start creates the ordinary user starter instead. An explicit
`settings = { };` selects the canonical defaults as a declarative system layer
and therefore suppresses user-file creation. Deleting
the only ordinary XDG configuration leaves a running gateway on its last-good
settings and causes the starter to be recreated on the next ordinary gateway
start. If neither
`XDG_CONFIG_HOME` nor `HOME` identifies a writable user path, ordinary startup
requires an existing readable system configuration instead of silently using
compiled defaults.

The first registered bundle with a logical ID wins as a whole—files are never
merged between roots. Cache, state, and runtime directories are not used to
store these long-lived assets. Session sockets, capabilities, and clipboard
uploads remain private and ephemeral under `$XDG_RUNTIME_DIR`.

The configuration is strict, versioned TOML. Unknown keys, out-of-range values,
missing presets, and malformed assets reject the candidate instead of being
silently ignored:

```toml
version = 3

[terminal.font]
preset = "jetbrains-mono-nerd"
size = 14
line_height = 1.4
features = ["liga", "calt"]

[appearance]
default_profile = "waves"
theme = "default"

[appearance.background]
preset = "solid"
shade = 0.55
fps = 30
render_scale = 0.75

[appearance.profiles.waves]
label = "Canvas waves"

[appearance.profiles.waves.background]
shade = 0.62
fps = 30
render_scale = 0.75

[appearance.profiles.waves.background.program]
backend = "canvas2d"
code = '''
export default ({ canvas, context, backend, theme }) => {
  let motionAllowed = true;

  return {
    resize({ width, height }) {
      // canvas.width and canvas.height have already been updated.
    },
    frame({ time, delta, frame }) {
      const phase = motionAllowed ? time : 0;
      const gradient = context.createLinearGradient(0, 0, canvas.width, canvas.height);
      gradient.addColorStop(0, theme.background);
      gradient.addColorStop(1, theme.palette[Math.floor(phase) % 16]);
      context.fillStyle = gradient;
      context.fillRect(0, 0, canvas.width, canvas.height);
    },
    motion({ allowed }) {
      motionAllowed = allowed;
    },
    dispose() {},
  };
};
'''
```

Typography is global because changing font metrics can resize a PTY. Each of up
to 32 named profiles instead inherits the base `appearance.theme` and
`appearance.background` leaves and may override either one. A visible
**Appearance** selector in the status bar changes the current terminal session
without replacing
its page, WebSocket, PTY, or scrollback; switching a profile never sends a PTY
resize. Press `Ctrl+Alt+Shift+A` in browser-shortcut mode to open the selector
or choose **Choose appearance profile…** from the terminal's right-click menu;
`Escape` returns to terminal input. The choice is retained only as a
bounded `{ sessionId, profileId }` record in `sessionStorage`: gateway
reconnections and a reload of that same PTY restore it, while copied or newly
opened sessions start from `default_profile`. Removing the active profile on a
hot reload falls back to the newly configured default. Version 1 configuration
files remain supported as one implicit, static `default` profile, and version 2
files remain supported for named static profiles. `config dump` emits the
canonical version 3 form. To migrate a version 1 or 2 configuration that
selected an Aurora/procedural background, replace that preset with profile-local
version 3 program source. Remove any old user or system procedural background
manifest directories as well; executable background manifests are deliberately
rejected, and those former renderer presets and their baked-in scene are no
longer packaged.

The only packaged presets are font `jetbrains-mono-nerd`, theme `default`, and
background `solid`. Image and video bundles remain available as user or system
XDG data. No executable appearance profile or scene is built in: when no
profiles are configured, the single implicit `default` profile uses the solid
background.

`shade` controls the opacity of the terminal-colored readability layer over any
background; glyphs, the cursor, selections, and explicit ANSI cell backgrounds
remain opaque. Selection colors invert the selected theme's own foreground and
background, retaining its text contrast over moving media. `fps` limits the
host-issued `frame` callbacks to 1–60 per second, and `render_scale` sets the
host-managed backing resolution from 0.25–1 times the bounded device resolution.
Browser-tty sizes that canvas to at most 4096 pixels per dimension and 4,194,304
total pixels. Each profile may override those inherited base values. Reduced
motion reports the disabled state and leaves the host scheduler at its initial
time-zero frame; hidden or BFCache pages suspend host-issued callbacks and
native video. Profile switches and replacements release superseded
timers, media, realms, and rendering contexts. Images and posters are decoded
before an atomic swap and limited to
8192 pixels per dimension and 16,777,216 decoded pixels. The server inspects
image dimensions before publishing an asset, bounds compressed images to 32
MiB, and rejects animated raster variants; use native video when motion is
intended. Videos use the browser's native muted, looping playback, validate
metadata before decoded playback, recheck adaptive dimension changes at runtime,
and support an optional poster. Preparation
is cancelled when a newer choice wins and times out after ten seconds without
disturbing the last-good appearance.

#### Programmable backgrounds

A version 3 profile can select exactly one inline program instead of a
background `preset`. `backend` is explicit—`canvas2d`, `webgl2`, or `webgpu`—so
code can rely on receiving the corresponding rendering `context`; browser-tty
does not rewrite shaders or silently choose another API. `code` is a
self-contained ES module whose default export is a factory. The factory
receives `{ canvas, context, backend, theme }`, where `theme` is a frozen color
snapshot, and may return `resize`, `frame`, `motion`, and `dispose` hooks. The
resize payload includes backing and CSS dimensions, device-pixel ratio, and
render scale; frame timing is in seconds. Hooks may be synchronous or async,
but slow work is coalesced rather than queued without bound.

Each program body is limited to 128 KiB of UTF-8 source, each complete
configuration file is limited to 256 KiB, and the normalized catalog delivered
to a browser is limited to 512 KiB across all profiles. Source edits participate
in the same validated hot reload as the rest of the appearance configuration:
a candidate is prepared before an atomic swap, and a syntax, initialization, or
rendering failure during preparation leaves the last-good appearance active; a
later active-program failure falls back to the selected theme's solid
background.
Switching profiles from the status bar replaces only the theme and background
for that terminal session; it keeps the page, PTY, transport, focus, and
scrollback. On replacement, browser-tty requests the program's `dispose` hook
and keeps its hidden iframe connected for up to 250 ms so asynchronous cleanup
can acknowledge before the realm is removed. Disposal during page unload or a
browser crash is necessarily best-effort.

Program source is trusted local configuration, and the catalog delivers that
source to every client authorized to open the terminal, so it must never contain
secrets. It does not execute in the terminal page: each program runs in a
script-only sandboxed iframe with an opaque origin and restrictive child and
parent Content Security Policies. That prevents it from reading the terminal
DOM or capability, accessing parent cookies or storage, loading ordinary
external or relative modules and resources, creating workers, or navigating
itself or the parent. Common outbound browser APIs are also disabled in the
bootstrap.

This isolation is defense-in-depth for trusted appearance code, not a network
or resource-confinement boundary. Browser features can evolve or bypass CSP,
and a module can self-schedule work, resize or create rendering resources, and
consume excessive CPU or GPU time. The `fps`, motion, and size controls govern
browser-tty's own callbacks and canvas sizing; they cannot police deliberately
hostile code.

A custom font preset contains four WOFF2 faces:

```toml
# $XDG_DATA_HOME/browser-tty/fonts/my-font/font.toml
version = 1

[faces]
regular = "regular.woff2"
bold = "bold.woff2"
italic = "italic.woff2"
bold_italic = "bold-italic.woff2"
```

An image or video background uses a similarly local bundle manifest:

```toml
# $XDG_DATA_HOME/browser-tty/backgrounds/my-background/background.toml
version = 1
type = "image" # or "video"
file = "background.webp" # WebM or MP4 for video
# poster = "poster.webp"  # optional for video
```

Static PNG, JPEG, WebP, and GIF images are accepted. Animated PNG, WebP, and
multi-frame GIF files are rejected so reduced-motion and suspended pages cannot
keep hidden image animation alive. AVIF is currently rejected because bounding
its coded intermediate surfaces requires a complete AV1 item parser; use PNG,
JPEG, WebP, or a video instead. Asset references must be safe
relative paths inside the bundle's lexical manifest tree; symlinks may resolve
to immutable package or Nix store files. Remote URLs, HTML, JavaScript,
directory traversal, and shader source are not accepted by asset manifests;
executable source belongs only in a version 3 profile's inline `program` table.
Theme manifests provide foreground, background, cursor, muted, and border RGB
colors plus exactly 16 palette RGB colors; the packaged
[`theme.toml`](nix/appearance-assets/themes/default/theme.toml) is a template.

The server watches configuration and asset directories, validates and preloads
a complete candidate, then publishes it atomically. A bad edit leaves the last
good appearance and its verified asset bytes active. Successful font changes
remeasure the existing terminal and send a PTY resize only when the grid really
changes. Static and programmable profile changes update only the theme and
background and never resize the PTY; the page, WebSocket, PTY process, focus,
and scrollback stay intact.

Use the built-in inspection commands before or after an edit:

```sh
browser-tty config paths
browser-tty config check
browser-tty config dump
browser-tty config check --config /absolute/path/config.toml
browser-tty config check --isolated --config /absolute/path/config.toml \
  --data-dir /absolute/path/browser-tty
```

Each command also accepts `--json`. `--config` is an explicit highest-priority
layer; combine it with `--isolated` when no ordinary XDG files should be read.

The child process inherits the server environment after all `BROWSER_TTY_*`
variables are removed. Its `TERM` is forced to `xterm-256color` and
`COLORTERM=truecolor` advertises exact 24-bit color support.

### Clipboard images

Paste a PNG, JPEG, GIF, or WebP with Ctrl/Meta+V or the terminal's right-click
**Paste** action. Browser-tty saves the image in a private mode-`0700` directory
owned by that terminal session, creates the image with mode `0600`, and pastes
its shell-quoted path into the PTY. Text precedes image
paths when a clipboard contains both, and the combined value is delivered as
one bracketed paste when the application enables that protocol.

Uploads use the terminal's already-authenticated WebSocket and stream with
per-chunk acknowledgements. They are limited to 8 MiB per image, 16 images and
64 MiB per session, and time out when abandoned. Unsupported or malformed
content is rejected. All saved and partial images are removed when the page,
PTY, or session closes. A gateway replacement leaves them with the still-live
session worker.

### Opening another terminal

Right-click the terminal and select **Open new session in new tab** to create
an independent PTY immediately. **Copy new session address** provides the same
flow through the clipboard when the destination is elsewhere. Neither action
attaches to or exposes the originating terminal, but the independent PTY starts
in the originating session's current working directory. Their address expires
after 30 seconds and works once, so copying the ordinary clean address or
reusing an old new-session address cannot silently acquire terminal access.

The browser tab title is the foreground PTY process's current directory name,
uses `~` for its home directory, and refreshes after terminal activity or a
gateway reconnection.

### SSH-tunneled remote access

For personal access from another computer, install the package on both
machines and connect through an existing SSH login:

```sh
browser-tty-connect user@workstation.example
```

Use ordinary `~/.ssh/config` entries for identities, nondefault ports, and
`ProxyJump`. A local SSH agent can authenticate the connection normally, but
browser-tty explicitly disables forwarding that agent to the destination.

The command authenticates with the system OpenSSH client, asks the remote
user's private browser-tty service for a single-use launch ticket, forwards the
remote loopback listener to the same numeric port on local loopback, and opens
the authenticated local address in the default browser. It remains in the
foreground for the lifetime of the tunnel; press Ctrl+C to disconnect. The
command exits with a clear error if that local port is already occupied.

No browser-tty port is exposed on the remote network by this mode. HTTP and
WebSocket traffic cross the encrypted SSH connection, while the gateway
continues to listen only on `127.0.0.1` at its kernel-selected port. The
long-lived gateway token and startup nonce never leave the remote host and are
never emitted through SSH or returned to the browser; only a bounded,
short-lived, single-use ticket crosses SSH and reaches the browser fragment.
The local opener receives only the path of an owner-only bootstrap file, not
that ticket; the file remains inside the private tunnel directory until the
tunnel closes and is then removed with the OpenSSH control socket.
`browser-tty-remote-launch` is the internal machine-readable SSH helper and is
not an address or credential to save or invoke as an interactive shell.

The destination must already accept SSH connections, and the destination's
SSH account must be the Unix user whose browser-tty service and shell should be
used. The browser-tty package and NixOS module do not enable `sshd`, open a
firewall port, install SSH keys, or add a browser-level user database. Everyone
who authenticates as the same destination account receives that account's
shell authority; this is personal remote access, not multi-user isolation.

### Direct external binding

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
the terminal WebSocket. The bearer token is encoded into a WebSocket subprotocol
rather than its request URL or a cookie, so ordinary HTTP access logs do not
contain it. For fonts and background media, the page exchanges that bearer once
for a derived, host-only, HttpOnly, same-site cookie scoped to the appearance API;
HTTPS-facing origins also mark it `Secure`. This protects inactive profile assets
without exposing the bearer to media URLs or page JavaScript. The server validates
origin, host, token, and initial grid size before spawning a process. The token is
not a general user/account system. Use independent proxy authentication and
isolation where the deployment requires them.

For loopback use, open the exact origin printed by the server. Accessing the
same listener through a different hostname requires an explicit
`BROWSER_TTY_ALLOWED_ORIGINS` value.

## Desktop launcher

Install the flake package into your user profile:

```sh
nix profile install .
systemctl --user daemon-reload
browser-tty-launch
```

The package installs `browser-tty-launch`, `browser-tty-connect`, the private
`browser-tty-remote-launch` SSH helper, `browser-tty-stop`,
`share/applications/browser-tty.desktop`, and systemd user units. Desktop
environments expose the entry as **Browser Terminal**. Starting it is
idempotent: the launcher asks the user manager to start `browser-tty.service`,
waits for a healthy endpoint, and opens it with `xdg-open`. An already-running
service is reused. Restarting only the gateway preserves live terminals. Use
the full-stop command when the listener, gateway, and every PTY should end:

```sh
systemctl --user status browser-tty.service
browser-tty-stop
```

Startup errors are written to stderr and sent through `notify-send` when a
desktop notification service is available. Set `BROWSER_TTY_OPEN_COMMAND` to
an alternative browser-opening executable if needed.

### NixOS module

Import the flake module into a NixOS configuration. It installs the desktop
application and declares an on-demand systemd **user** service; it does not run
shells as a system daemon or start them automatically at boot.

```nix
{
  inputs.browser-tty.url = "github:hermetic-foundation/browser-tty";

  outputs = { nixpkgs, browser-tty, ... }: {
    nixosConfigurations.workstation = nixpkgs.lib.nixosSystem {
      system = "x86_64-linux";
      modules = [
        browser-tty.nixosModules.default
        {
          services.browser-tty = {
            enable = true;
            workingDirectory = "%h";
            settings = {
              version = 3;
              terminal.font.size = 15;
              appearance = {
                default_profile = "canvas";
                profiles.canvas = {
                  label = "My canvas background";
                  background = {
                    shade = 0.62;
                    fps = 30;
                    render_scale = 0.75;
                    program = {
                      backend = "canvas2d";
                      code = builtins.readFile ./background.js;
                    };
                  };
                };
              };
            };
          };
        }
      ];
    };
  };
}
```

When set, `settings` is a closed, typed Nix form of the same TOML schema and
becomes the system XDG layer at `/etc/xdg/browser-tty/config.toml`; a user's
configuration still wins. Leave `settings` unset to have the first service
start create `~/.config/browser-tty/config.toml` instead. If you later move from
the generated user file to declarative module settings, remove that user file
so it does not override the new system layer. Setting `settings = { };`
explicitly installs the canonical defaults as that system layer.
`builtins.readFile` embeds the self-contained ES module into the generated TOML
configuration; changing `background.js` and rebuilding activates it through the
normal hot-reload path. Custom image/video media, themes, and fonts remain
available through `assetPackages`, whose packages expose bundles below
`share/browser-tty`; those bundles are discovered through the stable system
profile without embedding their store paths in the service. `openCommand`
defaults to the flake's `xdg-open` path. After applying the configuration, log
into a new graphical session so it has the configured session environment,
then select the desktop entry or run `browser-tty-launch`.

The same ordinary NixOS rebuild installs or updates
`browser-tty-connect` and its remote helper through `package` and reloads the
existing user service when that package changes. Remote access introduces no
declarative secret, listener, firewall, or SSH-daemon option; runtime
gateway credentials remain generated under the user's private runtime
directory. The service does not generate or rewrite `PATH`; the gateway and new
terminal sessions inherit it from the user's systemd manager unchanged. New
terminals launch the shell configured for that user account unless `command` is
set explicitly. As with any terminal, a shell process that was already running
before the rebuild retains its existing environment.

### Discovery and local security

The user service starts a small supervisor which lets the kernel choose a free
`127.0.0.1` port for the first gateway. Package and unit updates replace the
supervisor through a managed handoff whose private recovery document survives
the restart. Explicit gateway reloads use the same endpoint. Both paths
preserve the port and browser capability, so loaded pages reconnect to the same
origin without a fixed port. The gateway creates
`$XDG_RUNTIME_DIR/browser-tty` with mode `0700`, holds an exclusive service
lock, and atomically replaces a mode-`0600` `endpoint.json` after listening.
The document contains the loopback address, port, gateway PID, random startup
nonce, and a 256-bit URL-safe token. An explicit service restart preserves that
endpoint so loaded clients recover; stopping and later starting the service
removes the runtime directory and creates fresh credentials.

The launcher rejects malformed, oversized, non-private, wrong-owner, stale-PID,
or unhealthy endpoint state. Its health probe must present both the token and
startup nonce. Browser URLs receive the token only in the fragment; client code
immediately removes that fragment from history, keeps it in session storage,
and authenticates the WebSocket through its subprotocol header. WebSocket
upgrades additionally require an exact same-origin `Origin` and matching
`Host`, preventing DNS-rebinding access. Application HTML and health responses
use `Cache-Control: no-store`.

The explicit new-session actions exchange the current tab's credential for a
random 256-bit ticket. Only its digest remains in the gateway; the ticket
expires after 30 seconds, is consumed atomically once, and is accepted only
from the exact gateway origin. Ticket storage is bounded, and the fragment is
removed before the new tab opens its WebSocket. The long-lived gateway
credential is never placed on the clipboard or in a new tab's address.
The source PTY reports its kernel-observed working directory over its private,
capability-authenticated worker socket. Redemption exchanges that directory for
a second short-lived, single-use opaque launch token, so neither a filesystem
path nor the source session capability is accepted from the browser URL.

SSH remote launch uses a separate ticket namespace. The remote helper reads the
mode-`0600` discovery document as the authenticated Unix user and presents its
token and startup nonce only to a private loopback mint endpoint. It emits one
strict, bounded JSON response through SSH containing the loopback port and
remote-launch ticket. The gateway retains only the ticket digest. Redemption at
that exact loopback origin exchanges it for a distinct, short-lived, one-use
launch capability; the WebSocket consumes that capability when it creates the
terminal. The browser receives only scoped HttpOnly appearance cookies, never
the gateway bearer. No endpoint token, nonce, ticket, launch capability, or
generated cookie is embedded in the Nix store or systemd unit.

The endpoint file is intentionally a capability: any process already running
as the same Unix user can read that user's files and control that user's shell.
Other users cannot traverse the private runtime directory. The endpoint file
is removed during gateway shutdown. A mode-`0600` recovery document is retained
only inside the systemd-managed runtime directory across a restart; systemd
removes that directory on a true stop. Stale locks and discovery documents are
recovered only after their recorded process is no longer alive. The service
never binds `0.0.0.0`, `[::]`, or a fixed port in desktop mode.

Each terminal has a separate 256-bit capability. A private per-session worker
owns the PTY, bounded replay state, resize/input state, and clipboard images
through gateway replacements. Browser input and worker output use monotonic
byte offsets and absolute acknowledgements, so reconnects discard overlap and
replay only missing bytes. Resume requests require the exact page origin and
are authenticated again by the worker over a mode-`0600` Unix socket in a
private mode-`0700` IPC directory. A wrong session/capability pair cannot
attach to another PTY.

Reconnect capabilities travel in the WebSocket protocol header, and worker
authentication uses an Authorization header; neither puts the secret in a URL.
For seamless upgrades, the gateway recognizes the old query-credential form
only when an already-loaded legacy page resumes an existing session, and uses
that same legacy form solely for its private connection to the corresponding
old worker. A header-authenticated resume also retries the private worker once
after a legacy worker rejects it. The inverse handoff is supported as well: if
the browser's header handshake is rejected before opening, a current page
retries once with the legacy form, and a current worker accepts it from an
older gateway on its private Unix socket. Normal connections and reconnects
remain header-only; the compatibility path is used only across that version
boundary.

Closing a page or losing its connection starts a 30-second reconnect grace
period in the session worker. A successful reconnect cancels that deadline;
otherwise the worker terminates the terminal and cleans up its resources.
Gateway replacements preserve this deadline. Server WebSocket pings detect
unreachable clients within approximately 20 seconds, after which the same
30-second grace period applies. `browser-tty-stop` stops the session target and
gateway; logout or user-manager shutdown also tears
down the transient session units.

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
- The replaceable Node gateway serves the application, validates `/terminal`
  upgrades, and proxies each page to an independently managed session worker.
  The worker owns `node-pty`, a bounded 4 MiB replay tier, and flow control.
  Sequenced binary frames carry PTY/input bytes; text frames carry bounded
  controls and absolute acknowledgements. The worker pauses the PTY while
  unacknowledged output is high, so disconnects cannot create an unbounded log.
- Page closure and intentional full shutdown terminate their PTYs and remove
  their ephemeral scrollback stores. Gateway restart only detaches them. Each
  live store holds a Web Lock, allowing a
  later terminal to distinguish active tabs from abandoned crash/reload data
  and sweep only the latter. Buffered output, incoming message size,
  dimensions, resident history, and stored history are bounded. Browser-tty
  imposes no numeric session quota; new sessions continue until the host cannot
  allocate another PTY or process.

Appending `?debug=1` exposes a capped `window.__browserTtyDebug.frames` trace
and read-only scrollback statistics for E2E diagnostics; it is absent during
normal use.

## Intentional limits

- One terminal per page, with no tabs, splits, multiplexer, or saved sessions.
- Sessions are ephemeral but tolerate gateway replacement. Closing or
  reloading the owning page terminates the PTY; there is no named-session UI or
  persistence across logout and intentional full shutdown.
- The browser application is not an SSH implementation, shell sandbox, TLS
  terminator, or multi-user authorization service. The personal remote-access
  command delegates authentication and transport to the system OpenSSH client.
- The current core advertises `xterm-256color` plus `COLORTERM=truecolor` and
  limits the grid to 256 columns by 200 rows. Complete parity with every
  terminal extension is not a goal.
- Normal history is unavailable in the alternate screen. Typing or pasting
  while viewing primary-screen history returns to the live bottom.
- Text selection is supported, but application mouse-reporting protocols are
  not currently wired to the PTY.
