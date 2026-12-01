// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Starting session hosts, shared by the VS Code extension and the scheduler server, so every
// launcher uses the same argv, environment and launch.json semantics. Node-only (no vscode).
import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { settleDeadHost } from "./health";
import { type PermissionMode, isPermissionMode, nativeApprovalMode, permissionModeInArgs, withoutApprovalArgs } from "./permissions";
import { beforeBoot, claimLock, lockOwner, processStamp, stampAlive } from "./process-lock";
import { HOST_PROTOCOL_VERSION, type ClientToHost, type HostToClient, type SessionMeta, sessionDir, sessionsRoot, stateRoot } from "./protocol";
import { type SessionToggles, applyFlags, newSessionLaunch, readFlags, readLaunchArgs, readLaunchTitle, sessionOverlayArgs, writeLaunchArgs, writeSessionToggles } from "./session-config";
import { canonicalWorktreePath, withUnboundWorktreeHandoff, withWorktreeLaunch, withWorktreeLaunchTicket } from "./worktree-lock";

/** Options for starting (or resuming, with `id`) a background session. */
export interface LaunchOptions {
	cwd: string;
	/** Resume this existing session id instead of creating a new one. */
	id?: string;
	/** omp transcript (.jsonl) to resume. */
	resumeFile?: string;
	/** Explicit title, given to omp as the session name (omp keeps it instead of generating one). */
	title?: string;
	goal?: string;
	ompArgs?: string[];
	/** Per-session skill/tool/MCP toggles (new sessions default to the project's saved defaults). */
	toggles?: SessionToggles;
	/** Who started the host (recorded as `meta.launchedBy`), e.g. "scheduler". */
	launchedBy?: string;
	/** Opt in to managed-worktree review restore. A host restart preserves the existing checkpoint fence. */
	reviewRestore?: boolean;
}

/** How hosts get started: the same for every launcher apart from where omp/host.js live. */
export interface HostLauncher {
	/** host.js to run. */
	hostScript: string;
	/** omp executable. */
	omp: string;
	/** Version recorded by the host (`meta.hostVersion`), for upgrade checks. */
	hostVersion: string;
	/** omp arguments for new sessions (the `ompPilot.extraArgs` setting). */
	extraArgs: string[];
	/** Capture startup frames for this launching client's first hello; never persisted in launch.json. */
	traceClient?: string;
	/** Runtime for host.js; default this process's (node, or Electron with ELECTRON_RUN_AS_NODE). */
	nodePath?: string;
	/** The launcher process could not be spawned. */
	onError?: (err: Error) => void;
}

export function newSessionId(): string {
	return `${Date.now().toString(36)}${crypto.randomBytes(3).toString("hex")}`;
}

export function pidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** `<session>/host.lock`: held by the session's running host (process-lock.ts) so a session never gets two hosts. */
export function hostLockPath(id: string): string {
	return path.join(sessionDir(id), "host.lock");
}

/** Reservation preventing scheduler/manual hosts while a terminal owns this session. */
export function terminalLockPath(id: string): string {
	return path.join(sessionDir(id), "terminal.lock");
}

export function terminalHandoffActive(id: string): boolean {
	const file = terminalLockPath(id);
	const owner = lockOwner(file);
	if (owner) return stampAlive(owner);
	try {
		// A newly created lock can still be in the middle of its initial write.
		return Date.now() - fs.statSync(file).mtimeMs <= 5000;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code !== "ENOENT";
	}
}

/** Initially owned by the extension; transfer to the terminal process as soon as its PID is known. */
export function claimTerminalHandoff(id: string, cwd = readMeta(id)?.cwd): string | undefined {
	const claim = (): string | undefined => {
		if (terminalHandoffActive(id)) return undefined;
		fs.mkdirSync(sessionDir(id), { recursive: true, mode: 0o700 });
		const token = crypto.randomUUID();
		return claimLock(terminalLockPath(id), { token, cwd: cwd ? canonicalWorktreePath(cwd) : undefined }) ? token : undefined;
	};
	return cwd ? withWorktreeLaunch(cwd, claim) : withUnboundWorktreeHandoff(claim);
}

