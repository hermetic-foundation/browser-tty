{ lib }:

let
  inherit (lib) mkOption types;
  presetId = types.strMatching "[a-z0-9]([a-z0-9._-]{0,63})?";
  featureTag = types.strMatching "[A-Za-z0-9 ]{4}";
  fontFeatures = types.addCheck (types.listOf featureTag) (features:
    builtins.length features <= 32
    && builtins.length (lib.unique features) == builtins.length features
  );
  numberBetween = minimum: maximum:
    types.addCheck types.number (value:
      value >= minimum && value <= maximum
    );
in
types.submodule {
  options = {
    version = mkOption {
      type = types.enum [ 1 ];
      default = 1;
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
        };
      };
    };
  };
}

