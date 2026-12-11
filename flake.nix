{
  description = "agents – Konfiguration für omp (später pi/claude) als home-manager-Modul";

  # Keine Inputs: Das Modul nutzt nixpkgs/home-manager der einbindenden nix-darwin-Flake.
  outputs = { self }: {
    homeModules.default = ./nix/home.nix;
  };
}
