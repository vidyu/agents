/**
 * run-scripts — omp-native typed tool to list & run package.json scripts.
 *
 * Registers a single `run_script` tool that either lists a project's
 * package.json scripts (name + command) or runs one, auto-detecting the
 * package manager (npm/pnpm/yarn/bun) from the target directory.
 *
 * Context discipline: on success the tool returns only a one-line ✓ summary;
 * on failure it throws with the full stdout+stderr so the agent sees the
 * error without a successful run flooding context.
 *
 * Not for long-running/interactive scripts (dev servers, watchers): the tool
 * waits for the process to exit — use bash/hub for those.
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

// ---------- helpers ----------

type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

const PMS: readonly PackageManager[] = ["npm", "pnpm", "yarn", "bun"];

/** Resolve a user-supplied dir against a base; expand ~, honor absolute. */
function expandDir(input: string | undefined, base: string): string {
	if (!input) return base;
	if (input === "~" || input.startsWith("~/")) {
		return join(homedir(), input.slice(1));
	}
	if (isAbsolute(input)) return input;
	return resolve(base, input);
}

/**
 * Walk from startDir up to the filesystem root. At each level the
 * `packageManager` field wins (authoritative under Corepack), then the first
 * lockfile present. Defaults to npm when nothing matched.
 */
