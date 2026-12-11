---
name: guided-review
description: Run a large code review together with the user step by step — split into areas, reviewer findings per step, the user's decisions, fixes by an implementing agent, checkpoints, and a nvim quickfix tour per step. Use when the user wants to review a big feature or branch with you before committing, or asks to be walked through changes in nvim file by file.
---

# Guided Review

A big change is reviewed in **steps** (one area each). Per step: a `reviewer` agent finds issues, the user decides,
an implementing agent fixes, then a checkpoint. The user follows along in nvim through quickfix lists; one markdown file
tracks progress so the review survives compaction and new sessions.

## Prerequisites

- Skills: `nvim-control` (`nv` helper, quickfix tours), `git-checkpoint` (restore points without touching the index).
- Agents: `reviewer` (built-in, read-only) for findings and second opinions; `senior` (`~/.omp/agent/agents/senior.md`)
  for fixes that need decisions; `task` for fixes with a clear spec. Edits under ~30 lines: do them yourself.
- Working material goes to the project's local, git-excluded `.work/` (`/.work/` in `.git/info/exclude`), never into
  `docs/` or a commit.

## 1. Plan the steps

Split the diff (`git diff <base>...`) into 5–9 areas in **reading order**: core/model first, then rules, views, wiring,
texts, docs. Write `.work/review-progress.md`:

```
#  Area                     Status  Findings      Note
-  -----------------------  ------  ------------  ---------------------------------
1  Fret positions (core)    ✅      6 (4 fixed)   cleanup 9
2  Interaction rules        ⏳      –             –
```

Show it with `nv open .work/review-progress.md` and update it after every step.

## 2. Per step

1. **Reviewer** (`task`, agent `reviewer`): only the files of this step; evidence-backed findings, no theoretical ones;
   report ≤ 8 lines plus `.work/review-stepN.md` with `file:line – problem – fix` per finding.
2. **Tour**: write `.work/review-stepN.qf`, **one entry per finding** (`path:line:1: [n/N] short text`), load with
   `nv qf`, jump with `nv cmd 'cc N'` — never `next`. Explain one finding per turn (what, why, proposed fix) and wait.
3. **Decisions**: collect the user's answers in `.work/review-stepN-decisions.md`. Offer "alle übernehmen?" when the
   fixes are obvious; ask separately only for real trade-offs. A finding without evidence (or contradicted by the user's
   device test) is dropped, not argued.
4. **Fix**: `senior` (or `task`) with the decisions file as the spec; files in scope only; it builds, tests, lints and
   reports ≤ 8 lines. Reuse the same warm agent for follow-ups in this step.
5. **Checkpoint**: `git-checkpoint "cleanup N: review step M fixes"`, note `cleanup N` in the progress table.
6. **Device/simulator check** by the user where behaviour changed; the user's observation beats any reasoning.

## 3. Walkthrough of a finished change

When the user asks to be led through changes "file by file": one `.qf` entry **per file** in reading order, text =
`[n/N] what changed (k places)`. Per file: read `git diff HEAD -- <file>`, explain the change and why in a few bullets
(name Swift/language idioms briefly, no beginner explanations), then wait for "weiter".

## 4. Finish

- Run the project's full checks once (tests, format, lint, spelling) before proposing a commit.
- Commit only on the user's command; one commit per self-contained change (later steps often change earlier files, so
  one commit for the reviewed feature is normal). Fixes that belong to an already reviewed but unpushed commit: offer
  `--amend` / `--fixup`.
- Leave `.work/` in place until the user has tested; then ask before deleting it.

## When NOT to use

- Small changes (a few files): review inline, no steps, no progress file.
- Pure read-only audits without fixes: `reviewer` / `security-reviewer` alone.
