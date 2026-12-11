---
name: skill-authoring
description: How skills are structured, named, and wired across pi/omp/claude on this machine — the SKILL.md format, shared vs. omp-only placement, and the fan-out symlinks. Use when creating, editing, moving, or reviewing a skill under ~/.config/agents.
---

# Authoring Skills

Skills live under `~/.config/agents/` and are the source of truth for all three
engines (pi, omp, claude). This skill is the convention guide for writing new
ones and placing them correctly. For the full cross-engine wiring table (MCP,
instructions, agents, extensions, worktrees), read
`~/.config/agents/README.md` — this skill only covers skills.

## Anatomy of a skill

One skill = one directory containing a `SKILL.md`:

```
<name>/
└── SKILL.md      # required; the whole skill for simple ones
```

Extra files (scripts, templates, data) may sit beside `SKILL.md` in the same
directory and be referenced by relative path. Keep the directory self-contained.

### SKILL.md format

```markdown
---
name: <kebab-case>          # MUST equal the directory name
description: <one sentence: what it does + when to use it>
---

# <Title Case Name>

<1–3 sentence orientation: what problem, what mechanism.>

## <Section>
...
```

- **Frontmatter** is YAML with exactly `name` and `description`.
- `name` is kebab-case and MUST match the containing directory name.
- `description` is a single sentence, third-person, that both **describes** the
  capability and states **when to use it** (trigger phrases the loader matches
  on). End it with a `Use when …` clause. This string is what surfaces in the
  agent's skill list, so it is the only thing the agent sees before deciding to
  open the skill — make the trigger unambiguous.
- One `#` H1 title, then `##` sections. Body is English (all skills here are),
  concise and imperative.

### Body conventions (follow the existing skills)

- **Lead with mechanism**, then steps. Prerequisites first if any (`## Prerequisites`).
- **Runnable commands** in fenced blocks; prefer `nu -c '…'` for structured data
  (see `GLOBAL_INSTRUCTIONS.md`), plain `bash` otherwise.
- **Tables** for "goal → command / flag" or "user says → action" mappings
  (see `nvim-control`).
- **Gotchas / quoting / escaping** called out explicitly near the commands.
- **`## When NOT to use`** whenever there's a sharp boundary (see `run-scripts`).
- **Safety**: if the skill touches the user's live state (editor, files, git),
  say what needs explicit permission — never destructive-by-default.

## Placement: shared vs. omp-only

Decide first, because it changes where the real file goes.

| | Shared (pi + omp + claude) | omp-only |
|---|---|---|
| Real body | `~/.config/agents/skills/<name>/SKILL.md` | `~/.config/agents/omp/skills/<name>/SKILL.md` |
| Reaches omp via | per-skill symlink `omp/skills/<name>` → `../../skills/<name>` | folder-symlink `~/.omp/agent/skills` → `omp/skills` (automatic) |
| Use when | engine-agnostic (CLI tools, git, APIs) | relies on omp-specific features: `hub` process control, TUI `/collab`, omp tools/extensions |

**omp-only (this repo, "nur für OMP"):** just create the directory under
`~/.config/agents/omp/skills/<name>/` and write `SKILL.md`. Because
`~/.omp/agent/skills` is a folder-symlink to `omp/skills`, it appears in omp
immediately — **no extra symlink step**. `skill-authoring` is the reference example.

**Shared:** put the body in `~/.config/agents/skills/<name>/`, then fan it out by
symlinking it into each engine's namespace:

```bash
for e in pi omp claude; do
  ln -sfn ../../skills/<name> ~/.config/agents/$e/skills/<name>
done
```

(These per-engine dirs are themselves folder-symlinks into `~/.pi` / `~/.omp` /
`~/.claude`, so the skill then resolves for every engine. See the README wiring
table for the exact holders.)

## Checklist for a new skill

1. Pick shared vs. omp-only (above).
2. Create `<name>/SKILL.md` in the right root; `name` == directory name.
3. Write a `description` with a clear `Use when …` trigger.
4. Body: orientation → prerequisites → steps/commands → tables → gotchas →
   when-not-to-use.
5. Shared only: add the per-engine symlinks.
6. Verify it resolves: `read` `~/.omp/agent/skills/<name>/SKILL.md` (and the pi/
   claude paths for shared skills) — the symlink must dereference to your body.

## Slash commands (thin entry points to a skill)

A command is a user-typed `/name` that usually just invokes a skill. Same
canonical-plus-fan-out pattern as shared skills, but one `.md` file each:

```markdown
---
description: <one line shown in the command picker>
---

Use the `<skill>` skill. <ordering / safety constraints>.

$ARGUMENTS
```

Body in `~/.config/agents/commands/<name>.md`; fan out per engine (namespaces
are folder-symlinked to `~/.omp/agent/commands`, `~/.claude/commands`, and
`~/.pi/agent/prompts` — pi calls them prompts):

```bash
for d in omp/commands claude/commands pi/prompts; do
  ln -sfn ../../commands/<name>.md ~/.config/agents/$d/<name>.md
done
```

Keep the logic in the skill; the command only names it and adds constraints.

## Notes

- Don't invent a second convention beside these — mirror an existing skill
  (`run-scripts`, `nvim-control`, `worktree-cleanup`).
- Keep skills small and single-purpose; if it grows two unrelated jobs, split it.
- The canonical layout and rationale for *everything else* (instructions, MCP,
  agents, extensions, project/worktree wiring) is in
  `~/.config/agents/README.md` — reference it, don't duplicate it here.
