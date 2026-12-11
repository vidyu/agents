import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { spawn, execSync } from "node:child_process";

const HOME = process.env.HOME || process.env.USERPROFILE || "~";
const SESSIONS_ROOT = join(HOME, ".pi", "agent", "sessions");
const HISTORY_FILE = join(HOME, ".pi", "agent", ".switch-history.json");

// --- History (in-memory, persisted on shutdown) ---

interface SwitchHistory {
  stack: string[];
  forward: string[];
  current: string;
}

let history: SwitchHistory = { stack: [], forward: [], current: "" };

function loadHistoryFromDisk() {
  try {
    if (existsSync(HISTORY_FILE)) {
      history = JSON.parse(readFileSync(HISTORY_FILE, "utf-8"));
    }
  } catch {}
}

function saveHistoryToDisk() {
  if (history.stack.length > 0 || history.forward.length > 0) {
    writeFileSync(HISTORY_FILE, JSON.stringify(history), "utf-8");
  }
}

// --- Session file lookup ---

function findSessionFile(sessionId: string): string | null {
  try {
    const projectDirs = readdirSync(SESSIONS_ROOT);
    for (const projectDir of projectDirs) {
      const projectPath = join(SESSIONS_ROOT, projectDir);
      let files: string[];
      try {
        files = readdirSync(projectPath).filter((f: string) => f.endsWith(".jsonl"));
      } catch {
        continue;
      }
      for (const file of files) {
        if (file.includes(sessionId)) {
          return join(projectPath, file);
        }
      }
    }
  } catch {}
  return null;
}

