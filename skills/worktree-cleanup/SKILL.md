---
name: worktree-cleanup
description: List git worktrees, audit merge/remote state, and remove stale worktrees with workmux. Use when cleaning up merged or abandoned worktrees or freeing disk space.
---

# Worktree Cleanup

Uses `workmux` to manage git worktrees (bare-repo setup). `workmux remove` deletes worktree, tmux window AND local branch.

**Never remove anything without the user's explicit approval per group.**

## 1. Audit (read-only)

```bash
workmux list
git remote update origin --prune
```

Per worktree: remote exists? merged into origin/develop? uncommitted changes?

```bash
git worktree list --porcelain | awk '/^worktree /{w=$2} /^branch /{sub("refs/heads/","",$2); print w"\t"$2}' \
| while IFS=$'\t' read -r w b; do
  r=MISSING; git show-ref --verify --quiet "refs/remotes/origin/$b" && r=EXISTS
  m=no; git merge-base --is-ancestor "$b" origin/develop 2>/dev/null && m=merged
  d=$(git -C "$w" status --porcelain | grep -v '^??' | wc -l | tr -d ' ')
  echo "$r	$m	dirty=$d	$b	${w##*/}"
done | sort
```

For branches not merged (squash merges): check whether patches are already in develop:

```bash
git cherry origin/develop <branch> | grep -c '^+'   # 0 = all changes in develop
```

## 2. Classify & present

| Group | Criteria | Default |
|---|---|---|
| Safe | remote gone, merged or cherry=0, clean, ticket closed | propose removal |
| Dirty merged | merged but uncommitted changes | show diff, ask |
| Unmerged | cherry>0 (local-only commits) | ask, default keep |
| Reopened ticket | ticket reopened/open | default keep |
| Keep | `develop`, `main`, branch exists on origin, unpushed work | never remove |

Show sizes (`du -sh <worktree>`); large ones (~8 GB) usually contain native builds.

## 3. Remove (after approval)

```bash
workmux remove -f <worktree-name> ...     # -f: no prompt, ignores uncommitted changes
workmux remove -k <worktree-name>         # keep the local branch
workmux remove --gone                     # all whose upstream was deleted (review first!)
```

Verify: `workmux list`, `df -h /`.
