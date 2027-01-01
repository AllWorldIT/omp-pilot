// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import * as vscode from "vscode";
import { type LaunchOptions, canConnect, findOmp, hostAlive, launchHost, readHostVersion, readMeta, sendToHost } from "../shared/launch";
import { type OmpPaths, ompPathsForArgs } from "../shared/omp-paths";
import { type FileChange, type QueueMove, type QueueMoveResult, type QueueOp, type SessionMeta, type TaskQueue, needsExtendedEdit, needsExtendedQueue, sessionDir, sessionsRoot } from "../shared/protocol";
import { expandsTaskPrompt, prepareQueueEdit, QUEUE_INPUT_UPGRADE, readQueueFile, writeQueueFile } from "../shared/queue";
import { type SessionLaunchCheck, assertSessionRemovalSafe } from "../shared/session-removal";
import { STOPPED_QUEUE_BUSY, moveStoppedQueue, queueFilePath, withStoppedQueue, writeStoppedQueueSummary } from "../shared/stopped-queue";
import { HostConnection, type OpenHostConnection } from "../shared/host-conn";
import { isRecord, listTranscripts, parseHead, parseTranscriptLine, readTranscriptStart } from "../shared/transcript-files";
import { plain } from "./plain";
import { type SessionScope, isSessionScope, withinAny } from "./session-scope";
import { type ProjectInfo, findProject } from "./worktree-git";

const rootCache = new Map<string, ProjectInfo>();

/**
 * Project a folder belongs to: the enclosing git repository, else the folder itself. Linked git
 * worktrees map to their main repository (with `worktree` set), so they group under it.
 */
export function projectRoot(cwd: string): ProjectInfo {
	const cached = rootCache.get(cwd);
	if (cached) return cached;
	const found = findProject(cwd);
	// A plain folder can become a repository while the extension remains active.
	if (found.isRepo) rootCache.set(cwd, found);
	return found;
}

const realCache = new Map<string, string>();

/** `p` with symlinks resolved (cached: a folder's real location rarely changes); `p` when it doesn't exist. */
function realPath(p: string): string {
	let real = realCache.get(p);
	if (real === undefined) {
		try {
			real = fs.realpathSync.native(p);
		} catch {
			real = p;
		}
		realCache.set(p, real);
	}
	return real;
}

/** Finds the omp executable: `ompPilot.path` setting, PATH, then common install locations. */
export function resolveOmpPath(): string | undefined {
	return findOmp(vscode.workspace.getConfiguration("ompPilot").get<string>("path"));
}

/** Thrown by `SessionManager.launch` when no omp executable is found (see `onOmpMissing`). */
export class OmpMissingError extends Error {
	constructor() {
		super("Could not find the `omp` executable. Install omp or set `ompPilot.path` in settings.");
	}
}

type SessionChange = { ids: ReadonlySet<string>; force: boolean } | { recordedReviewId: string };

/** Host activity stamps `updatedAt`, but deferred cost and queue writes need not. */
function metadataChanged(previous: SessionMeta | undefined, next: SessionMeta): boolean {
	if (!previous) return true;
	const beforeQueue = previous.queue;
	const afterQueue = next.queue;
	return previous.updatedAt !== next.updatedAt || previous.status !== next.status || previous.title !== next.title ||
		previous.cwd !== next.cwd || previous.parentSessionId !== next.parentSessionId || previous.createdAt !== next.createdAt || previous.cost !== next.cost ||
		previous.lastText !== next.lastText || previous.model !== next.model || previous.changedFiles !== next.changedFiles ||
		previous.exitCode !== next.exitCode || previous.exitReason !== next.exitReason || previous.hostVersion !== next.hostVersion ||
		previous.authProblem !== next.authProblem || previous.ompSessionFile !== next.ompSessionFile ||
		beforeQueue?.autoRun !== afterQueue?.autoRun || beforeQueue?.pending !== afterQueue?.pending ||
		beforeQueue?.done !== afterQueue?.done || beforeQueue?.total !== afterQueue?.total ||
		beforeQueue?.running !== afterQueue?.running || beforeQueue?.startAt !== afterQueue?.startAt ||
		beforeQueue?.interrupted !== afterQueue?.interrupted;
}

