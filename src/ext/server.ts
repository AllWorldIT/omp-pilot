// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Manage detached scheduler processes and explicitly installed login services.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { readListContext, sessionInfos } from "../shared/control";
import { ompPathProblem, readLauncherSettings, writeLauncherSettings } from "../shared/launch";
import { listLeases, readScheduler } from "../shared/scheduler";
import { LAUNCHD_LABEL, SYSTEMD_UNIT, ServerClient, type ServiceInstall, compareVersions, ensureServer, installUserService, removeServiceUnit, stopServer } from "../shared/server-client";
import { machineStatus, serviceState } from "../shared/server-status";
import type { ServerOps } from "../shared/server-protocol";
import type { OmpApi } from "./api";
import type { ServerFacts } from "./doctor-server";
import { plain } from "./plain";
import { installRuntime } from "./runtime-bundle";

/** What other extension modules need from the server side. */
export interface ServerControl {
	/** Starts the server (or replaces an older/stale runtime); rejects when it does not come up. */
	ensureRunning(): Promise<string>;
	/** Local IPC status, or an offline machine overview. Never starts the server. */
	status(): Promise<Pick<ServerFacts, "status" | "error">>;
}

/** A system Node 22+ keeps login services independent of VS Code's runtime location. */
function findSystemNode(): string | undefined {
	const r = spawnSync(process.platform === "win32" ? "where" : "which", ["node"], { encoding: "utf8" });
	const node = r.status === 0 ? r.stdout.split(/\r?\n/)[0]?.trim() : undefined;
	if (!node) return undefined;
	const v = spawnSync(node, ["-p", "process.versions.node"], { encoding: "utf8" });
	const major = Number.parseInt(v.stdout ?? "", 10);
	return v.status === 0 && major >= 22 ? node : undefined;
}

function runtimeNode(): { path: string; electron: boolean } {
	const node = findSystemNode();
	return node ? { path: node, electron: false } : { path: process.execPath, electron: true };
}