/** Serialize replacement/removal with process-lock's stale-lock reclamation. */
function changeTerminalHandoff(id: string, token: string, pid?: number): boolean {
	const file = terminalLockPath(id);
	const breaker = `${file}.break`;
	let fd: number;
	try {
		fd = fs.openSync(breaker, "wx", 0o600);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw err;
	}
	const temp = `${file}.${token}.tmp`;
	try {
		fs.writeSync(fd, String(process.pid));
		const owner = lockOwner(file);
		if (owner?.token !== token) return false;
		if (pid === undefined) fs.unlinkSync(file);
		else {
			const stamp = processStamp(pid);
			if (!stampAlive(stamp)) return false;
			fs.writeFileSync(temp, JSON.stringify({ ...stamp, token, cwd: owner.cwd }), { mode: 0o600 });
			fs.renameSync(temp, file);
		}
		return true;
	} finally {
		fs.closeSync(fd);
		fs.rmSync(temp, { force: true });
		fs.rmSync(breaker, { force: true });
	}
}

export function transferTerminalHandoff(id: string, token: string, pid: number): boolean {
	return changeTerminalHandoff(id, token, pid);
}

/** A stale terminal callback cannot remove a successor's reservation. */
export function releaseTerminalHandoff(id: string, token: string): boolean {
	return changeTerminalHandoff(id, token);
}

/**
 * Whether the host a meta names still runs: by its lock's process stamp when it holds the lock
 * (safe against pid reuse), else (hosts of older versions) by pid, unless the meta predates this boot.
 */
export function hostAlive(meta: SessionMeta): boolean {
	const lock = lockOwner(hostLockPath(meta.id));
	if (lock?.pid === meta.pid) return stampAlive(lock);
	return pidAlive(meta.pid) && !beforeBoot(meta.updatedAt);
}

/** Session metadata as written, without checking whether its host is alive. */
export function readRawMeta(id: string): SessionMeta | undefined {
	try {
		return JSON.parse(fs.readFileSync(path.join(sessionDir(id), "meta.json"), "utf8")) as SessionMeta;
	} catch {
		return undefined;
	}
}

/** A session's effective status: a dead host means stopped. */
export function readMeta(id: string): SessionMeta | undefined {
	const meta = readRawMeta(id);
	return !meta || meta.status === "stopped" ? meta : settleDeadHost(meta, hostAlive(meta));
}