export class SessionManager implements vscode.Disposable {
	private sessions = new Map<string, SessionMeta>();
	private readonly live = new Map<string, { meta: SessionMeta; connected: boolean }>();
	private readonly emitter = new vscode.EventEmitter<SessionChange>();
	readonly onDidChange = this.emitter.event;
	private readonly transitionEmitter = new vscode.EventEmitter<{ meta: SessionMeta; from: SessionMeta["status"]; snapshot?: boolean }>();
	/** Fires when a known session changes status (not on first observation). */
	readonly onDidTransition = this.transitionEmitter.event;
	private readonly removeEmitter = new vscode.EventEmitter<string>();
	/** A local record was successfully removed, unlike a transient missing refresh entry. */
	readonly onDidRemove = this.removeEmitter.event;
	private timer: NodeJS.Timeout;
	private watcher: fs.FSWatcher | undefined;

	/** Version of this extension (from the package.json next to `out/host.js`), recorded by hosts it starts. */
	readonly version: string;
	private readonly missingEmitter = new vscode.EventEmitter<void>();
	/** Fires when a launch fails because the omp executable cannot be found. */
	readonly onOmpMissing = this.missingEmitter.event;

	constructor(private readonly hostScript: string, private readonly startupTraceClient: () => string | undefined) {
		this.version = readHostVersion(hostScript);
		const root = sessionsRoot();
		fs.mkdirSync(root, { recursive: true, mode: 0o700 });
		this.refresh();
		this.timer = setInterval(() => this.refresh(), 1000);
		try {
			this.watcher = fs.watch(root, { recursive: true }, (_event, file) => {
				// Typing in a chat does not change the session index.
				if (!file || !/(?:^|[\\/])draft(?:-attachments)?\.json(?:\.\d+\.tmp)?$/.test(file)) this.scheduleRefresh();
			});
		} catch {
			/* polling still covers it */
		}
	}

	private pending: NodeJS.Timeout | undefined;
	private scheduleRefresh(): void {
		this.pending ??= setTimeout(() => {
			this.pending = undefined;
			this.refresh();
		}, 80);
	}

	refresh(force = false): void {
		const root = sessionsRoot();
		const next = new Map<string, SessionMeta>();
		let entries: string[] = [];
		try {
			entries = fs.readdirSync(root);
		} catch {
			/* no sessions yet */
		}
		for (const id of entries) {
			const disk = readMeta(id);
			if (disk) next.set(id, this.currentMeta(disk));
			else this.live.delete(id);
		}
		const ids = new Set<string>();
		for (const [id, meta] of next) {
			const prev = this.sessions.get(id);
			if (metadataChanged(prev, meta)) ids.add(id);
			if (prev && prev.status !== meta.status) this.transitionEmitter.fire({ meta, from: prev.status });
		}
		for (const id of this.sessions.keys()) {
			if (next.has(id)) continue;
			this.live.delete(id);
			ids.add(id);
		}
		this.sessions = next;
		if (ids.size || force) this.emitter.fire({ ids, force });
	}

	/** A recorded-review frame can change the file list without changing metadata. */
	refreshSession(id: string): void {
		const prev = this.sessions.get(id);
		const disk = readMeta(id);
		const meta = disk && this.currentMeta(disk);
		if (prev && meta && prev.status !== meta.status) this.transitionEmitter.fire({ meta, from: prev.status });
		if (meta) this.sessions.set(id, meta);
		else {
			this.live.delete(id);
			this.sessions.delete(id);
		}
		if (meta ? metadataChanged(prev, meta) : prev) this.emitter.fire({ ids: new Set([id]), force: false });
		else this.emitter.fire({ recordedReviewId: id });
	}

