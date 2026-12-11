#!/usr/bin/env nu

# setup-agents.nu — Link project-scoped agent config into the current directory.
#
# Usage:
#   nu setup-agents.nu                      # source = main git worktree
#   nu setup-agents.nu --source /path/to/source
#   nu setup-agents.nu --dry-run
#
# Links the following from $source into $cwd:
#   .mcp.json, .pi, .claude/agents, .claude/commands, .omp/agents
# into $cwd/.claude/skills/ and $cwd/.omp/skills/.
#
# Does NOT touch global engine config (~/.pi, ~/.omp, ~/.claude, ~/.config/agents).

def main [
  --source: path       # source directory (default: main git worktree)
  --dry-run            # print actions without applying
] {
  let cwd = ($env.PWD | path expand)
  let src = if $source != null {
    ($source | path expand)
  } else {
    let git_dir = try {
      ^git rev-parse --git-common-dir | str trim
    } catch {
      print -e "Error: not in a git repository and no --source given"
      exit 1
    }
    ($git_dir | path dirname | path expand)
  }

  if not ($src | path exists) {
    print -e $"Error: source directory '($src)' does not exist"
    exit 1
  }

  print $"Source: ($src)"
  print $"CWD:   ($cwd)"
  print ""

  # ---- self-heal: .claude/skills must be a real dir, not a stale symlink ----
  let skills_dir = ($cwd | path join ".claude" "skills")
  if ($skills_dir | path exists) and (($skills_dir | path type) == "symlink") {
    print $"self-heal: rm ($skills_dir)"
    if not $dry_run { rm $skills_dir }
  }
  let _ = if not $dry_run { mkdir $skills_dir }

  # ---- Category A: whole-dir / file symlinks ----
  let same_tree = ($src == $cwd)
  let entries = [".mcp.json", ".pi", ".claude/agents", ".claude/commands"]

  for entry in $entries {
    let source_path = ($src | path join $entry)
    let target_path = ($cwd | path join $entry)

    if not ($source_path | path exists) {
      print $"skip ($entry) \(source missing\)"
      continue
    }
    if $same_tree and ($source_path == $target_path) {
      print $"skip ($entry) \(source == target, would be self-referential\)"
      continue
    }
    if ($target_path | path exists) and (($target_path | path type) != "symlink") {
      print $"skip ($entry) \(real file at target, not clobbering\)"
      continue
    }

    print $"link ($entry) -> ($source_path)"
    if not $dry_run {
      ln -sfn $source_path $target_path
    }
  }

  # ---- omp whole-dir symlinks ----
  let omp_entries = [
    [src_suffix, target_suffix];
    [".pi/agents", ".omp/agents"]
  ]
  for map in $omp_entries {
    let source_path = ($src | path join $map.src_suffix)
    let target_path = ($cwd | path join $map.target_suffix)

    if not ($source_path | path exists) {
      print $"skip ($map.target_suffix) \(source missing\)"
      continue
    }
    if $same_tree and ($source_path == $target_path) {
      print $"skip ($map.target_suffix) \(source == target, would be self-referential\)"
      continue
    }
    if ($target_path | path exists) and (($target_path | path type) != "symlink") {
      print $"skip ($map.target_suffix) \(real file at target, not clobbering\)"
      continue
    }
    # Ensure parent directory exists
    let target_parent = ($target_path | path dirname)
    if not $dry_run { mkdir $target_parent }

    print $"link ($map.target_suffix) -> ($source_path)"
    if not $dry_run {
      ln -sfn $source_path $target_path
    }
  }

  # ---- Category B: skills fan-in ----
  # From main worktree .pi/skills/
  let main_skills_dir = ($src | path join ".pi" "skills")
  if ($main_skills_dir | path exists) {
    for sk in (glob $"($main_skills_dir)/*" | where {|p| ($p | path type) == dir}) {
      let name = ($sk | path basename)
      let link = ($skills_dir | path join $name)
      print $"link .claude/skills/($name) -> ($sk)"
      if not $dry_run { ln -sfn $sk $link }
    }
  }

  # From branch-local .agents/skills/
  let local_skills_dir = ($cwd | path join ".agents" "skills")
  if ($local_skills_dir | path exists) {
    for sk in (glob $"($local_skills_dir)/*" | where {|p| ($p | path type) == dir}) {
      let name = ($sk | path basename)
      let link = ($skills_dir | path join $name)
      print $"link .claude/skills/($name) -> ($sk)"
      if not $dry_run { ln -sfn $sk $link }
    }
  }
  # ---- Category C: omp per-worktree skills (mirrors claude pattern) ----
  let omp_skills_dir = ($cwd | path join ".omp" "skills")
  let _ = if not $dry_run { mkdir $omp_skills_dir }
  if ($main_skills_dir | path exists) {
    for sk in (glob $"($main_skills_dir)/*" | where {|p| ($p | path type) == dir}) {
      let name = ($sk | path basename)
      let link = ($omp_skills_dir | path join $name)
      print $"link .omp/skills/($name) -> ($sk)"
      if not $dry_run { ln -sfn $sk $link }
    }
  }
  # From branch-local .agents/skills/
  if ($local_skills_dir | path exists) {
    for sk in (glob $"($local_skills_dir)/*" | where {|p| ($p | path type) == dir}) {
      let name = ($sk | path basename)
      let link = ($omp_skills_dir | path join $name)
      print $"link .omp/skills/($name) -> ($sk)"
      if not $dry_run { ln -sfn $sk $link }
    }
  }

  print ""
  print "Done."
}
