---
name: nix-config
description: Use for ~/.dotfiles, nix-darwin, or home-manager — points to the sources of truth instead of guessing live vs. switch.
---

# Nix Config

Two repos configure both Macs (VacBook `vacbook`, Mac mini `vini`). This skill
holds no facts of its own — it says where the facts live. Read them; never
answer "live or switch?" from memory.

## Sources of truth

| Question | Read |
|---|---|
| System flake, hosts, build/switch commands, input update workflow | `/etc/nix-darwin/AGENTS.md` |
| Which dotfile is live vs. declarative | `~/.dotfiles/modules/*.nix` (`link` / `mkOutOfStoreSymlink` = live) |
| Overview of dotfile folders → targets | `~/.dotfiles/README.md` (may lag behind the modules) |
| Why things are the way they are, history, open items | Obsidian: `Tech/Development/Dotfiles mit home-manager.md` |

## Live or switch?

1. Find the wiring for the file in `~/.dotfiles/modules/*.nix`.
2. Confirm on disk — follow the chain to the end; a `/nix/store/…` hop is
   not the target:
   ```bash
   readlink -f ~/.config/<app>/<file>
   ```
   Ends in `~/.dotfiles/…` → live: reload the app, no switch.
   Ends in `/nix/store/…` → declarative: follow the update workflow in
   `/etc/nix-darwin/AGENTS.md`.
3. Only then tell the user whether a switch is needed — on which host(s).

## When NOT to use

- Repos outside `~/.dotfiles` and `/etc/nix-darwin` (e.g. zmk-config's own
  dev flake, `~/.config/agents`).