	/** The live host reports every status edge; meta.json only retains the last flush. */
	acceptHostMeta(meta: SessionMeta, snapshot: boolean): void {
		const previous = this.sessions.get(meta.id);
		if (!previous || previous.status === "stopped" || previous.pid !== meta.pid || previous.socket !== meta.socket) return;
		// A final frame ends this connection, not the session record: a successor can already own the same socket.
		// Let the index establish host death; panels still receive the stopped frame directly.
		if (meta.status === "stopped") {
			this.live.delete(meta.id);
			return;
		}
		const tracked = this.live.get(meta.id);
		const live = tracked?.meta.pid === meta.pid && tracked.meta.socket === meta.socket ? tracked : undefined;
		if (!live?.connected && Math.max(previous.updatedAt, live?.meta.updatedAt ?? 0) > meta.updatedAt) return;
		if (live) {
			live.meta = meta;
			live.connected = true;
		} else this.live.set(meta.id, { meta, connected: true });
		if (previous.status === meta.status) {
			// A reconnect snapshot can replace recorded changes missed while disconnected,
			// even when neither metadata nor status changed.
			if (snapshot) this.emitter.fire({ recordedReviewId: meta.id });
			return;
		}
		this.sessions.set(meta.id, { ...previous, status: meta.status });
		this.transitionEmitter.fire({ meta, from: previous.status, snapshot });
		this.emitter.fire({ ids: new Set([meta.id]), force: false });
	}

	hostDisconnected(id: string): void {
		const live = this.live.get(id);
		if (live) live.connected = false;
	}

	currentMeta(disk: SessionMeta): SessionMeta {
		const live = this.live.get(disk.id);
		if (!live) return disk;
		if (disk.status === "stopped" || disk.pid !== live.meta.pid || disk.socket !== live.meta.socket) return disk;
		// A delayed flush must not roll back an ordered live transition, even just after disconnect.
		if (live.meta.status !== disk.status && (live.connected || disk.updatedAt <= live.meta.updatedAt)) return { ...disk, status: live.meta.status };
		return disk;
	}

	get(id: string): SessionMeta | undefined {
		return this.sessions.get(id);
	}

	all(): SessionMeta[] {
		return [...this.sessions.values()].sort((a, b) => {
			const ra = a.status === "stopped" ? 1 : 0;
			const rb = b.status === "stopped" ? 1 : 0;
			return ra - rb || b.updatedAt - a.updatedAt;
		});
	}

	/**
	 * The session's folder is a workspace folder or inside one (as spelled, or with symlinks resolved); sessions
	 * in linked git worktrees count for their main repository. Workspace folders are local paths on the
	 * extension host's machine: `file:` (local or remote extension host) or `vscode-remote:` URIs.
	 */
	inWorkspace(meta: SessionMeta): boolean {
		const folders = (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === "file" || f.uri.scheme === "vscode-remote").map(f => f.uri.fsPath);
		if (!folders.length) return false;
		const project = projectRoot(meta.cwd);
		const dirs = project.worktree ? [meta.cwd, project.root] : [meta.cwd];
		return withinAny(dirs, folders) || withinAny(dirs.map(realPath), folders.map(realPath));
	}

	/** `ompPilot.sessionScope`, or "all" in a window without folders. */
	scope(): SessionScope {
		if (!vscode.workspace.workspaceFolders?.length) return "all";
		const v = vscode.workspace.getConfiguration("ompPilot").get<string>("sessionScope");
		return isSessionScope(v) ? v : "workspace";
	}

	/** Listed by this window's views (Sessions, board, tasks, status bar) under the current scope. */
	inScope(meta: SessionMeta): boolean {
		return this.scope() === "all" || this.inWorkspace(meta);
	}

	/** Whether this window notifies about the session: its workspace's sessions, or every one with `ompPilot.notifyAllSessions`. */
	notifies(meta: SessionMeta): boolean {
		return vscode.workspace.getConfiguration("ompPilot").get<boolean>("notifyAllSessions", false) || this.inWorkspace(meta);
	}

	changes(id: string): FileChange[] {
		let raw = "";
		try {
			raw = fs.readFileSync(path.join(sessionDir(id), "changes.jsonl"), "utf8");
		} catch {
			return [];
		}
		const out: FileChange[] = [];
		for (const line of raw.split("\n")) {
			if (!line) continue;
			try {
				out.push(JSON.parse(line) as FileChange);
			} catch {
				/* torn write */
			}
		}
		return out;
	}

