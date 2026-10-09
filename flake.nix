{
  description = "A focused in-browser terminal with continuous smooth scrolling";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    wterm = {
      url = "github:vercel-labs/wterm/4e353e7dee49dbd43dec69a6a37c37a3e3ba902c";
      flake = false;
    };
  };

  outputs = { self, nixpkgs, wterm }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
      mkWtermWasm = pkgs:
        pkgs.stdenvNoCC.mkDerivation {
          pname = "browser-tty-wterm-wasm";
          version = "4e353e7";
          src = wterm;
          patches = [
            ./nix/wterm-hot-scrollback.patch
            ./nix/wterm-alternate-scrollback.patch
            ./nix/wterm-keyboard-protocol.patch
            ./nix/wterm-truecolor.patch
            ./nix/wterm-default-colors.patch
          ];
          nativeBuildInputs = [ pkgs.zig_0_16 ];
          strictDeps = true;
          dontConfigure = true;
          buildPhase = ''
            runHook preBuild
            export ZIG_GLOBAL_CACHE_DIR="$TMPDIR/zig-global-cache"
            export ZIG_LOCAL_CACHE_DIR="$TMPDIR/zig-local-cache"
            zig build -j"$NIX_BUILD_CORES" test
            zig build -j"$NIX_BUILD_CORES" -Doptimize=ReleaseSmall
            runHook postBuild
          '';
          installPhase = ''
            runHook preInstall
            install -Dm444 zig-out/bin/wterm.wasm "$out/wterm.wasm"
            runHook postInstall
          '';
        };
      mkTerminalFonts = pkgs:
        pkgs.stdenvNoCC.mkDerivation {
          pname = "browser-tty-terminal-fonts";
          version = "3.5.0";
          dontUnpack = true;
          nativeBuildInputs = [ pkgs.woff2 ];
          buildPhase = ''
            runHook preBuild
            for style in Regular Bold Italic BoldItalic; do
              cp ${pkgs.nerd-fonts.jetbrains-mono}/share/fonts/truetype/NerdFonts/JetBrainsMono/JetBrainsMonoNerdFontMono-$style.ttf \
                JetBrainsMonoNerdFontMono-$style.ttf
              woff2_compress JetBrainsMonoNerdFontMono-$style.ttf
            done
            runHook postBuild
          '';
          installPhase = ''
            runHook preInstall
            mkdir -p $out
            install -m444 JetBrainsMonoNerdFontMono-*.woff2 $out/
            runHook postInstall
          '';
        };
      mkAppearanceAssets = pkgs: terminalFonts:
        pkgs.stdenvNoCC.mkDerivation {
          pname = "browser-tty-appearance-assets";
          version = "0.1.0";
          dontUnpack = true;
          installPhase = ''
            runHook preInstall
            mkdir -p "$out/share/browser-tty"
            cp -r ${./nix/appearance-assets}/. "$out/share/browser-tty/"
            chmod -R u+w "$out/share/browser-tty"
            fontDir="$out/share/browser-tty/fonts/jetbrains-mono-nerd"
            install -Dm444 \
              ${terminalFonts}/JetBrainsMonoNerdFontMono-Regular.woff2 \
              "$fontDir/regular.woff2"
            install -Dm444 \
              ${terminalFonts}/JetBrainsMonoNerdFontMono-Bold.woff2 \
              "$fontDir/bold.woff2"
            install -Dm444 \
              ${terminalFonts}/JetBrainsMonoNerdFontMono-Italic.woff2 \
              "$fontDir/italic.woff2"
            install -Dm444 \
              ${terminalFonts}/JetBrainsMonoNerdFontMono-BoldItalic.woff2 \
              "$fontDir/bold-italic.woff2"
            runHook postInstall
          '';
        };
    in {
      nixosModules.default = { lib, pkgs, ... }: {
        imports = [ ./nix/module.nix ];
        services.browser-tty.package = lib.mkDefault
          self.packages.${pkgs.stdenv.hostPlatform.system}.default;
      };

      packages = forAllSystems (system:
        let
          pkgs = import nixpkgs { inherit system; };
          nodejs = pkgs.nodejs_24;
          runtimeNodejs = pkgs.nodejs-slim_24;
          wtermWasm = mkWtermWasm pkgs;
          terminalFonts = mkTerminalFonts pkgs;
          appearanceAssets = mkAppearanceAssets pkgs terminalFonts;
          nodeModules = pkgs.importNpmLock.buildNodeModules {
            npmRoot = ./.;
            inherit nodejs;
          };
          runtimeNodeModules = pkgs.importNpmLock.buildNodeModules {
            npmRoot = ./.;
            inherit nodejs;
            package = {
              name = "browser-tty-runtime";
              version = "0.1.0";
              dependencies = {
                node-pty = "1.1.0";
              };
            };
            derivationArgs = {
              pname = "browser-tty-runtime-node-modules";
              npmFlags = [ "--omit=dev" ];
            };
          };
          browser-tty = pkgs.stdenvNoCC.mkDerivation {
            pname = "browser-tty";
            version = "0.1.0";
            src = ./.;
            nativeBuildInputs = [ nodejs pkgs.makeWrapper pkgs.desktop-file-utils ];
            BROWSER_TTY_WTERM_WASM = "${wtermWasm}/wterm.wasm";
            configurePhase = ''
              runHook preConfigure
              ln -s ${nodeModules}/node_modules node_modules
              runHook postConfigure
            '';
            buildPhase = ''
              runHook preBuild
              export GOMAXPROCS="$NIX_BUILD_CORES"
              # importNpmLock's node_modules output is immutable, so its
              # /usr/bin/env shebangs cannot be patched after linking it here.
              # Invoke Vite through the selected Node interpreter and esbuild
              # through either its JavaScript or native entry point. Different
              # importNpmLock releases expose different esbuild forms.
              node node_modules/vite/bin/vite.js build
              run_esbuild() {
                if test "$(head -c 2 node_modules/esbuild/bin/esbuild)" = '#!'; then
                  node node_modules/esbuild/bin/esbuild "$@"
                else
                  node_modules/esbuild/bin/esbuild "$@"
                fi
              }
              run_esbuild server/index.ts \
                --bundle --platform=node --format=esm --minify \
                --legal-comments=none --external:node-pty --external:vite \
                --banner:js="import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" \
                --outfile=dist/server/index.js
              run_esbuild server/worker-main.ts \
                --bundle --platform=node --format=esm --minify \
                --legal-comments=none --external:node-pty \
                --banner:js="import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" \
                --outfile=dist/server/worker-main.js
              run_esbuild launcher/index.ts \
                --bundle --platform=node --format=esm --minify \
                --legal-comments=none --outfile=dist/launcher/index.js
              run_esbuild launcher/worker-launcher.ts \
                --bundle --platform=node --format=esm --minify \
                --legal-comments=none --outfile=dist/launcher/worker-launcher.js
              run_esbuild launcher/gateway-supervisor.ts \
                --bundle --platform=node --format=esm --minify \
                --legal-comments=none --outfile=dist/launcher/gateway-supervisor.js
              run_esbuild launcher/remote-launch.ts \
                --bundle --platform=node --format=esm --minify \
                --legal-comments=none --outfile=dist/launcher/remote-launch.js
              run_esbuild launcher/ssh-connect.ts \
                --bundle --platform=node --format=esm --minify \
                --legal-comments=none --outfile=dist/launcher/ssh-connect.js
              cmp "$BROWSER_TTY_WTERM_WASM" dist/client/wterm.wasm
              runHook postBuild
            '';
            installPhase = ''
              runHook preInstall
              mkdir -p $out/bin $out/lib/browser-tty $out/share/applications $out/share/systemd/user
              cp -r dist package.json $out/lib/browser-tty/
              cp -r ${appearanceAssets}/share/browser-tty $out/share/
              ln -s ${runtimeNodeModules}/node_modules $out/lib/browser-tty/node_modules
              makeWrapper ${runtimeNodejs}/bin/node $out/bin/browser-tty \
                --add-flags "$out/lib/browser-tty/dist/server/index.js" \
                --set NODE_ENV production \
                --set-default BROWSER_TTY_WORKER_LAUNCHER "$out/bin/browser-tty-worker-launch" \
                --set-default BROWSER_TTY_WORKER_COMMAND "$out/bin/browser-tty-worker" \
                --set BROWSER_TTY_PUBLIC_DIR "$out/lib/browser-tty/dist/client" \
                --set-default BROWSER_TTY_BUILTIN_DATA_ROOT "$out/share/browser-tty"
              makeWrapper ${runtimeNodejs}/bin/node $out/bin/browser-tty-supervisor \
                --add-flags "$out/lib/browser-tty/dist/launcher/gateway-supervisor.js"
              makeWrapper ${runtimeNodejs}/bin/node $out/bin/browser-tty-launch \
                --add-flags "$out/lib/browser-tty/dist/launcher/index.js" \
                --set-default BROWSER_TTY_SYSTEMCTL ${pkgs.systemd}/bin/systemctl \
                --set-default BROWSER_TTY_OPEN_COMMAND ${pkgs.xdg-utils}/bin/xdg-open \
                --set-default BROWSER_TTY_NOTIFY_COMMAND ${pkgs.libnotify}/bin/notify-send
              makeWrapper ${runtimeNodejs}/bin/node $out/bin/browser-tty-remote-launch \
                --add-flags "$out/lib/browser-tty/dist/launcher/remote-launch.js" \
                --unset NODE_DEBUG \
                --set-default BROWSER_TTY_SYSTEMCTL ${pkgs.systemd}/bin/systemctl
              makeWrapper ${runtimeNodejs}/bin/node $out/bin/browser-tty-connect \
                --add-flags "$out/lib/browser-tty/dist/launcher/ssh-connect.js" \
                --unset NODE_DEBUG \
                --set-default BROWSER_TTY_SSH_COMMAND ${pkgs.openssh}/bin/ssh \
                --set-default BROWSER_TTY_OPEN_COMMAND ${pkgs.xdg-utils}/bin/xdg-open \
                --set-default BROWSER_TTY_REMOTE_LAUNCH_COMMAND browser-tty-remote-launch
              makeWrapper ${runtimeNodejs}/bin/node $out/bin/browser-tty-worker \
                --add-flags "$out/lib/browser-tty/dist/server/worker-main.js" \
                --set NODE_ENV production
              makeWrapper ${runtimeNodejs}/bin/node $out/bin/browser-tty-worker-launch \
                --add-flags "$out/lib/browser-tty/dist/launcher/worker-launcher.js" \
                --set-default BROWSER_TTY_SYSTEMD_RUN ${pkgs.systemd}/bin/systemd-run \
                --set-default BROWSER_TTY_SYSTEMCTL ${pkgs.systemd}/bin/systemctl \
                --set-default BROWSER_TTY_WORKER_COMMAND "$out/bin/browser-tty-worker"
              substitute nix/browser-tty-stop.in $out/bin/browser-tty-stop \
                --replace-fail @systemctl@ ${pkgs.systemd}/bin/systemctl
              chmod 0555 $out/bin/browser-tty-stop
              install -Dm444 nix/browser-tty.desktop \
                $out/share/applications/browser-tty.desktop
              substitute nix/browser-tty.service.in \
                $out/share/systemd/user/browser-tty.service \
                --replace-fail @browser_tty@ "$out" \
                --replace-fail @kill@ ${pkgs.coreutils}/bin/kill
              install -Dm444 nix/browser-tty-sessions.target \
                $out/share/systemd/user/browser-tty-sessions.target
              desktop-file-validate $out/share/applications/browser-tty.desktop
              for command in \
                browser-tty-connect \
                browser-tty-launch \
                browser-tty-remote-launch \
                browser-tty-stop
              do
                test -x "$out/bin/$command"
              done
              grep -Fx 'unset NODE_DEBUG' $out/bin/browser-tty-connect
              grep -Fx 'unset NODE_DEBUG' $out/bin/browser-tty-remote-launch
              grep -Fx 'Environment=HOST=127.0.0.1' \
                "$out/share/systemd/user/browser-tty.service"
              grep -Fx 'Environment=PORT=0' \
                "$out/share/systemd/user/browser-tty.service"
              ! grep -F 'BROWSER_TTY_TOKEN' \
                "$out/share/systemd/user/browser-tty.service"
              runHook postInstall
            '';
          };
        in {
          default = browser-tty;
          appearance-assets = appearanceAssets;
          wterm-wasm = wtermWasm;
        });

      checks = forAllSystems (system:
        let
          pkgs = import nixpkgs { inherit system; };
          nodejs = pkgs.nodejs_24;
          wtermWasm = mkWtermWasm pkgs;
          terminalFonts = mkTerminalFonts pkgs;
          appearanceAssets = mkAppearanceAssets pkgs terminalFonts;
          profileAppearanceAsset = pkgs.writeTextDir
            "share/browser-tty/backgrounds/profile-solid/background.toml"
            ''
              version = 1
              type = "solid"
              color = "#102030"
            '';
          profileProgramCode = ''
            export default function ({ canvas, context, theme }) {
              return {
                frame() {
                  context.fillStyle = theme.background;
                  context.fillRect(0, 0, canvas.width, canvas.height);
                },
              };
            }
          '';
          appearanceProfile = pkgs.buildEnv {
            name = "browser-tty-appearance-profile";
            paths = [
              self.packages.${system}.default
              profileAppearanceAsset
            ];
            pathsToLink = [ "/share/browser-tty" ];
            ignoreCollisions = true;
          };
          evaluatedModule = settings:
            nixpkgs.lib.nixosSystem {
              inherit system;
              modules = [
                self.nixosModules.default
                {
                  system.stateVersion = "26.05";
                  services.browser-tty = {
                    enable = true;
                    inherit settings;
                  };
                }
              ];
          };
          evaluatedModuleConfig = settings:
            (evaluatedModule settings)
              .config.environment.etc."xdg/browser-tty/config.toml".source;
          moduleWithoutSettings = nixpkgs.lib.nixosSystem {
            inherit system;
            modules = [
              self.nixosModules.default
              {
                system.stateVersion = "26.05";
                services.browser-tty.enable = true;
              }
            ];
          };
          omittedModuleHasAppearanceConfig = builtins.hasAttr
            "xdg/browser-tty/config.toml"
            moduleWithoutSettings.config.environment.etc;
          defaultModuleService =
            moduleWithoutSettings.config.systemd.user.services.browser-tty;
          defaultModuleServiceEnvironment = defaultModuleService.environment;
          defaultModuleOpensNoFirewallPorts =
            moduleWithoutSettings.config.networking.firewall.allowedTCPPorts == [ ]
            && moduleWithoutSettings.config.networking.firewall.allowedUDPPorts == [ ];
          legacyModuleAppearanceConfig = evaluatedModuleConfig {
            version = 1;
            terminal.font.size = 13;
            appearance = {
              theme = "default";
              background.shade = 0.44;
            };
          };
          defaultModuleAppearanceConfig = evaluatedModuleConfig { };
          versionTwoModuleAppearanceConfig = evaluatedModuleConfig {
            version = 2;
            appearance = {
              default_profile = "classic";
              profiles.classic.label = "Classic";
            };
          };
          profileModuleAppearanceConfig = evaluatedModuleConfig {
            version = 3;
            appearance = {
              default_profile = "canvas";
              profiles = {
                canvas = {
                  label = "Canvas Program";
                  theme = "default";
                  background = {
                    fps = 24;
                    program = {
                      backend = "canvas2d";
                      code = profileProgramCode;
                    };
                  };
                };
              };
            };
          };
          invalidLegacyProfileSettings = builtins.tryEval
            ((evaluatedModule {
              version = 1;
              appearance.default_profile = "default";
            }).config.system.build.toplevel.drvPath);
          invalidMissingDefaultProfile = builtins.tryEval
            ((evaluatedModule {
              version = 2;
              appearance = {
                default_profile = "missing";
                profiles.default = { };
              };
            }).config.system.build.toplevel.drvPath);
          invalidExcessProfiles = builtins.tryEval
            ((evaluatedModule {
              version = 2;
              appearance = {
                default_profile = "p0";
                profiles = builtins.listToAttrs (map
                  (index: {
                    name = "p${toString index}";
                    value = { };
                  })
                  (nixpkgs.lib.range 0 32));
              };
            }).config.system.build.toplevel.drvPath);
          invalidProfileId = builtins.tryEval
            ((evaluatedModule {
              version = 2;
              appearance = {
                default_profile = "default";
                profiles = {
                  default = { };
                  "Invalid Profile" = { };
                };
              };
            }).config.system.build.toplevel.drvPath);
          invalidProfileLabel = builtins.tryEval
            ((evaluatedModule {
              version = 2;
              appearance.profiles.default.label = "line\nbreak";
            }).config.system.build.toplevel.drvPath);
          invalidVersionTwoProgram = builtins.tryEval
            ((evaluatedModule {
              version = 2;
              appearance = {
                default_profile = "program";
                profiles.program.background.program = {
                  backend = "canvas2d";
                  code = profileProgramCode;
                };
              };
            }).config.system.build.toplevel.drvPath);
          invalidPresetAndProgram = builtins.tryEval
            ((evaluatedModule {
              version = 3;
              appearance = {
                default_profile = "program";
                profiles.program.background = {
                  preset = "solid";
                  program = {
                    backend = "webgl2";
                    code = profileProgramCode;
                  };
                };
              };
            }).config.system.build.toplevel.drvPath);
          invalidBlankProgram = builtins.tryEval
            ((evaluatedModule {
              version = 3;
              appearance = {
                default_profile = "program";
                profiles.program.background.program = {
                  backend = "webgpu";
                  code = " \n\t ";
                };
              };
            }).config.system.build.toplevel.drvPath);
          invalidOversizedProgram = builtins.tryEval
            ((evaluatedModule {
              version = 3;
              appearance = {
                default_profile = "program";
                profiles.program.background.program = {
                  backend = "canvas2d";
                  code = builtins.concatStringsSep ""
                    (builtins.genList (_index: "x") (128 * 1024 + 1));
                };
              };
            }).config.system.build.toplevel.drvPath);
          invalidProgramBackend = builtins.tryEval
            ((evaluatedModule {
              version = 3;
              appearance = {
                default_profile = "program";
                profiles.program.background.program = {
                  backend = "auto";
                  code = profileProgramCode;
                };
              };
            }).config.system.build.toplevel.drvPath);
          playwrightBrowsers = pkgs.playwright-driver.selectBrowsers {
            withChromium = true;
            withChromiumHeadlessShell = false;
            withFirefox = false;
            withWebkit = false;
            withFfmpeg = false;
            fontconfig_file = pkgs.makeFontsConf {
              fontDirectories = [ pkgs.dejavu_fonts ];
            };
          };
          nodeModules = pkgs.importNpmLock.buildNodeModules {
            npmRoot = ./.;
            inherit nodejs;
          };
          shellEnvironmentProbe = pkgs.writeText "browser-tty-shell-environment-probe.mjs" ''
            import { readFile } from "node:fs/promises";
            import WebSocket from "${nodeModules}/node_modules/ws/wrapper.mjs";

            const [endpointPath, expectedShell, expectedPath] = process.argv.slice(2);
            if (!endpointPath || !expectedShell || expectedPath === undefined) {
              throw new Error("endpoint path, shell, and PATH are required");
            }
            const endpoint = JSON.parse(await readFile(endpointPath, "utf8"));
            const origin = `http://''${endpoint.host}:''${endpoint.port}`;
            const tokenProtocol =
              `browser-tty.auth.''${Buffer.from(endpoint.token, "utf8").toString("base64url")}`;

            await new Promise((resolve, reject) => {
              const socket = new WebSocket(
                `ws://''${endpoint.host}:''${endpoint.port}/terminal?cols=80&rows=24`,
                ["browser-tty", tokenProtocol],
                { origin },
              );
              const timer = setTimeout(() => {
                socket.terminate();
                reject(new Error("terminal did not become ready"));
              }, 15_000);
              const fail = (error) => {
                clearTimeout(timer);
                socket.terminate();
                reject(error);
              };
              socket.once("error", fail);
              socket.on("message", async (data, binary) => {
                if (binary) return;
                let message;
                try {
                  message = JSON.parse(data.toString());
                } catch {
                  return;
                }
                if (message.type === "error") {
                  fail(new Error(message.message));
                  return;
                }
                if (message.type !== "ready") return;
                try {
                  if (message.shell !== expectedShell) {
                    throw new Error(
                      `terminal used ''${message.shell}; expected ''${expectedShell}`,
                    );
                  }
                  const environment = await readFile(
                    `/proc/''${message.pid}/environ`,
                    "utf8",
                  );
                  const path = environment
                    .split("\0")
                    .find((entry) => entry.startsWith("PATH="))
                    ?.slice(5);
                  if (path !== expectedPath) {
                    throw new Error(`terminal PATH was ''${path}; expected ''${expectedPath}`);
                  }
                  clearTimeout(timer);
                  socket.close();
                  resolve();
                } catch (error) {
                  fail(error);
                }
              });
            });
          '';
          mkCheck = name: command: extraInputs:
            pkgs.stdenvNoCC.mkDerivation {
              pname = "browser-tty-${name}";
              version = "0.1.0";
              src = ./.;
              nativeBuildInputs = [ nodejs ] ++ extraInputs;
              BROWSER_TTY_WTERM_WASM = "${wtermWasm}/wterm.wasm";
              configurePhase = ''
                runHook preConfigure
                ln -s ${nodeModules}/node_modules node_modules
                runHook postConfigure
              '';
              buildPhase = ''
                runHook preBuild
                export GOMAXPROCS="$NIX_BUILD_CORES"
                ${command}
                runHook postBuild
              '';
              installPhase = "touch $out";
            };
          e2eCheck = mkCheck "e2e" ''
            # Playwright starts worker processes which must resolve the same
            # module identity as its CLI. A whole-tree importNpmLock symlink
            # gives them distinct paths, so materialize this small test-only
            # dependency tree in the build directory.
            if test -L node_modules; then
              unlink node_modules
            else
              mv node_modules node_modules.source
            fi
            cp -r ${nodeModules}/node_modules node_modules
            mkdir -p "$TMPDIR/chromium-config" "$TMPDIR/chromium-cache" "$TMPDIR/chromium-runtime"
            export XDG_CONFIG_HOME="$TMPDIR/chromium-config"
            export XDG_CACHE_HOME="$TMPDIR/chromium-cache"
            export XDG_RUNTIME_DIR="$TMPDIR/chromium-runtime"
            export PLAYWRIGHT_BROWSERS_PATH=${playwrightBrowsers}
            export PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
            export BROWSER_TTY_E2E_GATEWAY_COMMAND=${self.packages.${system}.default}/bin/browser-tty
            export BROWSER_TTY_BUILTIN_DATA_ROOT=${appearanceAssets}/share/browser-tty
            export BROWSER_TTY_COMMAND=${nodejs}/bin/node
            export BROWSER_TTY_ARGS="[\"$PWD/e2e/fixtures/terminal-fixture.mjs\"]"
            export BROWSER_TTY_CWD="$PWD"
            # The package dependency above is the production build under test;
            # avoid rebuilding it through immutable importNpmLock shebangs.
            node e2e/run-playwright.mjs
          '' [ playwrightBrowsers ];
        in {
          build = self.packages.${system}.default;
          unit = mkCheck "unit" ''
            npm run typecheck
            npm run test:unit -- --maxWorkers="$NIX_BUILD_CORES"
          '' [ ];
          wterm-hot-ring = mkCheck "wterm-hot-ring" ''
            node --input-type=module <<'NODE'
            import { createHash } from "node:crypto";
            import { readFileSync } from "node:fs";

            const source = readFileSync("src/terminal/history-row.ts", "utf8");
            const capacityMatch = source.match(/HOT_SCROLLBACK_ROWS\s*=\s*(\d+)/);
            if (capacityMatch === null) {
              throw new Error("HOT_SCROLLBACK_ROWS is missing");
            }
            const expectedCapacity = Number(capacityMatch[1]);
            const wasmPath = process.env.BROWSER_TTY_WTERM_WASM;
            if (wasmPath === undefined) {
              throw new Error("BROWSER_TTY_WTERM_WASM is missing");
            }
            const wasmBytes = readFileSync(wasmPath);
            const wasmSha256 = createHash("sha256")
              .update(wasmBytes)
              .digest("hex");
            const expectedSha256 =
              "8479055afea603806efc2e265303b4899e535d0cad5217d03ebd31e31b183285";
            if (wasmSha256 !== expectedSha256) {
              throw new Error(
                "Wterm WASM sha256 was " + wasmSha256 +
                  "; expected " + expectedSha256,
              );
            }
            const { instance } = await WebAssembly.instantiate(
              wasmBytes,
            );
            const core = instance.exports;
            core.init(80, 24);
            const encoder = new TextEncoder();
            const decoder = new TextDecoder();
            const writeBuffer = core.getWriteBuffer();
            const write = (text) => {
              const bytes = encoder.encode(text);
              new Uint8Array(core.memory.buffer, writeBuffer, 8192).set(bytes);
              core.writeBytes(bytes.length);
            };
            write("\x1b[>7u\x1b[?u");
            if (core.getKeyboardEnhancementFlags() !== 7) {
              throw new Error("Wterm did not activate keyboard flags 7");
            }
            const keyboardResponse = decoder.decode(
              new Uint8Array(
                core.memory.buffer,
                core.getResponsePtr(),
                core.getResponseLen(),
              ),
            );
            if (keyboardResponse !== "\x1b[?7u") {
              throw new Error(
                "Wterm keyboard query returned " +
                  JSON.stringify(keyboardResponse),
              );
            }
            core.clearResponse();
            write("\x1b[<u");
            if (core.getKeyboardEnhancementFlags() !== 0) {
              throw new Error("Wterm did not restore keyboard flags");
            }

            core.init(80, 24);
            write("\x1b[38;2;18;171;239;48:2::233:144:169mX");
            if (core.getCellSize() !== 20) {
              throw new Error(
                "Wterm true-color cell size was " + core.getCellSize(),
              );
            }
            const cell = core.getGridPtr();
            const cells = new DataView(core.memory.buffer);
            if (
              cells.getUint8(cell + 10) !== 3 ||
              cells.getUint32(cell + 12, true) !== 0x12abef ||
              cells.getUint32(cell + 16, true) !== 0xe990a9
            ) {
              throw new Error("Wterm did not retain exact RGB cell data");
            }
            write("\x1b[2K");
            if (
              cells.getUint8(cell + 10) !== 2 ||
              cells.getUint32(cell + 16, true) !== 0xe990a9
            ) {
              throw new Error("Wterm did not retain RGB background on erase");
            }

            core.setDefaultColors(0xd8dee9, 0x0b0e14);
            write("\x1b]10;?\x1b\\\x1b]11;?\x07");
            const readResponse = () => decoder.decode(
              new Uint8Array(
                core.memory.buffer,
                core.getResponsePtr(),
                core.getResponseLen(),
              ),
            );
            if (readResponse() !== "\x1b]10;rgb:d8d8/dede/e9e9\x1b\\") {
              throw new Error("Wterm returned an incorrect OSC 10 response");
            }
            core.clearResponse();
            if (readResponse() !== "\x1b]11;rgb:0b0b/0e0e/1414\x1b\\") {
              throw new Error("Wterm returned an incorrect OSC 11 response");
            }
            core.clearResponse();

            core.init(80, 24);
            const payload = encoder.encode(
              "scrollback-capacity\r\n".repeat(expectedCapacity + 100),
            );
            for (let offset = 0; offset < payload.length; offset += 8192) {
              const chunk = payload.subarray(offset, offset + 8192);
              new Uint8Array(core.memory.buffer, writeBuffer, 8192).set(chunk);
              core.writeBytes(chunk.length);
            }
            const actualCapacity = core.getScrollbackCount();
            if (actualCapacity !== expectedCapacity) {
              throw new Error(
                "Wterm saturated at " + actualCapacity +
                  " rows; expected " + expectedCapacity,
              );
            }
            NODE
          '' [ ];
          e2e = e2eCheck;
          appearance-module-config =
            assert !omittedModuleHasAppearanceConfig;
            assert !invalidLegacyProfileSettings.success;
            assert !invalidMissingDefaultProfile.success;
            assert !invalidExcessProfiles.success;
            assert !invalidProfileId.success;
            assert !invalidProfileLabel.success;
            assert !invalidVersionTwoProgram.success;
            assert !invalidPresetAndProgram.success;
            assert !invalidBlankProgram.success;
            assert !invalidOversizedProgram.success;
            assert !invalidProgramBackend.success;
            pkgs.runCommand
              "browser-tty-appearance-module-config-check"
              { }
              ''
                legacy=${legacyModuleAppearanceConfig}
                defaults=${defaultModuleAppearanceConfig}
                version_two=${versionTwoModuleAppearanceConfig}
                profiles=${profileModuleAppearanceConfig}

                grep -Fx 'version = 1' "$legacy"
                grep -Fx 'size = 13' "$legacy"
                grep -Fx 'shade = 0.44' "$legacy"
                ! grep -F 'default_profile' "$legacy"
                ! grep -F '[appearance.profiles' "$legacy"

                grep -Fx 'version = 2' "$version_two"
                grep -Fx 'default_profile = "classic"' "$version_two"
                grep -Fx '[appearance.profiles.classic]' "$version_two"
                grep -Fx 'label = "Classic"' "$version_two"
                ! grep -F 'program' "$version_two"

                grep -Fx 'version = 3' "$defaults"
                grep -Fx 'default_profile = "default"' "$defaults"
                grep -Fx '[appearance.profiles.default]' "$defaults"
                grep -Fx 'label = "Default"' "$defaults"
                ! grep -F 'null' "$defaults"

                grep -Fx 'version = 3' "$profiles"
                grep -Fx 'default_profile = "canvas"' "$profiles"
                grep -Fx '[appearance.profiles.canvas]' "$profiles"
                grep -Fx 'label = "Canvas Program"' "$profiles"
                grep -Fx '[appearance.profiles.canvas.background]' "$profiles"
                grep -Fx 'fps = 24' "$profiles"
                grep -Fx '[appearance.profiles.canvas.background.program]' "$profiles"
                grep -Fx 'backend = "canvas2d"' "$profiles"
                grep -F 'export default function ({ canvas, context, theme }) {' "$profiles"
                grep -F 'context.fillRect(0, 0, canvas.width, canvas.height);' "$profiles"
                ! grep -F '[appearance.profiles.default]' "$profiles"
                test "$(grep -c '^shade = ' "$profiles")" -eq 1
                ! grep -F 'null' "$profiles"
                touch "$out"
              '';
          appearance-assets = mkCheck "appearance-assets-check" ''
            package=${self.packages.${system}.default}
            paths="$($package/bin/browser-tty config paths --isolated --json)"
            test "$(printf '%s' "$paths" | ${pkgs.jq}/bin/jq -r '.dataRoots | length')" = 1
            test "$(printf '%s' "$paths" | ${pkgs.jq}/bin/jq -r '.dataRoots[0]')" = \
              "$package/share/browser-tty"
            node_modules/.bin/tsx nix/check-appearance-assets.ts \
              "$package/share/browser-tty"
            node_modules/.bin/tsx nix/check-appearance-assets.ts \
              "${appearanceProfile}/share/browser-tty" profile-solid
          '' [ ];
          nixos-module-security =
            assert defaultModuleOpensNoFirewallPorts;
            assert defaultModuleService.restartIfChanged;
            assert !(defaultModuleService.stopIfChanged);
            assert !(defaultModuleService.reloadIfChanged);
            assert defaultModuleService.reloadTriggers == [ ];
            assert builtins.length defaultModuleService.restartTriggers == 1;
            assert defaultModuleService.unitConfig.X-BrowserTTY-EnvironmentPolicy == "inherit-user-v1";
            assert defaultModuleService.serviceConfig.ExecStart == "/run/current-system/sw/bin/browser-tty-supervisor";
            assert defaultModuleService.serviceConfig.RestartKillSignal == "SIGUSR2";
            assert defaultModuleServiceEnvironment.HOST == "127.0.0.1";
            assert defaultModuleServiceEnvironment.PORT == "0";
            assert !(defaultModuleServiceEnvironment ? PATH);
            assert !(defaultModuleServiceEnvironment ? BROWSER_TTY_COMMAND);
            assert !(defaultModuleServiceEnvironment ? BROWSER_TTY_TOKEN);
            pkgs.runCommand "browser-tty-nixos-module-security-check" { } ''
              package=${self.packages.${system}.default}
              test -x "$package/bin/browser-tty-connect"
              test -x "$package/bin/browser-tty-remote-launch"
              grep -Fx 'unset NODE_DEBUG' "$package/bin/browser-tty-connect"
              grep -Fx 'unset NODE_DEBUG' "$package/bin/browser-tty-remote-launch"
              grep -Fx 'Environment=HOST=127.0.0.1' \
                "$package/share/systemd/user/browser-tty.service"
              grep -Fx 'Environment=PORT=0' \
                "$package/share/systemd/user/browser-tty.service"
              grep -Fx 'RestartKillSignal=SIGUSR2' \
                "$package/share/systemd/user/browser-tty.service"
              ! grep -F 'BROWSER_TTY_TOKEN' \
                "$package/share/systemd/user/browser-tty.service"
              ! grep -F 'BROWSER_TTY_COMMAND' "$package/bin/browser-tty"
              touch "$out"
            '';
        } // nixpkgs.lib.optionalAttrs (system == "x86_64-linux") {
          nixos-module = pkgs.testers.runNixOSTest {
            name = "browser-tty-user-service";
            nodes.machine = { pkgs, ... }: {
              imports = [ self.nixosModules.default ];
              services.browser-tty = {
                enable = true;
                package = self.packages.${system}.default;
                assetPackages = [ profileAppearanceAsset ];
                settings = {
                  version = 3;
                  terminal.font = {
                    size = 16;
                    line_height = 1.25;
                    features = [ "liga" ];
                  };
                  appearance = {
                    default_profile = "system-solid";
                    background = {
                      preset = "profile-solid";
                      shade = 0.72;
                      fps = 24;
                      render_scale = 0.5;
                    };
                    profiles = {
                      "system-solid".label = "System Solid";
                      "system-canvas" = {
                        label = "System Canvas";
                        background = {
                          shade = 0.64;
                          fps = 20;
                          render_scale = 0.6;
                          program = {
                            backend = "canvas2d";
                            code = profileProgramCode;
                          };
                        };
                      };
                    };
                  };
                };
              };
              users.users.terminal = {
                isNormalUser = true;
                uid = 1000;
                linger = true;
                shell = pkgs.zsh;
              };
              programs.zsh.enable = true;
              environment.systemPackages = [ pkgs.curl pkgs.jq pkgs.iproute2 ];
            };
            nodes.defaults = { pkgs, ... }: {
              imports = [ self.nixosModules.default ];
              services.browser-tty = {
                enable = true;
                package = self.packages.${system}.default;
              };
              users.users.terminal = {
                isNormalUser = true;
                uid = 1000;
                linger = true;
              };
              environment.systemPackages = [ pkgs.jq ];
            };
            testScript = ''
              assert "${e2eCheck}"
              defaults.start()
              defaults.wait_for_unit("multi-user.target")
              defaults.wait_for_unit("user@1000.service")
              defaults.fail("test -e /etc/xdg/browser-tty/config.toml")
              defaults.fail("test -e /home/terminal/.config/browser-tty/config.toml")
              defaults.succeed("command -v browser-tty-connect")
              defaults.succeed("command -v browser-tty-remote-launch")
              defaults.succeed("runuser -u terminal -- env XDG_RUNTIME_DIR=/run/user/1000 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus PATH=/run/current-system/sw/bin browser-tty-remote-launch --json > /tmp/browser-tty-remote-launch.json 2> /tmp/browser-tty-remote-launch.stderr || { status=$?; cat /tmp/browser-tty-remote-launch.stderr >&2; exit $status; }")
              defaults.wait_until_succeeds("test -s /run/user/1000/browser-tty/endpoint.json", timeout=10)
              defaults.succeed("test $(wc -l < /tmp/browser-tty-remote-launch.json) = 1")
              defaults.succeed("jq -e '(keys | sort) == [\"expiresAt\", \"host\", \"port\", \"ticket\", \"version\"] and .version == 1 and .host == \"127.0.0.1\" and (.port | type == \"number\" and . >= 1 and . <= 65535) and (.ticket | type == \"string\" and test(\"^[A-Za-z0-9_-]{43}$\")) and (.expiresAt | type == \"number\" and . > 0)' /tmp/browser-tty-remote-launch.json")
              defaults.succeed("endpoint=/run/user/1000/browser-tty/endpoint.json; test $(jq -r .port $endpoint) = $(jq -r .port /tmp/browser-tty-remote-launch.json); token=$(jq -r .token $endpoint); nonce=$(jq -r .nonce $endpoint); ! grep -F -- \"$token\" /tmp/browser-tty-remote-launch.json /tmp/browser-tty-remote-launch.stderr; ! grep -F -- \"$nonce\" /tmp/browser-tty-remote-launch.json /tmp/browser-tty-remote-launch.stderr")
              defaults.succeed("test -f /home/terminal/.config/browser-tty/config.toml")
              defaults.succeed("test $(stat -c %a /home/terminal/.config/browser-tty) = 700")
              defaults.succeed("test $(stat -c %a /home/terminal/.config/browser-tty/config.toml) = 600")
              defaults.succeed("test $(stat -c %u /home/terminal/.config/browser-tty/config.toml) = 1000")
              defaults.succeed("grep -Fx '# Created by browser-tty on first start; never overwritten automatically.' /home/terminal/.config/browser-tty/config.toml")
              defaults.succeed("grep -Fx 'version = 3' /home/terminal/.config/browser-tty/config.toml")
              defaults.succeed("grep -Fx 'size = 14' /home/terminal/.config/browser-tty/config.toml")
              defaults.succeed("runuser -u terminal -- sed -i 's/size = 14/size = 18/' /home/terminal/.config/browser-tty/config.toml")
              defaults.succeed("systemctl --machine=terminal@ --user restart browser-tty.service")
              defaults.wait_until_succeeds("test -s /run/user/1000/browser-tty/endpoint.json", timeout=10)
              defaults.succeed("grep -Fx 'size = 18' /home/terminal/.config/browser-tty/config.toml")
              defaults.succeed("runuser -u terminal -- env -i HOME=/home/terminal USER=terminal LOGNAME=terminal PATH=/run/current-system/sw/bin XDG_CONFIG_HOME=/home/terminal/.config XDG_CONFIG_DIRS=/etc/xdg XDG_DATA_HOME=/home/terminal/.local/share XDG_DATA_DIRS=/run/current-system/sw/share:/usr/local/share:/usr/share browser-tty config dump --json > /tmp/browser-tty-user-default.json")
              defaults.succeed("jq -e '.version == 3 and .terminal.font.size == 18 and .appearance.default_profile == \"default\" and .appearance.background.preset == \"solid\"' /tmp/browser-tty-user-default.json")
              defaults.succeed("systemctl --machine=terminal@ --user stop browser-tty.service")
              defaults.wait_until_succeeds("test ! -e /run/user/1000/browser-tty", timeout=10)
              defaults.shutdown()

              machine.start()
              machine.wait_for_unit("multi-user.target")
              machine.wait_for_unit("user@1000.service")
              machine.succeed("test -f /etc/xdg/browser-tty/config.toml")
              machine.succeed("grep -Fx 'version = 3' /etc/xdg/browser-tty/config.toml")
              machine.succeed("grep -Fx 'default_profile = \"system-solid\"' /etc/xdg/browser-tty/config.toml")
              machine.succeed("grep -Fx '[appearance.profiles.system-solid]' /etc/xdg/browser-tty/config.toml")
              machine.succeed("grep -Fx 'label = \"System Solid\"' /etc/xdg/browser-tty/config.toml")
              machine.succeed("grep -Fx '[appearance.profiles.system-canvas]' /etc/xdg/browser-tty/config.toml")
              machine.succeed("grep -Fx 'label = \"System Canvas\"' /etc/xdg/browser-tty/config.toml")
              machine.succeed("grep -Fx '[appearance.profiles.system-canvas.background]' /etc/xdg/browser-tty/config.toml")
              machine.succeed("grep -Fx '[appearance.profiles.system-canvas.background.program]' /etc/xdg/browser-tty/config.toml")
              machine.succeed("grep -Fx 'backend = \"canvas2d\"' /etc/xdg/browser-tty/config.toml")
              machine.succeed("grep -F 'export default function ({ canvas, context, theme }) {' /etc/xdg/browser-tty/config.toml")
              machine.succeed("test -f /run/current-system/sw/share/browser-tty/backgrounds/profile-solid/background.toml")
              machine.succeed("test -f /run/current-system/sw/share/browser-tty/backgrounds/solid/background.toml")
              machine.fail("test -e /run/current-system/sw/share/browser-tty/backgrounds/aurora/background.toml")
              machine.fail("test -e /run/current-system/sw/share/browser-tty/backgrounds/aurora-canvas2d/background.toml")
              machine.fail("test -e /run/current-system/sw/share/browser-tty/backgrounds/aurora-webgl2/background.toml")
              machine.fail("test -e /run/current-system/sw/share/browser-tty/backgrounds/aurora-webgpu/background.toml")
              machine.succeed("BROWSER_TTY_SYSTEM_DATA_ROOT=/run/current-system/sw/share/browser-tty browser-tty config dump --json > /tmp/browser-tty-system-config.json")
              machine.succeed("jq -e '.version == 3 and .terminal.font.size == 16 and .terminal.font.line_height == 1.25 and .terminal.font.features == [\"liga\"] and .appearance.default_profile == \"system-solid\" and .appearance.background.preset == \"profile-solid\" and .appearance.background.shade == 0.72 and .appearance.background.fps == 24 and .appearance.background.render_scale == 0.5 and .appearance.profiles[\"system-solid\"].label == \"System Solid\" and .appearance.profiles[\"system-canvas\"].label == \"System Canvas\" and .appearance.profiles[\"system-canvas\"].background.program.backend == \"canvas2d\" and (.appearance.profiles[\"system-canvas\"].background.program.code | contains(\"export default function\")) and .appearance.profiles[\"system-canvas\"].background.shade == 0.64' /tmp/browser-tty-system-config.json")
              machine.succeed("BROWSER_TTY_SYSTEM_DATA_ROOT=/run/current-system/sw/share/browser-tty browser-tty config paths --json > /tmp/browser-tty-paths.json")
              machine.succeed("jq -e '.dataRoots | index(\"/run/current-system/sw/share/browser-tty\") != null and .[-1] != \"/run/current-system/sw/share/browser-tty\"' /tmp/browser-tty-paths.json")
              machine.fail("test -e /home/terminal/.config/browser-tty/config.toml")
              machine.succeed("systemctl --machine=terminal@ --user start browser-tty.service")
              machine.wait_until_succeeds("test -s /run/user/1000/browser-tty/endpoint.json")
              machine.fail("test -e /home/terminal/.config/browser-tty/config.toml")
              machine.succeed("endpoint=/run/user/1000/browser-tty/endpoint.json; port=$(jq -r .port $endpoint); token=$(jq -r .token $endpoint); nonce=$(jq -r .nonce $endpoint); curl -fsS -H \"Authorization: Bearer $token\" -H \"X-Browser-TTY-Nonce: $nonce\" http://127.0.0.1:$port/api/v1/appearance > /tmp/browser-tty-system-live-appearance.json")
              machine.succeed("jq -e '.font.preset == \"jetbrains-mono-nerd\" and .font.size == 16 and .theme.preset == \"default\" and .background.preset == \"profile-solid\" and .background.shade == 0.72' /tmp/browser-tty-system-live-appearance.json")
              machine.succeed("endpoint=/run/user/1000/browser-tty/endpoint.json; port=$(jq -r .port $endpoint); token=$(jq -r .token $endpoint); curl -fsS -H \"Authorization: Bearer $token\" http://127.0.0.1:$port/api/v2/appearance/catalog > /tmp/browser-tty-system-live-catalog.json")
              machine.succeed("jq -e '.defaultProfile == \"system-solid\" and (.profiles | length) == 2 and any(.profiles[]; .id == \"system-solid\" and .label == \"System Solid\" and .background.preset == \"profile-solid\" and .background.shade == 0.72) and any(.profiles[]; .id == \"system-canvas\" and .label == \"System Canvas\" and .theme.preset == \"default\" and .background.kind == \"program\" and .background.preset == \"system-canvas\" and .background.backend == \"canvas2d\" and (.background.code | contains(\"export default function\")))' /tmp/browser-tty-system-live-catalog.json")
              machine.fail("grep -E '/nix/store|/home/|/run/current-system' /tmp/browser-tty-system-live-catalog.json")
              machine.succeed("systemctl --machine=terminal@ --user stop browser-tty.service")
              machine.wait_until_succeeds("test ! -e /run/user/1000/browser-tty", timeout=10)
              machine.succeed("install -d -m 0700 -o terminal -g users /home/terminal/.config/browser-tty")
              machine.succeed("printf 'version = 1\\n[appearance.background]\\nshade = 0.91\\n' > /home/terminal/.config/browser-tty/config.toml; chown terminal:users /home/terminal/.config/browser-tty/config.toml")
              machine.succeed("runuser -u terminal -- env -i HOME=/home/terminal USER=terminal LOGNAME=terminal PATH=/run/current-system/sw/bin XDG_CONFIG_HOME=/home/terminal/.config XDG_CONFIG_DIRS=/etc/xdg XDG_DATA_HOME=/home/terminal/.local/share XDG_DATA_DIRS=/run/current-system/sw/share:/usr/local/share:/usr/share BROWSER_TTY_SYSTEM_DATA_ROOT=/run/current-system/sw/share/browser-tty browser-tty config dump --json > /tmp/browser-tty-user-config.json")
              machine.succeed("jq -e '.version == 3 and .terminal.font.size == 16 and .appearance.default_profile == \"system-solid\" and .appearance.background.preset == \"profile-solid\" and .appearance.background.shade == 0.91 and .appearance.profiles[\"system-canvas\"].background.shade == 0.64 and .appearance.profiles[\"system-canvas\"].background.program.backend == \"canvas2d\"' /tmp/browser-tty-user-config.json")
              machine.succeed("systemctl --machine=terminal@ --user start browser-tty.service")
              machine.wait_until_succeeds("test -s /run/user/1000/browser-tty/endpoint.json")
              machine.succeed("pid=$(systemctl --machine=terminal@ --user show browser-tty.service -p MainPID --value); tr '\\0' '\\n' < /proc/$pid/environ | grep -Fx 'BROWSER_TTY_SYSTEM_DATA_ROOT=/run/current-system/sw/share/browser-tty'")
              machine.succeed("endpoint=/run/user/1000/browser-tty/endpoint.json; port=$(jq -r .port $endpoint); token=$(jq -r .token $endpoint); nonce=$(jq -r .nonce $endpoint); curl -fsS -H \"Authorization: Bearer $token\" -H \"X-Browser-TTY-Nonce: $nonce\" http://127.0.0.1:$port/api/v1/appearance > /tmp/browser-tty-live-appearance.json")
              machine.succeed("jq -e '.font.preset == \"jetbrains-mono-nerd\" and .font.size == 16 and (.font.faces | length) == 4 and .theme.preset == \"default\" and .background.preset == \"profile-solid\" and .background.shade == 0.91' /tmp/browser-tty-live-appearance.json")
              machine.fail("grep -E '/nix/store|/home/|/run/current-system' /tmp/browser-tty-live-appearance.json")
              machine.succeed("endpoint=/run/user/1000/browser-tty/endpoint.json; port=$(jq -r .port $endpoint); token=$(jq -r .token $endpoint); curl -fsS -H \"Authorization: Bearer $token\" http://127.0.0.1:$port/api/v2/appearance/catalog > /tmp/browser-tty-live-catalog.json")
              machine.succeed("jq -e '.defaultProfile == \"system-solid\" and any(.profiles[]; .id == \"system-solid\" and .background.shade == 0.91) and any(.profiles[]; .id == \"system-canvas\" and .background.kind == \"program\" and .background.backend == \"canvas2d\" and .background.shade == 0.64)' /tmp/browser-tty-live-catalog.json")
              machine.succeed("endpoint=/run/user/1000/browser-tty/endpoint.json; port=$(jq -r .port $endpoint); token=$(jq -r .token $endpoint); nonce=$(jq -r .nonce $endpoint); asset=$(jq -r '.font.faces[0].url' /tmp/browser-tty-live-appearance.json); curl -fsS -D /tmp/browser-tty-font-headers -o /tmp/browser-tty-font.woff2 -H \"Authorization: Bearer $token\" -H \"X-Browser-TTY-Nonce: $nonce\" http://127.0.0.1:$port$asset; test -s /tmp/browser-tty-font.woff2; grep -i '^content-type: font/woff2' /tmp/browser-tty-font-headers")
              machine.succeed(
                "! systemctl --machine=terminal@ --user show browser-tty.service -p Environment --value | grep -o 'PATH=[^ ]*'; "
                "manager_path=$(systemctl --machine=terminal@ --user show-environment | sed -n 's/^PATH=//p'); "
                "pid=$(systemctl --machine=terminal@ --user show browser-tty.service -p MainPID --value); "
                "process_path=$(tr '\\0' '\\n' < /proc/$pid/environ | sed -n 's/^PATH=//p'); "
                "test -n \"$manager_path\"; test \"$process_path\" = \"$manager_path\""
              )
              machine.succeed(
                "manager_path=$(systemctl --machine=terminal@ --user show-environment | sed -n 's/^PATH=//p'); "
                "account_shell=$(getent passwd terminal | cut -d: -f7); "
                "${nodejs}/bin/node ${shellEnvironmentProbe} /run/user/1000/browser-tty/endpoint.json \"$account_shell\" \"$manager_path\""
              )
              machine.succeed("test $(stat -c %a /run/user/1000/browser-tty) = 700")
              machine.succeed("test $(stat -c %a /run/user/1000/browser-tty/endpoint.json) = 600")
              machine.succeed("test $(jq -r .host /run/user/1000/browser-tty/endpoint.json) = 127.0.0.1")
              machine.succeed("test $(jq -r .port /run/user/1000/browser-tty/endpoint.json) -gt 0")
              machine.succeed("endpoint=/run/user/1000/browser-tty/endpoint.json; port=$(jq -r .port $endpoint); token=$(jq -r .token $endpoint); nonce=$(jq -r .nonce $endpoint); test $(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$port/healthz) = 403; test $(curl -s -H \"Authorization: Bearer $token\" -H \"X-Browser-TTY-Nonce: $nonce\" http://127.0.0.1:$port/healthz) = ok")
              machine.succeed("endpoint=/run/user/1000/browser-tty/endpoint.json; port=$(jq -r .port $endpoint); ss -ltn | grep -F \"127.0.0.1:$port\"")
              machine.succeed("endpoint=/run/user/1000/browser-tty/endpoint.json; jq -r '.pid, .port, .token' $endpoint > /tmp/browser-tty-before-restart")
              machine.succeed("systemctl --machine=terminal@ --user reload browser-tty.service")
              machine.wait_until_succeeds("endpoint=/run/user/1000/browser-tty/endpoint.json; old=$(sed -n 1p /tmp/browser-tty-before-restart); test $(jq -r .pid $endpoint) != $old")
              machine.succeed("endpoint=/run/user/1000/browser-tty/endpoint.json; test $(jq -r .port $endpoint) = $(sed -n 2p /tmp/browser-tty-before-restart); test $(jq -r .token $endpoint) = $(sed -n 3p /tmp/browser-tty-before-restart)")
              machine.succeed("test $(systemctl --machine=terminal@ --user show browser-tty.service -p Restart --value) = always")
              machine.succeed("endpoint=/run/user/1000/browser-tty/endpoint.json; jq -r '.pid, .port, .token, .nonce' $endpoint > /tmp/browser-tty-before-crash; kill -KILL $(sed -n 1p /tmp/browser-tty-before-crash)")
              machine.wait_until_succeeds("endpoint=/run/user/1000/browser-tty/endpoint.json; test $(jq -r .pid $endpoint) != $(sed -n 1p /tmp/browser-tty-before-crash)")
              machine.succeed("endpoint=/run/user/1000/browser-tty/endpoint.json; test $(jq -r .port $endpoint) = $(sed -n 2p /tmp/browser-tty-before-crash); test $(jq -r .token $endpoint) = $(sed -n 3p /tmp/browser-tty-before-crash); test $(jq -r .nonce $endpoint) = $(sed -n 4p /tmp/browser-tty-before-crash)")
              machine.succeed("endpoint=/run/user/1000/browser-tty/endpoint.json; jq -r '.pid, .port, .token, .nonce' $endpoint > /tmp/browser-tty-before-supervisor-crash; systemctl --machine=terminal@ --user show browser-tty.service -p MainPID --value >> /tmp/browser-tty-before-supervisor-crash")
              machine.succeed("systemctl --machine=terminal@ --user kill --kill-whom=main --signal=KILL browser-tty.service")
              machine.wait_until_succeeds("test $(systemctl --machine=terminal@ --user is-active browser-tty.service) = active; test $(systemctl --machine=terminal@ --user show browser-tty.service -p MainPID --value) != $(sed -n 5p /tmp/browser-tty-before-supervisor-crash)")
              machine.wait_until_succeeds("endpoint=/run/user/1000/browser-tty/endpoint.json; test $(jq -r .pid $endpoint) != $(sed -n 1p /tmp/browser-tty-before-supervisor-crash)")
              machine.succeed("endpoint=/run/user/1000/browser-tty/endpoint.json; test $(jq -r .port $endpoint) = $(sed -n 2p /tmp/browser-tty-before-supervisor-crash); test $(jq -r .token $endpoint) = $(sed -n 3p /tmp/browser-tty-before-supervisor-crash); test $(jq -r .nonce $endpoint) = $(sed -n 4p /tmp/browser-tty-before-supervisor-crash)")
              machine.succeed("endpoint=/run/user/1000/browser-tty/endpoint.json; jq -r '.pid, .port, .token, .nonce' $endpoint > /tmp/browser-tty-before-direct-restart")
              machine.succeed("systemctl --machine=terminal@ --user restart browser-tty.service")
              machine.wait_until_succeeds("endpoint=/run/user/1000/browser-tty/endpoint.json; test -s $endpoint; test $(jq -r .pid $endpoint) != $(sed -n 1p /tmp/browser-tty-before-direct-restart)", timeout=10)
              machine.succeed("endpoint=/run/user/1000/browser-tty/endpoint.json; test $(jq -r .port $endpoint) = $(sed -n 2p /tmp/browser-tty-before-direct-restart); test $(jq -r .token $endpoint) = $(sed -n 3p /tmp/browser-tty-before-direct-restart); test $(jq -r .nonce $endpoint) = $(sed -n 4p /tmp/browser-tty-before-direct-restart)")
              machine.succeed("endpoint=/run/user/1000/browser-tty/endpoint.json; jq -r '.token, .nonce' $endpoint > /tmp/browser-tty-before-stop")
              machine.succeed("systemctl --machine=terminal@ --user stop browser-tty.service")
              machine.wait_until_succeeds("test ! -e /run/user/1000/browser-tty", timeout=10)
              machine.succeed("systemctl --machine=terminal@ --user start browser-tty.service")
              machine.wait_until_succeeds("test -s /run/user/1000/browser-tty/endpoint.json", timeout=10)
              machine.succeed("endpoint=/run/user/1000/browser-tty/endpoint.json; test $(jq -r .token $endpoint) != $(sed -n 1p /tmp/browser-tty-before-stop); test $(jq -r .nonce $endpoint) != $(sed -n 2p /tmp/browser-tty-before-stop)")
              machine.succeed("systemctl --machine=terminal@ --user stop browser-tty.service")
              machine.wait_until_succeeds("test ! -e /run/user/1000/browser-tty", timeout=10)
            '';
          };
        });

      devShells = forAllSystems (system:
        let
          pkgs = import nixpkgs { inherit system; };
          wtermWasm = mkWtermWasm pkgs;
          terminalFonts = mkTerminalFonts pkgs;
          appearanceAssets = mkAppearanceAssets pkgs terminalFonts;
          playwrightBrowsers = pkgs.playwright-driver.selectBrowsers {
            withChromium = true;
            withChromiumHeadlessShell = false;
            withFirefox = false;
            withWebkit = false;
            withFfmpeg = false;
            fontconfig_file = pkgs.makeFontsConf {
              fontDirectories = [ pkgs.dejavu_fonts ];
            };
          };
        in {
          default = pkgs.mkShell {
            packages = [
              pkgs.nodejs_24
              pkgs.nodejs_24.passthru.python
              playwrightBrowsers
              pkgs.jq
              pkgs.openssh
              pkgs.xdg-utils
            ];
            PLAYWRIGHT_BROWSERS_PATH = "${playwrightBrowsers}";
            PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = "1";
            BROWSER_TTY_WTERM_WASM = "${wtermWasm}/wterm.wasm";
            BROWSER_TTY_BUILTIN_DATA_ROOT = "${appearanceAssets}/share/browser-tty";
          };
        });
    };
}
