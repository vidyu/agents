---
name: git-checkpoint
description: Save the current working tree as a named stash entry without touching the index, the working tree or the user's staging, so intermediate states of a long change can be restored. Use when you need a safe restore point between steps but must not commit, stage, or stash push/pop.
---

# Git Checkpoint

`git stash push` would clear the working tree and `git add` would change the user's staging. A checkpoint instead adds
everything to a **throwaway index** (`GIT_INDEX_FILE` copy), builds a stash commit from it (`git stash create`) and
stores it (`git stash store`). Working tree, real index and existing stash entries stay as they are.

## Commands

`scripts/git-checkpoint` next to this `SKILL.md` (call it by the skill's directory as shown when the skill was loaded;
it is not on `PATH`). Run it inside the repository.

| Goal | Command |
|---|---|
| Save a checkpoint | `git-checkpoint "cleanup 3: review step 2 fixes"` → prints `stash@{0}  <commit>  <message>` |
| List checkpoints | `git-checkpoint list` |
| Compare with now | `git diff 'stash^{/cleanup 3:}'` |
| Inspect a file in it | `git show 'stash^{/cleanup 3:}:path/to/file'` |

- Name checkpoints with a running number and a short reason (`cleanup N: …`); `stash^{/cleanup N:}` then finds them by
  message even after newer entries shift the `stash@{n}` numbers.
- Untracked files are included (`git add -A` in the throwaway index); ignored files are not.
- The script checks that `git diff --cached --stat` is unchanged afterwards and fails loudly otherwise.

## Restoring

Restoring changes the user's working tree: **only on the user's explicit request.** `git stash apply 'stash^{/…}'`
(never `pop`, never `drop` without being asked). A single file: `git restore --source='stash^{/…}' -- path`.

## When NOT to use

- The user allows commits: WIP or `--fixup` commits on the branch are better (they show up in `git log -L` / `blame`,
  and `rebase --autosquash` folds them later).
- Saving before a destructive git operation (rebase, reset): use a backup tag (`git tag backup-$(date +%s)`).
