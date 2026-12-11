# Repository Guidelines

## Project Overview

`~/.config/agents` is the **canonical shared configuration** for three agent
engines on this machine — **pi**, **omp**, and **claude**. It is configuration
and documentation only: no source code, no build system, no tests, no lockfiles.

- **Global session instructions** — behavioral norms (nushell preference,
  codegraph-first navigation, subagent routing, step-by-step working rules)
  imported by every engine.
- **MCP server registry** — `mcp.json`, the shared list of tool servers.
- **Portable skill packs** — `skills/`, engine-agnostic how-to manuals.
- **Retired agent backup** — `backup/pi-agent-agents/`, a frozen snapshot of 5
  removed custom agents.

An AI editing this repo is editing the shared runtime config for all three
engines at once — changes propagate via `@import` and symlinks.

## Architecture & Data Flow

Fan-in: one canonical dir, three engine readers pointing back at it.

- **Global instructions** — each engine's top-level file is a one-line
  `@import` stub pulling canonical `GLOBAL_INSTRUCTIONS.md`:
  - `~/.pi/agent/AGENTS.md` → `@~/.config/agents/GLOBAL_INSTRUCTIONS.md`
  - `~/.omp/agent/AGENTS.md` → `@~/.config/agents/GLOBAL_INSTRUCTIONS.md`
  - `~/.claude/CLAUDE.md` → `@~/.config/agents/GLOBAL_INSTRUCTIONS.md`
- **MCP** — `mcp.json` is symlinked into pi + omp; claude reads its own
  `~/.claude.json` `mcpServers` block and **must be hand-synced** (edit both).
- **Skills** — shared bodies live in `skills/` (source of truth). Each engine's
  `skills/` dir is a **folder-symlink** to a per-engine namespace
  (`omp/skills`, `pi/skills`, `claude/skills`); those namespaces hold
  engine-only skills as real dirs plus internal symlinks (`../../skills/<name>`)
  to the shared ones.
- **Extensions** — `.ts`/`.js` modules, omp + pi only (claude has none). Each
  engine's `extensions/` dir folder-symlinks to `omp/extensions` / `pi/extensions`.
- **Backups** — `backup/` is dormant; not linked to any engine.

**Worktree wiring** lives in the project (`ms-app/.config/wt.toml`), not here:
`pre-start`/`post-switch` call `ms-app/.agents-local/setup.nu`, which projects the
personal engine config from `ms-app/.agents-local/` into the worktree (symlinks +
skill fan-in + `CLAUDE.md`/`.omp/AGENTS.md` instruction wrappers); `post-start`
runs `codegraph init -i <worktree>`. See `ms-app/.agents-local/README.md` for
where local skills/agents/prompts/MCP/instructions go.

## Key Directories

- `~/.config/agents/` — root; 3 manifests (`README.md`, `AGENTS.md`,
  `GLOBAL_INSTRUCTIONS.md`, `mcp.json`) + 2 subdirs. See *Important Files*.
- `skills/` — shared skill bodies (source of truth), one dir per skill with one
  `SKILL.md`. Fanned to engines via their namespaces. Currently:
  `apple-reminders-calendar`, `gitlab-mr-comments`, `run-scripts`,
  `worktree-cleanup`.
- `omp/`, `pi/`, `claude/` — per-engine namespaces, each folder-symlinked into
  the engine's agent dir. `<engine>/skills/` = engine-only skills (real) +
  internal symlinks to shared `skills/`. `omp/extensions/` + `pi/extensions/` =
  `.ts` extensions (claude has no extension system). `omp/agents/` = own omp
  task agents (`planner`, `senior`, `deutschlehrer`). Drop a new file here and
  the engine auto-loads it — no per-item symlink.
- `backup/pi-agent-agents/` — frozen 2026-07-12 snapshot of 5 retired pi-format
  agents (`scout`, `planner`, `reviewer`, `worker`, `git-ops`). Not wired
  anywhere; recoverable. `git-ops` is the only one with no built-in equivalent.

## Development Commands

