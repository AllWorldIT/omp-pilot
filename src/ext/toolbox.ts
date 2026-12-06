// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// omp's CLI without a terminal: a Command Center over every omp command, terminal-backed
// interactive commands (login, update, plugins, …) and captured-output reports (usage, stats, models).
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import * as vscode from "vscode";
import { TerminalPolicyError, backgroundOmpDescendantsUnknown, claimTerminalHandoff, holdUnverifiedTerminalHandoff, hostAlive, hostLockPath, readRawMeta, releaseTerminalHandoff, retainBackgroundTerminalHandoff, sendToHost, terminalResumeArgs, terminalResumePolicy, transferTerminalHandoff } from "../shared/launch";
import { prepareResume } from "../shared/omp-paths";
import type { SessionMeta } from "../shared/protocol";
import { type ProcessStamp, lockOwner, processStamp, stampAlive } from "../shared/process-lock";
import type { OmpApi } from "./api";
import { confirmSessionShare } from "./commands";
import { plain } from "./plain";
import { OmpMissingError, projectRoot, resolveOmpPath } from "./sessions";
import {
	type CommandCenterEntry,
	type CommandGroup,
	type ModelInfo,
	commandCenterEntries,
	commandLine,
	modelDetail,
	parseModels,
	pushRecent,
	shellKind,
	stripAnsi,
	withModel,
} from "./toolbox-core";
import { sessionProcessGone } from "./worktree-safety";

const OUTPUT_SCHEME = "omp-pilot-output";
const RECENT_KEY = "ompPilot.commandCenter.recent";
const DOCS_URL = "https://omp.sh";
const GROUP_ICON: Record<CommandGroup, string> = {
	Sessions: "hubot",
	Chat: "comment",
	Tasks: "checklist",
	"Review & git": "git-compare",
	"omp account & tools": "account",
	Help: "question",
};

interface RunResult {
	code: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
}

const MAX_OUTPUT = 32 * 1024 * 1024;

