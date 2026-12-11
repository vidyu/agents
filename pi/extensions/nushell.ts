import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateTail, DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import { spawn } from "node:child_process";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "nushell",
    label: "Nushell",
    description:
      "Execute a Nushell command or pipeline in the current working directory. " +
      "Returns stdout and stderr. Output is truncated to last 2000 lines or 50KB " +
      "(whichever is hit first). Nushell excels at structured data processing " +
      "(JSON, CSV, TOML, YAML), tables, pipelines, and type-safe scripting. " +
      "Use for data transformation, structured queries, and complex pipelines.",
    promptSnippet:
      "Execute Nushell commands for structured data processing (JSON, CSV, tables, pipelines)",
    promptGuidelines: [
      "Use nushell for structured data operations (JSON, CSV, TOML parsing), table manipulation, and typed pipelines instead of jq/awk/sed.",
      "Prefer nushell over bash+jq for JSON/CSV processing and data transformations.",
      "nushell cannot receive piped stdin from external commands — read files directly with `open file.json` inside nushell.",
    ],
    parameters: Type.Object({
      command: Type.String({ description: "Nushell command or pipeline to execute" }),
      timeout: Type.Optional(
        Type.Number({ description: "Timeout in seconds (default: 30)" }),
      ),
    }),

    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const { command, timeout = 30 } = params;
      const cwd = ctx.cwd;

      const result = await runNu(command, cwd, timeout * 1000, signal);

      // Combine stdout and stderr
      let output = "";
      if (result.stderr) {
        output += result.stderr;
        if (!result.stderr.endsWith("\n")) output += "\n";
      }
      if (result.stdout) {
        output += result.stdout;
      }

      if (!output) {
        output = result.exitCode === 0 ? "(no output)" : `(exit code ${result.exitCode})`;
      }

      // Apply truncation (keep tail, like bash tool for command output)
      const truncation = truncateTail(output, {
        maxLines: DEFAULT_MAX_LINES,
        maxBytes: DEFAULT_MAX_BYTES,
      });

      let finalOutput = truncation.content;

      if (truncation.truncated) {
        // Save full output to temp file
        const tempDir = mkdtempSync(join(tmpdir(), "pi-nu-"));
        const tempFile = join(tempDir, "output.txt");
        writeFileSync(tempFile, output, "utf-8");

        finalOutput += `\n\n[Output truncated: showing last ${truncation.outputLines} of ${truncation.totalLines} lines`;
        finalOutput += ` (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}).`;
        finalOutput += ` Full output saved to: ${tempFile}]`;
      }

      if (result.cancelled) {
        finalOutput += "\n(cancelled)";
      }

      if (result.timedOut) {
        finalOutput += `\n(timed out after ${timeout}s)`;
      }

      return {
        content: [{ type: "text", text: finalOutput }],
        details: {
          command,
          exitCode: result.exitCode,
          cancelled: result.cancelled,
          timedOut: result.timedOut,
          truncated: truncation.truncated,
        },
      };
    },

    renderCall(args, theme, _context) {
      let text = theme.fg("toolTitle", theme.bold("$ nu -c "));
      text += theme.fg("accent", `"${args.command}"`);
      if (args.timeout) {
        text += theme.fg("dim", ` (timeout: ${args.timeout}s)`);
      }
      return new Text(text, 0, 0);
    },

    renderResult(result, { isPartial }, theme, _context) {
      if (isPartial) return new Text(theme.fg("warning", "Running..."), 0, 0);

      const details = result.details as { exitCode?: number; truncated?: boolean } | undefined;
      const content = result.content[0];
      const output = content?.type === "text" ? content.text : "";
      const exitCode = details?.exitCode ?? 0;

      let text = output;

      if (exitCode !== 0) {
        text = theme.fg("error", text);
      }

      if (details?.truncated) {
        text += "\n" + theme.fg("warning", "[truncated]");
      }

      return new Text(`\n${text}`, 0, 0);
    },
  });
}

interface NuResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  cancelled: boolean;
  timedOut: boolean;
}

function runNu(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<NuResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let cancelled = false;
    let timedOut = false;
    let done = false;

    const proc = spawn("nu", ["-c", command], {
      cwd,
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    });

    proc.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });

    proc.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    const timer = setTimeout(() => {
      if (!done) {
        timedOut = true;
        proc.kill("SIGTERM");
        setTimeout(() => {
          if (!done) proc.kill("SIGKILL");
        }, 2000);
      }
    }, timeoutMs);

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
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve({
        stdout,
        stderr,
        exitCode: code ?? 1,
        cancelled,
        timedOut,
      });
    });

    proc.on("error", (err) => {
      done = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve({
        stdout,
        stderr: stderr || `Failed to spawn nu: ${err.message}`,
        exitCode: 1,
        cancelled,
        timedOut,
      });
    });
  });
}
