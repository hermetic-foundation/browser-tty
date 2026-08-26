{ lib }:

let
  inherit (lib) mkOption types;
  presetId = types.strMatching "[a-z0-9]([a-z0-9._-]{0,63})?";
  profileLabel = types.addCheck types.str (label:
    lib.trim label != ""
    && builtins.stringLength label <= 128
    && builtins.match ".*[[:cntrl:]].*" label == null
  );
  featureTag = types.strMatching "[A-Za-z0-9 ]{4}";
  fontFeatures = types.addCheck (types.listOf featureTag) (features:
    builtins.length features <= 32
    && builtins.length (lib.unique features) == builtins.length features
  );
  numberBetween = minimum: maximum:
    types.addCheck types.number (value:
      value >= minimum && value <= maximum
    );
  optionalProfileBackground = types.submodule {
    options = {
      preset = mkOption {
        type = types.nullOr presetId;
        default = null;
        description = "Optional logical background bundle override.";
      };

      shade = mkOption {
        type = types.nullOr (numberBetween 0 1);
        default = null;
        description = "Optional readability-shade opacity override.";
      };

      fps = mkOption {
        type = types.nullOr (types.ints.between 1 60);
        default = null;
        description = "Optional procedural frame-rate override.";
      };

      render_scale = mkOption {
        type = types.nullOr (numberBetween 0.25 1);
        default = null;
        description = "Optional procedural render-scale override.";
      };
    };
  };
  appearanceProfile = types.submodule {
    options = {
      label = mkOption {
        type = types.nullOr profileLabel;
        default = null;
        description = "Optional human-readable profile label.";
      };

      theme = mkOption {
        type = types.nullOr presetId;
        default = null;
        description = "Optional logical theme bundle override.";
      };

      background = mkOption {
        type = types.nullOr optionalProfileBackground;
        default = null;
        description = ''
          Optional background overrides inherited from appearance.background.
        '';
      };
    };
  };
  appearanceProfiles = types.addCheck
    (types.attrsOf appearanceProfile)
    (profiles:
      let
        names = builtins.attrNames profiles;
      in
      builtins.length names <= 32
      && builtins.all
        (name: builtins.match "[a-z0-9]([a-z0-9._-]{0,63})?" name != null)
        names
    );
in
types.submodule {
  options = {
    version = mkOption {
      type = types.enum [ 1 2 ];
      default = 2;
      description = "browser-tty appearance configuration schema version.";
    };

    terminal = mkOption {
      default = { };
      description = "Terminal typography settings.";
      type = types.submodule {
        options.font = mkOption {
          default = { };
          description = "Font preset and grid metrics.";
          type = types.submodule {
            options = {
              preset = mkOption {
                type = presetId;
                default = "jetbrains-mono-nerd";
                description = "Logical font bundle identifier.";
              };

              size = mkOption {
                type = numberBetween 6 96;
                default = 14;
                description = "Terminal font size in CSS pixels.";
              };

              line_height = mkOption {
                type = numberBetween 1 3;
                default = 1.4;
                description = "Terminal row height as a font-size multiplier.";
              };

              features = mkOption {
                type = fontFeatures;
                default = [ "liga" "calt" ];
                description = "Unique four-character OpenType feature tags.";
              };
            };
          };
        };
      };
    };

    appearance = mkOption {
      default = { };
      description = "Theme and background settings.";
      type = types.submodule {
        options = {
          default_profile = mkOption {
            type = types.nullOr presetId;
            default = null;
            description = ''
              Profile selected for each new terminal. Version 2 defaults this
              to "default"; version 1 configurations must leave it unset.
            '';
          };

          theme = mkOption {
            type = presetId;
            default = "default";
            description = "Logical theme bundle identifier.";
          };

          background = mkOption {
            default = { };
            description = "Background preset and animation limits.";
            type = types.submodule {
              options = {
                preset = mkOption {
                  type = presetId;
                  default = "solid";
                  description = "Logical background bundle identifier.";
                };

                shade = mkOption {
                  type = numberBetween 0 1;
                  default = 0.55;
                  description = "Opacity of the terminal-colored readability shade.";
                };

                fps = mkOption {
                  type = types.ints.between 1 60;
                  default = 30;
                  description = "Maximum procedural background frame rate.";
                };

                render_scale = mkOption {
                  type = numberBetween 0.25 1;
                  default = 0.75;
                  description = "Procedural backing resolution scale.";
                };
              };
            };
          };

          profiles = mkOption {
            type = types.nullOr appearanceProfiles;
            default = null;
            description = ''
              Up to 32 named version 2 appearance profiles. Each optional
              leaf inherits the global theme or background setting.
            '';
          };
        };
      };
    };
  };
}
