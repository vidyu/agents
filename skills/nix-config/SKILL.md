---
name: nix-config
description: Points to the sources of truth and known traps of the two-Mac nix-darwin/home-manager setup. Use when editing or debugging ~/.dotfiles, /etc/nix-darwin or any home-manager target (~/.zshenv, ~/.zshrc, ~/.npmrc, ~/.config/*, ~/.hammerspoon, ~/.gnupg, ~/.ssh/config, ~/.omp/agent), on a symlink into /nix/store, an EACCES or read-only dotfile, a missing env var, or before telling the user to switch or rebuild.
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

## Before you edit

1. `readlink -f <target>` to the end of the chain: `~/.dotfiles/…` = live,
   `/nix/store/…` = declarative, plain file = unmanaged.
2. Declarative: a switch builds the **locked commit of the remote input**,
   never the working tree. Hand the user the full chain from
   `/etc/nix-darwin/AGENTS.md` (commit → push → `nix flake update <input>`
   → switch), not just "switch".
3. After the user switches, verify it yourself: lock rev = pushed HEAD,
   `readlink -f`, a fresh `zsh -lc` / `nu -l -c` for env vars.
4. The user's shell is **nushell**: `;` instead of `&&`, absolute paths
   instead of `$HOME`.

## Known traps

| Symptom | Cause | Fix |
|---|---|---|
| "Switch done, nothing changed" | lock still on the old rev: unpushed, update skipped, or input tree dirty ("unlocked input") | push; commit/stash; `nix flake update dotfiles` (no sudo); check `jq .nodes.dotfiles.locked.rev flake.lock` |
| "needs a rebuild" for tmux/ghostty/nvim/hammerspoon | stopped at the first store hop; out-of-store links go store → store → `~/.dotfiles` | `readlink -f`, never plain `readlink` |
| EACCES, "Read-only file system", npm "root-owned cache" on a dotfile | a tool writes to an HM store file | never chmod/chown/sudo; move the setting to env or a live link, or unmanage the file |
| var from `home.sessionVariables` missing | `hm-session-vars.sh` is never sourced (`~/.zshenv` is `home.file` text) | export in `zsh/zshenv[.macbook]`; nu inherits via `zsh -l -c nu`; GUI apps don't; open a new shell |
| dead links into `/nix/store` after a restore | HM links copied from another machine/generation | don't copy HM targets; delete them, then switch |
| hand-made file/link in an HM dir vanishes (`*.hm-backup`) | HM owns the path | wire it in `modules/*.nix` |
| "does not provide attribute darwinConfigurations.X" | hostname ≠ flake attr | `--flake /etc/nix-darwin#vacbook` / `#vini` |
| test a module change before pushing | — | `--override-input dotfiles path:/Users/vidyu/.dotfiles` (absolute), build only |

## When NOT to use

- Repos outside `~/.dotfiles` and `/etc/nix-darwin` (e.g. zmk-config's own
  dev flake, `~/.config/agents`).
