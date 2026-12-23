// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Starting session hosts, shared by the VS Code extension and the scheduler server, so every
// launcher uses the same argv, environment and launch.json semantics. Node-only (no vscode).
import { execFileSync, spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { settleDeadHost } from "./health";
import { record, writePrivateJson } from "./native-policy";
import { TRANSCRIPT_SUFFIX } from "./omp-paths";
import { type PermissionMode, isPermissionMode, nativeApprovalMode, permissionModeInArgs, withoutApprovalArgs } from "./permissions";
import { type ProcessStamp, beforeBoot, claimLock, lockOwner, processStamp, stampAlive } from "./process-lock";
import { HOST_PROTOCOL_VERSION, type ClientToHost, type HostToClient, type SessionMeta, sessionDir, sessionsRoot, stateRoot } from "./protocol";
import { type SessionToggles, applyFlags, newSessionLaunch, readFlags, readLaunchArgs, readLaunchTitle, sessionOverlayArgs, writeSessionToggles } from "./session-config";
import { readTranscriptHead } from "./transcript-files";
import { isSessionId } from "./vscode-open";
import { canonicalWorktreePath, withUnboundWorktreeHandoff, withWorktreeLaunch, withWorktreeLaunchTicket } from "./worktree-lock";

/** Options for starting (or resuming, with `id`) a background session. */
export interface LaunchOptions {
	cwd: string;
	/** Resume this existing session id instead of creating a new one. */
	id?: string;
	/** omp transcript (.jsonl) to resume. */
	resumeFile?: string;
	/** One-shot source of a fresh full-conversation fork; never persisted as a launch argument. */
	forkFrom?: { sessionId: string; file: string };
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

let windowsBootTicks: string | null | undefined;

/** Use a boot identifier, not wall-clock elapsed time, for an unidentified writer. */
function writerBootId(): string | undefined {
	if (process.platform !== "win32") return processStamp(0).bootId;
	if (windowsBootTicks === undefined) {
		windowsBootTicks = null;
		try {
			const script = "$ErrorActionPreference='Stop'; (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().Ticks";
			const ticks = execFileSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", timeout: 5000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim();
			if (/^\d+$/.test(ticks)) windowsBootTicks = ticks;
		} catch { /* Without a boot identity, retain the guard. */ }
	}
	return windowsBootTicks ?? undefined;
}

/** A Windows shim can leave OMP descendants that are not represented by the recorded PID. */
export function backgroundOmpDescendantsUnknown(meta: SessionMeta): boolean {
	if (meta.ompDescendantsUnknown !== true) return false;
	const boot = writerBootId();
	const stamp = meta.ompProcess ?? meta.hostProcess;
	if (boot && stamp?.bootId) return boot === stamp.bootId;
	// The background writer's Windows creation time uses the same UTC ticks as LastBootUpTime.
	const start = stamp?.start?.match(/^win32:(\d+)$/)?.[1];
	return !(boot && start && /^\d+$/.test(boot) && BigInt(start) < BigInt(boot));
}

export function terminalHandoffActive(id: string): boolean {
	const file = terminalLockPath(id);
	const owner = lockOwner(file);
	if (owner) {
		if (owner.writerExitUnverified !== true) return stampAlive(owner);
		const boot = writerBootId();
		if (!boot || typeof owner.bootId !== "string" || boot === owner.bootId) return true;
		// Token comparison keeps a concurrent replacement safe. Leave the record active if removal fails.
		if (typeof owner.token !== "string") return true;
		try { return !releaseTerminalHandoff(id, owner.token); }
		catch { return true; }
	}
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
function changeTerminalHandoff(id: string, token: string, writer?: ProcessStamp | "unverified", source: "background" | "terminal" = "terminal"): boolean {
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
		if (writer === undefined) fs.unlinkSync(file);
		else {
			// No PID means no verified owner, not a dead or reusable PID.
			if (writer !== "unverified" && !stampAlive(writer)) return false;
			const identity = writer === "unverified" ? { writerExitUnverified: true, bootId: writerBootId() } : writer;
			fs.writeFileSync(temp, JSON.stringify({ ...identity, source, token, cwd: owner.cwd }), { mode: 0o600 });
			fs.renameSync(temp, file);
		}
		return true;
	} finally {
		fs.closeSync(fd);
		fs.rmSync(temp, { force: true });
		fs.rmSync(breaker, { force: true });
	}
}

export function transferTerminalHandoff(id: string, token: string, writer: number | ProcessStamp): boolean {
	return changeTerminalHandoff(id, token, typeof writer === "number" ? processStamp(writer) : writer);
}

/** An opening terminal with no confirmed writer identity must survive extension reload as a reservation. */
export function holdUnverifiedTerminalHandoff(id: string, token: string): boolean {
	return changeTerminalHandoff(id, token, "unverified");
}

/** A failed handoff must not allow a new writer while the previous background OMP may still run. */
export function retainBackgroundTerminalHandoff(id: string, token: string, writer?: ProcessStamp): boolean {
	return changeTerminalHandoff(id, token, writer ?? "unverified", "background");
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
	const file = path.join(sessionDir(id), "meta.json");
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as SessionMeta;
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
	const root = sessionsRoot();
	let entries: string[] = [];
	try {
		entries = fs.readdirSync(root);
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
	const file = launcherSettingsPath();
	try {
		const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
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

export class TerminalPolicyError extends Error {}

/** Shared authorization for preflight and argv; re-read state after stopping the host. */
export function terminalResumePolicy(id: string): { args: string[]; mode: Exclude<PermissionMode, "plan"> } {
	const meta = readMeta(id);
	const launch = readLaunchRecord(path.join(sessionDir(id), "launch.json"));
	const args = Array.isArray(launch?.ompArgs) ? launch.ompArgs.filter((arg): arg is string => typeof arg === "string") : [];
	const saved = permissionModeInArgs(args);
	const acknowledged = meta?.permissionState?.status === "ready" && isPermissionMode(meta.permissionMode) ? meta.permissionMode : undefined;
	let mode: PermissionMode | undefined;
	if (meta && meta.status !== "stopped") {
		mode = meta.status === "starting" ? undefined : acknowledged;
	} else {
		const selection = record(launch?.stoppedPermission);
		// Only an explicit selection on this stopped host generation can supersede its last Plan acknowledgement.
		const selected = meta && saved !== undefined && selection?.mode === saved && selection.pid === meta.pid && selection.start === meta.hostProcess?.start;
		mode = selected ? saved
			: saved === "plan" || meta?.permissionMode === "plan" ? "plan"
			: acknowledged ?? (meta?.permissionState === undefined ? saved : undefined);
	}
	if (mode === "plan") throw new TerminalPolicyError("Terminal handoff is unavailable in Plan mode: OMP's terminal does not enforce Pilot's read-only gate. Switch modes explicitly before continuing in the terminal.");
	if (!mode) throw new TerminalPolicyError("Terminal handoff needs an acknowledged permission policy. Resume the session in Pilot and wait for acknowledgement before retrying.");
	return { args, mode };
}

/** Resume in the native TUI with the effective non-Plan mode, saved flags and capability toggles. */
export function terminalResumeArgs(id: string, sessionFile: string, omp: string, cwd: string, env: NodeJS.ProcessEnv = process.env): string[] {
	const { args, mode } = terminalResumePolicy(id);
	return [
		...withoutApprovalArgs(args),
		...sessionOverlayArgs(sessionDir(id), omp, cwd, env),
		"--approval-mode", nativeApprovalMode(mode),
		"--resume", sessionFile,
	];
}


function readLaunchRecord(file: string): Record<string, unknown> | undefined {
	try { return record(JSON.parse(fs.readFileSync(file, "utf8"))); }
	catch { return undefined; }
}

function readReviewRestoreOptIn(file: string): boolean | undefined {
	const value = readLaunchRecord(file)?.reviewRestore;
	return typeof value === "boolean" ? value : undefined;
}

/** Validates the one-shot input and returns the parent transcript's native OMP ID. */
export function validateForkLaunch(id: string, source: NonNullable<LaunchOptions["forkFrom"]>, ompArgs: readonly string[]): string {
	if (!isSessionId(id) || typeof source?.sessionId !== "string" || !isSessionId(source.sessionId) || id === source.sessionId) {
		throw new Error("Forking needs distinct, valid Pilot session IDs.");
	}
	// Never let an inherited selector reopen, replace, or redirect the requested conversation.
	const conflicting = ompArgs.find(arg => /^(?:--(?:continue|fork|from-(?:agy|claude|codex)|goal|no-session|restore|resume|session|session-id)|-[cr])(?:=|$)/.test(arg));
	if (conflicting) throw new Error(`Cannot fork with the saved OMP option ${conflicting.split("=", 1)[0]}. Remove that session selection option before forking.`);
	const file = source.file;
	if (typeof file !== "string" || !path.isAbsolute(file) || (process.platform === "win32" && path.parse(file).root.length === 1) || !file.endsWith(TRANSCRIPT_SUFFIX)) {
		throw new Error("Forking needs an absolute path to the parent OMP .jsonl transcript.");
	}
	// Do not open a FIFO or device while checking the transcript header.
	let isFile = false;
	try { isFile = fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true; } catch { /* unreadable */ }
	const idInHeader = isFile ? readTranscriptHead(file)?.id : undefined;
	if (!idInHeader) throw new Error("The parent OMP transcript is missing, unreadable, or invalid. No fork was started.");
	return idInHeader;
}

/**
 * Launches a detached host and returns the session id. Reusing an existing id resumes that
 * session's omp transcript with the omp arguments it was created with (persisted in `launch.json`).
 * Interrupted turns are not replayed automatically.
 */
export function launchHost(launcher: HostLauncher, opts: LaunchOptions): string {
	const forkFrom = opts.forkFrom;
	if (forkFrom !== undefined && (opts.id !== undefined || opts.resumeFile !== undefined || opts.goal !== undefined)) {
		throw new Error("A fork must start a new Pilot session without a resume file or a startup goal.");
	}
	const id = opts.id ?? newSessionId();
	const dir = sessionDir(id);
	const launchFile = path.join(dir, "launch.json");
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
	if (forkFrom !== undefined) validateForkLaunch(id, forkFrom, ompArgs);
	// A queued session created with an explicit title names omp's session on its first launch.
	const title = opts.title ?? (opts.id ? readLaunchTitle(opts.id) : undefined);
	const argv = [launcher.hostScript, "--daemonize", "--id", id, "--cwd", opts.cwd, "--omp", launcher.omp, "--host-version", launcher.hostVersion];
	if (opts.resumeFile) argv.push("--resume", opts.resumeFile);
	if (forkFrom) argv.push("--fork", forkFrom.file, "--parent-session-id", forkFrom.sessionId);
	if (title) argv.push("--title", title);
	if (opts.goal) argv.push("--goal", opts.goal);
	if (opts.launchedBy) argv.push("--launched-by", opts.launchedBy);
	if (launcher.traceClient) argv.push("--trace-client", launcher.traceClient);
	for (const a of ompArgs) argv.push("--omp-arg", a);
	const child = withWorktreeLaunchTicket(opts.cwd, (ticketEnv, releaseTicket) => {
		if (terminalHandoffActive(id)) {
			const owner = lockOwner(terminalLockPath(id));
			const writer = owner?.source === "background" ? "the previous background OMP process" : "the terminal OMP process";
			const recovery = owner?.writerExitUnverified === true
				? `Pilot cannot verify that ${writer} has exited. Restart the machine before resuming; restarting VS Code is not enough.`
				: owner?.source ? `Verify that ${writer} has exited.` : "Wait for the handoff to finish.";
			throw new Error(`This session is reserved for terminal handoff. ${recovery} Do not clear an active reservation.`);
		}
		const previous = opts.id ? readRawMeta(id) : undefined;
		if (previous?.ompDescendantsUnknown === true && !backgroundOmpDescendantsUnknown(previous)) {
			// A verified reboot killed those descendants. Do not copy the shim's stale uncertainty into the next host.
			writeMetaFile(id, { ...previous, ompDescendantsUnknown: false });
		}
		if (forkFrom) {
			// Reserve only a fresh directory; a generated ID collision must not overwrite an existing launch.
			fs.mkdirSync(sessionsRoot(), { recursive: true, mode: 0o700 });
			fs.mkdirSync(dir, { mode: 0o700 });
		} else fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		const reviewRestore = opts.reviewRestore ?? readReviewRestoreOptIn(launchFile);
		if (reviewRestore) argv.push("--review-restore", "1");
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

type GuardedSendResult = boolean | SessionMeta | "older-protocol";

/** A guarded send returns the declined peer's metadata or a positively identified older protocol; transport failure is never either. */
export function sendToHost(meta: SessionMeta, msg: ClientToHost): Promise<boolean>;
export function sendToHost(meta: SessionMeta, msg: ClientToHost, accept: (snapshot: SessionMeta) => boolean): Promise<GuardedSendResult>;
export function sendToHost(meta: SessionMeta, msg: ClientToHost, accept?: (snapshot: SessionMeta) => boolean): Promise<GuardedSendResult> {
	const { promise, resolve } = Promise.withResolvers<GuardedSendResult>();
	let sent = false;
	const sock = net.createConnection(meta.socket, () => {
		sock.write(`${JSON.stringify({ t: "hello", client: "control", protocolVersion: HOST_PROTOCOL_VERSION, pagedTranscript: accept ? true : undefined })}\n`);
	});
	const rl = readline.createInterface({ input: sock, crlfDelay: Infinity });
	rl.on("error", () => {});
	const decline = (result: GuardedSendResult) => { resolve(result); sock.destroy(); };
	rl.on("line", line => {
		let frame: HostToClient;
		try { frame = JSON.parse(line) as HostToClient; } catch { return; }
		if (frame.t !== "protocol_error" && (frame.t !== "snapshot" || sent)) return;
		if (frame.t === "snapshot" && accept) {
			if (!frame.meta) return decline(false);
			if (!accept(frame.meta)) return decline(frame.meta);
		}
		const version = frame.t === "protocol_error" ? frame.expected : frame.protocolVersion;
		if (frame.t === "protocol_error" || version !== HOST_PROTOCOL_VERSION) {
			// An unversioned snapshot is evidence of a legacy host only after its metadata passes the guard.
			const older = (Number.isInteger(version) && version > 0 && version < HOST_PROTOCOL_VERSION) || (frame.t === "snapshot" && version === undefined);
			return decline(accept && older ? "older-protocol" : false);
		}
		sent = true;
		sock.end(`${JSON.stringify(msg)}\n`, () => resolve(true));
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
	return withWorktreeLaunch(meta.cwd, () => {
		const current = readMeta(meta.id);
		if (current?.status !== "stopped" || hostAlive(current) || stampAlive(lockOwner(hostLockPath(meta.id)))) return false;
		const file = path.join(sessionDir(meta.id), "launch.json");
		const launch = readLaunchRecord(file);
		const args = Array.isArray(launch?.ompArgs) ? launch.ompArgs.filter((arg): arg is string => typeof arg === "string") : [];
		const ompArgs = applyFlags(withoutApprovalArgs(args), { ...readFlags(args), approvalMode: mode });
		writePrivateJson(file, { ...launch, ompArgs, stoppedPermission: { mode, pid: current.pid, start: current.hostProcess?.start } });
		return true;
	});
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