/** Runs omp to completion (no TTY, colors off) and collects its output. */
function runOmp(args: string[], cwd: string, timeoutMs: number, token?: vscode.CancellationToken): Promise<RunResult> {
	const { promise, resolve, reject } = Promise.withResolvers<RunResult>();
	const omp = resolveOmpPath();
	if (!omp) {
		reject(new OmpMissingError());
		return promise;
	}
	// npm/bun shims on Windows are .cmd files, which need a shell; quote for cmd ourselves then.
	const viaShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(omp);
	const child = spawn(viaShell ? commandLine(omp, args, "cmd") : omp, viaShell ? [] : args, {
		cwd: fs.existsSync(cwd) ? cwd : os.homedir(),
		env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
		windowsHide: true,
		shell: viaShell,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	let timedOut = false;
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stdout.on("data", (d: string) => {
		if (stdout.length < MAX_OUTPUT) stdout += d;
	});
	child.stderr.on("data", (d: string) => {
		if (stderr.length < MAX_OUTPUT) stderr += d;
	});
	const timer = setTimeout(() => {
		timedOut = true;
		child.kill();
	}, timeoutMs);
	const cancel = token?.onCancellationRequested(() => child.kill());
	child.on("error", err => {
		clearTimeout(timer);
		cancel?.dispose();
		reject(err);
	});
	child.on("close", code => {
		clearTimeout(timer);
		cancel?.dispose();
		resolve({ code, stdout: stripAnsi(stdout), stderr: stripAnsi(stderr), timedOut });
	});
	return promise;
}

/** Doctor's "omp is not installed" notification (install / set path / learn more). */
const showOmpMissing = () => vscode.commands.executeCommand("ompPilot.showOmpMissing");

/** Folder for workspace-level commands: the active editor's folder, else the first one, else home. */
function workspaceCwd(): string {
	const active = vscode.window.activeTextEditor?.document.uri;
	const folder = active?.scheme === "file" ? vscode.workspace.getWorkspaceFolder(active) : undefined;
	return (folder ?? vscode.workspace.workspaceFolders?.find(f => f.uri.scheme === "file"))?.uri.fsPath ?? os.homedir();
}

export function registerToolbox(api: OmpApi): void {
	const { context } = api;
	const reg = (name: string, fn: (...args: unknown[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(name, fn));

	// ---------- read-only output documents ----------
	const outputs = new Map<string, string>();
	const outputChanged = new vscode.EventEmitter<vscode.Uri>();
	context.subscriptions.push(
		outputChanged,
		vscode.workspace.registerTextDocumentContentProvider(OUTPUT_SCHEME, { onDidChange: outputChanged.event, provideTextDocumentContent: uri => outputs.get(uri.path) ?? "" }),
	);
	async function showOutput(name: string, text: string): Promise<void> {
		const uri = vscode.Uri.from({ scheme: OUTPUT_SCHEME, path: `/${name}` });
		outputs.set(uri.path, text);
		outputChanged.fire(uri);
		const doc = await vscode.workspace.openTextDocument(uri);
		await vscode.window.showTextDocument(doc, { preview: false });
	}

	/** Runs omp with a progress notification; returns stdout, or undefined after reporting the failure. */
	async function capture(label: string, args: string[], cwd: string, timeoutMs = 60_000): Promise<string | undefined> {
		let result: RunResult;
		try {
			result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Running omp ${label}…`, cancellable: true }, (_p, token) =>
				runOmp(args, cwd, timeoutMs, token),
			);
		} catch (err) {
			if (err instanceof OmpMissingError) await showOmpMissing();
			else void vscode.window.showErrorMessage(plain(`Could not run omp ${label}: ${err instanceof Error ? err.message : String(err)}`));
			return undefined;
		}
		if (result.timedOut) {
			void vscode.window.showErrorMessage(`omp ${label} did not finish within ${Math.round(timeoutMs / 1000)} s.`);
			return undefined;
		}
		if (result.code === null) return undefined; // cancelled
		if (result.code !== 0) {
			const output = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n\n");
			const last = output.split(/\r?\n/).filter(l => l.trim()).pop() ?? "no output";
			const action = await vscode.window.showErrorMessage(plain(`omp ${label} failed (exit code ${result.code}): ${last}`), "Show Output");
			if (action) await showOutput(`omp ${label} (failed).txt`, output || "(no output)");
			return undefined;
		}
		return result.stdout;
	}

	async function showCaptured(label: string, args: string[], cwd = workspaceCwd(), timeoutMs?: number): Promise<void> {
		const out = await capture(label, args, cwd, timeoutMs);
		if (out !== undefined) await showOutput(`omp ${label}.txt`, out.trim() || "(no output)");
	}

	// ---------- terminals ----------
	/** Opens a terminal named `omp <label>` in `cwd` and types the omp command into its shell. */
	function runInTerminal(label: string, args: string[], cwd: string): vscode.Terminal | undefined {
		const omp = resolveOmpPath();
		if (!omp) {
			void showOmpMissing();
			return undefined;
		}
		const terminal = vscode.window.createTerminal({ name: `omp ${label}`, cwd: fs.existsSync(cwd) ? cwd : os.homedir(), iconPath: new vscode.ThemeIcon("hubot") });
		terminal.show();
		terminal.sendText(commandLine(omp, args, shellKind(vscode.env.shell, process.platform)));
		return terminal;
	}

	/**
	 * omp's own terminal UI on a transcript, in an editor-area terminal beside the chat. The terminal
	 * process is omp itself, so the terminal closes when omp exits (Windows: a shell runs the shim).
	 */
	function openTui(title: string, cwd: string, omp: string, args: string[], viaShell: boolean): vscode.Terminal {
		let shellPath = omp;
		let shellArgs = args;
		if (viaShell) {
			// .cmd shims need a shell on Windows; it should exit after OMP returns.
			shellPath = vscode.env.shell;
			const kind = shellKind(shellPath, process.platform);
			const command = commandLine(omp, args, kind);
			shellArgs = kind === "powershell" ? ["-NoProfile", "-Command", `${command}; exit $LASTEXITCODE`]
				: kind === "cmd" ? ["/d", "/s", "/c", command] : ["-c", command];
		}
		return vscode.window.createTerminal({
			name: `omp · ${title}`,
			cwd: fs.existsSync(cwd) ? cwd : os.homedir(),
			iconPath: new vscode.ThemeIcon("hubot"),
			location: { viewColumn: vscode.ViewColumn.Beside },
			shellPath,
			shellArgs,
		});
	}

	function onTerminalClosed(terminal: vscode.Terminal, fn: () => void): void {
		let done = false;
		const closed = () => {
			if (done) return;
			done = true;
			sub.dispose();
			fn();
		};
		const sub = vscode.window.onDidCloseTerminal(t => { if (t === terminal) closed(); });
		context.subscriptions.push(sub);
		if (terminal.exitStatus !== undefined) queueMicrotask(closed);
	}

	/** Folder from an SCM title-menu argument (`rootUri`) or the usual folder pick. */
	async function folderFrom(arg: unknown): Promise<string | undefined> {
		if (arg && typeof arg === "object" && "rootUri" in arg && arg.rootUri instanceof vscode.Uri) return arg.rootUri.fsPath;
		return api.pickFolder(arg);
	}

	/** A session that has an omp transcript on disk, from a command argument or a pick. */
	async function transcriptSession(arg: unknown, placeHolder: string): Promise<(SessionMeta & { ompSessionFile: string }) | undefined> {
		let id = api.idFrom(arg);
		if (!id) {
			if (!api.sessions.all().some(m => m.ompSessionFile)) {
				void vscode.window.showInformationMessage("No omp session has a transcript yet.");
				return undefined;
			}
			id = await api.pickSession(placeHolder, m => !!m.ompSessionFile);
		}
		const meta = id ? api.sessions.get(id) : undefined;
		if (!meta) return undefined;
		const file = meta.ompSessionFile;
		if (!file) {
			void vscode.window.showInformationMessage(plain(`"${meta.title}" has no omp transcript yet. Send it a message first.`));
			return undefined;
		}
		// `omp gc` may have archived it (.jsonl.gz, which omp can't open): put it back first.
		const target = prepareResume(file);
		if (target.kind === "missing") {
			void vscode.window.showErrorMessage(plain(`The omp transcript of "${meta.title}" is missing: ${file} (${target.reason})`));
			return undefined;
		}
		if (target.kind === "restored") void vscode.window.showInformationMessage(plain(`Restored the omp transcript of "${meta.title}" from omp's archive.`));
		return { ...meta, ompSessionFile: target.file };
	}

	// ---------- command center ----------
	reg("ompPilot.commandCenter", async () => {
		type Item = vscode.QuickPickItem & { command?: string };
		const entries = commandCenterEntries(context.extension.packageJSON, process.platform);
		const byId = new Map(entries.map(e => [e.command, e]));
		const toItem = (e: CommandCenterEntry): Item => ({ label: `$(${e.icon ?? GROUP_ICON[e.group]}) ${e.title}`, description: e.keybinding, command: e.command });
		const recent = (context.globalState.get<string[]>(RECENT_KEY) ?? []).filter(id => byId.has(id));
		const items: Item[] = [];
		const recentEntries = recent.flatMap(id => byId.get(id) ?? []);
		if (recentEntries.length) items.push({ label: "Recently Used", kind: vscode.QuickPickItemKind.Separator }, ...recentEntries.map(toItem));
		let group: CommandGroup | undefined;
		for (const e of entries) {
			if (e.group !== group) {
				group = e.group;
				items.push({ label: group, kind: vscode.QuickPickItemKind.Separator });
			}
			items.push(toItem(e));
		}
		const pick = await vscode.window.showQuickPick(items, { placeHolder: "omp: search every omp command", matchOnDescription: true });
		if (!pick?.command) return;
		await context.globalState.update(RECENT_KEY, pushRecent(recent, pick.command));
		await vscode.commands.executeCommand(pick.command);
	});

	// ---------- omp account & tools ----------
	reg("ompPilot.login", () => runInTerminal("login", ["login"], workspaceCwd()));
	reg("ompPilot.update", async () => {
		const confirmed = await vscode.window.showWarningMessage(
			"Run omp's native updater?",
			{ modal: true, detail: "Opens an integrated terminal and runs `omp update` using the configured executable on the workspace host (the remote machine for remote workspaces). This can change the omp installation; updater availability and behavior depend on that executable and platform." },
			"Update",
		);
		if (confirmed !== "Update") return;
		runInTerminal("update", ["update"], workspaceCwd());
	});
	reg("ompPilot.setup", () => runInTerminal("setup", ["setup"], workspaceCwd()));

	type Action = vscode.QuickPickItem & { run: () => unknown };
	const pickAction = async (placeHolder: string, actions: Action[]) => (await vscode.window.showQuickPick(actions, { placeHolder }))?.run();
	const ask = async (prompt: string, placeHolder: string) => (await vscode.window.showInputBox({ prompt, placeHolder, ignoreFocusOut: true }))?.trim() || undefined;

	reg("ompPilot.plugins", () => {
		const cwd = workspaceCwd();
		return pickAction("omp plugins", [
			{ label: "$(list-unordered) List Installed Plugins", run: () => showCaptured("plugin list", ["plugin", "list"], cwd) },
			{
				label: "$(cloud-download) Install Plugin…",
				run: async () => {
					const pkg = await ask("Plugin to install", "npm package, git URL or local path");
					if (pkg) runInTerminal("plugin install", ["plugin", "install", pkg], cwd);
				},
			},
			{
				label: "$(trash) Uninstall Plugin…",
				run: async () => {
					const name = await ask("Plugin to uninstall", "plugin name (see List Installed Plugins)");
					if (name) runInTerminal("plugin uninstall", ["plugin", "uninstall", name], cwd);
				},
			},
			{ label: "$(sync) Upgrade Plugins", run: () => runInTerminal("plugin upgrade", ["plugin", "upgrade"], cwd) },
			{ label: "$(pulse) Check Plugins (Doctor)", run: () => runInTerminal("plugin doctor", ["plugin", "doctor"], cwd) },
		]);
	});

	reg("ompPilot.skills", () => {
		const cwd = workspaceCwd();
		const scope = async (verb: string) =>
			(
				await vscode.window.showQuickPick(
					[
						{ label: "This Project", description: path.basename(cwd), args: [] },
						{ label: "All Projects", description: "user-global skills.json", args: ["--global"] },
					],
					{ placeHolder: `${verb} for…` },
				)
			)?.args;
		return pickAction("omp skills", [
			{ label: "$(list-unordered) List Skills", run: () => showCaptured("skill list", ["skill", "list"], cwd) },
			{
				label: "$(search) Search Skills…",
				run: async () => {
					const query = await ask("Search the skills registry (skills.omp.sh)", "e.g. pdf");
					if (query) await showCaptured("skill search", ["skill", "search", query], cwd);
				},
			},
			{
				label: "$(cloud-download) Install Skill…",
				run: async () => {
					const spec = await ask("Skill to install", "@scope/name[@version]");
					const where = spec && (await scope("Install"));
					if (spec && where) runInTerminal("skill install", ["skill", "install", ...where, spec], cwd);
				},
			},
			{
				label: "$(sync) Update Skills",
				run: async () => {
					const where = await scope("Update");
					if (where) runInTerminal("skill update", ["skill", "update", ...where], cwd);
				},
			},
			{
				label: "$(trash) Uninstall Skill…",
				run: async () => {
					const name = await ask("Skill to uninstall", "@scope/name");
					const where = name && (await scope("Uninstall"));
					if (name && where) runInTerminal("skill uninstall", ["skill", "uninstall", ...where, name], cwd);
				},
			},
		]);
	});

	reg("ompPilot.usage", () => showCaptured("usage", ["usage"]));

	reg("ompPilot.stats", async () => {
		const cwd = workspaceCwd();
		const out = await capture("stats", ["stats", "--summary"], cwd);
		if (out === undefined) return;
		await showOutput("omp stats.txt", out.trim() || "(no output)");
		const action = await vscode.window.showInformationMessage("omp can also serve an interactive statistics dashboard.", "Open Dashboard");
		if (action) runInTerminal("stats", ["stats"], cwd);
	});

	reg("ompPilot.models", async () => {
		const out = await capture("models", ["models", "--json"], workspaceCwd());
		if (out === undefined) return;
		let models: ModelInfo[];
		try {
			models = parseModels(out);
		} catch (err) {
			void vscode.window.showErrorMessage(plain(`Could not read omp's model list: ${err instanceof Error ? err.message : String(err)}`));
			return;
		}
		if (models.length === 0) {
			const action = await vscode.window.showInformationMessage("omp has no models available. Log in to a provider first.", "Log In");
			if (action) await vscode.commands.executeCommand("ompPilot.login");
			return;
		}
		type ModelItem = vscode.QuickPickItem & { selector?: string };
		const items: ModelItem[] = [];
		let provider: string | undefined;
		for (const m of models) {
			if (m.provider !== provider) {
				provider = m.provider;
				items.push({ label: provider, kind: vscode.QuickPickItemKind.Separator });
			}
			items.push({ label: m.name, description: m.selector, detail: modelDetail(m) || undefined, selector: m.selector });
		}
		const pick = await vscode.window.showQuickPick(items, { placeHolder: `${models.length} models — pick one to start a session with it or copy its id`, matchOnDescription: true, matchOnDetail: true });
		const selector = pick?.selector;
		if (!selector) return;
		await pickAction(selector, [
			{
				label: "$(add) New Session with This Model",
				run: async () => {
					const cwd = await api.pickFolder();
					if (cwd) await api.launchAndOpen({ cwd, ompArgs: withModel(vscode.workspace.getConfiguration("ompPilot").get<string[]>("extraArgs") ?? [], selector) });
				},
			},
			{
				label: "$(copy) Copy Model Id",
				description: selector,
				run: async () => {
					await vscode.env.clipboard.writeText(selector);
					void vscode.window.setStatusBarMessage(`Copied ${selector}`, 3000);
				},
			},
		]);
	});

	// ---------- review & git ----------
	reg("ompPilot.cleanse", async (arg?: unknown) => {
		const cwd = await folderFrom(arg);
		if (!cwd) return;
		const request = await vscode.window.showInputBox({
			prompt: "What should omp detect and fix? Leave empty to choose from the checkers it discovers.",
			placeHolder: 'e.g. "ts errors"',
			ignoreFocusOut: true,
		});
		if (request === undefined) return;
		runInTerminal("cleanse", ["cleanse", ...(request.trim() ? [request.trim()] : [])], cwd);
	});

	reg("ompPilot.commitInTerminal", async (arg?: unknown) => {
		const cwd = await folderFrom(arg);
		if (!cwd) return;
		if (!projectRoot(cwd).isRepo) {
			void vscode.window.showWarningMessage(plain(`${cwd} is not inside a git repository.`));
			return;
		}
		const mode = await vscode.window.showQuickPick(
			[
				{ label: "$(git-commit) Commit", description: "write the message and update changelogs", args: [] },
				{ label: "$(repo-push) Commit and Push", args: ["--push"] },
				{ label: "$(eye) Dry Run", description: "preview without committing", args: ["--dry-run"] },
			],
			{ placeHolder: `omp commit in ${path.basename(cwd)}` },
		);
		if (mode) runInTerminal("commit", ["commit", ...mode.args], cwd);
	});

	reg("ompPilot.gitUi", async (arg?: unknown) => {
		const cwd = await folderFrom(arg);
		if (!cwd) return;
		if (!projectRoot(cwd).isRepo) {
			void vscode.window.showWarningMessage(plain(`${cwd} is not inside a git repository.`));
			return;
		}
		runInTerminal("git", ["git"], cwd);
	});

	// ---------- sessions ----------
	reg("ompPilot.share", async (arg?: unknown) => {
		const meta = await transcriptSession(arg, "Share which session?");
		if (!meta) return;
		const how = await vscode.window.showQuickPick(
			[
				{ label: "$(link) Encrypted Share Link", description: "Use OMP share settings", destination: "configured" as const, args: [] },
				{ label: "$(github) Secret GitHub Gist", description: "Prefer Gist; can fall back to the configured share server", destination: "gist" as const, args: ["--gist"] },
			],
			{ placeHolder: `Share "${meta.title}": uploads its transcript` },
		);
		if (how && await confirmSessionShare(how.destination, meta.title)) runInTerminal("share", ["share", meta.ompSessionFile, ...how.args], meta.cwd);
	});

	reg("ompPilot.continueInTerminal", async (arg?: unknown) => {
		const meta = await transcriptSession(arg, "Continue which session in omp's terminal UI?");
		if (!meta) return;
		const { id, title, cwd } = meta;
		try {
			terminalResumePolicy(id);
			const omp = resolveOmpPath();
			if (!omp) {
				void showOmpMissing();
				return;
			}
			const confirmed = readRawMeta(id);
			const busy = confirmed?.status === "working" || confirmed?.status === "waiting";
			if (busy) {
				const interruption = "Continuing interrupts any active chat turn and discards any unanswered chat request. You cannot answer it in the terminal.";
				const ok = await vscode.window.showWarningMessage(
					plain(`Move "${title}" to omp's terminal UI?`),
					{ modal: true, detail: `${interruption} The terminal continues saved history only. Pilot normally resumes the background session when OMP exits.` },
					"Continue in Terminal",
				);
				if (ok !== "Continue in Terminal") return;
			}
			const lease = claimTerminalHandoff(id, cwd);
			if (!lease) {
				void vscode.window.showErrorMessage("This session is already reserved for a terminal handoff. Wait for the handoff to finish, or exit OMP if it opened in a terminal.");
				return;
			}
			let retainLease = false;
			const preserveBackgroundWriter = (writer?: ProcessStamp) => {
				retainLease = true;
				try {
					if (retainBackgroundTerminalHandoff(id, lease, writer)) return;
					if (writer && !stampAlive(writer)) {
						retainLease = false;
						return;
					}
					if (writer && retainBackgroundTerminalHandoff(id, lease)) return;
				} catch { /* Leave the extension-owned guard in place on storage failure. */ }
				void vscode.window.showErrorMessage("Could not persist the background writer reservation. Keep this window open until the previous OMP process has exited.");
			};
			const unverifiedDescendants = (): false => {
				preserveBackgroundWriter();
				const recovery = process.platform === "win32"
					? "Restart Windows (not just VS Code) to ensure those processes have exited, then configure a direct OMP executable instead of a .cmd or .bat shim before resuming in Pilot."
					: "Restart the machine to ensure those processes have exited before resuming in Pilot.";
				void vscode.window.showErrorMessage(plain(`No terminal was opened for "${title}": Pilot cannot verify that descendants of the background OMP writer have exited. ${recovery} Do not clear an active reservation.`));
				return false;
			};
			try {
				const stopped = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: plain(`Moving "${title}" to the terminal…`) }, async () => {
					const current = readRawMeta(id);
					const newlyBusy = (current?.status === "working" || current?.status === "waiting") && (!busy || current.pid !== confirmed.pid);
					if (!current || current.ompSessionId !== meta.ompSessionId || newlyBusy) {
						void vscode.window.showWarningMessage("The chat changed before handoff. No terminal was opened. Review the current chat in Pilot and try again.");
						return false;
					}
					terminalResumePolicy(id);
					if (backgroundOmpDescendantsUnknown(current)) return unverifiedDescendants();
					if (hostAlive(current) && !(await sendToHost(current, { t: "stop" }))) {
						// Do not signal an unverified/reused PID just because a socket was unreachable.
						const owner = lockOwner(hostLockPath(id));
						if (owner?.pid === current.pid && stampAlive(owner)) {
							try { process.kill(current.pid, "SIGTERM"); } catch { /* already gone */ }
						}
					}
					const hostLock = hostLockPath(id);
					const hostGone = (writer: SessionMeta): boolean => writer.pid === 0 || sessionProcessGone(writer, "host");
					const deadline = Date.now() + 20_000;
					let latest: SessionMeta | undefined;
					let sameWriter: boolean;
					while (true) {
						latest = readRawMeta(id);
						if (latest && backgroundOmpDescendantsUnknown(latest)) return unverifiedDescendants();
						const owner = lockOwner(hostLock);
						// Stopped metadata (or a dead host) alone does not establish that OMP exited.
						sameWriter = latest?.pid === current.pid && latest.ompPid === current.ompPid &&
							latest.hostProcess?.start === current.hostProcess?.start && latest.ompProcess?.start === current.ompProcess?.start;
						if (latest && hostGone(latest) && sessionProcessGone(latest, "omp") &&
							(sameWriter || (hostGone(current) && sessionProcessGone(current, "omp"))) &&
							(owner ? typeof owner.pid === "number" && owner.pid > 0 && !stampAlive(owner) : !fs.existsSync(hostLock))) return latest;
						if (Date.now() >= deadline) break;
						await sleep(200);
					}
					let surviving: ProcessStamp | undefined;
					let unknown = false;
					const writers = !latest ? [current] : sameWriter ? [latest] : [current, latest];
					for (const writer of writers) {
						if (sessionProcessGone(writer, "omp") || (writer.ompPid === undefined && !hostGone(writer))) continue;
						const identity = writer.ompProcess;
						if (!identity?.start || identity.pid !== writer.ompPid ||
							(surviving && (surviving.pid !== identity.pid || surviving.start !== identity.start))) {
							unknown = true;
							break;
						}
						surviving = identity;
					}
					if (unknown || surviving) {
						preserveBackgroundWriter(unknown ? undefined : surviving);
						const recovery = !unknown && surviving ? `If the host is still running, use Stop Session in Pilot. Verify that OMP process ${surviving.pid} has exited before retrying or resuming.`
							: "Restart the machine to guarantee its exit before resuming in Pilot.";
						void vscode.window.showErrorMessage(plain(`No terminal was opened for "${title}": the background OMP writer may still be running. ${recovery} Do not clear an active reservation.`));
					} else {
						void vscode.window.showErrorMessage(plain(`No terminal was opened for "${title}": Pilot could not verify that the background host and its OMP process exited. Stop the session in Pilot and verify that both processes have exited before retrying.`));
					}
					return false;
				});
				if (!stopped) return;
				if (stopped.ompSessionId !== meta.ompSessionId) {
					void vscode.window.showWarningMessage("The chat changed during handoff. No terminal was opened. Review the saved chat in Pilot and try again.");
					return;
				}
				const transcript = prepareResume(stopped.ompSessionFile ?? meta.ompSessionFile);
				if (transcript.kind === "missing") {
					void vscode.window.showErrorMessage(plain(`No terminal was opened for "${title}": ${transcript.reason}.`));
					return;
				}
				const viaShell = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(omp);
				const args = terminalResumeArgs(id, transcript.file, omp, cwd);
				// The guard must survive an extension exit even before VS Code reports the writer's PID.
				try {
					if (!holdUnverifiedTerminalHandoff(id, lease)) throw new Error("the reservation changed before the terminal opened");
				} catch (err) {
					void vscode.window.showErrorMessage(plain(`No terminal was opened for "${title}": could not persist the writer reservation (${err instanceof Error ? err.message : String(err)}).`));
					return;
				}
				const terminal = openTui(title, cwd, omp, args, viaShell);
				retainLease = true;
				let closed = false;
				const transferFailed = () => vscode.window.showErrorMessage("Could not transfer the terminal reservation. Keep this window open until OMP exits.");
				// Only a directly launched OMP PID is the writer. A Windows shim can leave descendants.
				const terminalIdentity = Promise.resolve(terminal.processId).then(pid => {
					if (pid === undefined || closed || viaShell) return undefined;
					const stamp = processStamp(pid);
					if (stamp.start === undefined) return undefined;
					try {
						if (!transferTerminalHandoff(id, lease, stamp) && stampAlive(stamp)) void transferFailed();
					} catch {
						void transferFailed();
					}
					return stamp;
				}).catch(() => undefined);
				onTerminalClosed(terminal, () => {
					closed = true;
					void (async () => {
						const identity = await terminalIdentity;
						const deadline = Date.now() + 20_000;
						while (identity && stampAlive(identity) && Date.now() < deadline) await sleep(100);
						const exit = terminal.exitStatus;
						// Closing the tab is not a process-exit event. A shim must also have returned normally.
						const exited = identity ? !stampAlive(identity) : exit !== undefined && exit.reason === vscode.TerminalExitReason.Process &&
							typeof exit.code === "number" && (!viaShell || exit.code === 0);
						if (!exited) {
							void vscode.window.showErrorMessage("Pilot could not verify that the terminal OMP process exited. Background resume was withheld. Exit OMP in the terminal if it is still open, and verify that its process has exited. If exit cannot be verified, restart the machine before resuming. Do not clear an active reservation.");
							return;
						}
						if (!releaseTerminalHandoff(id, lease)) return;
						api.sessions.refresh();
						if (api.sessions.get(id)?.status === "stopped") await vscode.commands.executeCommand("ompPilot.resumeSession", id);
					})().catch(err => {
						void vscode.window.showErrorMessage(plain(`Could not complete the terminal handoff for "${title}": ${err instanceof Error ? err.message : String(err)}`));
					});
				});
				terminal.show();
			} finally {
				if (!retainLease) releaseTerminalHandoff(id, lease);
			}
		} catch (err) {
			if (!(err instanceof TerminalPolicyError)) throw err;
			void vscode.window.showWarningMessage(err.message);
		}
	});

	// ---------- help ----------
	reg("ompPilot.openDocs", () => vscode.env.openExternal(vscode.Uri.parse(DOCS_URL)));
	reg("ompPilot.keyboardShortcuts", () => vscode.commands.executeCommand("workbench.action.openGlobalKeybindings", "ompPilot."));
	reg("ompPilot.openConfig", async () => {
		let dir = path.join(os.homedir(), ".omp", "agent");
		try {
			const res = await runOmp(["config", "path"], os.homedir(), 15_000);
			const printed = res.code === 0 ? res.stdout.trim().split(/\r?\n/).pop()?.trim() : undefined;
			if (printed && path.isAbsolute(printed)) dir = printed;
		} catch {
			/* omp missing: fall back to the default location */
		}
		const file = path.join(dir, "config.yml");
		if (fs.existsSync(file)) {
			await vscode.window.showTextDocument(vscode.Uri.file(file));
			return;
		}
		const action = await vscode.window.showInformationMessage(plain(`omp has no config file yet (${file}); it uses its defaults.`), "Show Settings in Terminal", "Open Documentation");
		if (action === "Show Settings in Terminal") runInTerminal("config", ["config"], workspaceCwd());
		else if (action === "Open Documentation") await vscode.env.openExternal(vscode.Uri.parse(DOCS_URL));
	});
}
