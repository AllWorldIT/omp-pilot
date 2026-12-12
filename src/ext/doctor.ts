// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Self-help for novices and experts: missing-omp and not-logged-in guidance, the omp Doctor
// report (with fixes), diagnostics for bug reports, host upgrades and crash recovery prompts.

import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import * as vscode from "vscode";
import { HOST_CRASHED, isOutdated, settleDeadHost } from "../shared/health";
import { canConnect, hostAlive as hostIsAlive, hostLockPath, readMeta, readRawMeta, sendToHost, writeMetaFile } from "../shared/launch";
import { lockOwner, stampAlive } from "../shared/process-lock";
import { type SessionMeta, sessionDir, sessionsRoot } from "../shared/protocol";
import type { OmpApi } from "./api";
import {
	type DoctorFacts,
	type Report,
	type SessionFacts,
	buildReport,
	cleanupCandidates,
	formatBytes,
	installCommand,
	reportToMarkdown,
} from "./doctor-report";
import { plain } from "./plain";
import type { ServerControl } from "./server";
import { resolveOmpPath } from "./sessions";
import { reportCommands, reportToHtml } from "./views/doctor-page";

const HIDE_MISSING_KEY = "ompPilot.doctor.hideOmpMissing";
const SEEN_VERSION_KEY = "ompPilot.doctor.seenVersion";
const LEARN_MORE = "https://omp.sh";
const IS_WINDOWS = process.platform === "win32";

function sameHost(expected: SessionMeta, current: SessionMeta): boolean {
	return current.id === expected.id && current.pid === expected.pid && current.socket === expected.socket &&
		(!expected.hostProcess?.start || expected.hostProcess.start === current.hostProcess?.start);
}

/** Folders GUI-launched editors often lack on PATH, where Bun/npm put omp and Bun itself. */
function extraBinDirs(): string[] {
	const home = os.homedir();
	const dirs = [path.join(home, ".bun", "bin"), path.join(home, ".local", "bin"), path.join(home, ".npm-global", "bin")];
	if (IS_WINDOWS && process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, "npm"));
	else if (!IS_WINDOWS) dirs.push("/opt/homebrew/bin", "/usr/local/bin");
	return dirs;
}

