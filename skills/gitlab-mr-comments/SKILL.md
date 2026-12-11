---
name: gitlab-mr-comments
description: Post inline resolvable discussion threads on GitLab MR diffs via glab CLI API
---

# GitLab MR Inline Comments

Post resolvable inline discussion threads on MR diffs using the GitLab API via `glab`.

## Get Diff Refs

```bash
nu -c 'glab api "projects/:id/merge_requests/<IID>" | from json | get diff_refs'
```

Returns `base_sha`, `head_sha`, `start_sha` — needed for every comment.

## Post a Comment

```bash
glab api "projects/:id/merge_requests/<IID>/discussions" -X POST \
    -H "Content-Type: application/json" \
    --input - <<'EOF'
{
  "body": "Your comment here",
  "position": {
    "position_type": "text",
    "base_sha": "<base_sha>",
    "head_sha": "<head_sha>",
    "start_sha": "<start_sha>",
    "new_path": "path/to/file.ts",
    "old_path": "path/to/file.ts",
    "new_line": 18
  }
}
EOF
```

## Line Positioning Rules

| Line type | Set |
|-----------|-----|
| Added line (only in new file, `+` in diff) | `"new_line": N` only |
| Deleted line (only in old file, `-` in diff) | `"old_line": N` only |
| Context line (exists in both) | `"old_line": N, "new_line": M` (both required) |

**Critical:** If you only set `new_line` for a context line, the API returns 400 (`line_code can't be blank`). Always check whether the target line is added or context.

## How to Determine Line Type

From `glab mr diff` output or the diff hunk:
- Lines starting with `+` → added (new only)
- Lines starting with `-` → deleted (old only)  
- Lines with no prefix → context (both old and new)

Count new line numbers from the hunk header `@@ -old_start,old_count +new_start,new_count @@`.

## Content-Type Header

**Required:** `-H "Content-Type: application/json"` — without it, `glab` sends form-encoded data which creates `DiscussionNote` (floating) instead of `DiffNote` (inline).


## Verify Posted Comments

Check that comments are `DiffNote` (inline) not `DiscussionNote` (floating):

```bash
nu -c 'glab api "projects/:id/merge_requests/<IID>/discussions" | from json | where notes.0.author.username == "<username>" | select id notes.0.type notes.0.position.new_line notes.0.body'
```

`type` should be `DiffNote`. If it's `DiscussionNote`, the comment is floating — delete and re-post with correct Content-Type and line positioning.