No build/test/lint — pure config. The relevant operations:

- **Add a shared skill** — create `skills/<kebab-name>/SKILL.md` (two-key
  frontmatter: `name`, `description`), then add an internal symlink
  `../../skills/<name>` inside each engine namespace that should see it
  (`omp/skills/`, `pi/skills/`, `claude/skills/`).
- **Add an engine-only skill** — create `<engine>/skills/<name>/SKILL.md`
  (e.g. `omp/skills/skill-authoring/`). Auto-discovered; no symlink.
- **Add an omp agent** — create `omp/agents/<name>.md` (omp frontmatter:
  `name`, `description`, optional `model: "@<role>"`, `tools`,
  `autoload-skills`, …). Auto-loaded via the `~/.omp/agent/agents`
  folder-symlink (wired in `nix/home.nix`); no per-item symlink. A file named
  like a built-in (`reviewer`, `task`, …) overrides it.
- **Add an extension** (omp/pi only) — drop `<engine>/extensions/<name>.ts` into
  the repo. Auto-loaded via the folder-symlink; no per-item wiring. Claude has
  no extension system.
- **Edit MCP servers** — edit `mcp.json` (updates pi + omp via symlink).
  **Also** hand-sync claude's `~/.claude.json` `mcpServers` block. Never put
  secrets in `mcp.json` — the context7 key lives in `~/.config/nushell/env.nu`
  as `$env.CONTEXT7_API_KEY`, inherited by the stdio subprocess.
- **Edit global instructions** — edit `GLOBAL_INSTRUCTIONS.md` (imported by all
  engines). Do **not** put repo-specific guidance there.
- **Re-index codegraph** after structural edits to an indexed project:
  `codegraph init -i <worktree>`.
- **Validate an @import** — each engine stub must be exactly one line, e.g.
  `@~/.config/agents/GLOBAL_INSTRUCTIONS.md` (27 bytes).

## Code Conventions & Common Patterns

- **Frontmatter schemas diverge by file type — get this right:**
  - `SKILL.md` (portable skills): two keys only — `name`, `description`,
    delimited by `---`. No `tools`/`model`.
  - Agent defs (pi engine format): richer — `name`, `description`, `model`
    (e.g. `github-copilot/claude-sonnet-4.5`), `tools` (comma list, lowercase),
    `inheritProjectContext`, `extensions`.
  - Never reuse one engine's frontmatter in another's file — pi's 7+
    engine-specific fields (`thinking`, `systemPromptMode`, `inheritSkills`,
    `defaultReads`, `output`, `async`, …) crash claude (see README "Project
    agents").
- **Naming** — top-level manifests uppercase (`README.md`, `AGENTS.md`); JSON
  lowercase (`mcp.json`). Skills: kebab-case dir matching the `name:` field,
  single `SKILL.md`. Agent files: kebab-case lowercase matching `name:`.
- **Headings** — Title Case `#`/`##`; bash code fences use ```bash. Output and
  handoff sections are explicit and fenced (`## Files Retrieved`, `## Goal`,
  `## Plan`).
- **Directive language** — RFC-2119 keywords (`MUST`/`NEVER`/`SHOULD`); backtick
  all file paths; terse imperative tone.
- **Subagent loop** — `planner reasons → worker edits → reviewer validates`.
  Route cheap/fast models (Haiku-class) to reads/grep/mechanical edits;
  capable models to planning/review/synthesis.
- **Read-only safety** — scout + planner omit write tools to enforce read-only;
  git-ops is bash-only with a mandatory backup tag before destructive ops and a
  stop-after-2-failures rule.

## Important Files

- `GLOBAL_INSTRUCTIONS.md` — session behavior imported by all 3 engines
  (nushell, codegraph-first, working rules). Edit only for cross-engine norm
  changes.
- `AGENTS.md` — this file; repo-level guide for working in this config canon.
  Not imported by engines.
- `README.md` — full architectural wiring, engine-specific notes, backup
  rationale. Authoritative for cross-engine quirks.