function findExecutable(name: string): string | undefined {
	const dirs = [...(process.env.PATH ?? "").split(path.delimiter), ...extraBinDirs()];
	const names = IS_WINDOWS ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`] : [name];
	for (const d of dirs) {
		if (!d) continue;
		for (const n of names) {
			const candidate = path.join(d, n);
			try {
				fs.accessSync(candidate, IS_WINDOWS ? fs.constants.F_OK : fs.constants.X_OK);
				return candidate;
			} catch {
				/* keep looking */
			}
		}
	}
	return undefined;
}

/** omp executable state: `exists` is false for an `ompPilot.path` that points nowhere. */
function ompStatus(): { configured?: string; resolved?: string; exists: boolean } {
	const configured = vscode.workspace.getConfiguration("ompPilot").get<string>("path")?.trim() || undefined;
	const resolved = resolveOmpPath();
	// A bare command name (`omp`) is looked up on PATH at spawn time.
	const exists = !!resolved && (!path.isAbsolute(resolved) || fs.existsSync(resolved));
	return { configured, resolved, exists };
}

/** `omp --version`, with the PATH additions the session host also uses (omp runs on Bun). */
function ompVersion(omp: string): Promise<{ version?: string; error?: string }> {
	const { promise, resolve } = Promise.withResolvers<{ version?: string; error?: string }>();
	const env = { ...process.env };
	const pathKey = Object.keys(env).find(k => k.toUpperCase() === "PATH") ?? "PATH";
	env[pathKey] = [...extraBinDirs(), env[pathKey] ?? ""].filter(Boolean).join(path.delimiter);
	delete env.ELECTRON_RUN_AS_NODE;
	execFile(omp, ["--version"], { env, timeout: 15_000, windowsHide: true, shell: IS_WINDOWS && /\.(cmd|bat)$/i.test(omp) }, (err, stdout, stderr) => {
		const out = stdout.trim();
		if (err && !out) resolve({ error: (stderr.trim() || err.message).slice(0, 500) });
		else resolve({ version: out.replace(/^omp\//, "").split(/\s+/)[0] || out });
	});
	return promise;
}

async function dirBytes(dir: string): Promise<number> {
	let entries: fs.Dirent[];
	try {
		entries = await fs.promises.readdir(dir, { withFileTypes: true });
	} catch {
		return 0;
	}
	const sizes = await Promise.all(
		entries.map(async e => {
			const p = path.join(dir, e.name);
			if (e.isDirectory()) return dirBytes(p);
			try {
				return (await fs.promises.stat(p)).size;
			} catch {
				return 0;
			}
		}),
	);
	return sizes.reduce((a, b) => a + b, 0);
}


async function gatherSessions(): Promise<SessionFacts[]> {
	let ids: string[] = [];
	try {
		ids = fs.readdirSync(sessionsRoot());
	} catch {
		return [];
	}
	const facts = await Promise.all(
		ids.map(async (id): Promise<SessionFacts | undefined> => {
			const meta = readRawMeta(id);
			if (!meta) return undefined;
			const hostAlive = meta.status !== "stopped" && hostIsAlive(meta);
			const socketOk = hostAlive ? await canConnect(meta.socket) : undefined;
			const blobBytes = await dirBytes(path.join(sessionDir(id), "blobs"));
			return { meta, hostAlive, socketOk, blobBytes };
		}),
	);
	return facts.filter((f): f is SessionFacts => !!f);
}


function retentionDays(): number {
	const days = vscode.workspace.getConfiguration("ompPilot").get<number>("snapshotRetentionDays", 14);
	return Number.isFinite(days) && days >= 0 ? days : 14;
}


export function registerDoctor(api: OmpApi, server: ServerControl): void {
	const { context, sessions } = api;
	const reg = (id: string, fn: (...args: unknown[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(id, fn));
	let missingShown = false;
	let installWatch: NodeJS.Timeout | undefined;
	let doctorPanel: vscode.WebviewPanel | undefined;
	/** A deferred restart belongs to this host, not a future host resuming the same session ID. */
	const upgradeWhenIdle = new Map<string, SessionMeta>();
	const authNotified = new Set<string>();
	context.subscriptions.push({ dispose: () => clearInterval(installWatch) });

	// ---------- omp missing ----------
	async function showOmpMissing(automatic: boolean): Promise<void> {
		if (automatic && (missingShown || context.globalState.get<boolean>(HIDE_MISSING_KEY))) return;
		missingShown = true;
		const st = ompStatus();
		const message =
			st.configured && !st.exists
				? `The omp executable set in ompPilot.path does not exist: ${st.resolved}`
				: "omp is not installed (or not on PATH). OMP Pilot runs the omp coding agent CLI in the background.";
		const actions = ["Install omp", "Set Path…", "Learn More"];
		if (automatic) actions.push("Don't Show Again");
		const pick = await vscode.window.showWarningMessage(plain(message), ...actions);
		if (pick === "Install omp") await vscode.commands.executeCommand("ompPilot.installOmp");
		else if (pick === "Set Path…") await vscode.commands.executeCommand("ompPilot.setOmpPath");
		else if (pick === "Learn More") await vscode.env.openExternal(vscode.Uri.parse(LEARN_MORE));
		else if (pick === "Don't Show Again") await context.globalState.update(HIDE_MISSING_KEY, true);
	}

	reg("ompPilot.showOmpMissing", () => showOmpMissing(false));
	context.subscriptions.push(sessions.onOmpMissing(() => void showOmpMissing(false)));
	if (!ompStatus().exists) void showOmpMissing(true);

	/** Polls for the omp executable after an install was started, then suggests the next step. */
	function watchForInstall(): void {
		clearInterval(installWatch);
		const deadline = Date.now() + 20 * 60_000;
		installWatch = setInterval(() => {
			const st = ompStatus();
			if (!st.exists && Date.now() < deadline) return;
			clearInterval(installWatch);
			installWatch = undefined;
			if (!st.exists) return;
			void vscode.window.showInformationMessage(plain(`omp is installed (${st.resolved}). Next, log in to a model provider.`), "Log In", "New Session").then(a => {
				if (a === "Log In") void vscode.commands.executeCommand("ompPilot.login");
				else if (a === "New Session") void vscode.commands.executeCommand("ompPilot.newSession");
			});
		}, 3000);
	}

	reg("ompPilot.installOmp", async () => {
		const command = installCommand(process.platform, findExecutable("bun"), findExecutable("npm"));
		const pick = await vscode.window.showInformationMessage(
			"Install omp",
			{ modal: true, detail: `This command runs in a new terminal${vscode.env.remoteName ? " on the remote machine" : ""}:\n\n${command}\n\nomp is the npm package @oh-my-pi/pi-coding-agent and runs on Bun.` },
			"Run in Terminal",
			"Copy Command",
		);
		if (pick === "Copy Command") {
			await vscode.env.clipboard.writeText(command);
			watchForInstall();
		} else if (pick === "Run in Terminal") {
			const terminal = vscode.window.createTerminal({ name: "Install omp", shellPath: IS_WINDOWS ? "powershell.exe" : undefined });
			terminal.show();
			terminal.sendText(command);
			watchForInstall();
		}
	});

	reg("ompPilot.setOmpPath", async () => {
		const picked = await vscode.window.showOpenDialog({ canSelectFiles: true, canSelectFolders: false, canSelectMany: false, openLabel: "Use this omp", title: "Select the omp executable", defaultUri: vscode.Uri.file(os.homedir()) });
		const file = picked?.[0]?.fsPath;
		if (!file) return;
		await vscode.workspace.getConfiguration("ompPilot").update("path", file, vscode.ConfigurationTarget.Global);
		const v = await ompVersion(file);
		if (v.error) void vscode.window.showWarningMessage(plain(`ompPilot.path is set, but \`omp --version\` failed: ${v.error}`), "Run Doctor").then(a => a && vscode.commands.executeCommand("ompPilot.doctor"));
		else void vscode.window.showInformationMessage(plain(`Using omp ${v.version} at ${file}.`));
	});

	// ---------- not logged in ----------
	function checkAuth(): void {
		for (const m of sessions.all()) {
			if (m.status === "stopped" || !m.authProblem || authNotified.has(m.id) || !sessions.notifies(m)) continue;
			authNotified.add(m.id);
			void vscode.window.showWarningMessage(plain(`omp can't use a model in "${m.title}" (${m.authProblem}). Log in to a model provider?`), "Log In", "Open Chat", "Run Doctor").then(a => {
				if (a === "Log In") void vscode.commands.executeCommand("ompPilot.login");
				else if (a === "Open Chat") return api.openPanel(m.id);
				else if (a === "Run Doctor") void vscode.commands.executeCommand("ompPilot.doctor");
			});
		}
	}
	context.subscriptions.push(sessions.onDidChange(checkAuth));
	checkAuth();

	// ---------- crash recovery ----------
	context.subscriptions.push(
		sessions.onDidRemove(id => upgradeWhenIdle.delete(id)),
		sessions.onDidTransition(({ meta, from }) => {
			const pending = upgradeWhenIdle.get(meta.id);
			if (pending) {
				if (meta.status === "stopped" || !sameHost(pending, meta)) upgradeWhenIdle.delete(meta.id);
				else if (meta.status === "idle") {
					upgradeWhenIdle.delete(meta.id);
					void restartOnCurrentHost(meta);
				}
			}
			if (meta.status !== "stopped" || from === "stopped" || meta.exitReason !== HOST_CRASHED || !sessions.notifies(meta)) return;
			void vscode.window.showWarningMessage(plain(`The omp session "${meta.title}" stopped unexpectedly mid-turn (its host process died).`), "Resume and Continue", "Show Output").then(a => {
				if (a === "Resume and Continue") void api.launchAndOpen({ cwd: meta.cwd, id: meta.id });
				else if (a === "Show Output") void vscode.commands.executeCommand("ompPilot.showOutput");
			});
		}),
	);

	reg("ompPilot.doctor.markStopped", async (arg?: unknown) => {
		const id = api.idFrom(arg);
		const raw = id ? readRawMeta(id) : undefined;
		if (!id || !raw || raw.status === "stopped") return;
		if (hostIsAlive(raw)) {
			void vscode.window.showWarningMessage("That session's host is running; stop it instead.");
			return;
		}
		try {
			writeMetaFile(id, { ...settleDeadHost(raw, false), updatedAt: Date.now() });
		} catch (err) {
			void vscode.window.showErrorMessage(plain(`Could not update ${path.join(sessionDir(id), "meta.json")}: ${(err as Error).message}`));
		}
		sessions.refresh();
		await runDoctor(false);
	});

	// ---------- host upgrades ----------
	/** Stops the session's host and resumes it on this extension's host. */
	async function restartOnCurrentHost(meta: SessionMeta, policy: "single" | "defer" | "leave" | "restart" = "defer"): Promise<"upgraded" | "busy" | "failed"> {
		const skipped = (current: SessionMeta) => {
			if (!sameHost(meta, current) || current.status === "stopped") return "failed";
			if (policy === "defer" || policy === "single") upgradeWhenIdle.set(meta.id, current);
			return "busy";
		};
		return vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `omp: restarting "${meta.title}" on host ${sessions.version}` }, async () => {
			const sent = await sendToHost(meta, { t: "stop" }, current => sameHost(meta, current) && current.status !== "stopped" && (policy === "restart" || current.status === "idle"));
			if (typeof sent === "object") return skipped(sent);
			if (!sent) {
				void vscode.window.showWarningMessage(plain(`Could not verify the running host for "${meta.title}". No restart was requested.`));
				return "failed";
			}
			if (sent === "older-protocol") {
				// No compatible live state: never substitute SIGTERM for an idle-only upgrade.
				if (policy === "single") {
					const pick = await vscode.window.showWarningMessage(plain(`Cannot verify that the older host for "${meta.title}" is idle.`),
						{ modal: true, detail: "Restarting now may interrupt a turn or pending question." }, "Restart Now");
					if (pick !== "Restart Now") return "failed";
				} else if (policy !== "restart") {
					void vscode.window.showWarningMessage(plain(`Cannot verify that the older host for "${meta.title}" is idle. Use Upgrade Session Host to confirm a restart.`));
					return "failed";
				}
				const disk = readMeta(meta.id);
				const owner = lockOwner(hostLockPath(meta.id)) ?? disk?.hostProcess;
				if (!disk || disk.status === "stopped" || !sameHost(meta, disk) || owner?.pid !== meta.pid || !stampAlive(owner)) return "failed";
				try {
					process.kill(meta.pid, "SIGTERM");
				} catch {
					/* already gone */
				}
			}
			const deadline = Date.now() + 15_000;
			while (Date.now() < deadline) {
				sessions.refresh();
				if (sessions.get(meta.id)?.status !== "stopped") await sleep(200);
				else break;
			}
			const stopped = sessions.get(meta.id);
			if (stopped?.status !== "stopped") {
				void vscode.window.showErrorMessage(plain(`"${meta.title}" did not stop within 15 s; it still runs on the old host.`), "Show Output").then(a => a && vscode.commands.executeCommand("ompPilot.showOutput"));
				return "failed";
			}
			if (!sameHost(meta, stopped)) return "failed";
			try {
				sessions.launch({ cwd: meta.cwd, id: meta.id });
			} catch (err) {
				void vscode.window.showErrorMessage(plain(`Could not restart "${meta.title}": ${(err as Error).message}`));
				return "failed";
			}
			const ok = await sessions.waitForSocket(meta.id);
			if (!ok) {
				const reason = sessions.get(meta.id)?.exitReason;
				void vscode.window.showErrorMessage(plain(`"${meta.title}" did not come back up${reason ? `: ${reason}` : ""}.`), "Show Output").then(a => a && vscode.commands.executeCommand("ompPilot.showOutput"));
			}
			return ok ? "upgraded" : "failed";
		});
	}

	reg("ompPilot.upgradeSession", async (arg?: unknown) => {
		sessions.refresh();
		const id = api.idFrom(arg) ?? (await api.pickSession("Upgrade which session's host?", m => isOutdated(m, sessions.version)));
		const meta = id ? sessions.get(id) : undefined;
		if (!meta) {
			if (!id) void vscode.window.showInformationMessage(`All running sessions use the current host (${sessions.version}).`);
			return;
		}
		if (meta.status === "stopped") {
			void vscode.window.showInformationMessage(plain(`"${meta.title}" is stopped; resuming it starts the current host.`));
			return;
		}
		if (!isOutdated(meta, sessions.version)) {
			const again = await vscode.window.showInformationMessage(plain(`"${meta.title}" already runs the current host (${sessions.version}). Restart it anyway?`), "Restart");
			if (!again) return;
		}
		if (meta.status === "idle") {
			const result = await restartOnCurrentHost(meta, "single");
			if (result === "upgraded") void vscode.window.showInformationMessage(plain(`"${meta.title}" now runs host ${sessions.version}.`));
			else if (result === "busy") void vscode.window.showInformationMessage(plain(`"${meta.title}" will restart on the current host when it is idle.`));
			return;
		}
		const pick = await vscode.window.showWarningMessage(
			`"${meta.title}" is ${meta.status === "waiting" ? "waiting for input" : meta.status}.`,
			{ modal: true, detail: "Upgrading restarts its host. Wait until it is idle, or restart now: the current turn stops, and you continue it on the new host by sending a message." },
			"Upgrade When Idle",
			"Restart Now",
		);
		if (pick === "Upgrade When Idle") {
			upgradeWhenIdle.set(meta.id, meta);
			void vscode.window.showInformationMessage(plain(`"${meta.title}" will restart on the current host when it is idle.`));
		} else if (pick === "Restart Now") await restartOnCurrentHost(meta, "restart");
	});

	async function upgradeAll(includeBusy: boolean): Promise<void> {
		sessions.refresh();
		const outdated = sessions.all().filter(m => isOutdated(m, sessions.version));
		if (outdated.length === 0) {
			void vscode.window.showInformationMessage(`All running sessions use the current host (${sessions.version}).`);
			return;
		}
		const idle = outdated.filter(m => m.status === "idle");
		const busy = outdated.filter(m => m.status !== "idle");
		if (includeBusy) for (const m of busy) upgradeWhenIdle.set(m.id, m);
		const results = await Promise.all(idle.map(m => restartOnCurrentHost(m, includeBusy ? "defer" : "leave")));
		const done = results.filter(result => result === "upgraded").length;
		const becameBusy = results.filter(result => result === "busy").length;
		const busyCount = busy.length + becameBusy;
		const parts = [`Upgraded ${done} of ${idle.length - becameBusy} idle session(s) to host ${sessions.version}.`];
		if (busyCount) parts.push(includeBusy ? `${busyCount} busy session(s) will restart when idle.` : `${busyCount} busy session(s) left as they are.`);
		void vscode.window.showInformationMessage(parts.join(" "));
		await runDoctor(false);
	}
	reg("ompPilot.doctor.upgradeIdleSessions", () => upgradeAll(false));
	reg("ompPilot.upgradeAllSessions", () => upgradeAll(true));

	// One-time offer after the extension was updated while sessions kept running on the old host.
	const seen = context.globalState.get<string>(SEEN_VERSION_KEY);
	if (sessions.version !== "unknown" && seen !== sessions.version) {
		void context.globalState.update(SEEN_VERSION_KEY, sessions.version);
		const outdated = sessions.all().filter(m => isOutdated(m, sessions.version));
		if (outdated.length) {
			const names = outdated.slice(0, 3).map(m => `"${m.title}"`).join(", ") + (outdated.length > 3 ? ` and ${outdated.length - 3} more` : "");
			void vscode.window.showInformationMessage(plain(`OMP Pilot was updated to ${sessions.version}. ${outdated.length} running session(s) still use the previous host: ${names}.`), "Upgrade Idle Sessions", "Later").then(a => {
				if (a === "Upgrade Idle Sessions") void upgradeAll(false);
			});
		}
	}

	// ---------- report ----------
	async function gatherFacts(): Promise<DoctorFacts> {
		const st = ompStatus();
		const version = st.exists && st.resolved ? await ompVersion(st.resolved) : {};
		const root = sessionsRoot();
		let writable = true;
		let writeError: string | undefined;
		try {
			fs.mkdirSync(root, { recursive: true, mode: 0o700 });
			const probe = path.join(root, `.doctor-${process.pid}`);
			fs.writeFileSync(probe, "");
			fs.unlinkSync(probe);
		} catch (err) {
			writable = false;
			writeError = (err as Error).message;
		}
		const [sessionFacts, serverStatus] = await Promise.all([gatherSessions(), server.status()]);
		const now = Date.now();
		return {
			now,
			extensionVersion: sessions.version,
			vscodeVersion: vscode.version,
			nodeVersion: process.versions.node,
			platform: process.platform,
			arch: process.arch,
			osRelease: os.release(),
			remoteName: vscode.env.remoteName,
			omp: { configured: st.configured, resolved: st.resolved, exists: st.exists, version: version.version, versionError: version.error },
			bun: findExecutable("bun"),
			stateDir: root,
			writable,
			writeError,
			socket: { platform: process.platform, sessionsRoot: root, tmpdir: os.tmpdir() },
			sessions: sessionFacts,
			cleanupDays: retentionDays(),
			server: { ...serverStatus, extensionVersion: sessions.version, now },
		};
	}

	async function makeReport(): Promise<Report> {
		return buildReport(await gatherFacts(), path.join);
	}

	async function runDoctor(reveal = true): Promise<void> {
		const previous = doctorPanel;
		if (!reveal && !previous) return;
		const report = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: "OMP Pilot: running Doctor…" }, makeReport);
		// A background refresh must not reopen a closed report or take focus from the chat.
		if (!reveal && doctorPanel !== previous) return;
		if (!doctorPanel) {
			doctorPanel = vscode.window.createWebviewPanel("ompPilot.doctor", "OMP Pilot Doctor", vscode.ViewColumn.Active, { enableCommandUris: reportCommands(report), enableFindWidget: true });
			doctorPanel.iconPath = vscode.Uri.joinPath(context.extensionUri, "media", "pilot-color.svg");
			doctorPanel.onDidDispose(() => {
				doctorPanel = undefined;
			});
		} else {
			doctorPanel.webview.options = { enableCommandUris: reportCommands(report) };
			if (reveal) doctorPanel.reveal();
		}
		doctorPanel.webview.html = reportToHtml(report, os.homedir());
	}
	reg("ompPilot.doctor", () => runDoctor());

	reg("ompPilot.copyDiagnostics", async () => {
		const markdown = reportToMarkdown(await makeReport(), os.homedir());
		await vscode.env.clipboard.writeText(markdown);
		void vscode.window.showInformationMessage("OMP Pilot diagnostics copied to the clipboard (secrets and your home folder are redacted).");
	});

	reg("ompPilot.reportIssue", async () => {
		const markdown = reportToMarkdown(await makeReport(), os.homedir());
		const document = await vscode.workspace.openTextDocument({ content: markdown, language: "markdown" });
		await vscode.window.showTextDocument(document, { preview: false });
		void vscode.window.showInformationMessage("Local OMP Pilot diagnostics are open. Review them before saving or sharing; no report has been submitted.");
	});

	// ---------- snapshot cleanup ----------
	reg("ompPilot.cleanUpSnapshots", async () => {
		const input = await vscode.window.showInputBox({
			title: "Clean up file snapshots",
			prompt: "Delete snapshots of stopped sessions not used for this many days",
			value: String(retentionDays()),
			validateInput: v => (/^\d+$/.test(v.trim()) ? undefined : "Enter a whole number of days"),
		});
		if (input === undefined) return;
		const days = Number(input.trim());
		const candidates = cleanupCandidates(await gatherSessions(), days, Date.now());
		if (candidates.length === 0) {
			void vscode.window.showInformationMessage(`No stopped session older than ${days} day(s) has snapshots.`);
			return;
		}
		const bytes = candidates.reduce((n, s) => n + s.blobBytes, 0);
		const ok = await vscode.window.showWarningMessage(
			`Delete ${formatBytes(bytes)} of file snapshots from ${candidates.length} stopped session(s)?`,
			{ modal: true, detail: `${candidates.slice(0, 8).map(s => `• ${s.meta.title}`).join("\n")}${candidates.length > 8 ? `\n… and ${candidates.length - 8} more` : ""}\n\nTheir change diffs and reverts stop working; transcripts and session records stay.` },
			"Delete Snapshots",
		);
		if (ok !== "Delete Snapshots") return;
		let freed = 0;
		for (const s of candidates) {
			// Never pull blobs from under a session that was resumed meanwhile.
			const now = readRawMeta(s.meta.id);
			if (!now || (now.status !== "stopped" && hostIsAlive(now))) continue;
			try {
				fs.rmSync(path.join(sessionDir(s.meta.id), "blobs"), { recursive: true, force: true });
				freed += s.blobBytes;
			} catch {
				/* in use or permissions: leave it */
			}
		}
		void vscode.window.showInformationMessage(`Freed ${formatBytes(freed)}.`);
		await runDoctor(false);
	});
}
