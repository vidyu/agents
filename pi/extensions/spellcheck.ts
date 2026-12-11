/**
 * Spellcheck Extension - real-time spellcheck as you type in the pi editor.
 * Uses hunspell with en_GB + de_DE dictionaries.
 * Shows misspelled words + suggestions in a widget below the editor.
 *
 * Usage: auto-loaded from ~/.pi/agent/extensions/
 */

import { CustomEditor, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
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

function extractWords(text: string): string[] {
  // Match words including apostrophes (wasn't, don't, it's)
  const matches = text.match(/[\p{L}][\p{L}'\u2019]{2,}/gu);
  return [...new Set(matches ?? [])];
}

class SpellcheckEditor extends CustomEditor {
  private debounceTimer?: ReturnType<typeof setTimeout>;
  private ctx: any;
  private errorShown = false;

  constructor(tui: any, theme: any, keybindings: any, ctx: any) {
    super(tui, theme, keybindings);
    this.ctx = ctx;
  }

  handleInput(data: string): void {
    super.handleInput(data);
    this.scheduleCheck();
  }

  private scheduleCheck(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => this.runCheck(), DEBOUNCE_MS);
  }

  private runCheck(): void {
    // Guard against stale ctx after session replacement (clone/fork/switch/reload)
    try {
      void this.ctx.ui;
    } catch {
      // ctx is stale — stop checking
      if (this.debounceTimer) clearTimeout(this.debounceTimer);
      return;
    }

    const text = this.getText();
    if (!text.trim()) {
      this.ctx.ui.setWidget("spellcheck", undefined);
      return;
    }

    const words = extractWords(text);
    if (words.length === 0) {
      this.ctx.ui.setWidget("spellcheck", undefined);
      return;
    }

    const error = checkWords(words);
    if (error && !this.errorShown) {
      this.errorShown = true;
      this.ctx.ui.notify(`Spellcheck: ${error}`, "warn");
      this.ctx.ui.setWidget("spellcheck", undefined);
      return;
    }

    const misspelled: string[] = [];
    for (const word of words) {
      const result = cache.get(word);
      if (result !== null && result !== undefined) {
        misspelled.push(`  \x1b[31m${word}\x1b[0m → ${result}`);
      }
    }

    if (misspelled.length === 0) {
      this.ctx.ui.setWidget("spellcheck", undefined);
    } else {
      this.ctx.ui.setWidget(
        "spellcheck",
        [`\x1b[33m⚠ Spelling (${misspelled.length}):\x1b[0m`, ...misspelled],
        { placement: "belowEditor" },
      );
    }
  }
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    ctx.ui.setEditorComponent((tui, theme, kb) =>
      new SpellcheckEditor(tui, theme, kb, ctx),
    );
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
}
