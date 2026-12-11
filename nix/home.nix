# home-manager-Modul: verkabelt dieses Repo (~/.config/agents) mit omp.
# Eingebunden von den nix-darwin-Flakes (Input `agents`), nicht von den Dotfiles.
# Alles live (mkOutOfStoreSymlink): Änderungen im Repo wirken ohne Rebuild.
{ config, lib, pkgs, ... }:
let
  cfg = config.agents;
  home = config.home.homeDirectory;
  repo = "${home}/.config/agents";
  link = path: config.lib.file.mkOutOfStoreSymlink "${repo}/${path}";
in
{
  options.agents = {
    mcpFile = lib.mkOption {
      type = lib.types.str;
      default = "mcp.json";
      example = "mcp.vini.json";
      description = "MCP-Konfiguration (Datei im Repo) für dieses Gerät.";
    };

    guiMcp = lib.mkOption {
      description = ''
        stdio-MCP-Server, die als Dienst in der Bildschirm-Sitzung laufen (launchd, gui-Domäne)
        und per HTTP unter http://127.0.0.1:<port>/mcp erreichbar sind.
        Nötig für MCPs mit macOS-Freigaben (Erinnerungen, Kalender, Automation/Mail), wenn omp
        per ssh läuft: macOS gibt diese nur Prozessen aus der Bildschirm-Sitzung frei.
        Bridge: npx supergateway (feste Version). Braucht eine Anmeldung am Bildschirm.
      '';
      default = { };
      type = lib.types.attrsOf (lib.types.submodule {
        options = {
          port = lib.mkOption { type = lib.types.port; };
          command = lib.mkOption { type = lib.types.str; description = "stdio-Befehl des MCP-Servers"; };
        };
      });
      example = { apple-reminders = { port = 8765; command = "node .../server.js"; }; };
    };
  };

  config = {
    home.file = {
      ".omp/agent/skills".source = link "omp/skills";
      ".omp/agent/commands".source = link "omp/commands";
      ".omp/agent/extensions".source = link "omp/extensions";
      ".omp/agent/agents".source = link "omp/agents";
      ".omp/agent/RULES.md".source = link "omp/RULES.md";
      ".omp/agent/AGENTS.md".source = link "omp/AGENTS.md";
      ".omp/agent/mcp.json".source = link cfg.mcpFile;
    };

    # Checkout anlegen, falls er fehlt (neuer Mac). Ein vorhandener Checkout wird nie angefasst.
    # Klon per https (öffentlich, ohne Login/ssh-Agent), danach Remote auf ssh zum Pushen.
    home.activation.agentsCheckout = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
      if [ ! -e "${repo}" ]; then
        run ${pkgs.git}/bin/git clone --quiet https://github.com/vidyu/agents.git "${repo}"
        run ${pkgs.git}/bin/git -C "${repo}" remote set-url origin git@github.com:vidyu/agents.git
        echo "agents: ${repo} geklont – einmal ${repo}/mcp/apple-reminders/build.sh ausführen."
      fi
    '';

    # Versioniertes Modell-Routing als schreibgeschütztes omp-Overlay (Vorrang vor config.yml).
    # An ~/.zshenv anhängen (lines): hm-session-vars.sh wird in diesem Setup nicht geladen.
    home.file.".zshenv".text = ''
      export PI_CONFIG_FILES="${repo}/omp/config.overlay.yml"
    '';

    launchd.agents = lib.mapAttrs' (name: m: lib.nameValuePair "${name}-mcp" {
      enable = true;
      config = {
        ProgramArguments = [
          "/run/current-system/sw/bin/npx" "-y" "supergateway@4.1.0"
          "--stdio" m.command
          "--outputTransport" "streamableHttp"
          "--port" (toString m.port)
          "--healthEndpoint" "/healthz"
        ];
        EnvironmentVariables.PATH = "/run/current-system/sw/bin:/usr/bin:/bin";
        RunAtLoad = true;
        KeepAlive = true;
        StandardOutPath = "${home}/Library/Logs/${name}-mcp.log";
        StandardErrorPath = "${home}/Library/Logs/${name}-mcp.log";
      };
    }) cfg.guiMcp;
  };
}
