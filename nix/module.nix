{ config, lib, pkgs, ... }:

let
  cfg = config.services.browser-tty;
  appearanceFormat = pkgs.formats.toml { };
  appearanceSettingsType = import ./appearance-options.nix { inherit lib; };
  configuredProfiles =
    if cfg.settings == null
    then null
    else cfg.settings.appearance.profiles;
  canonicalDefaultProfile =
    if cfg.settings == null
    then null
    else if cfg.settings.appearance.default_profile == null
    then "default"
    else cfg.settings.appearance.default_profile;
  canonicalProfiles =
    if cfg.settings == null
    then null
    else if configuredProfiles == null
    then { default.label = "Default"; }
    else configuredProfiles;
  canonicalAppearanceSettings =
    if cfg.settings == null
    then null
    else if builtins.elem cfg.settings.version [ 2 3 ]
    then cfg.settings // {
      appearance = cfg.settings.appearance // {
        default_profile = canonicalDefaultProfile;
        profiles = canonicalProfiles;
      };
    }
    else cfg.settings;
  explicitProfiles =
    if configuredProfiles == null
    then { }
    else configuredProfiles;
  profilesWithPrograms = lib.filterAttrs
    (_name: profile:
      profile.background != null
      && profile.background.program != null)
    explicitProfiles;
  profilesWithConflictingBackgrounds = lib.filterAttrs
    (_name: profile:
      profile.background != null
      && profile.background.program != null
      && profile.background.preset != null)
    explicitProfiles;
  serializedAppearanceSettings =
    if canonicalAppearanceSettings == null
    then null
    else lib.filterAttrsRecursive
      (_name: value: value != null)
      canonicalAppearanceSettings;
  generatedAppearanceConfig =
    if serializedAppearanceSettings == null
    then null
    else appearanceFormat.generate
      "browser-tty-config.toml"
      serializedAppearanceSettings;
  maxAppearanceConfigBytes = 256 * 1024;
  appearanceConfig =
    if generatedAppearanceConfig == null
    then null
    else pkgs.runCommand "browser-tty-config.toml" { } ''
      bytes=$(${pkgs.coreutils}/bin/stat --format=%s ${generatedAppearanceConfig})
      if [ "$bytes" -gt ${toString maxAppearanceConfigBytes} ]; then
        echo "browser-tty's generated configuration is $bytes bytes; the limit is ${toString maxAppearanceConfigBytes} bytes" >&2
        exit 1
      fi
      ${pkgs.coreutils}/bin/install -m 0444 ${generatedAppearanceConfig} "$out"
    '';
