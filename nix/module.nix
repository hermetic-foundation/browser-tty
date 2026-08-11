{ config, lib, pkgs, ... }:

let
  cfg = config.services.browser-tty;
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

    maxSessions = lib.mkOption {
      type = lib.types.ints.between 1 32;
      default = 4;
      description = "Maximum number of simultaneous browser terminal sessions.";
    };
  };

  config = lib.mkIf cfg.enable {
    environment.systemPackages = [ cfg.package ];
    environment.sessionVariables.BROWSER_TTY_OPEN_COMMAND = cfg.openCommand;

    systemd.user.services.browser-tty = {
      description = "Browser terminal service";
      documentation = [ "https://github.com/hermetic-foundation/browser-tty" ];
      after = [ "graphical-session-pre.target" ];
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
        BROWSER_TTY_MAX_SESSIONS = toString cfg.maxSessions;
      };
      serviceConfig = {
        Type = "simple";
        ExecStart = "${cfg.package}/bin/browser-tty";
        WorkingDirectory = cfg.workingDirectory;
        Restart = "on-failure";
        RestartSec = "1s";
        UMask = "0077";
      };
    };
  };
}
