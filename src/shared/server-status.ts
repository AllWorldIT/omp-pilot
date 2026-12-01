// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Local machine overview: the scheduler server, its opt-in service, the omp it launches,
// sessions by state, queued work and problems that keep sessions from starting.
// Built from private IPC or local files. Node-only.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findOmp, readLauncherSettings } from "./launch";
import { stateRoot } from "./protocol";
import { type ServiceKind, readServiceUnit, serviceKind, serviceServesHome } from "./server-client";
import { type SchedulerStatus, type SessionInfo, serverSocketPath } from "./server-protocol";
import { agentState } from "./session-report";

export interface ServerState {
	running: boolean;
	pid?: number;
	version?: string;
	startedAt?: number;
	/** Absent on Windows while no server has recorded its pipe. */
	socket?: string;
}

export interface ServiceState {
	/** The supported per-user service kind (null: none on this platform, e.g. Windows). */
	kind: ServiceKind | null;
	installed: boolean;
	file?: string;
	/** The data home the installed service serves. */
	home?: string;
	servesThisHome?: boolean;
	/** The node the service runs, and whether it still exists (VS Code's own runtime goes away with updates). */
	node?: string;
	nodeExists?: boolean;
	/** server.js the service runs, and whether it still exists. */
	script?: string;
	scriptExists?: boolean;
}

export interface OmpState {
	/** `ompPilot.path` from launcher.json, mirrored from VS Code's user setting. */
	configured?: string;
	/** The executable sessions start with. */
	path?: string;
	extraArgs: string[];
	error?: string;
	/** The server's last failure to start a session (recent ones only). */
	launchError?: string;
	/** The Pilot launcher default model of new sessions; unset: omp's own default. */
	defaultModel?: string;
	/** The Pilot launcher default permission mode of new sessions; unset: omp's, else auto. */
	defaultMode?: string;
}


export interface MachineStatus {
	/** False when something keeps local sessions from starting (`problems`). */
	ok: boolean;
	problems: string[];
	home: string;
	server: ServerState;
	service: ServiceState;
	omp: OmpState;
	/** Every session (archived ones too) by agent state. */
	sessions: { total: number; archived: number; byState: Record<string, number> };
	/** Queued tasks over all sessions. */
	tasks: { pending: number; running: number };
	scheduler: SchedulerStatus;
}

/** The opt-in service and whether it serves this data home and can still run. */
export function serviceState(home = os.homedir(), env: NodeJS.ProcessEnv = process.env): ServiceState {
	const kind = serviceKind();
	if (!kind) return { kind: null, installed: false };
	const unit = readServiceUnit(home);
	if (!unit) return { kind, installed: false };
	return {
		kind,
		installed: true,
		file: unit.file,
		home: unit.home ?? path.join(home, ".omp", "pilot"),
		servesThisHome: serviceServesHome(unit.text, kind, env.OMP_PILOT_HOME),
		...(unit.node !== undefined ? { node: unit.node, nodeExists: fs.existsSync(unit.node) } : {}),
		...(unit.script !== undefined ? { script: unit.script, scriptExists: fs.existsSync(unit.script) } : {}),
	};
}

function executable(file: string): boolean {
	try {
		fs.accessSync(file, process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
		return fs.statSync(file).isFile();
	} catch {
		return false;
	}
}

/** The omp executable sessions start with (launcher.json, else PATH and the usual folders), or why there is none. */
export function ompState(): OmpState {
	const { ompPath, extraArgs = [] } = readLauncherSettings();
	const fix = "install omp, or set ompPilot.path to its executable in VS Code's user settings";
	if (!ompPath) {
		const found = findOmp();
		return found ? { path: found, extraArgs } : { extraArgs, error: `omp is not on PATH or in the usual install folders (${fix})` };
	}
	const resolved = findOmp(ompPath) ?? ompPath;
	if (!/[\\/]/.test(resolved)) {
		const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
		const names = process.platform === "win32" ? [resolved, `${resolved}.exe`, `${resolved}.cmd`] : [resolved];
		const hit = dirs.flatMap(d => names.map(n => path.join(d, n))).find(executable);
		return hit ? { configured: ompPath, path: hit, extraArgs } : { configured: ompPath, extraArgs, error: `ompPilot.path "${ompPath}" is not on PATH (${fix})` };
	}
	if (!path.isAbsolute(resolved)) return { configured: ompPath, extraArgs, error: `ompPilot.path "${ompPath}" is relative; set an absolute path in VS Code's user settings` };
	return executable(resolved) ? { configured: ompPath, path: resolved, extraArgs } : { configured: ompPath, extraArgs, error: `ompPilot.path ${resolved} is not an executable file (${fix})` };
}

export interface StatusInput {
	server: { pid: number; version: string; startedAt: number } | undefined;
	infos: readonly SessionInfo[];
	scheduler: SchedulerStatus;
	/** The server's last launcher error, when recent. */
	launchError?: string;
}

export function machineStatus(input: StatusInput): MachineStatus {
	const { server, infos, scheduler } = input;
	const byState: Record<string, number> = {};
	let pending = 0;
	let running = 0;
	for (const info of infos) {
		const state = agentState(info);
		byState[state] = (byState[state] ?? 0) + 1;
		pending += info.queue.pending;
		running += info.queue.running;
	}
	const settings = readLauncherSettings();
	const omp: OmpState = { ...ompState(), ...(input.launchError ? { launchError: input.launchError } : {}), ...(settings.model ? { defaultModel: settings.model } : {}), ...(settings.mode ? { defaultMode: settings.mode } : {}) };
	const service = serviceState();
	const problems: string[] = [];
	if (!server) problems.push("the server is not running: queued and scheduled sessions won't start until VS Code starts the scheduler (OMP Pilot: Start Server)");
	if (omp.error) problems.push(omp.error);
	else if (omp.launchError) problems.push(`starting sessions failed: ${omp.launchError}`);
	if (service.installed && service.servesThisHome) {
		const gone = [service.nodeExists === false ? service.node : undefined, service.scriptExists === false ? service.script : undefined].filter(Boolean);
		if (gone.length) problems.push(`the installed service runs ${gone.join(" and ")}, which no longer exist${gone.length === 1 ? "s" : ""}: it won't start at login (reinstall it explicitly with OMP Pilot: Install Server Service)`);
	}
	return {
		ok: problems.length === 0,
		problems,
		home: stateRoot(),
		server: { running: !!server, ...(server ? { pid: server.pid, version: server.version, startedAt: server.startedAt } : {}), socket: serverSocketPath() },
		service,
		omp,
		sessions: { total: infos.length, archived: infos.filter(i => i.archived).length, byState },
		tasks: { pending, running },
		scheduler,
	};
}