in
{
  options.services.browser-tty = {
    enable = lib.mkEnableOption "the browser-tty per-user terminal service";

    package = lib.mkOption {
      type = lib.types.package;
      defaultText = lib.literalExpression "inputs.browser-tty.packages.${pkgs.system}.default";
      description = "browser-tty package to install and run.";
    };

    command = lib.mkOption {
      type = lib.types.str;
      default = "${pkgs.bashInteractive}/bin/bash";
      description = "Absolute path of the shell or command spawned for each terminal.";
    };

    arguments = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ ];
      description = "Arguments passed directly to the terminal command without shell parsing.";
    };

    workingDirectory = lib.mkOption {
      type = lib.types.str;
      default = "%h";
      description = "Working directory of the user service and its terminal sessions.";
    };

    openCommand = lib.mkOption {
      type = lib.types.str;
      default = "${pkgs.xdg-utils}/bin/xdg-open";
      description = "Executable used by browser-tty-launch to open the authenticated URL.";
    };

    settings = lib.mkOption {
      type = lib.types.nullOr appearanceSettingsType;
      default = null;
      description = ''
        Optional typed appearance settings serialized as the system XDG
        configuration layer. When unset, the module installs no system layer,
        allowing the service to create a starter config.toml in the user's XDG
        configuration directory on first start. Setting this to an explicit
        empty attribute set installs the canonical defaults as a system layer.
        A user's config.toml retains higher precedence when settings are set.
      '';
    };

    assetPackages = lib.mkOption {
      type = lib.types.listOf lib.types.package;
      default = [ ];
      example = lib.literalExpression "[ pkgs.my-browser-tty-backgrounds ]";
      description = ''
        Packages exposing browser-tty font, background, or theme bundles below
        share/browser-tty. Bundle IDs should be unique across these packages;
        user XDG data retains higher precedence over this system layer.
      '';
    };

  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = cfg.settings == null
          || builtins.elem cfg.settings.version [ 2 3 ]
          || (
            cfg.settings.appearance.default_profile == null
            && configuredProfiles == null
          );
        message = ''
          services.browser-tty.settings appearance.default_profile and
          appearance.profiles require configuration version 2 or 3.
        '';
      }
      {
        assertion = cfg.settings == null
          || cfg.settings.version == 1
          || builtins.hasAttr canonicalDefaultProfile canonicalProfiles;
        message = ''
          services.browser-tty.settings.appearance.default_profile must name
          one of the configured appearance.profiles.
        '';
      }
      {
        assertion = cfg.settings == null
          || cfg.settings.version == 3
          || builtins.attrNames profilesWithPrograms == [ ];
        message = ''
          services.browser-tty.settings appearance profile background.program
          requires configuration version 3.
        '';
      }
      {
        assertion = builtins.attrNames profilesWithConflictingBackgrounds == [ ];
        message = ''
          services.browser-tty.settings appearance profile backgrounds cannot
          define both preset and program.
        '';
      }
    ];

    environment.systemPackages = [ cfg.package ] ++ cfg.assetPackages;
    # NixOS does not otherwise include arbitrary share subdirectories in the
    # system profile. Keeping the aggregate at this stable generation symlink
    # avoids putting asset-package store paths into the user service unit.
    environment.pathsToLink = [ "/share/browser-tty" ];
    environment.sessionVariables.BROWSER_TTY_OPEN_COMMAND = cfg.openCommand;
    environment.etc = lib.mkIf (cfg.settings != null) {
      "xdg/browser-tty/config.toml".source = appearanceConfig;
    };

    systemd.user.targets.browser-tty-sessions = {
      description = "Live browser-tty terminal sessions";
    };

    systemd.user.services.browser-tty = {
      description = "Browser terminal service";
      documentation = [ "https://github.com/hermetic-foundation/browser-tty" ];
      after = [ "graphical-session-pre.target" ];
      restartIfChanged = false;
      reloadIfChanged = true;
      # The stable /etc/xdg path is watched for ordinary declarative edits, but
      # switching between an absent user-starter policy and a system layer must
      # also replace the gateway so first-start initialization runs. This
      # inert unit marker makes that policy transition visible to NixOS without
      # leaking another environment variable into terminal sessions.
      unitConfig.X-BrowserTTY-ConfigMode =
        if cfg.settings == null then "user-starter" else "system-layer";
      # Keep the service and newly spawned PTYs on a stable profile path. A
      # store-resolved config.system.path would remain pinned in the
      # long-lived supervisor when an ordinary rebuild performs a lossless
      # gateway reload.
      enableDefaultPath = false;
      path = [ "/run/current-system/sw" ];
      environment = {
        HOST = "127.0.0.1";
        PORT = "0";
        BROWSER_TTY_RUNTIME_DIR = "%t/browser-tty";
        BROWSER_TTY_COMMAND = cfg.command;
        BROWSER_TTY_ARGS = builtins.toJSON cfg.arguments;
        BROWSER_TTY_IPC_DIR = "%t/browser-tty-ipc";
        # User XDG data is searched before this stable system-generation root;
        # the package's immutable built-ins are searched after it.
        BROWSER_TTY_SYSTEM_DATA_ROOT = "/run/current-system/sw/share/browser-tty";
        # This symlink advances atomically with the system generation. The
        # long-lived supervisor follows it only when the unit is reloaded.
        BROWSER_TTY_GATEWAY_COMMAND = "/run/current-system/sw/bin/browser-tty";
      };
      serviceConfig = {
        Type = "simple";
        ExecStart = "${cfg.package}/bin/browser-tty-supervisor";
        ExecReload = "${pkgs.coreutils}/bin/kill -HUP $MAINPID";
        WorkingDirectory = cfg.workingDirectory;
        RuntimeDirectory = "browser-tty";
        RuntimeDirectoryMode = "0700";
        RuntimeDirectoryPreserve = "restart";
        KillMode = "mixed";
        TimeoutStopSec = "10s";
        Restart = "always";
        RestartSec = "1s";
        UMask = "0077";
      };
    };
  };
}
