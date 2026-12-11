/**
 * Spellcheck Extension - real-time spellcheck as you type in the omp editor.
 * Uses hunspell with en_GB + de_DE dictionaries.
 * Marks misspelled words in the editor and shows suggestions in a widget below it.
 *
 * Usage: auto-loaded from ~/.omp/agent/extensions/
 */

import type { ComposerDecorator, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { spawnSync } from "node:child_process";
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const DICPATH = "/run/current-system/sw/share/hunspell";
const DICTS = "en_GB,de_DE";
const DEBOUNCE_MS = 400;
const PERSONAL_DICT = join(homedir(), ".hunspell_personal");

// Cache to avoid re-checking known words
const cache = new Map<string, string | null>(); // word -> null (ok) or suggestion string

function ensurePersonalDict(): void {
  if (!existsSync(PERSONAL_DICT)) {
    // Hunspell personal dict format: first line is word count or empty
    writeFileSync(PERSONAL_DICT, "0\n");
  }
}

function addToPersonalDict(word: string): void {
  ensurePersonalDict();
  // Read current content, increment count, append word
  const content = readFileSync(PERSONAL_DICT, "utf-8");
  const lines = content.split("\n");
  // Check if already present
  if (lines.includes(word)) return;
  // Update count (first line) and append word
  const count = parseInt(lines[0] ?? "0", 10) || 0;
  lines[0] = String(count + 1);
  lines.push(word);
  writeFileSync(PERSONAL_DICT, lines.join("\n"));
  // Clear from cache
  cache.delete(word);
}

function checkWords(words: string[]): string | undefined {
  const uncached = words.filter((w) => !cache.has(w));
  if (uncached.length === 0) return undefined;

  try {
    const input = uncached.map((w) => `^${w}`).join("\n") + "\n";
    const args = ["-d", DICTS, "-a"];
    if (existsSync(PERSONAL_DICT)) args.push("-p", PERSONAL_DICT);
    const proc = spawnSync("hunspell", args, {
      input,
      env: { ...process.env, DICPATH },
      encoding: "utf-8",
      timeout: 2000,
    });

    if (proc.stderr && proc.stderr.trim()) {
      return proc.stderr.trim();
    }

    const result = proc.stdout ?? "";
    const lines = result.split("\n");
    let wordIdx = 0;
    for (const line of lines) {
      if (line.startsWith("@(#)")) continue;
      if (line === "") {
        wordIdx++;
        continue;
      }
      const word = uncached[wordIdx];
      if (!word) continue;

      if (line.startsWith("*") || line.startsWith("+") || line.startsWith("-")) {
        cache.set(word, null);
      } else if (line.startsWith("&")) {
        const suggestions = line.split(": ")[1]?.split(", ").slice(0, 3).join(", ") ?? "";
        cache.set(word, suggestions);
      } else if (line.startsWith("#")) {
        cache.set(word, "(no suggestions)");
      }
    }
    for (const w of uncached) {
      if (!cache.has(w)) cache.set(w, null);
    }
  } catch (err) {
    for (const w of uncached) {
      if (!cache.has(w)) cache.set(w, null);
    }
    return err instanceof Error ? err.message : String(err);
  }

  return undefined;
}

interface Token {
  word: string;
  start: number;
  end: number;
}

// Splits text into checkable sub-words, breaking identifiers (camelCase,
// snake_case, digit runs) into parts so `applyQueue` checks as "apply" + "Queue".
function extractTokens(text: string): Token[] {
  const tokens: Token[] = [];
  for (const m of text.matchAll(/[\p{L}\p{N}_'\u2019]+/gu)) {
    const run = m[0];
    const base = m.index ?? 0;
    const isIdentifier = /[_\p{N}]/u.test(run) || /\p{Ll}\p{Lu}/u.test(run);
    if (isIdentifier) {
      // camelCase / PascalCase / acronym boundaries (letters only).
      for (const sm of run.matchAll(/\p{Lu}+(?=\p{Lu}\p{Ll})|\p{Lu}?\p{Ll}+|\p{Lu}+/gu)) {
        const w = sm[0];
        if (w.length >= 3) {
          const start = base + (sm.index ?? 0);
          tokens.push({ word: w, start, end: start + w.length });
        }
      }
    } else if (/^[\p{L}][\p{L}'\u2019]*$/u.test(run) && run.length >= 3) {
      // Plain prose word (keeps contractions like "don't" intact).
      tokens.push({ word: run, start: base, end: base + run.length });
    }
  }
  return tokens;
}

interface Issue {
  word: string;
  suggestions: string[];
  start: number;
  end: number;
}

// Reads the cache (populated by checkWords) and returns one issue per unique
// misspelled word, positioned at its first occurrence.
function collectIssues(tokens: Token[]): Issue[] {
  const seen = new Set<string>();
  const issues: Issue[] = [];
  for (const t of tokens) {
    if (seen.has(t.word)) continue;
    const result = cache.get(t.word);
    if (result !== null && result !== undefined) {
      seen.add(t.word);
      issues.push({
        word: t.word,
        suggestions: result === "(no suggestions)" ? [] : result.split(", ").filter(Boolean),
        start: t.start,
        end: t.end,
      });
    }
  }
  return issues;
}

// Applies the case pattern of `original` to `replacement` so identifier parts
// keep their shape (e.g. "Queuee" -> "Queue", "HTTP" -> "HTML").
function matchCase(replacement: string, original: string): string {
  if (original.length > 1 && original === original.toUpperCase() && original !== original.toLowerCase()) {
    return replacement.toUpperCase();
  }
  if (original[0] === original[0]?.toUpperCase() && original[0] !== original[0]?.toLowerCase()) {
    return replacement.charAt(0).toUpperCase() + replacement.slice(1);
  }
  return replacement;
}

// Live session context for the composer hooks; re-bound on every session_start.
let activeCtx: ExtensionContext | undefined;
let removeDecorator: (() => void) | undefined;
let errorShown = false;
let debounceTimer: NodeJS.Timeout | undefined;

// Marks misspelled words in the draft; the composer re-runs it on every edit.
// Reads the cache filled by checkWords and schedules the debounced check that
// updates the below-editor widget.
const decorate: ComposerDecorator = (text) => {
  if (activeCtx) scheduleCheck(activeCtx);
  const tokens = extractTokens(text);
  if (tokens.length === 0) return [];
  return collectIssues(tokens).map((i) => ({ from: i.start, to: i.end, s: "error" }));
};

function scheduleCheck(ctx: ExtensionContext): void {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    try {
      runCheck(ctx);
    } catch {
      // Never let a background check crash the session.
    }
  }, DEBOUNCE_MS);
}

function runCheck(ctx: ExtensionContext): void {
  // Guard against stale ctx after session replacement (clone/fork/switch/reload)
  try {
    void ctx.ui;
  } catch {
    // ctx is stale — stop checking
    clearTimeout(debounceTimer);
    return;
  }

  const text = ctx.ui.getEditorText();
  if (!text.trim()) {
    ctx.ui.setWidget("spellcheck", undefined);
    return;
  }

  const tokens = extractTokens(text);
  if (tokens.length === 0) {
    ctx.ui.setWidget("spellcheck", undefined);
    return;
  }

  const words = [...new Set(tokens.map((t) => t.word))];
  const uncached = words.some((w) => !cache.has(w));
  const error = checkWords(words);
  if (error && !errorShown) {
    errorShown = true;
    ctx.ui.notify(`Spellcheck: ${error}`, "warning");
    ctx.ui.setWidget("spellcheck", undefined);
    return;
  }

  const parts = collectIssues(tokens).map(
    (i) => `\x1b[31m${i.word}\x1b[0m→${i.suggestions[0] ?? "?"}`,
  );

  if (parts.length === 0) {
    ctx.ui.setWidget("spellcheck", undefined);
  } else {
    ctx.ui.setWidget(
      "spellcheck",
      [`\x1b[33m⚠\x1b[0m ${parts.join("  ")}`],
      { placement: "belowEditor" },
    );
  }

  // Fresh results were cached: re-register the decorator so the draft
  // repaints with (or without) its misspelling marks.
  if (uncached) {
    removeDecorator?.();
    removeDecorator = ctx.ui.composer?.addDecorator(decorate);
  }
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    const composer = ctx.ui.composer;
    // Absent outside the interactive UI (RPC, ACP, print, subagents).
    if (!composer) return;
    // Re-bind after a session switch: drop the previous session's hook first.
    removeDecorator?.();
    clearTimeout(debounceTimer);
    activeCtx = ctx;
    errorShown = false;
    removeDecorator = composer.addDecorator(decorate);
  });

  pi.registerCommand("spell-add", {
    description: "Add a word to personal spellcheck dictionary",
    handler: async (args, ctx) => {
      const word = args?.trim();
      if (!word) {
        ctx.ui.notify("Usage: /spell-add <word>", "warning");
        return;
      }
      addToPersonalDict(word);
      ctx.ui.notify(`Added "${word}" to dictionary ✓`, "info");
    },
  });

  pi.registerShortcut("ctrl+n", {
    description: "Fix a misspelled word from suggestions",
    handler: async (ctx) => {
      if (!ctx.ui.composer) return;
      const text = ctx.ui.getEditorText();
      const tokens = extractTokens(text);
      checkWords([...new Set(tokens.map((t) => t.word))]);
      const issues = collectIssues(tokens);
      if (issues.length === 0) {
        ctx.ui.notify("No spelling issues ✓", "info");
        return;
      }

      // Step 1: choose which misspelled word to fix.
      const labels = issues.map((m) =>
        m.suggestions.length > 0 ? `${m.word} → ${m.suggestions[0]}` : `${m.word} (no suggestions)`,
      );
      const wordChoice = await ctx.ui.select("Fix which word?", labels);
      if (!wordChoice) return;
      const chosen = issues.find((m) => m.word === wordChoice.split(" ")[0]);
      if (!chosen) return;
      if (chosen.suggestions.length === 0) {
        ctx.ui.notify(`No suggestions for "${chosen.word}"`, "warning");
        return;
      }

      // Step 2: choose the replacement (auto-apply when there is only one).
      const replacement =
        chosen.suggestions.length === 1
          ? chosen.suggestions[0]
          : await ctx.ui.select(`Replace "${chosen.word}" with:`, chosen.suggestions);
      if (!replacement) return;

      ctx.ui.setEditorText(
        text.slice(0, chosen.start) + matchCase(replacement, chosen.word) + text.slice(chosen.end),
      );
      runCheck(ctx);
    },
  });
}