/** Atomically replace metadata for a stopped or not-yet-launched session. A running host owns its metadata. */
export function writeMetaFile(id: string, meta: SessionMeta): void {
	const file = path.join(sessionDir(id), "meta.json");
	const tmp = `${file}.ctl.${process.pid}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(meta, null, 1));
	fs.renameSync(tmp, file);
}

/** Transport may connect before startup questions resolve; only dispatch waits for policy readiness. */
export async function waitForPolicyReady(id: string, timeoutMs = 60_000): Promise<SessionMeta | undefined> {
	const deadline = performance.now() + timeoutMs;
	while (performance.now() < deadline) {
		const meta = readMeta(id);
		if (meta?.status === "stopped" || meta?.permissionState?.status === "error") return undefined;
		if (meta?.permissionState?.status === "ready" && meta.status !== "starting") return meta;
		await sleep(100);
	}
	return undefined;
}

/** Every session on disk (dead hosts settled to stopped). */
export function listMetas(): SessionMeta[] {
	let entries: string[] = [];
	try {
		entries = fs.readdirSync(sessionsRoot());
	} catch {
		return [];
	}
	const out: SessionMeta[] = [];
	for (const id of entries) {
		const meta = readMeta(id);
		if (meta) out.push(meta);
	}
	return out;
}

/** Version from the package.json next to host.js (installed copies) or one level up (the extension's out/). */
export function readHostVersion(hostScript: string): string {
	const dir = path.dirname(hostScript);
	for (const file of [path.join(dir, "package.json"), path.join(dir, "..", "package.json")]) {
		try {
			const pkg: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
			if (pkg && typeof pkg === "object" && "version" in pkg && typeof pkg.version === "string") return pkg.version;
		} catch {
			/* not packaged here */
		}
	}
	return "unknown";
}

// ---------- launcher settings shared with the scheduler ----------

/**
 * Machine-wide launcher settings shared by the extension and scheduler: `ompPilot.path` /
 * `ompPilot.extraArgs`, the default model of new sessions, and whether the server may install
 * itself as a per-user service.
 */
export interface LauncherSettings {
	ompPath?: string;
	extraArgs?: string[];
	/** `provider/id` new sessions start on when nothing more specific picks a model; absent: omp's default. */
	model?: string;
	/** "off": never install the per-user server service automatically. */
	service?: "on" | "off";
	/** Permission mode new sessions start in when they ask for none; absent: omp's `tools.approvalMode`, else auto. */
	mode?: PermissionMode;
}

export function launcherSettingsPath(): string {
	return path.join(stateRoot(), "launcher.json");
}

export function readLauncherSettings(): LauncherSettings {
	try {
		const raw: unknown = JSON.parse(fs.readFileSync(launcherSettingsPath(), "utf8"));
		if (!raw || typeof raw !== "object") return {};
		const out: LauncherSettings = {};
		if ("ompPath" in raw && typeof raw.ompPath === "string" && raw.ompPath.trim()) out.ompPath = raw.ompPath.trim();
		if ("extraArgs" in raw && Array.isArray(raw.extraArgs)) out.extraArgs = raw.extraArgs.filter((a): a is string => typeof a === "string");
		if ("model" in raw && typeof raw.model === "string" && raw.model.trim()) out.model = raw.model.trim();
		if ("service" in raw && (raw.service === "on" || raw.service === "off")) out.service = raw.service;
		if ("mode" in raw && isPermissionMode(raw.mode)) out.mode = raw.mode;
		return out;
	} catch {
		return {};
	}
}

/** Merges `patch` into launcher.json (a key given as undefined is removed). */
export function writeLauncherSettings(patch: LauncherSettings): void {
	const file = launcherSettingsPath();
	const text = JSON.stringify({ ...readLauncherSettings(), ...patch }, null, 1);
	try {
		if (fs.readFileSync(file, "utf8") === text) return;
	} catch {
		/* first write */
	}
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, text);
	fs.renameSync(tmp, file);
}

/** `ompArgs` of a new session with the default model (launcher.json `model`) added when they pick none. */
export function withDefaultModel(ompArgs: readonly string[]): string[] {
	const flags = readFlags(ompArgs);
	const model = flags.model ? undefined : readLauncherSettings().model;
	return model ? applyFlags(ompArgs, { ...flags, model }) : [...ompArgs];
}

/**
 * Why a configured omp path can't be used, or undefined when it can: absolute, `~/…`, or a bare
 * command name (looked up on PATH). A relative path would resolve against each session's folder.
 */
export function ompPathProblem(p: string): string | undefined {
	const value = p.trim();
	if (!value || value.startsWith("~/") || path.isAbsolute(value) || !/[\\/]/.test(value)) return undefined;
	return `ompPilot.path must be an absolute path (got "${value}")`;
}

/**
 * PATH plus the common install locations of omp and bun: where findOmp looks, and the PATH to run omp
 * with when the caller's PATH is minimal (a service), so omp's `#!/usr/bin/env bun` resolves.
 */
export function ompSearchDirs(): string[] {
	const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
	dirs.push(path.join(os.homedir(), ".local", "bin"), path.join(os.homedir(), ".bun", "bin"), path.join(os.homedir(), ".npm-global", "bin"), "/opt/homebrew/bin", "/usr/local/bin");
	if (process.platform === "win32" && process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, "npm"));
	return dirs;
}