function canonicalRuntimeScript(script: string, allowMissing = false): string | undefined {
	try {
		return fs.realpathSync(script);
	} catch (err) {
		if (allowMissing && err instanceof Error && "code" in err && err.code === "ENOENT") return undefined;
		throw new Error(`Could not resolve scheduler runtime script ${script}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
	}
}

export function registerServer(api: OmpApi, log: vscode.LogOutputChannel): ServerControl {
	const { context } = api;
	const version = api.sessions.version;
	let diagnosticClient: ServerClient | undefined;
	let pendingDiagnosticClient: ServerClient | undefined;
	let disposed = false;
	let connecting = false;
	// Let activation finish its startup decision before attaching to an existing runtime.
	let startupPending = true;
	let starting = 0;
	let diagnosticsGeneration = 0;
	// Capability belongs to a process instance, not its version or runtime identity.
	let unsupportedDiagnostics: Pick<ServerOps["ping"]["result"], "pid" | "startedAt"> | undefined;
	const connectDiagnostics = async (): Promise<void> => {
		if (disposed || startupPending || starting || connecting || (diagnosticClient && !diagnosticClient.closed)) return;
		connecting = true;
		const generation = diagnosticsGeneration;
		let client: ServerClient | undefined;
		try {
			client = await ServerClient.connect();
			if (!client || disposed || starting || generation !== diagnosticsGeneration) return;
			pendingDiagnosticClient = client;
			const info = await client.request("ping", {}, 3000);
			if (disposed || starting || generation !== diagnosticsGeneration) return;
			if (unsupportedDiagnostics?.pid === info.pid && unsupportedDiagnostics.startedAt === info.startedAt) return;
			unsupportedDiagnostics = undefined;
			diagnosticClient = client;
			try {
				await client.subscribe({ topic: "logs" }, event => {
					if (!disposed && !starting && generation === diagnosticsGeneration && event.event === "log") log.info(`[scheduler] ${event.message}`);
				});
			} catch (err) {
				if (!(err instanceof Error) || err.message !== "unknown subscription") throw err;
				if (!disposed && generation === diagnosticsGeneration) unsupportedDiagnostics = { pid: info.pid, startedAt: info.startedAt };
				if (diagnosticClient === client) diagnosticClient = undefined;
			}
		} catch (err) {
			client?.close();
			if (diagnosticClient === client) diagnosticClient = undefined;
			if (!disposed && generation === diagnosticsGeneration) log.warn(`Could not connect scheduler diagnostics: ${String(err)}`);
		} finally {
			if (client !== diagnosticClient) client?.close();
			if (pendingDiagnosticClient === client) pendingDiagnosticClient = undefined;
			connecting = false;
		}
	};
	const diagnosticsTimer = setInterval(() => { void connectDiagnostics(); }, 3000);
	context.subscriptions.push({ dispose() { disposed = true; clearInterval(diagnosticsTimer); pendingDiagnosticClient?.close(); diagnosticClient?.close(); } });

	// Machine-wide launch settings come only from the user's global settings, never a workspace.
	const syncLauncher = (cleared: { path?: boolean; extraArgs?: boolean; service?: boolean } = {}) => {
		const cfg = vscode.workspace.getConfiguration("ompPilot");
		const ompPath = cfg.inspect<string>("path")?.globalValue;
		const extraArgs = cfg.inspect<string[]>("extraArgs")?.globalValue;
		const service = cfg.inspect<boolean>("server.installService")?.globalValue;
		const problem = ompPath ? ompPathProblem(ompPath) : undefined;
		if (problem) void vscode.window.showWarningMessage(plain(`${problem}; OMP Pilot keeps using the previous omp.`), "Open Settings").then(a => a && vscode.commands.executeCommand("workbench.action.openSettings", "ompPilot.path"));
		const next = readLauncherSettings();
		if (ompPath !== undefined && !problem) next.ompPath = ompPath.trim() || undefined;
		else if (cleared.path) next.ompPath = undefined;
		if (extraArgs !== undefined) next.extraArgs = extraArgs;
		else if (cleared.extraArgs) next.extraArgs = [];
		if (service !== undefined) next.service = service ? "on" : "off";
		else if (cleared.service) next.service = "off";
		try {
			writeLauncherSettings(next);
		} catch (err) {
			log.warn(`could not write launcher settings: ${String(err)}`);
		}
	};
	syncLauncher();
	context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(e => {
		const changed = { path: e.affectsConfiguration("ompPilot.path"), extraArgs: e.affectsConfiguration("ompPilot.extraArgs"), service: e.affectsConfiguration("ompPilot.server.installService") };
		if (changed.path || changed.extraArgs || changed.service) syncLauncher(changed);
		if (changed.service) void applyServicePreference().catch(err => vscode.window.showErrorMessage(plain(`Could not update the OMP Pilot service: ${err instanceof Error ? err.message : String(err)}`)));
	}));

	const runtime = installRuntime(path.join(context.extensionPath, "out"), version);
	let node: { path: string; electron: boolean } | undefined;
	const getNode = () => (node ??= runtimeNode());
	const compatibleRuntime = (info: ServerOps["ping"]["result"], script: string): boolean => {
		const order = compareVersions(info.version, version);
		if (order !== 0) return order > 0;
		const expected = canonicalRuntimeScript(script);
		return !!info.script && canonicalRuntimeScript(info.script, true) === expected;
	};
	const startServer = async (restart: boolean): Promise<string> => {
		if (!vscode.workspace.isTrusted) throw new Error("Trust this workspace before starting OMP Pilot.");
		startupPending = false;
		starting++;
		diagnosticsGeneration++;
		pendingDiagnosticClient?.close();
		diagnosticClient?.close();
		diagnosticClient = undefined;
		let client: ServerClient | undefined;
		try {
			const script = path.join(runtime, "server.js");
			if (restart) await stopServer();
			client = await ensureServer(script, getNode().path);
			if (!client) throw new Error("the OMP Pilot server did not start; see OMP Pilot Output or the native service manager");
			let info = await client.request("ping", {}, 3000);
			if (!compatibleRuntime(info, script)) {
				log.info(`restarting OMP Pilot server ${info.version} → ${version} (runtime ${info.script ?? "unknown"} → ${script})`);
				client.close();
				await stopServer();
				client = await ensureServer(script, getNode().path);
				if (!client) throw new Error("the OMP Pilot server did not restart; see OMP Pilot Output or the native service manager");
				info = await client.request("ping", {}, 3000);
				if (!compatibleRuntime(info, script)) throw new Error(`the OMP Pilot server replacement is incompatible: ${info.version} (runtime ${info.script ?? "unknown"}); expected ${version} (runtime ${script})`);
			}
			return `OMP Pilot server ${info.version} running (pid ${info.pid})`;
		} finally {
			client?.close();
			starting--;
			void connectDiagnostics();
		}
	};

	const status = async (): Promise<Pick<ServerFacts, "status" | "error">> => {
		let client: ServerClient | undefined;
		try {
			client = await ServerClient.connect();
			if (client) return { status: await client.request("status", {}, 30_000) };
			const ctx = readListContext();
			const infos = sessionInfos(ctx, true);
			return { status: machineStatus({
				server: undefined,
				infos,
				scheduler: { ...readScheduler(), running: listLeases().length, waiting: ctx.waiters.length + ctx.launches.length, scheduled: infos.filter(i => !i.archived && i.state === "scheduled").length, server: false },
			}) };
		} catch (err) {
			return { error: (err instanceof Error ? err.message : String(err)).slice(0, 400) };
		} finally {
			client?.close();
		}
	};

	// Every login-service installation requires confirmation, including settings changes.
	const installService = async (): Promise<ServiceInstall | undefined> => {
		if (!vscode.workspace.isTrusted) throw new Error("Trust this workspace before installing an OMP Pilot service.");
		const confirmed = await vscode.window.showWarningMessage(
			"Install OMP Pilot's login service?",
			{ modal: true, detail: "Installs or replaces a persistent per-user service on the workspace host (the remote machine for remote workspaces), starting OMP Pilot at login and restarting it after a crash. This uses systemd on Linux or launchd on macOS; Windows login services are not supported. Cancel leaves existing services and the server.installService preference unchanged." },
			"Install",
		);
		if (confirmed !== "Install") return undefined;
		const installed = await installUserService(path.join(runtime, "server.js"), getNode().path);
		if (!installed) throw new Error("Login services are supported on Linux (systemd) and macOS (launchd); on Windows the server starts on demand.");
		await vscode.workspace.getConfiguration("ompPilot").update("server.installService", true, vscode.ConfigurationTarget.Global);
		log.info(`installed the OMP Pilot ${installed.kind} user service ${installed.file}${installed.ok ? "" : " (it did not start)"}`);
		return installed;
	};

	// Settings changes request confirmation too; activation never installs a service.
	const applyServicePreference = async (): Promise<void> => {
		const enabled = vscode.workspace.getConfiguration("ompPilot").inspect<boolean>("server.installService")?.globalValue === true;
		const installed = serviceState();
		if (enabled) {
			if (!installed.installed || !installed.servesThisHome) await installService();
		} else if (installed.installed && installed.servesThisHome && installed.kind && installed.file) {
			removeServiceUnit(installed.kind, installed.file, installed.kind === "systemd" ? SYSTEMD_UNIT : LAUNCHD_LABEL);
			log.info(`removed the OMP Pilot ${installed.kind} user service ${installed.file}`);
			if (vscode.workspace.getConfiguration("ompPilot").get<boolean>("server.autoStart", true)) log.info(await startServer(false));
		}
	};

	const startup = setTimeout(() => {
		startupPending = false;
		if (!vscode.workspace.isTrusted || process.env.OMP_PILOT_NO_SERVER || !vscode.workspace.getConfiguration("ompPilot").get<boolean>("server.autoStart", true)) {
			void connectDiagnostics();
			return;
		}
		void startServer(false).then(msg => log.info(msg), err => log.error(String(err instanceof Error ? err.message : err)));
	}, 1500);
	context.subscriptions.push({ dispose: () => clearTimeout(startup) });

	context.subscriptions.push(
		vscode.commands.registerCommand("ompPilot.server.start", async () => {
			try {
				void vscode.window.showInformationMessage(plain(await startServer(false)));
			} catch (err) {
				log.error(String(err instanceof Error ? err.message : err));
				void vscode.window.showErrorMessage(plain(err instanceof Error ? err.message : String(err)), "Show Output").then(a => a && log.show());
			}
		}),
		vscode.commands.registerCommand("ompPilot.server.install", async () => {
			try {
				const r = await installService();
				if (!r) return;
				const runtimeHint = getNode().electron ? " It uses VS Code's bundled Node; after a VS Code upgrade, use Install Server Service again if Doctor reports its runtime is missing." : "";
				if (r.ok) void vscode.window.showInformationMessage(plain(`The OMP Pilot server is now a ${r.kind} user service (${r.file}): it starts at login and restarts after a crash.${runtimeHint}`));
				else void vscode.window.showWarningMessage(plain(`Wrote the ${r.kind} user service ${r.file}, but it did not start (see ${r.kind === "systemd" ? "systemctl --user status" : "launchctl"}).`));
			} catch (err) {
				void vscode.window.showErrorMessage(plain(`Could not install the OMP Pilot service: ${err instanceof Error ? err.message : String(err)}`));
			}
		}),
		vscode.commands.registerCommand("ompPilot.server.statusInTerminal", async () => {
			const result = await status();
			log.info(result.status ? JSON.stringify(result.status, null, 2) : `Could not read OMP Pilot status: ${result.error}`);
			log.show();
		}),
		vscode.commands.registerCommand("ompPilot.server.restart", async () => {
			try {
				void vscode.window.showInformationMessage(plain(await startServer(true)));
			} catch (err) {
				void vscode.window.showErrorMessage(plain(err instanceof Error ? err.message : String(err)));
			}
		}),
	);
	return { ensureRunning: () => startServer(false), status };
}
