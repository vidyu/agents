/**
 * obsidian — omp-native typed tool wrapper around the Obsidian CLI.
 *
 * Port of capyup/pi-obsidian to @oh-my-pi/pi-coding-agent (zod schemas instead
 * of typebox). Registers a family of obsidian_* tools the agent can call
 * directly, wrapping the official Obsidian CLI:
 *
 *   obsidian_read         read a note by vault-relative path
 *   obsidian_list         list files in a folder (optional ext filter)
 *   obsidian_search       grep-style search with line context
 *   obsidian_outline      heading tree of a note
 *   obsidian_create       create a new note (optional content / overwrite / open)
 *   obsidian_append       append content to a note
 *   obsidian_prepend      prepend content (after frontmatter) to a note
 *   obsidian_open         open a note in the Obsidian app (focuses or new tab)
 *   obsidian_backlinks    list backlinks to a note
 *   obsidian_tags         list tags (optionally for a single note, with counts)
 *   obsidian_daily_append append content to today's daily note
 *
 * Vault selection is automatic: the active vault is read from
 * `~/Library/Application Support/obsidian/obsidian.json` (mac), with platform
 * fallbacks for Linux/Windows. Override via PI_OBSIDIAN_VAULT_ID env var.
 *
 * Requirements:
 *   - Obsidian 1.12+ with CLI enabled (Settings -> General -> Advanced ->
 *     "Command line interface"). Re-download the installer if prompted for
 *     "better CLI support".
 *   - The Obsidian app must be running for tool calls to work.
 */

import { spawn, execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

// ---------- vault discovery ----------

interface VaultInfo {
	id: string;
	path: string;
}

function obsidianConfigPath(): string {
	const home = homedir();
	if (process.platform === "darwin") {
		return join(home, "Library/Application Support/obsidian/obsidian.json");
	}
	if (process.platform === "win32") {
		return join(process.env.APPDATA ?? join(home, "AppData/Roaming"), "obsidian/obsidian.json");
	}
	return join(home, ".config/obsidian/obsidian.json");
}

function findActiveVault(): VaultInfo | undefined {
	// Manual override wins
	const override = process.env.PI_OBSIDIAN_VAULT_ID;
	if (override) {
		return { id: override, path: process.env.PI_OBSIDIAN_VAULT_PATH ?? "" };
	}
	const cfg = obsidianConfigPath();
	if (!existsSync(cfg)) return undefined;
	try {
		const data = JSON.parse(readFileSync(cfg, "utf-8"));
		const vaults: Record<string, { path: string; ts?: number; open?: boolean }> = data.vaults ?? {};
		// prefer vault marked open=true
		for (const [id, v] of Object.entries(vaults)) {
			if (v.open) return { id, path: v.path };
		}
		// fallback: most recently opened
		const entries = Object.entries(vaults).sort((a, b) => (b[1].ts ?? 0) - (a[1].ts ?? 0));
		if (entries.length > 0) {
			return { id: entries[0][0], path: entries[0][1].path };
		}
	} catch {
		// fallthrough to undefined
	}
	return undefined;
}

// ---------- path guards ----------

/**
 * A vault-relative path MUST NOT start with / or ~.
 * It looks like: "Notes/Home.md" or "Notes/inbox/idea.md".
 */

/**
 * Throw a clear error when an absolute path is passed to an obsidian tool.
 */
function guardVaultPath(toolName: string, path: string | undefined): void {
	if (path === undefined) return;
	if (path.length === 0 || path.startsWith("/") || path.startsWith("~")) {
		throw new Error(
			`${toolName} only accepts vault-relative paths (e.g. 'Notes/Home.md'). ` +
				`The path "${path}" looks like an absolute path. ` +
				`Use the generic file tools (read/edit/write) for files outside the Obsidian vault.`,
		);
	}
}

// ---------- CLI binary discovery ----------

function obsidianBin(): string {
	if (process.env.PI_OBSIDIAN_BIN) return process.env.PI_OBSIDIAN_BIN;
	// The registered CLI symlink (macOS: /usr/local/bin/obsidian, Linux: ~/.local/bin/obsidian).
	const macCli = "/usr/local/bin/obsidian";
	if (existsSync(macCli)) return macCli;
	const linuxCli = join(homedir(), ".local/bin/obsidian");
	if (existsSync(linuxCli)) return linuxCli;
	// Fallback: rely on PATH (works on all platforms with proper CLI registration)
	return "obsidian";
}

function findObsidianPids(): number[] {
	// pgrep returns newline-separated PIDs on stdout
	try {
		const out = execSync("pgrep -x Obsidian", { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] })
			.trim();
		return out ? out.split("\n").map(Number) : [];
	} catch {
		return [];
	}
}

