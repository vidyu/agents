---
name: nvim-control
description: Find the running Neovim instance for the current project and drive it remotely (open files, move the cursor, select in visual mode, read the open buffer, walk through locations via quickfix) via its --server socket. Use when the user says they have nvim open and asks you to show, open, select, or navigate to something in their editor.
---

# Controlling a running Neovim

The user runs Neovim in a terminal. Each `nvim` process exposes an RPC **server socket**; a second `nvim --server SOCK …`
opens files, sends keystrokes or evaluates expressions in the live session. No plugin needed.

There are usually **several** nvim instances (one per tmux pane / worktree). The right one is the instance whose
**working directory** is the current project.

## The `nv` helper

`scripts/nv` next to this `SKILL.md` does the socket lookup and quoting. Call it by that path (the skill's directory as
shown when the skill was loaded, e.g. `<skill dir>/scripts/nv`); it is not on `PATH`. Run it from the project (any
subdirectory works): it picks the nvim whose cwd is the git toplevel of `$PWD` (else `$PWD`) and refuses when there is
none or more than one.

| Goal | Command |
|---|---|
| Open a file (current window), optionally at a line | `nv open path/to/file.swift:42` |
| Walk through locations (see below) | `nv qf docs/walkthrough.qf`, then `nv cmd 'cc 3'` |
| Next / previous quickfix entry | `nv next` / `nv prev` |
| Reload files changed on disk | `nv reload` |
| Any Ex command | `nv cmd '<ex command>'` (single quotes) |
| Read state | `nv expr '<vimscript>'`, prints the result |

Read what's open before moving the user's view:

```bash
nv expr 'expand("%:.")'   # current file, repo-relative
nv expr '&filetype'       # 'snacks_dashboard'/'alpha'/'' == no real file open
nv expr 'len(getqflist())'
```

## Walk the user through several locations (quickfix file — preferred)

For a review or "show me what changed", **do not open one tab per file** (the user dislikes tabs). Write a quickfix file
and load it; the quickfix window becomes the table of contents.

```
NoteNavigator/Utilities/IdentifiedStaff.swift:129:1: [1/3] Core: noteIDs, note(for:)
NoteNavigator/ContentView.swift:134:1: [2/3] Edit sheet: Binding with fallback
NoteNavigatorTests/IdentifiedStaffTests.swift:99:1: [3/3] Tests for remove by ID
```

- One entry **per finding / per step**, numbered `[n/N]`, in reading order. Paths relative to the project root.
- Take line numbers from the current files (grep), never from memory.
- Load with `nv qf <file>` (jumps to entry 1); move with `nv cmd 'cc N'` rather than `nv next`, so a stray keypress by
  the user cannot desync the tour. Explain one entry per turn and wait for "weiter".
- `:cfile` replaces the current list; older lists stay reachable with `:colder`.
- To show a notes/progress file, `nv open <file>` — not `tab drop`.
- After opening a prose file (Markdown, text), pick the spell checker by project config, buffer-local:
  - Project has a cspell config (`cspell.json`, `.cspell.json`, `cspell.config.*`, or a `cspell` key in
    `package.json`, at the git root): `nv cmd 'setlocal nospell'` — cspell (via nvim-lint) already checks with the
    project's dictionaries; Vim spell would duplicate it and flag code terms.
  - No cspell config: `nv cmd 'setlocal spell spelllang=de,en'` for German prose (English code terms), else
    `spelllang=en`. Only if `globpath(&rtp, "spell/<lang>.*.spl")` is non-empty — a missing language triggers a
    blocking download prompt.

## Select a range in Visual mode

```bash
nv cmd '76' && nv cmd 'normal! V83G'
nv expr 'mode()'   # 'V' when it worked
```

Charwise: `normal! v` plus motions.

## Fallback: find the socket by hand

If `nv` is unavailable, map each nvim process to its cwd and socket with `lsof` and pick the one whose cwd is the
project:

```bash
for pid in $(pgrep -f 'nvim --embed'); do
  cwd=$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p')
  sock=$(lsof -a -p "$pid" -U -Fn 2>/dev/null | sed -n 's/^n//p' | grep '/nvim\.' | head -1)
  echo "pid=$pid cwd=$cwd sock=$sock"
done
nvim --server "$SOCK" --remote-send '<C-\><C-N>:edit path/to/file<CR>'
```

Sockets live under `$TMPDIR` with randomized paths: read them from `lsof`, never guess. cwd is the reliable
discriminator, not start time or tty.

## Gotchas

- `nv open` / `nv qf` change the buffer in the user's current window: non-destructive, but it moves their view. Fine
  for "show me X"; ask first if the user only asked a question.
- `nv cmd` sends keys as typed (`<C-\><C-N>:…<CR>`): Ex commands only, one line; `<` is escaped for you.
- Never `:w`, `:wq`, `:bd!` or other destructive commands remotely without explicit permission: these are the user's
  own buffers.
- New terminal / new nvim → `nv` finds it on the next call; two nvims in the same project → close one or use the
  fallback.

## When NOT to use

- The user has no nvim open, or wants the file only shown in chat: use `read`.
- Editing files: edit on disk, then `nv reload`; never type into the user's buffer.
