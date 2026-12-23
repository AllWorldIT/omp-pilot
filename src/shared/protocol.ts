// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Wire contracts shared by the session host, the VS Code extension, and the webview.
// Host <-> extension: newline-delimited JSON over a per-session Unix socket.
// Extension <-> webview: VS Code postMessage.

import * as os from "node:os";
import * as path from "node:path";
import type { PermissionMode } from "./permissions";
import type { ProcessStamp } from "./process-lock";
import type { SessionUsage } from "./response-usage";
import type { ReviewSnapshot } from "./review";
import type { ScaleStats } from "./scale-stats";
import type { SubagentPlacement } from "./subagent-transcript";
import type { FileAttachment, ImageAttachment } from "./webview";

export type SessionStatus = "starting" | "idle" | "working" | "waiting" | "stopped";

export interface SessionMeta {
	id: string;
	/** Immediate Pilot parent of a full-conversation fork, not an OMP transcript ID. */
	parentSessionId?: string;
	cwd: string;
	/** Opt-in managed worktree session; legacy checkpoint writes are fenced. */
	reviewRestore?: boolean;
	title: string;
	status: SessionStatus;
	/** The root agent yielded to background work; presentation only, not session settlement. */
	awaitingAsyncWork?: true;
	/** Cold-start history progress; independent of the already available socket and dialogs. */
	historyLoad?: { phase: "reading"; received?: number; total?: number } | { phase: "restoring" };
	pid: number;
	ompPid?: number;
	/** Captured while alive; cleanup must not confuse PID reuse with the original writer. */
	hostProcess?: ProcessStamp;
	ompProcess?: ProcessStamp;
	/** A Windows command shim may leave descendants after its recorded PID exits. */
	ompDescendantsUnknown?: boolean;
	socket: string;
	createdAt: number;
	updatedAt: number;
	ompSessionFile?: string;
	/** Earlier omp transcripts of this session (a fresh-context task or /new switched files), oldest first. */
	ompSessionFiles?: string[];
	ompSessionId?: string;
	/** Most recent verified /tree selection; messageId is the unique `${role}:${timestamp}` row key. */
	activeTreeEntry?: { entryId: string | null; messageId?: string };
	model?: string;
	exitCode?: number | null;
	exitReason?: string;
	/** Most recent abnormal termination; never the current run's status. */
	lastFailure?: { reason: string; code: number | null };
	/** Number of distinct files the agent changed in this session. */
	changedFiles: number;
	/** Last assistant text (truncated), for tree tooltips. */
	lastText?: string;
	/** Model cost (USD) of this session's transcripts: main agent, subagents and side calls (src/shared/cost.ts). */
	cost?: number;
	/** Last reported usage for this conversation when its host stopped. */
	stoppedUsage?: SessionUsage;
	/** Task queue summary for tree badges. `waiting`: the next task waits for a global concurrency slot
	 * (`position` 1-based among waiting sessions, `since` epoch ms). `interrupted`: pending tasks a host
	 * crash or reboot cut short (see QueueTask.interrupted). */
	queue?: { pending: number; running: number; done: number; total: number; autoRun: boolean; startAt?: number; interrupted?: number; waiting?: { position: number; since: number } };
	/** Storage or scheduler failure blocks task dispatch until repaired. */
	queueError?: string;
	/** omp's own todo plan (phases → tasks), mirrored for the Tasks view. */
	plan?: Array<{ name: string; tasks: Array<{ content: string; status: string; blocker?: string }> }>;
	/** Extension version whose host.js runs this session (absent: hosts that predate the field). */
	hostVersion?: string;
	/** host.js running this session. */
	hostPath?: string;
	/** Set while omp reports it cannot use any model (no provider logged in, missing API key). */
	authProblem?: string;
	/** Who started this host when not a person (e.g. "scheduler": the omp-pilot server ran its queue). */
	launchedBy?: string;
	/** Clients attached right now that are people (chat panels, `omp-pilot attach`), not the omp-pilot server. */
	viewers?: number;
	/** Last time a person prompted, steered, aborted or answered a dialog in this session (epoch ms). */
	userActiveAt?: number;
	/** Native mode, published only after the mandatory OMP policy extension acknowledges it. */
	permissionMode?: PermissionMode;
	permissionState?: { status: "initializing" | "ready" | "error"; requested?: PermissionMode; revision: number; error?: string };
}