	/**
	 * Launch a detached host. Reusing an existing id resumes that session's omp transcript with
	 * the omp arguments it was created with (persisted in `launch.json`).
	 */
	launch(opts: LaunchOptions): string {
		const omp = resolveOmpPath();
		if (!omp) {
			this.missingEmitter.fire();
			throw new OmpMissingError();
		}
		const extraArgs = vscode.workspace.getConfiguration("ompPilot").get<string[]>("extraArgs") ?? [];
		const id = launchHost(
			{
				hostScript: this.hostScript,
				omp,
				hostVersion: this.version,
				extraArgs,
				traceClient: this.startupTraceClient(),
				onError: err => void vscode.window.showErrorMessage(plain(`Could not start the omp session host: ${err.message}`)),
			},
			opts,
		);
		if (opts.id) this.refresh();
		return id;
	}

	/** Waits until the host accepts connections (Unix sockets and Windows pipes alike). */
	async waitForSocket(id: string, timeoutMs = 20000): Promise<boolean> {
		const deadline = Date.now() + timeoutMs;
		const started = Date.now();
		while (Date.now() < deadline) {
			this.refresh();
			const meta = this.get(id);
			// The host already gave up (missing folder, omp failed to start).
			if (meta?.status === "stopped" && meta.updatedAt >= started) return false;
			if (meta && meta.status !== "stopped" && (await canConnect(meta.socket))) return true;
			await sleep(150);
		}
		return false;
	}

	queue(id: string): TaskQueue {
		return readQueueFile(queueFilePath(id));
	}

	/**
	 * Edits a session's task queue: through the host when it runs (so it can dispatch), else on
	 * disk — the host picks the file up when the session is resumed.
	 */
	async editQueue(id: string, ops: QueueOp[]): Promise<void> {
		const meta = readMeta(id);
		if (!meta) throw new Error("The queue no longer exists.");
		if (meta.status !== "stopped") {
			const guarded = ops.some(op => (op.op === "run" && op.expectedInterruption !== undefined)
				|| (op.op === "schedule" && op.expectedInterruptions !== undefined));
			const extended = ops.some(needsExtendedEdit);
			if (guarded || extended || ops.some(expandsTaskPrompt)) {
				const { conn, snapshot } = await HostConnection.open(meta.socket, "omp-pilot-tasks");
				try {
					if (extended && snapshot.queueAttachments !== true) throw new Error(QUEUE_INPUT_UPGRADE);
					if (guarded && snapshot.queueReplayGuards !== true) throw new Error("This host cannot check which tasks you approved. The queue was not changed. Use Upgrade Session Host, or stop and resume the session when idle, then retry.");
					const result = await conn.editQueue(ops);
					if (result.success !== true) throw new Error(String(result.error ?? "The session host did not acknowledge the queue edit."));
				} finally { conn.close(); }
				return;
			}
			if (!(await sendToHost(meta, { t: "queue", ops }))) throw new Error("Could not send the queue edit to its running host; no disk edit was made.");
			return;
		}
		this.editStoppedQueue(id, ops);
		this.refresh();
	}

	/** Never redirect a stopped-only edit to a newly started host. Bulk callers refresh once. */
	editStoppedQueue(id: string, ops: QueueOp[], eligible?: (meta: SessionMeta, queue: TaskQueue) => boolean): void {
		const edited = withStoppedQueue(id, (stopped, file) => {
			const current = readQueueFile(file);
			if (eligible && !eligible(stopped, current)) return false;
			const next = prepareQueueEdit(file, current, ops);
			writeQueueFile(file, next, current);
			try { writeStoppedQueueSummary(stopped, next); }
			catch { /* queue.json is authoritative */ }
			return true;
		});
		if (edited === undefined) throw new Error(STOPPED_QUEUE_BUSY);
	}
	/** Executes one cross-session move action at the queue owner and acknowledges durable saves. */
	async moveQueue(id: string, move: QueueMove): Promise<QueueMoveResult> {
		const meta = readMeta(id);
		if (!meta) return { kind: "rejected", message: "The queue no longer exists." };
		if (meta.status !== "stopped") {
			if (!hostAlive(meta)) return { kind: "unknown", message: "The destination host could not be reached; its queue was not modified." };
			let opened: OpenHostConnection;
			try { opened = await HostConnection.open(meta.socket, "omp-pilot-tasks"); }
			catch (error) { return { kind: "unknown", message: `Could not connect to the queue owner: ${String(error)}` }; }
			try {
				if (opened.snapshot.queueMoves !== true) return { kind: "rejected", message: "This running host does not support safe task moves; update and restart it first." };
				if (move.op === "admitHeld" && move.tasks.some(needsExtendedQueue) && opened.snapshot.queueAttachments !== true) return { kind: "rejected", message: QUEUE_INPUT_UPGRADE };
				return await opened.conn.moveQueue(move);
			} finally { opened.conn.close(); }
		}
		return moveStoppedQueue(id, move);
	}