/** Finds the omp executable: explicit path (ignored when unusable, see ompPathProblem), PATH, then common install locations. */
export function findOmp(configured?: string): string | undefined {
	const explicit = configured?.trim();
	if (explicit && !ompPathProblem(explicit)) return explicit.startsWith("~/") ? path.join(os.homedir(), explicit.slice(2)) : explicit;
	const dirs = ompSearchDirs();
	const names = process.platform === "win32" ? ["omp.exe", "omp.cmd", "omp.bat", "omp"] : ["omp"];
	for (const d of dirs) {
		if (!d) continue;
		for (const name of names) {
			const candidate = path.join(d, name);
			try {
				fs.accessSync(candidate, process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
				return candidate;
			} catch {
				/* keep looking */
			}
		}
	}
	return undefined;
}

// ---------- launching ----------

/** Resume in the native TUI with the same saved flags and capability toggles as the host. */
export function terminalResumeArgs(id: string, sessionFile: string, omp: string, cwd: string, env: NodeJS.ProcessEnv = process.env): string[] {
	const saved = readLaunchArgs(id) ?? [];
	const mode = permissionModeInArgs(saved);
	if (mode === "plan") throw new Error("Continue in Terminal is unavailable in Plan mode: the terminal does not carry Pilot's read-only gate");
	return [
		...withoutApprovalArgs(saved),
		...sessionOverlayArgs(sessionDir(id), omp, cwd, env),
		...(mode ? ["--approval-mode", nativeApprovalMode(mode)] : []),
		"--resume", sessionFile,
	];
}


function readReviewRestoreOptIn(file: string): boolean | undefined {
	try {
		const saved: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		if (saved && typeof saved === "object" && "reviewRestore" in saved && typeof saved.reviewRestore === "boolean") return saved.reviewRestore;
	} catch { /* missing or unreadable state never opts in */ }
	return undefined;
}

/**
 * Launches a detached host and returns the session id. Reusing an existing id resumes that
 * session's omp transcript with the omp arguments it was created with (persisted in `launch.json`).
 * Interrupted turns are not replayed automatically.
 */
export function launchHost(launcher: HostLauncher, opts: LaunchOptions): string {
	const id = opts.id ?? newSessionId();
	const launchFile = path.join(sessionDir(id), "launch.json");
	let ompArgs = opts.ompArgs ?? (opts.id ? readLaunchArgs(opts.id) : undefined);
	let toggles = opts.toggles;
	if (!ompArgs) {
		if (!opts.id) {
			// New sessions start from the project's saved defaults (flags and toggles).
			const defaults = newSessionLaunch(opts.cwd, launcher.extraArgs);
			ompArgs = defaults.ompArgs;
			toggles ??= defaults.toggles;
		} else ompArgs = launcher.extraArgs;
	}
	if (!opts.id) ompArgs = withDefaultModel(ompArgs);
	// A queued session created with an explicit title names omp's session on its first launch.
	const title = opts.title ?? (opts.id ? readLaunchTitle(opts.id) : undefined);
	const argv = [launcher.hostScript, "--daemonize", "--id", id, "--cwd", opts.cwd, "--omp", launcher.omp, "--host-version", launcher.hostVersion];
	if (opts.resumeFile) argv.push("--resume", opts.resumeFile);
	if (title) argv.push("--title", title);
	if (opts.goal) argv.push("--goal", opts.goal);
	if (opts.launchedBy) argv.push("--launched-by", opts.launchedBy);
	if (launcher.traceClient) argv.push("--trace-client", launcher.traceClient);
	for (const a of ompArgs) argv.push("--omp-arg", a);
	const child = withWorktreeLaunchTicket(opts.cwd, (ticketEnv, releaseTicket) => {
		if (terminalHandoffActive(id)) throw new Error("This session is reserved for omp's terminal UI. Exit the terminal before resuming it in the background.");
		const reviewRestore = opts.reviewRestore ?? readReviewRestoreOptIn(launchFile);
		if (reviewRestore) argv.push("--review-restore", "1");
		fs.mkdirSync(sessionDir(id), { recursive: true, mode: 0o700 });
		// Rewritten without the pending title: it is handed over once.
		fs.writeFileSync(launchFile, JSON.stringify({ ompArgs, reviewRestore }));
		if (toggles) writeSessionToggles(id, toggles);
		// The launcher's cwd is irrelevant (the host chdirs omp itself) and must exist.
		const spawned = spawn(launcher.nodePath ?? process.execPath, argv, {
			cwd: os.homedir(),
			detached: true,
			stdio: "ignore",
			windowsHide: true,
			env: { ...process.env, ...ticketEnv, ELECTRON_RUN_AS_NODE: "1" },
		});
		spawned.on("error", err => {
			releaseTicket();
			launcher.onError?.(err);
		});
		return spawned;
	});
	child.unref();
	return id;
}

// ---------- host sockets ----------

/** Fire-and-forget control message to a running host; false when it is unreachable. */
export function sendToHost(meta: SessionMeta, msg: ClientToHost): Promise<boolean> {
	const { promise, resolve } = Promise.withResolvers<boolean>();
	let sent = false;
	const sock = net.createConnection(meta.socket, () => {
		sock.write(`${JSON.stringify({ t: "hello", client: "control", protocolVersion: HOST_PROTOCOL_VERSION })}\n`);
	});
	const rl = readline.createInterface({ input: sock, crlfDelay: Infinity });
	rl.on("error", () => {});
	rl.on("line", line => {
		let frame: HostToClient;
		try { frame = JSON.parse(line) as HostToClient; } catch { return; }
		if (frame.t === "protocol_error" || (frame.t === "snapshot" && frame.protocolVersion !== HOST_PROTOCOL_VERSION)) {
			resolve(false);
			sock.destroy();
		} else if (frame.t === "snapshot" && !sent) {
			sent = true;
			sock.end(`${JSON.stringify(msg)}\n`, () => resolve(true));
		}
	});
	sock.setTimeout(3000, () => { sock.destroy(); resolve(false); });
	sock.on("error", () => { sock.destroy(); resolve(false); });
	sock.on("close", () => { rl.close(); resolve(false); });
	return promise;
}

// ---------- permission modes ----------

/** The mode a session runs in now (running host) or resumes in (launch flag); undefined: omp's default. */
export function sessionPermissionMode(meta: SessionMeta): PermissionMode | undefined {
	return meta.status !== "stopped" && meta.permissionMode ? meta.permissionMode : permissionModeInArgs(readLaunchArgs(meta.id) ?? []);
}

/**
 * Switches a session's mode: a running host applies it at once (and persists it); a stopped
 * session gets it as its launch flag. False when a running host is unreachable or predates modes.
 */
export async function setSessionPermissionMode(meta: SessionMeta, mode: PermissionMode): Promise<boolean> {
	if (meta.status !== "stopped") return meta.permissionState !== undefined && sendToHost(meta, { t: "mode", mode });
	const args = readLaunchArgs(meta.id) ?? [];
	writeLaunchArgs(meta.id, applyFlags(args, { ...readFlags(args), approvalMode: mode }));
	return true;
}

export function canConnect(socket: string): Promise<boolean> {
	const { promise, resolve } = Promise.withResolvers<boolean>();
	const sock = net.createConnection(socket, () => {
		sock.destroy();
		resolve(true);
	});
	sock.setTimeout(1000, () => {
		sock.destroy();
		resolve(false);
	});
	sock.on("error", () => resolve(false));
	return promise;
}