function detectPackageManager(startDir: string): PackageManager {
	const lockfiles: [string, PackageManager][] = [
		["pnpm-lock.yaml", "pnpm"],
		["yarn.lock", "yarn"],
		["bun.lockb", "bun"],
		["bun.lock", "bun"],
		["package-lock.json", "npm"],
		["npm-shrinkwrap.json", "npm"],
	];
	let dir = startDir;
	while (true) {
		const pkgPath = join(dir, "package.json");
		if (existsSync(pkgPath)) {
			try {
				const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
				if (typeof pkg.packageManager === "string") {
					const prefix = pkg.packageManager.split("@")[0] as PackageManager;
					if (PMS.includes(prefix)) return prefix;
				}
			} catch {
				// ignore unparseable package.json during detection
			}
		}
		for (const [file, pm] of lockfiles) {
			if (existsSync(join(dir, file))) return pm;
		}
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return "npm";
}

/** Read the scripts map from <dir>/package.json. */
function readScripts(dir: string): Record<string, string> {
	const pkgPath = join(dir, "package.json");
	if (!existsSync(pkgPath)) {
		throw new Error(`No package.json in ${dir}`);
	}
	let pkg: { scripts?: Record<string, string> };
	try {
		pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
	} catch (e) {
		throw new Error(`Invalid package.json in ${dir}: ${(e as Error).message}`);
	}
	return pkg.scripts ?? {};
}

/** Build argv for `<pm> run <script> [args]`. npm needs `--` to forward args. */
function runArgs(pm: PackageManager, script: string, args: string[]): string[] {
	if (pm === "npm") {
		return ["run", script, ...(args.length ? ["--", ...args] : [])];
	}
	return ["run", script, ...args];
}

interface RunResult {
	stdout: string;
	stderr: string;
	code: number;
}

/** Spawn the package manager; no timeout — cancellation via abort signal. */
function runScript(
	pm: PackageManager,
	args: string[],
	cwd: string,
	signal?: AbortSignal,
): Promise<RunResult> {
	const { promise, resolve: done, reject } = Promise.withResolvers<RunResult>();
	const child = spawn(pm, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (d) => {
		stdout += d.toString();
	});
	child.stderr.on("data", (d) => {
		stderr += d.toString();
	});
	if (signal) {
		if (signal.aborted) child.kill("SIGTERM");
		else signal.addEventListener("abort", () => child.kill("SIGTERM"), { once: true });
	}
	child.on("close", (code) => {
		done({ stdout, stderr, code: code ?? -1 });
	});
	child.on("error", (err) => {
		reject(err);
	});
	return promise;
}

function ok(text: string, details: Record<string, unknown> = {}) {
	return { content: [{ type: "text" as const, text }], details };
}

// ---------- extension ----------

export default function runScriptsExtension(pi: ExtensionAPI) {
	const z = pi.zod;

	pi.registerTool({
		name: "run_script",
		label: "Run Script",
		description:
			"List or run a package.json script (auto-detects npm/pnpm/yarn/bun). " +
			"Omit `script` to list all scripts with their commands. When running, returns only " +
			"a one-line ✓ summary on success and the full stdout+stderr on failure — keeps agent " +
			"context small. Not for long-running/interactive scripts (dev servers, watchers).",
		promptSnippet: "List or run package.json scripts; quiet on success, errors on failure.",
		promptGuidelines: [
			"Prefer run_script over bash for named package.json scripts (build, test, lint, typecheck) — successful runs cost ~1 line of context.",
			"Do NOT use run_script for dev servers, watchers, or REPLs that never exit; use bash or hub (op:\"start\") for those.",
		],
		parameters: z.object({
			script: z
				.string()
				.describe("package.json script name to run. Omit to list all available scripts.")
				.optional(),
			args: z.array(z.string()).describe("Extra arguments forwarded to the script.").optional(),
			cwd: z
				.string()
				.describe(
					"Directory whose package.json to use (absolute, ~, or relative to session cwd). Default: session cwd. Use for monorepo subpackages.",
				)
				.optional(),
			verbose: z.boolean().describe("Return full output even on success.").optional(),
		}),
		async execute(_id, params, signal) {
			const base = process.cwd();
			const dir = expandDir(params.cwd, base);
			const scripts = readScripts(dir);

			// ----- list mode -----
			if (!params.script) {
				const pm = detectPackageManager(dir);
				const names = Object.keys(scripts);
				if (names.length === 0) {
					return ok(`$ ${pm} (list) in ${dir}\nNo scripts defined in ${dir}/package.json`, {
						dir,
						packageManager: pm,
						scripts: {},
					});
				}
				const w = names.reduce((m, n) => Math.max(m, n.length), 0);
				const header = `$ ${pm} (list) in ${dir}\n${names.length} scripts (${pm}):`;
				const lines = names.map((n) => `  ${n.padEnd(w)}  ${scripts[n]}`);
				return ok(header + "\n" + lines.join("\n"), { dir, packageManager: pm, scripts });
			}

			// ----- run mode -----
			if (!(params.script in scripts)) {
				throw new Error(
					`Script "${params.script}" not found in ${dir}. Available: ${
						Object.keys(scripts).join(", ") || "(none)"
					}`,
				);
			}
			const pm = detectPackageManager(dir);
			const args = params.args ?? [];
			const start = Date.now();
			let res: RunResult;
			try {
				res = await runScript(pm, runArgs(pm, params.script, args), dir, signal);
			} catch (e) {
				throw new Error(`Could not start "${pm}": ${(e as Error).message}`);
			}
			const secs = ((Date.now() - start) / 1000).toFixed(1);
			const label = `${pm} run ${params.script}${args.length ? " " + args.join(" ") : ""}`;

			if (res.code === 0) {
				let summary = `✓ ${label} (${secs}s)`;
				if (params.verbose) {
					const stdout = res.stdout.trimEnd();
					const stderr = res.stderr.trimEnd();
					if (stdout) summary += "\n--- stdout ---\n" + stdout;
					if (stderr) summary += "\n--- stderr ---\n" + stderr;
				}
				return ok(summary, {
					dir,
					packageManager: pm,
					script: params.script,
					args,
					exitCode: 0,
					durationSec: Number(secs),
				});
			}

			let msg = `✗ ${label} failed (exit ${res.code}, ${secs}s)`;
			const stdout = res.stdout.trimEnd();
			const stderr = res.stderr.trimEnd();
			if (stdout) msg += "\n--- stdout ---\n" + stdout;
			if (stderr) msg += "\n--- stderr ---\n" + stderr;
			throw new Error(msg);
		},
	});
}