- `mcp.json` (VacBook) — 5 servers: `context7`, `tavily`, `codegraph` (all
  `npx -y …` stdio), `apple-reminders` (`node server.js`), `mail` (`start.sh`).
- `skills/gitlab-mr-comments/SKILL.md` — posting inline resolvable discussion
  threads on GitLab MR diffs via `glab` (DiffNote positioning, required
  `Content-Type` header).
- `skills/worktree-cleanup/SKILL.md` — list/audit/remove stale git worktrees
  via `workmux`: keep `develop` + any branch on origin; `workmux remove -f
  <worktree-name>` (deletes worktree, tmux window and branch).
- `backup/pi-agent-agents/*.md` — 5 retired agent definitions (see Key
  Directories).

## Runtime/Tooling Preferences

- **Shell: nushell first** for structured data (JSON/CSV/lists). Invoke via
  `nu -c '...'` in **single quotes** — double quotes let the POSIX shell expand
  `$r`/`$it`/`$env` before nushell sees them, silently corrupting closures.
  Never pipe *into* nu — `nu -c '...'` must start the pipeline. Use
  `from json | get | where | select`. Pipe to `| table --theme none` to keep
  output compact.
- **Bash tool runs POSIX sh**, not nushell — that's why the single-quote rule
  exists. `sed` is GNU sed 4.9 (not BSD); use GNU syntax.
- **Navigation: codegraph-first.** When a project has `.codegraph/`, use
  `codegraph_explore` / `codegraph_search` / `codegraph_callers` /
  `codegraph_impact`; fall back to grep only for plain-text (log strings, config
  values, TODOs).
- **Git** — interactive rebase uses `GIT_EDITOR=true` (no terminal editor).
  Destructive ops get a backup tag first (`git tag backup-$(date +%s)`). Stop
  after 2 failed attempts at the same approach.
- **Engines & models** — pi (`minimax-m3`), omp (Anthropic Pro: Sonnet 5.5
  `default`, Opus 5.5 `plan`; opencode-go: `deepseek-v4-pro` `slow`, `glm-5.3`
  `task`, `deepseek-v4.1-flash` `smol`; intentionally divergent), claude
  (picker). Backup agents reference
  `github-copilot/claude-{haiku-4.5,sonnet-4,sonnet-4.5}`.
- **omp fallback** — Pro-Quota leer → `retry.fallbackChains["anthropic/*"]`
  wechselt automatisch auf `opencode-go/deepseek-v4-pro`. Kein `pai`-Overlay
  mehr (entfernt 2026-11-24); siehe `README.md` → *omp model routing*.
- **MCP launchers** — stdio via `npx -y <pkg>` (context7/chrome-devtools/tavily)
  or the `codegraph` binary; no HTTP servers. Secrets
  live in `~/.config/nushell/env.nu`, never in `mcp.json`.
- **Retired** — opencode was removed 2026-07-12; do not re-add `.opencode` or
  `opencode.json` to `wt.toml`.

## Testing & QA

No automated suite — this is config. QA is verification by inspection:

- **After editing wiring** — confirm each engine stub is a single
  `@~/.config/agents/GLOBAL_INSTRUCTIONS.md` line and that
  `GLOBAL_INSTRUCTIONS.md` resolves (exists, non-empty).
- **After editing MCP** — grep `mcp.json` for the change, then confirm claude's
  `~/.claude.json` `mcpServers` block matches it (manual sync).
- **After adding/editing a skill** — confirm it resolves through the engine
  folder-symlink (`~/.<engine>/agent/skills/<name>/SKILL.md` readable) and that
  frontmatter has only `name` + `description`. For omp, launch a session and
  confirm the skill/tool is listed (pi/claude: structural check only).
- **After engine-format agent edits** — scratch-load the agent in its target
  engine to confirm frontmatter is accepted (pi's engine-specific fields crash
  claude — see README "Project agents").
- **Cross-engine change** — edits to `GLOBAL_INSTRUCTIONS.md` or `mcp.json`
  affect pi/omp/claude simultaneously; reason about all three before committing.