export default function (pi: ExtensionAPI) {
  // Load history from disk on startup
  loadHistoryFromDisk();

  // Save history to disk on shutdown
  pi.on("session_shutdown", async () => {
    saveHistoryToDisk();
  });
  // --- Tool: ask_session ---

  pi.registerTool({
    name: "ask_session",
    label: "Ask Session",
    description: `Ask a question to another pi session by its UUID. Resumes the session in non-interactive mode and returns the response.
Useful for retrieving context, decisions, or information from past conversations.
If you want to override the model, use "provider/model" format (e.g. "google/gemini-2.5-flash"). Run \`pi --list-models\` via bash to see available options.`,
    parameters: Type.Object({
      session_id: Type.String({ description: "Target session UUID (full or partial)" }),
      message: Type.String({ description: "Question or message to send to the session" }),
      model: Type.Optional(Type.String({ description: 'Optional model override in "provider/model" format (e.g. "google/gemini-2.5-flash")' })),
    }),
    renderCall(args, theme, _context) {
      let text = theme.fg("toolTitle", theme.bold("ask "));
      text += theme.fg("accent", args.session_id);
      text += theme.fg("dim", ` "${args.message}"`);
      if (args.model) {
        text += theme.fg("dim", ` (model: ${args.model})`);
      }
      return new Text(text, 0, 0);
    },
    renderResult(result, { isPartial }, theme, _context) {
      if (isPartial) return new Text(theme.fg("warning", "Asking session..."), 0, 0);

      const content = result.content[0];
      const output = content?.type === "text" ? content.text : "";
      return new Text(`\n${output}`, 0, 0);
    },
    async execute(_toolCallId, params, signal, onUpdate, _ctx) {
      const { session_id, message, model } = params;

      // Find the session directory
      let sessionDir: string;
      try {
        sessionDir = execSync(
          `nu -c "glob $'${HOME}/.pi/agent/sessions/**/*${session_id}*' | first | path dirname"`,
          { encoding: "utf-8", timeout: 10000 }
        ).trim();
      } catch {
        return {
          content: [{ type: "text" as const, text: `Could not find session with ID: ${session_id}` }],
          details: {},
        };
      }

      if (!sessionDir) {
        return {
          content: [{ type: "text" as const, text: `No session found matching ID: ${session_id}` }],
          details: {},
        };
      }

      // Build the pi command args
      const args = [
        "--session-dir", sessionDir,
        "--session", session_id,
        ...(model ? ["--model", model] : []),
        "-p", message,
      ];

      // Emit initial partial update for spinner
      onUpdate?.({ content: [{ type: "text" as const, text: "Asking session..." }], details: {} });

      return await new Promise((resolve) => {
        let stdout = "";
        let stderr = "";
        let cancelled = false;
        let done = false;

        const proc = spawn("pi", args, {
          env: { ...process.env },
          stdio: ["ignore", "pipe", "pipe"],
        });

        // Throttle partial updates
        let lastUpdate = 0;
        const maybeSendUpdate = () => {
          const now = Date.now();
          if (now - lastUpdate < 500) return;
          lastUpdate = now;
          const preview = stdout.slice(-200) || "Waiting for response...";
          onUpdate?.({ content: [{ type: "text" as const, text: preview }], details: {} });
        };

        proc.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString();
          maybeSendUpdate();
        });

        proc.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString();
        });

        const onAbort = () => {
          if (!done) {
            cancelled = true;
            proc.kill("SIGTERM");
          }
        };

        if (signal) {
          if (signal.aborted) {
            proc.kill("SIGTERM");
            cancelled = true;
          } else {
            signal.addEventListener("abort", onAbort, { once: true });
          }
        }

        proc.on("close", (code) => {
          done = true;
          if (signal) signal.removeEventListener("abort", onAbort);

          const header = [
            `Session: ${session_id}`,
            `Question: ${message}`,
            model ? `Model: ${model}` : null,
            `---`,
          ].filter(Boolean).join("\n");

          let output = stdout.trim();
          if (!output && stderr) output = stderr.trim();
          if (!output) output = code === 0 ? "(no response)" : `(exit code ${code})`;
          if (cancelled) output += "\n(cancelled)";

          resolve({
            content: [{ type: "text" as const, text: `${header}\n${output}` }],
            details: { sessionDir, session_id, model },
          });
        });

        proc.on("error", (err) => {
          done = true;
          if (signal) signal.removeEventListener("abort", onAbort);
          resolve({
            content: [{ type: "text" as const, text: `Failed to spawn pi: ${err.message}` }],
            details: {},
          });
        });
      });
    },
  });

  // --- Tool: search_sessions ---

  pi.registerTool({
    name: "search_sessions",
    label: "Search Sessions",
    description: `Search across all pi sessions by keyword. Returns matching session IDs with timestamp, project path, and a preview of the first user message. Useful for finding a session to then query with ask_session.`,
    parameters: Type.Object({
      query: Type.String({ description: "Search term to find in user messages" }),
      limit: Type.Optional(Type.Number({ description: "Max results to return (default: 10, 0 = unlimited)", default: 10 })),
    }),
    renderCall(args, theme, _context) {
      let text = theme.fg("toolTitle", theme.bold("search sessions "));
      text += theme.fg("accent", `"${args.query}"`);
      if (args.limit) {
        text += theme.fg("dim", ` (limit: ${args.limit})`);
      }
      return new Text(text, 0, 0);
    },
    renderResult(result, { isPartial }, theme, _context) {
      if (isPartial) return new Text(theme.fg("warning", "Searching sessions..."), 0, 0);

      const content = result.content[0];
      const output = content?.type === "text" ? content.text : "";
      return new Text(`\n${output}`, 0, 0);
    },
    async execute(_toolCallId, params, signal, onUpdate, _ctx) {
      const { query, limit = 10 } = params;
      const unlimited = limit === 0;

      onUpdate?.({ content: [{ type: "text" as const, text: "Searching sessions..." }], details: {} });

      type Match = {
        sessionId: string;
        timestamp: string;
        project: string;
        name: string;
        preview: string;
      };

      const matches: Match[] = [];
      const queryLower = query.toLowerCase();

      let projectDirs: string[];
      try {
        projectDirs = readdirSync(SESSIONS_ROOT);
      } catch {
        return {
          content: [{ type: "text" as const, text: "Could not read sessions directory." }],
          details: {},
        };
      }

      for (const projectDir of projectDirs) {
        if (signal?.aborted) break;

        const projectPath = join(SESSIONS_ROOT, projectDir);
        let files: string[];
        try {
          files = readdirSync(projectPath).filter((f: string) => f.endsWith(".jsonl"));
        } catch {
          continue;
        }

        for (const file of files) {
          if (signal?.aborted) break;
          if (!unlimited && matches.length >= limit) break;

          const filePath = join(projectPath, file);
          try {
            const content = readFileSync(filePath, "utf-8");
            const lines = content.split("\n");

            // Get session ID, timestamp and cwd from first line
            let sessionId = "";
            let timestamp = "";
            let sessionProject = "";
            try {
              const header = JSON.parse(lines[0]);
              sessionId = header.id || "";
              timestamp = header.timestamp || "";
              sessionProject = header.cwd || "";
            } catch {
              continue;
            }

            // Search through entries for name and user messages
            let firstUserMessage = "";
            let sessionName = "";
            let found = false;

            for (const line of lines) {
              if (!line.trim()) continue;
              try {
                const entry = JSON.parse(line);

                // Extract session name (last one wins)
                if (entry.type === "session_info" && entry.name) {
                  sessionName = entry.name;
                }

                if (entry.type === "message" && entry.message?.role === "user") {
                  const textContent = entry.message.content
                    ?.filter((c: any) => c.type === "text")
                    .map((c: any) => c.text)
                    .join(" ") || "";

                  if (!firstUserMessage) {
                    firstUserMessage = textContent.slice(0, 120);
                  }

                  if (textContent.toLowerCase().includes(queryLower)) {
                    found = true;
                  }
                }
              } catch {
                continue;
              }
            }

            if (found) {
              matches.push({
                sessionId,
                timestamp: timestamp.split("T")[0] || timestamp,
                project: sessionProject,
                name: sessionName,
                preview: firstUserMessage.replace(/\n/g, " "),
              });
            }
          } catch {
            continue;
          }
        }
        if (!unlimited && matches.length >= limit) break;
      }

      if (matches.length === 0) {
        return {
          content: [{ type: "text" as const, text: `No sessions found matching "${query}".` }],
          details: {},
        };
      }

      const output = matches.map((m, i) => {
        const title = m.name ? `**${m.sessionId}** (${m.name})` : `**${m.sessionId}**`;
        return `${i + 1}. ${title}\n   Date: ${m.timestamp} | Project: ${m.project}\n   Preview: ${m.preview}`;
      }).join("\n\n");

      return {
        content: [{ type: "text" as const, text: `Found ${matches.length} session(s) matching "${query}":\n\n${output}` }],
        details: { count: matches.length },
      };
    },
  });

  // --- Command: /switch ---

  pi.registerCommand("switch", {
    description: "Switch to a session by ID. Usage: /switch <session_id> [message]",
    handler: async (args, ctx) => {
      if (!args || !args.trim()) {
        ctx.ui.notify("Usage: /switch <session_id> [message]", "warning");
        return;
      }

      const parts = args.trim().split(/\s+/);
      const sessionId = parts[0];
      const userMessage = parts.slice(1).join(" ") || "";

      const sessionFile = findSessionFile(sessionId);
      if (!sessionFile) {
        ctx.ui.notify(`No session found matching: ${sessionId}`, "error");
        return;
      }

      const currentSessionFile = ctx.sessionManager.getSessionFile();
      const currentId = currentSessionFile?.match(/([0-9a-f-]{36})/)?.[ 1] || "unknown";

      // Update history: push current to back stack, clear forward
      if (currentSessionFile) {
        history.stack.push(currentSessionFile);
      }
      history.forward = [];
      history.current = sessionFile;

      await ctx.switchSession(sessionFile, {
        withSession: async (newCtx) => {
          newCtx.ui.notify(`Switched from session ${currentId}`, "info");
          if (userMessage) {
            await newCtx.sendUserMessage(userMessage);
          }
        },
      });
    },
  });

  // --- Command: /back ---

  pi.registerCommand("back", {
    description: "Go back to the previous session (browser-style history)",
    handler: async (_args, ctx) => {
      if (history.stack.length === 0) {
        ctx.ui.notify("No previous session to go back to.", "warning");
        return;
      }

      const previousSessionFile = history.stack.pop()!;
      const currentSessionFile = ctx.sessionManager.getSessionFile();
      if (currentSessionFile) {
        history.forward.push(currentSessionFile);
      }
      history.current = previousSessionFile;

      const previousId = previousSessionFile.match(/([0-9a-f-]{36})/)?.[ 1] || "unknown";

      await ctx.switchSession(previousSessionFile, {
        withSession: async (newCtx) => {
          newCtx.ui.notify(`Back to session ${previousId}`, "info");
        },
      });
    },
  });

  // --- Command: /forward ---

  pi.registerCommand("forward", {
    description: "Go forward to the next session (browser-style history)",
    handler: async (_args, ctx) => {
      if (history.forward.length === 0) {
        ctx.ui.notify("No forward session to go to.", "warning");
        return;
      }

      const nextSessionFile = history.forward.pop()!;
      const currentSessionFile = ctx.sessionManager.getSessionFile();
      if (currentSessionFile) {
        history.stack.push(currentSessionFile);
      }
      history.current = nextSessionFile;

      const nextId = nextSessionFile.match(/([0-9a-f-]{36})/)?.[ 1] || "unknown";

      await ctx.switchSession(nextSessionFile, {
        withSession: async (newCtx) => {
          newCtx.ui.notify(`Forward to session ${nextId}`, "info");
        },
      });
    },
  });
}
