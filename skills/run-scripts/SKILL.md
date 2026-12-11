---
name: run-scripts
description: Discover and run a project's package.json scripts via the run_script tool (npm/pnpm/yarn/bun auto-detected). Silent one-line summary on success, full errors only on failure — keeps context small. Use when running build, test, lint, typecheck or any package.json script.
---

# Run Scripts

The `run_script` tool lists and runs `package.json` scripts, auto-detecting the
package manager. Prefer it over raw `bash` for named scripts — a successful run
costs ~1 line of context.

## Listing scripts

Call `run_script` with **no `script` argument**. It returns each script name
and the command it runs:

```
$ pnpm (list) in /path/to/project
NN scripts (pnpm):
  build      turbo build
  typecheck  turbo typecheck
  ...
```

The command line *is* the description — npm/pnpm/yarn scripts have no separate
description field. Reading `package.json` `scripts` directly is the fallback.

## Running a script

Call `run_script` with `script: "<name>"`. Optional:

- `args` — extra arguments forwarded to the script.
- `cwd` — directory whose `package.json` to use (absolute, `~`, or relative to
  the session cwd); use for monorepo subpackages.
- `verbose` — return full output even on success.

## Output contract

- **Success** → one line: `✓ <pm> run <name> (<s>s)`, nothing else.
- **Failure** → the full stdout+stderr plus the exit code (tool errors out).

This is why it beats raw `bash` for scripts: successful runs stay tiny, and you
still get the complete error text when something breaks.

## Package-manager detection

Walking up from the target directory:

1. A `packageManager` field in the nearest `package.json` wins (authoritative
   under Corepack).
2. Else the first lockfile found: `pnpm-lock.yaml` → pnpm, `yarn.lock` → yarn,
   `bun.lockb`/`bun.lock` → bun, `package-lock.json`/`npm-shrinkwrap.json` → npm.
3. Else `npm`.

## When NOT to use

Long-running or interactive scripts (dev servers, file watchers, REPLs).
`run_script` waits for the process to exit and captures its output, so a
never-exiting script would hang. Use `bash` or `hub` (`op:"start"`) for those.