/** One file touched by one tool call. `before`/`after` are blob hashes; null = file absent. */
export interface FileChangeEntry {
	path: string;
	op: "create" | "update" | "delete";
	before: string | null;
	after: string | null;
}

export interface FileChange {
	toolCallId: string;
	toolName: string;
	timestamp: number;
	files: FileChangeEntry[];
}

export const EMPTY_BLOB = "empty";

// ---- task queue (owned by the host, so it keeps running while VS Code is away) ----
export type QueueTaskStatus = "pending" | "running" | "done" | "failed" | "skipped";

export interface QueueSubtask {
	id: string;
	title: string;
	done: boolean;
}

/** Session-local image bytes stay out of queue snapshots and recovery markers. */
export interface QueueImage {
	sha256: string;
	mimeType: string;
	size: number;
}

/** Picker files stay references. Only pasted or dropped bytes belong to the queue. */
export type QueueFile = Pick<FileAttachment, "name" | "mimeType" | "size"> & ({ path: string } | { sha256: string; size: number });

export interface QueueTask {
	id: string;
	title: string;
	notes?: string;
	images?: readonly QueueImage[];
	files?: readonly QueueFile[];
	subtasks: QueueSubtask[];
	status: QueueTaskStatus;
	createdAt: number;
	startedAt?: number;
	finishedAt?: number;
	/** Final assistant text, error, or recovery instructions for held work. */
	summary?: string;
	/** How the host runs this task; absent = session defaults, one attempt, no time limit. */
	options?: QueueTaskOptions;
	/** Failed attempts of the current run (auto-retry counter); reset when the task is re-queued. */
	attempts?: number;
	/** Wall time spent running (all attempts of the current run). */
	durationMs?: number;
	/** Model cost (USD) of the current run, subagents and side calls included (src/shared/cost.ts). */
	cost?: number;
	/** Epoch ms when an interrupted run or unconfirmed move put this task on dispatch hold. */
	interrupted?: number;
}

export interface QueueTaskOptions {
	/** `provider/modelId` to switch to for this task; the previous model is restored afterwards. */
	model?: string;
	/** Thinking level for this task; restored afterwards. */
	thinking?: string;
	/** Start the task in a new omp session (clean context); the chat transcript continues there. */
	freshContext?: boolean;
	/** Automatic retries after a failure or timeout (with backoff). */
	retries?: number;
	/** Abort the task (→ failed) when it runs longer than this. */
	timeoutMinutes?: number;
}

export interface TaskQueue {
	tasks: QueueTask[];
	/** When on, the host feeds the next pending task to omp whenever the session is idle. */
	autoRun: boolean;
	/** Epoch ms at which the host arms autoRun by itself (cleared when it fires or the queue is started/paused). */
	startAt?: number;
}

export type QueueOp =
	| { op: "add"; title: string; notes?: string; images?: ImageAttachment[]; files?: FileAttachment[]; subtasks?: Array<string | { title: string; done?: boolean }>; index?: number; options?: QueueTaskOptions; done?: boolean }
	| { op: "update"; id: string; title?: string; notes?: string; status?: QueueTaskStatus }
	| { op: "remove"; id: string }
	| { op: "move"; id: string; index: number }
	| { op: "addSubtask"; id: string; title: string }
	| { op: "updateSubtask"; id: string; subtaskId: string; title?: string; done?: boolean }
	| { op: "removeSubtask"; id: string; subtaskId: string }
	| { op: "moveSubtask"; id: string; subtaskId: string; index: number }
	/** A replay guard matches the selected task's reviewed marker; null means no marker. */
	| { op: "run"; id?: string; expectedInterruption?: number | null }
	| { op: "autoRun"; value: boolean }
	| { op: "clearDone" }
	/** Replaces the task's options (normalized; empty clears them). */
	| { op: "setOptions"; id: string; options: QueueTaskOptions }
	/** Inserts a pending copy (title, notes, attachments, subtasks unchecked, options) right after the task. */
	| { op: "duplicate"; id: string }
	/** Every failed task back to pending. */
	| { op: "retryFailed" }
	/** Start at this time (epoch ms); null cancels. A replay guard matches the full reviewed set. */
	| { op: "schedule"; at: number | null; expectedInterruptions?: Array<{ id: string; interrupted: number }> };

/** Older owners discard attachments and truncate task details to 20,000 characters. */
export function needsExtendedQueue(task: { images?: unknown; files?: unknown; notes?: string }): boolean {
	return task.images !== undefined || task.files !== undefined || (task.notes?.length ?? 0) > 20_000;
}

