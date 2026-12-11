---
name: disk-cleanup
description: Find what fills the Mac's disk and free space safely using mole (mo) plus developer-specific checks (simulators, DeviceSupport, Android, DerivedData, Nix). Use when the user is low on disk space or asks what takes up space.
---

# Disk Cleanup

Measure → preview → present groups → delete only what the user approves. `mo` (mole) covers generic caches/logs/installers; dev artefacts need the checks below. Worktrees: use the `worktree-cleanup` skill.

## Rules
- Read-only until the user approves a concrete list. Ask per group, never "clean everything".
- Never touch: unpushed work (e.g. `sapp-1958-ion-router-outlet-patch`), the newest iOS DeviceSupport of the user's iPhone, the emulator/simulator the user keeps, iCloud (`~/Library/Mobile Documents`).
- App-Store apps are root-owned: ask the user to remove them via Finder/Launchpad (or `mo uninstall`), never `sudo rm`.
- `mo` dry-runs are slow (~2 min): run in background.

## 1. Measure
```bash
df -h /
mo analyze --json ~ > /tmp/mo-analyze.json   # largest dirs
```

## 2. Preview (no changes)
```bash
mo clean --dry-run       # caches, logs, trash, DerivedData, orphaned sim runtimes, brew/npm/uv
mo installer --dry-run   # old .dmg/.pkg/.zip
mo purge --dry-run       # build artefacts in ~/Projects (node_modules, build/) — includes ALL worktrees
```

## 3. Dev checks (read-only)
| Item | Inspect | Remove (after approval) |
|---|---|---|
| iOS simulators | `xcrun simctl list devices` + `du -sh ~/Library/Developer/CoreSimulator/Devices/*` | `xcrun simctl delete <UDID>` |
| Simulator runtimes | `xcrun simctl runtime list` | `xcrun simctl runtime delete <ID>` |
| iOS DeviceSupport | `du -sh ~/Library/Developer/Xcode/iOS\ DeviceSupport/*`, `xcrun devicectl list devices` | keep newest version of the paired iPhone, `rm -rf` the rest |
| Xcode DerivedData | `du -sh ~/Library/Developer/Xcode/DerivedData/*` | `rm -rf` (rebuild is slower) |
| MobileBuildMCP | `du -sh ~/Library/Developer/MobileBuildMCP/workspaces/*` | `rm -rf` (= DerivedData of agent builds) |
| Android AVDs | `ls ~/.android/avd ~/.config/.android/avd`, `grep image.sysdir */config.ini` | delete `.avd` + `.ini` |
| Android system images | `du -sh ~/Library/Android/sdk/system-images/*/*` | `rm -rf` those no kept AVD references |
| Nix | `nix-store --gc --print-dead` | `nix-collect-garbage -d` |
| Big app data (WhatsApp …) | `du -xhd1 ~/Library/Group\ Containers` | only on explicit request |

## 4. Present
One table, grouped: **safe** (regenerable caches, orphaned runtimes) / **ask** (DerivedData, purge, app data) / **keep**. Show sizes and consequences (slower rebuild, re-download, re-pairing).

## 5. Clean & verify
Run only the approved commands (`mo clean` and `mo purge` are interactive — run them only if the user agrees, `mo purge --yes` only after reviewing the dry-run). Then `df -h /`.

## When NOT to use
- Git worktrees → `worktree-cleanup`.
- Permanent low-space alert → already in Hammerspoon (`~/.dotfiles/hammerspoon/disk.lua`).