	assertRemovalSafe(id: string, checkout?: string, originalLaunch?: SessionLaunchCheck): Promise<void> {
		return assertSessionRemovalSafe(id, vscode.workspace.getConfiguration("ompPilot").get<string[]>("extraArgs") ?? [], checkout, originalLaunch);
	}

	async remove(id: string, stillEligible?: (meta: SessionMeta) => boolean, originalLaunch?: SessionLaunchCheck): Promise<void> {
		await this.assertRemovalSafe(id, undefined, originalLaunch);
		// The history scan yields. Keep queue writers out between the final check and removal.
		const removed = withStoppedQueue(id, meta => {
			if (stillEligible && !stillEligible(meta)) return false;
			originalLaunch?.();
			fs.rmSync(sessionDir(id), { recursive: true, force: true });
			return true;
		});
		if (removed === undefined) throw new Error("The session is busy or no longer stopped. Its Pilot record was not removed.");
		if (!removed) return;
		this.removeEmitter.fire(id);
		this.refresh();
	}

	dispose(): void {
		clearInterval(this.timer);
		clearTimeout(this.pending);
		this.watcher?.close();
		this.emitter.dispose();
		this.transitionEmitter.dispose();
		this.missingEmitter.dispose();
		this.removeEmitter.dispose();
	}
}

export interface HistoryEntry {
	file: string;
	cwd: string;
	title: string;
	mtime: number;
	/** Moved to omp's archive by `omp gc`; resuming restores it first. */
	archived: boolean;
}

/** omp's folders for the sessions this extension starts (`--profile`/`--session-dir` in `ompPilot.extraArgs` count). */
export function configuredOmpPaths(): OmpPaths {
	return ompPathsForArgs(vscode.workspace.getConfiguration("ompPilot").get<string[]>("extraArgs") ?? []);
}

/** omp session transcripts recorded for `cwd` (from TUI or other hosts, archived ones included), newest first. */
export async function listOmpHistory(cwd: string): Promise<HistoryEntry[]> {
	const out: HistoryEntry[] = [];
	for (const { file, mtimeMs, archived } of await listTranscripts(configuredOmpPaths())) {
		let start: string;
		try {
			start = readTranscriptStart(file, 4096);
		} catch {
			continue;
		}
		const head = parseHead(start);
		// Under 600 bytes: a header without a conversation.
		if (head.cwd !== cwd || start.length < 600) continue;
		out.push({ file, cwd, title: head.title || firstUserText(file) || path.basename(file).replace(/\.jsonl(\.gz)?$/, ""), mtime: mtimeMs, archived });
	}
	return out;
}

function firstUserText(file: string): string {
	let head: string;
	try {
		head = readTranscriptStart(file, 64 * 1024);
	} catch {
		return "";
	}
	for (const line of head.split("\n")) {
		if (!line.includes('"role":"user"')) continue;
		const message = parseTranscriptLine(line)?.message;
		const content = isRecord(message) && Array.isArray(message.content) ? message.content : [];
		const block = content.find(c => isRecord(c) && c.type === "text");
		if (isRecord(block) && typeof block.text === "string" && block.text) return block.text.split("\n")[0].slice(0, 80);
	}
	return "";
}