export function needsExtendedEdit(op: QueueOp): boolean {
	return (op?.op === "add" || op?.op === "update") && needsExtendedQueue(op);
}

/** Private owner operations for a whole-task cross-session drag. */
export type QueueMove =
	| { op: "inspect"; ids: string[] }
	| { op: "admitHeld"; tasks: Array<QueueTask & { attachmentSource?: string }>; before?: string }
	| { op: "remove"; tasks: QueueTask[] }
	| { op: "release"; ids: string[] };

export type QueueMoveResult =
	| { kind: "inspected"; tasks: QueueTask[] }
	| { kind: "admitted"; ids: string[] }
	| { kind: "removed"; count: number }
	| { kind: "released" }
	| { kind: "rejected" | "unknown"; message: string };

/** Pilot's private IPC schema, independent of OMP's RPC protocol version. */
export const HOST_PROTOCOL_VERSION = 7;

/** Checked by the host immediately before dispatch, never forwarded to OMP. */
export interface DispatchGuard {
	sessionId?: string;
	sessionFile?: string;
	busy?: boolean;
	/** Reject a toggle computed from a superseded OMP state. */
	expectedAutoCompactionEnabled?: boolean;
}

/** Native option-bearing variants must share the same admission guard as bare /compact. */
export function isManualCompactionPrompt(message: unknown): boolean {
	return typeof message === "string" && /^\s*\/compact(?:[\s:]|$)/i.test(message);
}

/** Retained evidence at one receipt boundary. Cursors are opaque and generation-local. */
export interface ChatTranscriptPage {
	generation: number;
	watermark: number;
	/** Exclusive boundaries for earlier/newer requests; null means the edge is exhausted. */
	before: string | null;
	after: string | null;
	/** Omitted by hosts that predate explicit oldest-page requests. */
	supportsOldest?: true;
	/** Reattach from the first selected evidence row instead of following the tail. */
	anchor: string | null;
	offset: number;
	/** A first-visible assistant may sort before intervening root messages. */
	messageIndices?: number[];
	/** Absolute root length, independent of which evidence is included in this page. */
	rootCount: number;
	messages: unknown[];
	subagents: OmpFrame[];
	runtimeEvents: OmpFrame[];
	/** Page order coordinates parallel to runtimeEvents, without detached-tool semantics. */
	runtimePlacements?: SubagentPlacement[];
	/** Only current task state and unfinished evidence, independent of the selected page. */
	activeSubagents?: OmpFrame[];
}

/** With no direction, a cursor pages backward and a null boundary reads the tail or an anchor. */
export type TranscriptPageDirection = "newer" | "oldest";

export type TranscriptInflight = { messageId: string; message: unknown } | null;

export interface TranscriptReceipt {
	generation: number;
	watermark: number;
	rootCount: number;
}

// ---- host -> client ----
export type HostToClient =
	| {
			t: "snapshot";
			protocolVersion: number;
			meta: SessionMeta;
			messages: unknown[];
			transcriptPage?: ChatTranscriptPage;
			inflight: TranscriptInflight;
			runningTools: RunningTool[];
			pendingUi: UiRequest[];
			presentation: SessionPresentation;
			subagents: OmpFrame[];
			/** Retained operational snapshots; consumers must replay without UI side effects. */
			runtimeEvents?: OmpFrame[];
			conversationId?: string;
			state: unknown;
			commands: unknown[];
			changes: FileChange[];
			queue?: TaskQueue | null;
			queueMoves?: true;
			queueAttachments?: true;
			queueReplayGuards?: true;
			contextActionGuards?: true;
			review?: ReviewSnapshot;
	  }
	| { t: "event"; ev: OmpFrame; transcriptReceipt?: TranscriptReceipt }
	| { t: "transcript_page"; generation: number; requestId: string; page: ChatTranscriptPage | null; inflight?: TranscriptInflight; runningTools?: RunningTool[] }
	| { t: "scale_sample"; id: number; generation: number; stats: ScaleStats }
	| { t: "response"; res: OmpFrame }
	/** Decoded OMP ingress or an outbound OMP call, including launch-opted startup traffic. */
	| { t: "trace"; sessionId: string; direction?: "send"; frame: OmpFrame }
	/** Host process diagnostics; Debug entries are live and opt-in, not replayed. */
	| { t: "log"; sessionId: string; message: string; level?: "debug" }
	| { t: "meta"; meta: SessionMeta }
	| { t: "change"; change: FileChange }
	| { t: "recorded_review"; review: ReviewSnapshot }
	| { t: "ui_resolved"; id: string }
	| { t: "ui_rejected"; id: string; message: string }
	| { t: "reset"; messages: unknown[]; state: unknown; inflight: TranscriptInflight; runningTools: RunningTool[]; pendingUi?: UiRequest[]; presentation: SessionPresentation; subagents: OmpFrame[]; runtimeEvents?: OmpFrame[]; conversationId?: string; transcriptPage?: ChatTranscriptPage }
	| { t: "state"; state: unknown }
	| { t: "queue"; queue: TaskQueue | null }
	| { t: "protocol_error"; expected: number; received?: number; message: string }
	/** Trace loss belongs to one capture period. Transport recovery spans periods. */
	| { t: "delivery_gap"; generation: number; message: string; traceOwner?: string };

