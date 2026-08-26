{ config, lib, pkgs, ... }:

let
  cfg = config.services.browser-tty;
  appearanceFormat = pkgs.formats.toml { };
  appearanceSettingsType = import ./appearance-options.nix { inherit lib; };
  configuredProfiles = cfg.settings.appearance.profiles;
  canonicalDefaultProfile =
    if cfg.settings.appearance.default_profile == null
    then "default"
    else cfg.settings.appearance.default_profile;
  canonicalProfiles =
    if configuredProfiles == null
    then { default.label = "Default"; }
    else configuredProfiles;
  canonicalAppearanceSettings =
    if cfg.settings.version == 2
    then cfg.settings // {
      appearance = cfg.settings.appearance // {
        default_profile = canonicalDefaultProfile;
        profiles = canonicalProfiles;
      };
    }
    else cfg.settings;
  serializedAppearanceSettings = lib.filterAttrsRecursive
    (_name: value: value != null)
    canonicalAppearanceSettings;
  appearanceConfig = appearanceFormat.generate
    "browser-tty-config.toml"
    serializedAppearanceSettings;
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
      type = appearanceSettingsType;
      default = { };
      description = ''
        Typed appearance settings serialized as the system XDG configuration
        layer. A user's config.toml retains higher precedence.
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
        assertion = cfg.settings.version == 2
          || (
            cfg.settings.appearance.default_profile == null
            && configuredProfiles == null
          );
        message = ''
          services.browser-tty.settings appearance.default_profile and
          appearance.profiles require configuration version 2.
        '';
      }
      {
        assertion = cfg.settings.version == 1
          || builtins.hasAttr canonicalDefaultProfile canonicalProfiles;
        message = ''
          services.browser-tty.settings.appearance.default_profile must name
          one of the configured appearance.profiles.
        '';
      }
    ];

    environment.systemPackages = [ cfg.package ] ++ cfg.assetPackages;
    # NixOS does not otherwise include arbitrary share subdirectories in the
    # system profile. Keeping the aggregate at this stable generation symlink
    # avoids putting asset-package store paths into the user service unit.
    environment.pathsToLink = [ "/share/browser-tty" ];
    environment.sessionVariables.BROWSER_TTY_OPEN_COMMAND = cfg.openCommand;
    environment.etc."xdg/browser-tty/config.toml".source = appearanceConfig;

    systemd.user.targets.browser-tty-sessions = {
      description = "Live browser-tty terminal sessions";
    };

    systemd.user.services.browser-tty = {
      description = "Browser terminal service";
      documentation = [ "https://github.com/hermetic-foundation/browser-tty" ];
      after = [ "graphical-session-pre.target" ];
      restartIfChanged = false;
      reloadIfChanged = true;
      # NixOS otherwise gives user services only its minimal default utility
      # path. The PTY must see the same declarative system packages as a local
      # login shell, while user-profile and direnv additions remain the shell's
      # responsibility.
      path = [ config.system.path ];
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
