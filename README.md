# agents config

Reusable agent configuration for AI coding agents (pi, omp, Claude Code):
portable **skills** (`skills/<name>/SKILL.md`), task agents, extensions, and
two self-written MCP servers (IMAP/SMTP mail, Apple Reminders/Calendar).
Personal setup published as reference — paths assume `~/.config/agents`.
Mail accounts: copy `mcp/mail/accounts.example.json` to `accounts.json`.
License: MIT.

Canonical configuration shared by **pi**, **omp**, and **claude** on this
machine. All three engines read from here via `@import` or symlinks;
per-engine holders point to it.

## Wiring

Canonical at `~/.config/agents/` → per-engine holders point back:

```
~/.config/agents/                      # canonical
├── GLOBAL_INSTRUCTIONS.md ──@import──► ~/.pi, ~/.omp, ~/.claude   (see table)
├── AGENTS.md               repo-level guide for this dir (not imported)
├── mcp.json      ──symlink──► ~/.pi & ~/.omp   (claude: manual sync)
├── skills/                 shared skill bodies — SOURCE OF TRUTH, fanned to all engines
│   └── <name>/             apple-reminders-calendar, disk-cleanup, git-checkpoint, gitlab-mr-comments, nvim-control, rebase, run-scripts, workmux, worktree, worktree-cleanup
├── commands/               shared slash-command bodies (<name>.md) — SOURCE OF TRUTH, fanned to all engines
├── omp/                    omp-only namespace
│   ├── skills/     ──folder-symlink──► ~/.omp/agent/skills
│   │   └── <shared>  ──symlink──► ../../skills/<name>
│   ├── commands/   ──folder-symlink──► ~/.omp/agent/commands     (<shared> internal symlinks)
│   ├── agents/     ──folder-symlink──► ~/.omp/agent/agents       planner, senior, deutschlehrer (omp format)
│   └── extensions/ ──folder-symlink──► ~/.omp/agent/extensions
│       └── obsidian.ts, run-scripts.ts, spellcheck.ts
├── pi/                     pi-only namespace
│   ├── skills/     ──folder-symlink──► ~/.pi/agent/skills       (<shared> internal symlinks)
│   ├── prompts/    ──folder-symlink──► ~/.pi/agent/prompts      (<shared> commands + pi example prompts)
│   └── extensions/ ──folder-symlink──► ~/.pi/agent/extensions   (pi's own .ts + .json)
└── claude/                 claude-only namespace  (no extensions — claude has no .ts loader)
    ├── skills/     ──folder-symlink──► ~/.claude/skills         (<shared> internal symlinks)
    └── commands/   ──folder-symlink──► ~/.claude/commands       (<shared> internal symlinks)

Project-scoped (ms-app) — see ms-app/.agents-local/README.md:
  ms-app/.agents-local/               personal .pi / .omp / .claude / .mcp.json (durable home)
  ms-app/<worktree>/.agents/skills/   committed team skills (per branch)
```

## Layer by layer

| Layer | Canonical | pi | omp | claude |
|---|---|---|---|---|
| Global instructions | `GLOBAL_INSTRUCTIONS.md` | `~/.pi/agent/AGENTS.md` @import | `~/.omp/agent/AGENTS.md` @import | `~/.claude/CLAUDE.md` @import |
| Global MCP | `mcp.json` | `~/.pi/agent/mcp.json` symlink | `~/.omp/agent/mcp.json` symlink | `~/.claude.json` `mcpServers` ( synced copy, edit both) |
| Portable global skills | `skills/<name>` (shared bodies) | `~/.pi/agent/skills` → `pi/skills` folder-symlink | `~/.omp/agent/skills` → `omp/skills` folder-symlink | `~/.claude/skills` → `claude/skills` folder-symlink |
| Global slash commands | `commands/<name>.md` (shared bodies) | `~/.pi/agent/prompts` → `pi/prompts` folder-symlink | `~/.omp/agent/commands` → `omp/commands` folder-symlink | `~/.claude/commands` → `claude/commands` folder-symlink |
| Global agents | `omp/agents/` (omp format, omp only) | 8 built-ins (`~/.pi/agent/agents/` empty) | 6 built-ins + `~/.omp/agent/agents` → `omp/agents` folder-symlink | none global (`~/.claude/agents/` absent) |
| Models | — (per-engine) | `minimax-m3` (`~/.pi/agent/settings.json`) | `anthropic/claude-opus-5-5` (`omp/config.overlay.yml` via `PI_CONFIG_FILES`) — intentionally divergent | picker (`~/.claude/settings.json`) |
| Project skills (ms-app) | `.agents-local/.pi/skills/` + committed `<wt>/.agents/skills/` | native | native | via fan-in |
| Project agents (ms-app) | `.agents-local/.pi/agents/` + `.agents-local/.claude/agents/` (per-engine, see below) | direct | via `.pi/agents` | `.claude/agents` |
| Extensions | `omp/extensions/`, `pi/extensions/` (repo) | `~/.pi/agent/extensions` → `pi/extensions` folder-symlink | `~/.omp/agent/extensions` → `omp/extensions` folder-symlink | none (no extension system) |

## How worktrees get wired

`ms-app/.config/wt.toml` `pre-start`/`post-switch` call
`ms-app/.agents-local/setup.nu`, which symlinks the personal engine config from
`ms-app/.agents-local/` into the worktree, fans personal + committed skills into
`.omp/skills` and `.claude/skills`, and writes the `CLAUDE.md` / `.omp/AGENTS.md`
instruction wrappers. `post-start` runs `codegraph init -i <worktree>`.