/** Session-local runtime UI state, retained by the detached host across editor disconnects. */
export interface SessionPresentation {
	statuses: Record<string, string>;
	widgets: Record<string, { lines: string[]; placement: "aboveEditor" | "belowEditor" }>;
	/** Current realtime voice phase; null means inactive, absent on older hosts. */
	voicePhase?: string | null;
	title?: string;
	composerText?: string;
	/** Stable native UI request ID; prevents old snapshots overwriting a newer editor draft. */
	composerRevision?: string;
}

export interface RunningTool {
	toolCallId: string;
	toolName: string;
	args: unknown;
	intent?: string;
	partialResult?: unknown;
	preview?: OmpFrame;
	/** A streamed plan/argument preview with no execution receipt yet. */
	previewOnly?: true;
}

export interface UiRequest {
	type: "extension_ui_request";
	id: string;
	method: string;
	[key: string]: unknown;
}

// ---- client -> host ----
export type ClientToHost =
	| { t: "hello"; client: string; protocolVersion: number; trace?: boolean; debug?: boolean; pagedTranscript?: true; transcriptAnchor?: string }
	| { t: "transcript_page"; generation: number; requestId: string; before: string | null; direction?: TranscriptPageDirection; anchor?: string }
	| { t: "scale_sample"; id: number }
	/** `enabled` controls raw trace independently of the optional Debug subscription update. */
	| { t: "trace"; enabled: boolean; debug?: boolean; owner?: string }
	| { t: "rpc"; cmd: { id?: string; type: string; [k: string]: unknown }; guard?: DispatchGuard }
	| { t: "ui_response"; res: { id: string; [k: string]: unknown } }
	| { t: "rename"; title: string }
	/** Persist an extension-generated notice into the session timeline (shown again after reloads). */
	| { t: "note"; level: "info" | "warning" | "error"; message: string; markdown?: boolean }
	| { t: "queue"; ops: QueueOp[]; requestId?: string; guard?: DispatchGuard; move?: never }
	| { t: "queue"; requestId: string; move: QueueMove; ops?: never; guard?: never }
	/** Request a native mode transition; acknowledgement is published in permissionState. */
	| { t: "mode"; mode: PermissionMode }
	| { t: "stop" };

/** UI request methods that need an answer from the user. */
export const DIALOG_METHODS: Readonly<Partial<Record<string, true>>> = { select: true, confirm: true, input: true, editor: true, ask: true, form: true };

/** One JSONL frame written by `omp --mode rpc-ui`; shape varies by `type`. */
export interface OmpFrame {
	type: string;
	[key: string]: unknown;
}

export function stateRoot(): string {
	const home = process.env.OMP_PILOT_HOME;
	if (!home) return path.join(os.homedir(), ".omp", "pilot");
	// On Windows a rooted path without a drive or UNC share still depends on the current drive.
	if (!path.isAbsolute(home) || (process.platform === "win32" && path.parse(home).root.length === 1)) {
		throw new Error("OMP_PILOT_HOME must be an absolute path. Set it to the full path of your existing Pilot state directory in every editor, host, and scheduler environment, then restart them. Unset it only to use the default directory.");
	}
	return home;
}

export function sessionsRoot(): string {
	return path.join(stateRoot(), "sessions");
}

export function sessionDir(id: string): string {
	return path.join(sessionsRoot(), id);
}

export function blobPath(sessionId: string, hash: string): string {
	return path.join(sessionDir(sessionId), "blobs", hash);
}