async function ensureObsidianRunning(): Promise<void> {
	if (findObsidianPids().length > 0) return;
	// Try launching Obsidian in background (macOS only)
	if (process.platform !== "darwin") {
		throw new Error(
			"Obsidian is not running. Please launch it manually. " +
				"On macOS the agent can auto-launch it, but not on this platform.",
		);
	}
	try {
		execSync('open -a "Obsidian" -g', { stdio: "ignore" });
	} catch (err) {
		throw new Error(`Failed to launch Obsidian: ${err}`);
	}
	// Wait up to 30s for Obsidian to start
	for (let i = 0; i < 30; i++) {
		{ const { promise: tick, resolve: done } = Promise.withResolvers<void>(); setTimeout(done, 1000); await tick; }
		if (findObsidianPids().length > 0) {
			{ const { promise: tick, resolve: done } = Promise.withResolvers<void>(); setTimeout(done, 1500); await tick; }
			return;
		}
	}
	throw new Error(
		"Obsidian did not start within 30 seconds after launching it. " +
			"Please launch it manually.",
	);
}



// ---------- spawn helper ----------

interface RunResult {
	stdout: string;
	stderr: string;
	code: number;
}

const RUN_TIMEOUT_MS = 30_000;

function runObsidian(args: string[]): Promise<RunResult> {
	const { promise, resolve, reject } = Promise.withResolvers<RunResult>();
	const child = spawn(obsidianBin(), args, { stdio: ["ignore", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (d) => {
		stdout += d.toString();
	});
	child.stderr.on("data", (d) => {
		stderr += d.toString();
	});
	const timer = setTimeout(() => {
		child.kill("SIGTERM");
		reject(new Error(`obsidian CLI timed out after ${RUN_TIMEOUT_MS}ms`));
	}, RUN_TIMEOUT_MS);
	child.on("close", (code) => {
		clearTimeout(timer);
		resolve({ stdout, stderr, code: code ?? -1 });
	});
	child.on("error", (err) => {
		clearTimeout(timer);
		reject(err);
	});
	return promise;
}

async function obsCmd(args: string[]): Promise<string> {
	const vault = findActiveVault();
	if (!vault) {
		throw new Error(
			"No Obsidian vault found. Make sure the Obsidian app is running with a vault open, " +
				"or set PI_OBSIDIAN_VAULT_ID.",
		);
	}
	await ensureObsidianRunning();
	const { stdout, stderr, code } = await runObsidian(args);
	if (code !== 0) {
		const detail = stderr.trim() || stdout.trim() || `exit ${code}`;
		throw new Error(`obsidian CLI failed: ${detail}`);
	}
	const out = stdout.trim() || stderr.trim();
	return out;
}

function trimEmpty(s: string | undefined): string | undefined {
	if (s === undefined) return undefined;
	const t = s.trim();
	return t.length === 0 ? undefined : t;
}

function ok(text: string, details: Record<string, unknown> = {}) {
	return { content: [{ type: "text" as const, text }], details };
}

// ---------- prompt guideline builder ----------

function vaultPrefix(vaultPath: string | undefined): string {
	if (!vaultPath) {
		return "No active Obsidian vault was detected. Avoid using obsidian tools unless the user explicitly mentions Obsidian.";
	}
	return `The active Obsidian vault is located at: ${vaultPath}. Only use obsidian tools for files inside this vault.`;
}

function vaultPathGuideline(vaultPath: string | undefined): string {
	if (!vaultPath) {
		return "Do NOT use obsidian tools for arbitrary file operations when no vault is active.";
	}
	return `For absolute paths (starting with / or ~) or files outside ${vaultPath}, use the generic file tools (read, edit, write) instead of obsidian tools.`;
}

// ---------- extension ----------

export default function obsidianExtension(pi: ExtensionAPI) {
	const z = pi.zod;
	const vault = findActiveVault();
	const vPrefix = vaultPrefix(vault?.path);
	const vPathRule = vaultPathGuideline(vault?.path);

	// Make the agent aware of the vault boundary at session start.
	pi.on("session_start", async (_event, ctx) => {
		if (vault) {
			ctx.ui.notify(`Obsidian vault active: ${vault.path} (id=${vault.id})`, "info");
		} else {
			ctx.ui.notify("obsidian: no active vault detected", "warn");
		}
	});

	pi.registerTool({
		name: "obsidian_read",
		label: "Obsidian: Read",
		description:
			"Read the contents of a markdown note from the active Obsidian vault. " +
			"The path must be vault-relative (e.g. 'Notes/Home.md'); leading slashes are not allowed.",
		promptSnippet: "Read a note from the active Obsidian vault by vault-relative path.",
		promptGuidelines: [
			vPrefix,
			`Use obsidian_read ONLY when the user explicitly references Obsidian AND the path is vault-relative (e.g. 'Notes/Home.md', not starting with / or ~).`,
			vPathRule,
			`If the user gives an absolute path like /Users/... or /tmp/... or a path in the current working directory, use the generic read tool, NOT obsidian_read.`,
			`Path is always vault-relative, e.g. 'Notes/Home.md'. Do not pass absolute paths to obsidian_read.`,
		],
		parameters: z.object({
			path: z.string().describe("Vault-relative path to the note, e.g. 'Notes/Home.md'"),
		}),
		async execute(_id, params) {
			guardVaultPath("obsidian_read", params.path);
			const text = await obsCmd(["read", `path=${params.path}`]);
			return ok(text, { tool: "obsidian_read", path: params.path });
		},
	});

	pi.registerTool({
		name: "obsidian_list",
		label: "Obsidian: List files",
		description:
			"List files in the active Obsidian vault. Optional folder filter (vault-relative) " +
			"and extension filter (e.g. 'md', 'canvas').",
		promptSnippet: "List notes in an Obsidian vault, optionally scoped by folder or extension.",
		promptGuidelines: [
			vPrefix,
			`Use obsidian_list ONLY when the user asks to list files inside their Obsidian vault.`,
			`For listing files in the current working directory or external folders, use the generic glob or ls tools instead.`,
			`Default lists all files in the entire vault — pass 'folder' to scope.`,
			`Use 'ext=md' to restrict to markdown notes.`,
		],
		parameters: z.object({
			folder: z.string().describe("Vault-relative folder, e.g. 'Notes/Tastatur'").optional(),
			ext: z.string().describe("Extension filter without dot, e.g. 'md'").optional(),
		}),
		async execute(_id, params) {
			if (trimEmpty(params.folder)) guardVaultPath("obsidian_list", params.folder);
			const args = ["files"];
			if (trimEmpty(params.folder)) args.push(`folder=${params.folder}`);
			if (trimEmpty(params.ext)) args.push(`ext=${params.ext}`);
			const text = await obsCmd(args);
			return ok(text || "(no files)", { tool: "obsidian_list", folder: params.folder, ext: params.ext });
		},
	});

	pi.registerTool({
		name: "obsidian_search",
		label: "Obsidian: Search",
		description:
			"Search note contents in the active Obsidian vault and return grep-style matching lines " +
			"with their context (path:line: text). Optional folder scope and result limit.",
		promptSnippet: "Grep-style content search across an Obsidian vault.",
		promptGuidelines: [
			vPrefix,
			`Use obsidian_search ONLY when the user explicitly asks to search inside their Obsidian vault.`,
			`For searching files in the current working directory or external folders, use the generic grep tool instead.`,
			`Use obsidian_search for content discovery inside the vault; do not read the whole vault to find a string.`,
			`limit defaults to 50 matches. Pass a higher value only if needed.`,
		],
		parameters: z.object({
			query: z.string().describe("Substring or phrase to search for"),
			path: z.string().describe("Vault-relative folder to scope the search").optional(),
			limit: z.number().int().min(1).describe("Max number of matches (default 50)").optional(),
			caseSensitive: z.boolean().describe("Case-sensitive match (default false)").optional(),
		}),
		async execute(_id, params) {
			if (trimEmpty(params.path)) guardVaultPath("obsidian_search", params.path);
			const args = ["search:context", `query=${params.query}`];
			if (trimEmpty(params.path)) args.push(`path=${params.path}`);
			args.push(`limit=${params.limit ?? 50}`);
			if (params.caseSensitive) args.push("case");
			const text = await obsCmd(args);
			return ok(text || "(no matches)", {
				tool: "obsidian_search",
				query: params.query,
				path: params.path,
				limit: params.limit ?? 50,
			});
		},
	});

	pi.registerTool({
		name: "obsidian_outline",
		label: "Obsidian: Outline",
		description: "Show the heading outline (tree of headings) of a note in the active Obsidian vault.",
		promptSnippet: "Show the heading outline of an Obsidian note.",
		promptGuidelines: [
			vPrefix,
			`Use obsidian_outline ONLY when the user asks for an outline of a note inside their Obsidian vault AND provides a vault-relative path.`,
			vPathRule,
			`For absolute paths or files outside the vault, use the generic read tool and inspect headings manually instead of obsidian_outline.`,
			`Use obsidian_outline to understand a note's structure before reading it in full.`,
			`Format defaults to a tree; pass 'format=md' for markdown headings or 'format=json' for structured data.`,
		],
		parameters: z.object({
			path: z.string().describe("Vault-relative path to the note"),
			format: z
				.union([z.literal("tree"), z.literal("md"), z.literal("json")])
				.describe("Output format")
				.optional(),
		}),
		async execute(_id, params) {
			guardVaultPath("obsidian_outline", params.path);
			const args = ["outline", `path=${params.path}`];
			if (params.format) args.push(`format=${params.format}`);
			const text = await obsCmd(args);
			return ok(text, { tool: "obsidian_outline", path: params.path, format: params.format });
		},
	});

	pi.registerTool({
		name: "obsidian_create",
		label: "Obsidian: Create note",
		description:
			"Create a new markdown note in the active Obsidian vault. Pass `overwrite=true` to replace " +
			"an existing file. Pass `open=true` to open the new note in the app.",
		promptSnippet: "Create a new note in the active Obsidian vault.",
		promptGuidelines: [
			vPrefix,
			`Use obsidian_create ONLY when the user explicitly asks to create a note inside their Obsidian vault.`,
			vPathRule,
			`If the user wants to create a file in the current working directory or an external folder, use the generic write tool instead.`,
			`Use vault-relative path. Parent folders are created as needed.`,
			`Default behavior is to fail if the file exists; pass 'overwrite=true' to replace.`,
		],
		parameters: z.object({
			path: z.string().describe("Vault-relative path of the new note, e.g. 'Notes/inbox/idea.md'"),
			content: z.string().describe("Initial content of the note").optional(),
			overwrite: z.boolean().describe("Replace if file exists (default false)").optional(),
			open: z.boolean().describe("Open the file in Obsidian after creating").optional(),
		}),
		async execute(_id, params) {
			guardVaultPath("obsidian_create", params.path);
			const args = ["create", `path=${params.path}`];
			if (params.content !== undefined) args.push(`content=${params.content}`);
			if (params.overwrite) args.push("overwrite");
			if (params.open) args.push("open");
			const text = await obsCmd(args);
			return ok(text || `Created: ${params.path}`, {
				tool: "obsidian_create",
				path: params.path,
				overwrite: params.overwrite ?? false,
			});
		},
	});

	pi.registerTool({
		name: "obsidian_append",
		label: "Obsidian: Append",
		description:
			"Append content to a note in the active Obsidian vault. By default a newline is added before " +
			"the new content; pass `inline=true` to append on the same line.",
		promptSnippet: "Append content to an Obsidian note.",
		promptGuidelines: [
			vPrefix,
			`Use obsidian_append ONLY when the user explicitly asks to append to a note inside their Obsidian vault.`,
			vPathRule,
			`If the user wants to append to a file in the current working directory or an external folder, use the generic edit or write tools instead.`,
			`Prefer obsidian_append over read-modify-write for adding to logs, daily notes, or running task lists inside the vault.`,
			`Path is vault-relative.`,
		],
		parameters: z.object({
			path: z.string().describe("Vault-relative path to the note"),
			content: z.string().describe("Content to append (use \\n for newlines)"),
			inline: z.boolean().describe("Skip leading newline (default false)").optional(),
		}),
		async execute(_id, params) {
			guardVaultPath("obsidian_append", params.path);
			const args = ["append", `path=${params.path}`, `content=${params.content}`];
			if (params.inline) args.push("inline");
			const text = await obsCmd(args);
			return ok(text || `Appended to ${params.path}`, {
				tool: "obsidian_append",
				path: params.path,
				bytes: params.content.length,
			});
		},
	});

	pi.registerTool({
		name: "obsidian_prepend",
		label: "Obsidian: Prepend",
		description:
			"Prepend content to a note in the active Obsidian vault. Content is inserted after any " +
			"frontmatter so YAML metadata stays at the top.",
		promptSnippet: "Prepend content to an Obsidian note (after frontmatter).",
		promptGuidelines: [
			vPrefix,
			`Use obsidian_prepend ONLY when the user explicitly asks to prepend to a note inside their Obsidian vault.`,
			vPathRule,
			`If the user wants to prepend to a file in the current working directory or an external folder, use the generic edit tool instead.`,
			`Use obsidian_prepend for inserting new entries at the top of running logs or topic notes inside the vault.`,
			`Frontmatter (--- YAML ---) is preserved automatically.`,
		],
		parameters: z.object({
			path: z.string().describe("Vault-relative path to the note"),
			content: z.string().describe("Content to prepend (use \\n for newlines)"),
			inline: z.boolean().describe("Skip trailing newline (default false)").optional(),
		}),
		async execute(_id, params) {
			guardVaultPath("obsidian_prepend", params.path);
			const args = ["prepend", `path=${params.path}`, `content=${params.content}`];
			if (params.inline) args.push("inline");
			const text = await obsCmd(args);
			return ok(text || `Prepended to ${params.path}`, {
				tool: "obsidian_prepend",
				path: params.path,
				bytes: params.content.length,
			});
		},
	});

	pi.registerTool({
		name: "obsidian_open",
		label: "Obsidian: Open",
		description: "Open a note in the active Obsidian app — optionally in a new tab.",
		promptSnippet: "Open an Obsidian note in the app.",
		promptGuidelines: [
			vPrefix,
			`Use obsidian_open ONLY when the user explicitly asks to open a note in the Obsidian app AND the path is vault-relative.`,
			vPathRule,
			`For files outside the vault, use a generic bash 'open' command (macOS) or system file opener instead of obsidian_open.`,
			`Use obsidian_open after editing a note to surface it for the user to review.`,
			`newtab=true opens in a new tab without closing existing tabs.`,
		],
		parameters: z.object({
			path: z.string().describe("Vault-relative path to the note"),
			newtab: z.boolean().describe("Open in a new tab (default false)").optional(),
		}),
		async execute(_id, params) {
			guardVaultPath("obsidian_open", params.path);
			const args = ["open", `path=${params.path}`];
			if (params.newtab) args.push("newtab");
			const text = await obsCmd(args);
			return ok(text || `Opened: ${params.path}`, {
				tool: "obsidian_open",
				path: params.path,
				newtab: params.newtab ?? false,
			});
		},
	});

	pi.registerTool({
		name: "obsidian_backlinks",
		label: "Obsidian: Backlinks",
		description: "List backlinks to a note in the active Obsidian vault.",
		promptSnippet: "List backlinks to an Obsidian note.",
		promptGuidelines: [
			vPrefix,
			`Use obsidian_backlinks ONLY when the user asks about backlinks inside their Obsidian vault.`,
			vPathRule,
			`Backlinks are an Obsidian concept and have no equivalent for plain files; for non-vault files, use the generic grep tool to search for references instead.`,
			`Useful for impact analysis before renaming, deleting, or restructuring a note inside the vault.`,
		],
		parameters: z.object({
			path: z.string().describe("Vault-relative path to the note"),
			counts: z.boolean().describe("Include reference counts").optional(),
		}),
		async execute(_id, params) {
			guardVaultPath("obsidian_backlinks", params.path);
			const args = ["backlinks", `path=${params.path}`];
			if (params.counts) args.push("counts");
			const text = await obsCmd(args);
			return ok(text || "(no backlinks)", { tool: "obsidian_backlinks", path: params.path });
		},
	});

	pi.registerTool({
		name: "obsidian_tags",
		label: "Obsidian: Tags",
		description:
			"List tags in the active Obsidian vault, or for a single note when `path` is provided. " +
			"Pass `counts=true` to include occurrence counts.",
		promptSnippet: "List tags across the vault or in a single note.",
		promptGuidelines: [
			vPrefix,
			`Use obsidian_tags ONLY when the user asks about tags inside their Obsidian vault.`,
			`Tags are an Obsidian feature; for non-vault markdown files, use the generic grep tool to find #tag patterns instead of obsidian_tags.`,
			`Pass 'path' for note-scoped tags; omit it for vault-wide tag inventory.`,
		],
		parameters: z.object({
			path: z.string().describe("Vault-relative path (note-scoped)").optional(),
			counts: z.boolean().describe("Include tag occurrence counts").optional(),
		}),
		async execute(_id, params) {
			if (trimEmpty(params.path)) guardVaultPath("obsidian_tags", params.path);
			const args = ["tags"];
			if (trimEmpty(params.path)) args.push(`path=${params.path}`);
			if (params.counts) args.push("counts");
			const text = await obsCmd(args);
			return ok(text || "(no tags)", { tool: "obsidian_tags", path: params.path });
		},
	});

	pi.registerTool({
		name: "obsidian_daily_append",
		label: "Obsidian: Daily append",
		description:
			"Append content to today's daily note in the active Obsidian vault. Creates the daily " +
			"note if it does not exist (per the vault's Daily Notes plugin settings).",
		promptSnippet: "Append a line to today's daily note.",
		promptGuidelines: [
			vPrefix,
			`Use obsidian_daily_append ONLY when the user explicitly asks to write to their Obsidian daily note (a vault-specific concept).`,
			`For appending to an arbitrary external log file outside the vault, use the generic edit or write tools instead of obsidian_daily_append.`,
			`Use for journaling, decision logs, or end-of-session summaries inside the vault.`,
			`Daily Notes core plugin must be enabled in the vault.`,
		],
		parameters: z.object({
			content: z.string().describe("Content to append (use \\n for newlines)"),
			inline: z.boolean().describe("Skip leading newline (default false)").optional(),
			open: z.boolean().describe("Open the daily note after appending").optional(),
		}),
		async execute(_id, params) {
			const args = ["daily:append", `content=${params.content}`];
			if (params.inline) args.push("inline");
			if (params.open) args.push("open");
			const text = await obsCmd(args);
			return ok(text || "Appended to daily note", {
				tool: "obsidian_daily_append",
				bytes: params.content.length,
			});
		},
	});
}
