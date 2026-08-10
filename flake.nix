{
  description = "A focused in-browser terminal with continuous smooth scrolling";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
    in {
      packages = forAllSystems (system:
        let
          pkgs = import nixpkgs { inherit system; };
          nodejs = pkgs.nodejs_24;
          runtimeNodejs = pkgs.nodejs-slim_24;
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
            nativeBuildInputs = [ nodejs pkgs.makeWrapper ];
            configurePhase = ''
              runHook preConfigure
              ln -s ${nodeModules}/node_modules node_modules
              runHook postConfigure
            '';
            buildPhase = ''
              runHook preBuild
              npm run build
              runHook postBuild
            '';
            installPhase = ''
              runHook preInstall
              mkdir -p $out/bin $out/lib/browser-tty
              cp -r dist package.json $out/lib/browser-tty/
              ln -s ${runtimeNodeModules}/node_modules $out/lib/browser-tty/node_modules
              makeWrapper ${runtimeNodejs}/bin/node $out/bin/browser-tty \
                --add-flags "$out/lib/browser-tty/dist/server/index.js" \
                --set NODE_ENV production \
                --set-default BROWSER_TTY_COMMAND ${pkgs.bashInteractive}/bin/bash \
                --set BROWSER_TTY_PUBLIC_DIR "$out/lib/browser-tty/dist/client"
              runHook postInstall
            '';
          };
        in {
          default = browser-tty;
        });

      checks = forAllSystems (system:
        let
          pkgs = import nixpkgs { inherit system; };
          nodejs = pkgs.nodejs_24;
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
          mkCheck = name: command: extraInputs:
            pkgs.stdenvNoCC.mkDerivation {
              pname = "browser-tty-${name}";
              version = "0.1.0";
              src = ./.;
              nativeBuildInputs = [ nodejs ] ++ extraInputs;
              configurePhase = ''
                runHook preConfigure
                ln -s ${nodeModules}/node_modules node_modules
                runHook postConfigure
              '';
              buildPhase = ''
                runHook preBuild
                ${command}
                runHook postBuild
              '';
              installPhase = "touch $out";
            };
        in {
          build = self.packages.${system}.default;
          unit = mkCheck "unit" "npm test" [ ];
          e2e = mkCheck "e2e" ''
            mkdir -p "$TMPDIR/chromium-config" "$TMPDIR/chromium-cache" "$TMPDIR/chromium-runtime"
            export XDG_CONFIG_HOME="$TMPDIR/chromium-config"
            export XDG_CACHE_HOME="$TMPDIR/chromium-cache"
            export XDG_RUNTIME_DIR="$TMPDIR/chromium-runtime"
            export PLAYWRIGHT_BROWSERS_PATH=${playwrightBrowsers}
            export PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
            export BROWSER_TTY_E2E_PORT=43117
            export BROWSER_TTY_E2E_SERVER_COMMAND=${self.packages.${system}.default}/bin/browser-tty
            export HOST=127.0.0.1
            export PORT="$BROWSER_TTY_E2E_PORT"
            export BROWSER_TTY_COMMAND=${nodejs}/bin/node
            export BROWSER_TTY_ARGS="[\"$PWD/e2e/fixtures/terminal-fixture.mjs\"]"
            export BROWSER_TTY_CWD="$PWD"
            export BROWSER_TTY_MAX_SESSIONS=1
            npm run test:e2e:only
          '' [ playwrightBrowsers ];
        });

      devShells = forAllSystems (system:
        let
          pkgs = import nixpkgs { inherit system; };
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
            ];
            PLAYWRIGHT_BROWSERS_PATH = "${playwrightBrowsers}";
            PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = "1";
          };
        });
    };
}
