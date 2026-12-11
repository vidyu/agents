---
name: xcode-nvim-setup
description: Prepare an Xcode project for Neovim — drop in the SwiftLint/SwiftFormat/EditorConfig/lazy.lua configs, generate buildServer.json for sourcekit-lsp, and verify with a build. Use when an Xcode project should be editable in nvim, or when sourcekit-lsp shows no symbols or completions in one.
---

# Xcode → Neovim Setup

Neovim edits Xcode projects through **sourcekit-lsp**, which needs compile flags
that only `xcodebuild` knows. `xcode-build-server` bridges the two via a
`buildServer.json` at the project root; the flags come from the `.xcactivitylog`
of a real build, so the project **must be built once** after configuring.

Everything else (`.swiftlint.yml`, `.swiftformat`, `.editorconfig`, `.lazy.lua`)
is the per-project editor config. Copies live in `templates/` next to this file.

## Prerequisites

```bash
xcode-build-server --help   # brew install xcode-build-server
swiftlint version && swiftformat --version
```

## Steps

Run from the project root (the directory containing `<Name>.xcodeproj`).

```bash
SKILL=~/.config/agents/skills/xcode-nvim-setup/templates
TARGET=MyApp                # the scheme / app-source directory name

cp "$SKILL/lazy.lua"      .lazy.lua
cp "$SKILL/editorconfig"  .editorconfig
cp "$SKILL/gitignore"     .gitignore
cp "$SKILL/swiftlint.yml" .swiftlint.yml
cp "$SKILL/swiftformat"   .swiftformat
cp "$SKILL/cspell.json"       cspell.json
cp "$SKILL/project-words.txt" project-words.txt
sed -i "s/{{TARGET}}/$TARGET/g" .swiftlint.yml .swiftformat

xcode-build-server config -scheme "$TARGET" -project "$TARGET.xcodeproj"

# clean build: only a full build writes compile commands into the log
xcodebuild -project "$TARGET.xcodeproj" -scheme "$TARGET" \
  -destination 'generic/platform=iOS Simulator' clean build | tail -3

# freeze the flags into .compile so later incremental logs can't shadow them
DERIVED=$(python3 -c 'import json;print(json.load(open("buildServer.json"))["build_root"])')
xcode-build-server parse -a "$(ls -t "$DERIVED"/Logs/Build/*.xcactivitylog | head -1)"
```

`{{TARGET}}` appears in `swiftlint.yml` (`included:`) and in both header
comments — leaving it unsubstituted makes SwiftLint report *"No lintable files
found"*.

For a workspace-based project use `-workspace "$TARGET.xcworkspace"` in both
commands instead of `-project`.

`.lazy.lua` runs `cspell` as a linter on Swift files, so `cspell.json` +
`project-words.txt` must exist or every project-specific identifier is flagged
as *"Unknown word"*. Append names the dictionaries don't know (asset names,
brand names) to `project-words.txt`, one per line.

After the first build, **restart the language server in the running nvim**
(`:LspRestart`). A sourcekit-lsp started before `buildServer.json` existed keeps
serving stale flags and reports phantom errors such as *"Type 'ImageResource'
has no member 'x'"* for symbols generated from the asset catalog.

**An incremental build log contains no compile commands.** `xcode-build-server`
reads the *newest* `.xcactivitylog`; if that one was a no-op build, every file
resolves to zero flags and sourcekit-lsp falls back to bare defaults — which is
exactly what produces *"Type 'ImageResource' has no member 'x'"*. Always
`clean build`, then `parse -a` the newest log and check the result:

```bash
python3 -c 'import json;print(len(json.load(open(".compile"))),"entries")'
```

`0 entries` means the log was empty — rebuild with `clean`.

**`parse` rewrites the versioned `buildServer.json`.** Besides `.compile` it
switches `"kind"` from `xcode` to `manual` and adds `indexStorePath`. From then
on sourcekit-lsp reads *only* the frozen `.compile`: every **new Swift file**
stays unknown (*"Cannot find 'X' in scope"*) until you `clean build` and parse
again. `-a` means *append* (not "auto"); pass the log with `-l <xcactivitylog>`.
In an existing project, ask before running `parse`. To undo:
`git checkout buildServer.json && rm .compile`, then one `clean build` into the
`build_root` DerivedData and `:LspRestart`. Simulator test builds with a custom
`-derivedDataPath` never reach that DerivedData, so the LSP doesn't see them.


## Verification

| Check | Expect |
|---|---|
| `xcodebuild … build` | `** BUILD SUCCEEDED **` |
| `ls $DERIVED/Logs/Build/*.xcactivitylog` | at least one log — sourcekit-lsp's flag source |
| `ls $DERIVED/Index.noindex/DataStore` | exists — go-to-definition works |
| `swiftlint --quiet` | exit 0, no path error |

`$DERIVED` is the `build_root` printed into `buildServer.json`.

## Gotchas

- **Rerun `xcode-build-server config`** whenever the scheme is renamed or
  DerivedData is purged — `build_root` is an absolute, hashed path.
- **Do not reformat existing sources** as part of the setup. `swiftformat --lint`
  may flag them; report it and run `swiftformat .` only on request.
- Schemes must exist: `xcodebuild -list -project <Name>.xcodeproj`. An Xcode
  project without shared schemes shows none until opened in Xcode once.
- `.gitignore` ignores `/.nvim/` (xcodebuild.nvim state) and DerivedData; it
  does **not** run `git init` — do that only if asked.

## When NOT to use

- SwiftPM packages (`Package.swift`, no `.xcodeproj`): sourcekit-lsp reads the
  manifest directly, no `buildServer.json` needed — copy only the lint/format
  configs.
- Projects that already have a working `buildServer.json` and lint config.