See `ms-app/.agents-local/README.md` for where to put local skills, agents,
prompts, MCP, and instructions.

## Engine-specific notes

- **omp** built-in agents: `scout`, `reviewer`, `security-reviewer`, `sonic`,
  `task`, `seance` (`omp agents unpack --dir <tmp>` lists them). Own agents live
  in `omp/agents/*.md` and override a built-in with the same name. Their format
  is omp-only (`model` as role alias `"@slow"`, `tools`, `autoload-skills`,
  `read-summarize`, …; see omp docs `task-agent-discovery.md`) and incompatible
  with pi/claude. Don't run `omp agents unpack` into the user dir: unpacked
  copies would shadow future built-in updates.
- **pi** has 2 npm-package global skills (`pi-subagents`, `pi-utils-settings`)
  at `~/.pi/agent/npm/node_modules/` that omp + claude don't. They're
  pi-internal tooling; left alone.
- **claude** reads MCP from `~/.claude.json` top-level `mcpServers` (line ~1019),
  not the canonical. Editing `~/.config/agents/mcp.json` updates pi+omp only —
  sync claude's copy by hand. Claude's per-project `.mcp.json` (figma, sentry,
  miro) does work — all three agents read it.
- **context7** API key lives in `~/.config/nushell/env.nu` as
  `$env.CONTEXT7_API_KEY`. The canonical `mcp.json` runs context7 as a stdio
  subprocess (`npx @upstash/context7-mcp`) that inherits the env var — no key
  in any mcp.json.
- **Models** are intentionally divergent across pi and omp (same engine,
  different defaults). Decision documented; no alignment action.

## omp model routing

Roles live in `omp/config.overlay.yml` (versioned, same on every Mac), loaded
through `PI_CONFIG_FILES` (set by `nix/home.nix`, takes effect after a switch
and a new shell). Overlays are read-only for omp and beat
`~/.omp/agent/config.yml`, so change roles in the overlay, not via `/model`
(a role saved there is silently shadowed). `config.yml` stays untracked and
machine-local for UI and other settings omp writes itself.

Anthropic Pro for `default`, `plan` (used by `planner`) and `task` (Opus);
`senior` (Opus, fixed `:high` effort, used by the `senior` agent) and the
built-in `reviewer` (`task.agentModelOverrides`, also Opus `:high`);
`opencode-go` for `slow` (`gemini-4-argon`) and `smol`. When the Pro quota runs
out, `retry.fallbackChains["anthropic/*"]` switches to `opencode-go/gemini-4-argon`,
then `opencode-go/minimax-m4` (`retry.fallbackOn: usage-limit`, so
transient errors don't switch models).

The former `pai` overlay (`~/.omp/overlays/private.yml`, blocked `anthropic`)
was removed 2026-11-24; the automatic fallback replaces it. Check quota with
`omp usage`.

**Why opencode-go for the volume roles:** it is a flat rate with 5h/weekly/
monthly windows shared by all models, so what matters is each model's request
allowance, not its token price. Volume-heavy, low-judgement roles get the
cheapest allowance (`smol` → `deepseek-v4.1-flash`, ~43k requests/5h on Go);
`kimi-k3`/`kimi-k3.1-pro` (~100–150/5h) are too expensive for subagents.

**`opencode-zen` free endpoints are catalog-only — do not route to them.**
Verified 2026-08-30: every `*-free` id (`ling-3.0-flash-free`,
`minimax-m3-free`, `deepseek-v4-flash-free`, …) is listed by
`omp models --json` but rejected at request time for this account with
`401 … is not supported` or `Model is unavailable`. The catalog reflects the
provider's line-up, **not** this account's entitlements — so always send one
throwaway `-p` prompt before pinning a model to a role. The only working
zero-cost id found was `opencode-zen/big-pickle`, an unnamed stealth endpoint,
too unreliable for the automatically-invoked `smol` role.

**Merge semantics — the one trap (for any `--config` overlay):** arrays are
**replaced** by the higher layer, records are deep-merged. So an overlay's
`disabledProviders` must repeat `bedrock-mantle` from the global config, or it
silently comes back; `amazon-bedrock` is the catalog provider id and must be
listed separately — `bedrock-mantle` alone does not hide it.

The only overlay left, `~/.config/agents/omp-grammar-overlay.yml`, is tracked
here and unrelated to accounts: it disables config *discovery sources* for the
grammar extension's subprocess.

## Backups

`~/.config/agents/backup/pi-agent-agents/` — 5 custom agents removed from
`~/.pi/agent/agents/` on 2026-07-12: `scout`, `planner`, `reviewer`, `worker`
(were shadowing pi built-ins), `git-ops` (novel, no builtin equivalent).
All recoverable if needed.

## Project agents — per-engine (ms-app)

ms-app's per-engine agent duplication (`.pi/agents` vs `.claude/agents`, not
symlinkable because pi/claude frontmatter formats diverge) and its full
rationale now live with the project, in `ms-app/.agents-local/README.md`.

## opencode

Retired 2026-07-12. Files moved to `~/.Trash/opencode-*-2026-07-12`,
recoverable from Trash. `~/.config/opencode/` no longer exists; `wt.toml`
`pre-start` no longer symlinks `.opencode` or `opencode.json`.