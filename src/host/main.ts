// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Detached per-session host. Owns one `omp --mode rpc-ui` child, mirrors its transcript,
// snapshots files touched by mutating tools, and fans events out to any number of
// VS Code windows over a Unix socket. Survives VS Code / SSH disconnects.

import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { StringDecoder } from "node:string_decoder";
import { stripVTControlCharacters } from "node:util";
import { TranscriptUsage, sessionTranscripts, totalCost } from "../shared/cost";
import { diagnosticEvent } from "../shared/event-diagnostics";
import { TranscriptResponses } from "../shared/response-transcripts";
import { type SessionUsage, summarizeResponseUsage } from "../shared/response-usage";
import { HOST_CRASHED, isAuthError, settleDeadHost } from "../shared/health";
import { type LaunchOptions, hostLockPath, readLauncherSettings, terminalHandoffActive, validateForkLaunch } from "../shared/launch";
import { prepareResume } from "../shared/omp-paths";
import { beforeBoot, claimLock, lockOwner, pidAlive, processStamp, releaseLock } from "../shared/process-lock";
import { emptyPresentation, reducePresentation, SubagentPresentationStore, subagentSnapshotFrames } from "../shared/presentation";
import { bridgeOmpArgs } from "../shared/bridge";
import {
	type ChatTranscriptPage,
	type ClientToHost,
	DIALOG_METHODS,
	EMPTY_BLOB,
	HOST_PROTOCOL_VERSION,
	type FileChange,
	type FileChangeEntry,
	type HostToClient,
	type OmpFrame,
	type QueueMoveResult,
	type RunningTool,
	type SessionMeta,
	isManualCompactionPrompt,
	type TranscriptInflight,
	type TranscriptPageDirection,
	type UiRequest,
	blobPath,
	sessionDir,
	stateRoot,
} from "../shared/protocol";
import { QueueRunner } from "./queue-runner";
import { EDIT_TOOLS, PLAN_PROMPT_PREFIX, type PermissionMode, PERMISSION_MODE_INFO, isPermissionMode, permissionModeInArgs, withoutApprovalArgs } from "../shared/permissions";
import { applyFlags, readFlags, sessionOverlayArgs, setLaunchModel } from "../shared/session-config";
import { POLICY_SYNC_COMMAND, planCommandProblem } from "../shared/native-policy";
import { NativePolicy } from "./native-policy";
import { validUiResponse } from "./dialogs";
import { setTimeout as delay } from "node:timers/promises";
import { privateSocketDir, randomPipeName } from "../shared/server-protocol";
import { spawnTarget } from "../shared/win-spawn";
import { MAX_RPC_FRAME_BYTES, RpcFrameDecoder } from "../shared/rpc-frame";
import { canonicalWorktreePath, takeWorktreeLaunchTicket, withWorktreeLaunch } from "../shared/worktree-lock";
import { markTreeLeaf, mergeBtwHistory, mergeRetainedHistory, rebasePilotPlacement, recordedTreeLeaf, retainHostRow, retainIrcHistoryMessage, revalidateTreeLeafAfterAppend, RuntimeEventStore, unsupportedHostResponse } from "../shared/host-events";
import { ircEventMessage } from "../shared/irc";
import { isAssistantStreamRestart, toolPreviewStream } from "../shared/assistant-stream";
import { assistantBlockHasOutput, effectiveTool, rebasePlacement, type SubagentPlacement, SubagentTranscriptStore } from "../shared/subagent-transcript";
import { isVisibleAssistantFailure, matchesAssistantRetry, retryStatus } from "../shared/assistant-retry";
import { TRANSCRIPT_PAGE_SIZE, TranscriptPageIndex } from "../shared/transcript-page";
import { loadRecordedSubagents } from "../shared/recorded-subagents";
import { SUBAGENT_STEERING_TYPE, TranscriptOutput } from "../shared/transcript-output";
import { parseTranscriptLine, readTranscriptHead } from "../shared/transcript-files";
import { isSessionId } from "../shared/vscode-open";
import { finishScaleTiming, getScaleWork, recordScaleTiming, resetScaleWork, setScaleWorkEnabled, startScaleTiming } from "../shared/scale-stats";
import { modelDefaultThinkingLevel } from "../shared/thinking";
import { isVSCodeToolRegistration, toolCommandChanges, toolCommandLabel, toolCommandSummary } from "../shared/tool-command-notice";
import { sameReceived } from "../shared/tool-result";
import { acquireReviewAuthority } from "../shared/review-authority";
import { recordedRestorePlatformSupported } from "../shared/review-platform";
import { ReviewSession } from "./review-session";

// ---------- args ----------
interface HostArgs {
	id: string;
	cwd: string;
	omp: string;
	resume?: string;
	forkFrom?: LaunchOptions["forkFrom"];
	/** Extension version that launched this host, recorded in meta for upgrade checks. */
	hostVersion?: string;
	title?: string;
	goal?: string;
	/** Who started this host (e.g. "scheduler" for the omp-pilot server), recorded in meta. */
	launchedBy?: string;
	/** Launch-only startup capture, scoped to one extension window's first hello. */
	traceClient?: string;
	reviewRestore?: boolean;
	ompArgs: string[];
}

function parseArgs(argv: string[]): HostArgs {
	const out: Partial<HostArgs> & { ompArgs: string[] } = { ompArgs: [] };
	let forkFile: string | undefined;
	let parentSessionId: string | undefined;
	for (let i = 0; i < argv.length; i++) {
		const key = argv[i];
		const value = argv[i + 1];
		if (value === undefined) throw new Error(`missing value for ${key}`);
		i++;
		if (key === "--id") out.id = value;
		else if (key === "--cwd") out.cwd = value;
		else if (key === "--omp") out.omp = value;
		else if (key === "--resume") out.resume = value;
		else if (key === "--fork" && forkFile === undefined) forkFile = value;
		else if (key === "--parent-session-id" && parentSessionId === undefined) parentSessionId = value;
		else if (key === "--host-version") out.hostVersion = value;
		else if (key === "--title") out.title = value;
		else if (key === "--goal") out.goal = value;
		else if (key === "--launched-by") out.launchedBy = value;
		else if (key === "--trace-client") out.traceClient = value;
		else if (key === "--review-restore") out.reviewRestore = value === "1";
		else if (key === "--omp-arg") out.ompArgs.push(value);
		else throw new Error(`unknown argument ${key}`);
	}
	if (!out.id || !out.cwd || !out.omp) throw new Error("--id, --cwd and --omp are required");
	if (forkFile !== undefined || parentSessionId !== undefined) {
		if (!forkFile || !parentSessionId || out.resume !== undefined || out.goal !== undefined) {
			throw new Error("--fork and --parent-session-id must be passed together, without --resume or --goal");
		}
		if (!isSessionId(out.id)) throw new Error("Forking needs a valid new Pilot session ID");
		out.forkFrom = { sessionId: parentSessionId, file: forkFile };
	}
	return out as HostArgs;
}

const rawArgs = process.argv.slice(2);
if (rawArgs[0] === "--daemonize") {
	stateRoot();
	// Re-exec in a new session and exit, so the host is reparented to init: VS Code killing its
	// extension-host process tree on disconnect/shutdown can no longer reach the host or omp.
	spawn(process.execPath, [process.argv[1], ...rawArgs.slice(1)], { detached: true, stdio: "ignore", env: process.env, windowsHide: true }).unref();
	process.exit(0);
}
const args = parseArgs(rawArgs);
const releaseWorktreeTicket = takeWorktreeLaunchTicket();
if (releaseWorktreeTicket) process.once("exit", releaseWorktreeTicket);
const dir = sessionDir(args.id);
const recordedReview = new ReviewSession(dir, args.cwd);
let reviewSupported = false;
let publishedReviewRevision: number | undefined;
fs.mkdirSync(path.join(dir, "blobs"), { recursive: true, mode: 0o700 });
const metaPath = path.join(dir, "meta.json");
const lockFile = hostLockPath(args.id);
{
	// Never run two hosts (two omp processes) for one session: a second launch (a double resume, the
	// scheduler racing a person) exits here, before anything slow runs. The lock holds a process
	// stamp, so a crashed host's lock (even with its pid reused) is taken over. Hosts of older
	// versions hold no lock: a meta naming a live pid from this boot still blocks.
	const prior = readJson<SessionMeta>(metaPath);
	const priorOwner = lockOwner(lockFile);
	const legacyHost = prior && prior.status !== "stopped" && prior.pid !== process.pid && prior.pid !== priorOwner?.pid && pidAlive(prior.pid) && !beforeBoot(prior.updatedAt);
	const identity = { id: args.id, cwd: canonicalWorktreePath(args.cwd) };
	let claimed = !legacyHost && claimLock(lockFile, identity);
	if (!legacyHost && !claimed) {
		const owner = lockOwner(lockFile);
		const m = readJson<SessionMeta>(metaPath);
		// A rapid resume may see stopped meta just before the old host releases its lock,
		// or while a stopped queue editor borrows it. Give either owner time to finish.
		if (owner && (owner.queueEdit === true || (m?.status === "stopped" && m.pid === owner.pid))) {
			const pause = new Int32Array(new SharedArrayBuffer(4));
			for (let i = 0; i < 10 && fs.existsSync(lockFile); i++) Atomics.wait(pause, 0, 0, 25);
			claimed = claimLock(lockFile, identity);
		} else if (!owner) {
			claimed = claimLock(lockFile, identity);
		}
	}
	if (!claimed) {
		process.stderr.write(`another host is already running for this session: ${legacyHost ? prior.pid : String(lockOwner(lockFile)?.pid)}\n`);
		process.exit(0);
	}
	process.on("exit", () => releaseLock(lockFile));
}
if (args.forkFrom && fs.lstatSync(metaPath, { throwIfNoEntry: false })) {
	process.stderr.write("cannot fork into an existing Pilot session\n");
	process.exit(1);
}
// A handoff reservation is acquired before stopping the old host; only new startup is blocked.
if (terminalHandoffActive(args.id)) {
	process.stderr.write("session reserved for terminal handoff\n");
	process.exit(1);
}
const clients: Client[] = [];

// A small recent diagnostic history survives attaching after startup, never on disk.
const diagnostics: Extract<HostToClient, { t: "log" }>[] = [];

function clientBacklog(c: Client): number {
	return c.sock.writableLength + (c.largeWrite?.queuedBytes ?? 0);
}

/** A snapshot is one JSONL record, not a backlog. Stream large records without interleaving later writes. */
function writeClient(c: Client, line: string, encodedBytes?: number): boolean {
	if (c.sock.destroyed || c.deliveryGap) return false;
	const bytes = encodedBytes ?? Buffer.byteLength(line);
	const active = c.largeWrite;
	// Leave room for handshake diagnostics even when the snapshot itself nearly fills the budget.
	if (!active && bytes > MAX_INLINE_BYTES) {
		c.largeWrite = { data: Buffer.from(line), offset: 0, following: [], queuedBytes: 0 };
		if (!c.drainPending) drainLargeWrite(c);
		return !c.drainPending;
	}
	if (clientBacklog(c) + bytes > MAX_CLIENT_PENDING_BYTES) {
		c.deliveryGap = true;
		deliveryGaps++;
		c.sock.destroy();
		return false;
	}
	if (active) {
		active.following.push(line);
		active.queuedBytes += bytes;
		return false;
	}
	// net.Socket counts string code units in writableLength, not their encoded size.
	return writeSocket(c, line.length === bytes ? line : Buffer.from(line));
}

function drainLargeWrite(c: Client): void {
	const active = c.largeWrite!;
	while (active.offset < active.data.length) {
		const chunk = active.data.subarray(active.offset, active.offset + 256 * 1024);
		active.offset += chunk.length;
		if (!writeSocket(c, chunk)) return;
	}
	c.largeWrite = undefined;
	for (const line of active.following) writeClient(c, line);
}

/** A false return means the socket accepted the bytes. Resume at the next byte on drain. */
function writeSocket(c: Client, data: string | Buffer): boolean {
	const accepted = c.sock.write(data);
	socketPendingHighWaterBytes = Math.max(socketPendingHighWaterBytes, c.sock.writableLength);
	if (accepted || c.drainPending) return accepted;
	c.drainPending = true;
	const work = getScaleWork();
	const started = work ? performance.now() : 0;
	c.sock.once("drain", () => {
		c.drainPending = false;
		if (work) {
			work.socketDrains++;
			recordScaleTiming(work, "hostSocketDrain", performance.now() - started);
		}
		if (c.sock.destroyed) return;
		if (c.largeWrite) drainLargeWrite(c);
		if (c.traceGap === "pending") reportTraceGap(c);
		drainTrace(c);
	});
	return false;
}

function log(...parts: unknown[]): void {
	const message = `[${new Date().toISOString()}] ${parts.map(p => (typeof p === "string" ? p : JSON.stringify(p))).join(" ")}`;
	const entry = { t: "log", sessionId: args.id, message } satisfies HostToClient;
	diagnostics.push(entry);
	if (diagnostics.length > 200) diagnostics.shift();
	let line: string | undefined;
	for (const c of clients) {
		if (c.snapshotSent && !c.sock.destroyed) writeClient(c, line ??= `${JSON.stringify(entry)}\n`);
	}
}

/** Only pass fixed reasons and optional projected event identity, never raw payloads or errors. */
function debugEvent(reason: string, event?: OmpFrame): void {
	let line: string | undefined;
	for (const c of clients) {
		if (!c.helloed || !c.debug || c.sock.destroyed) continue;
		line ??= `${JSON.stringify({ t: "log", level: "debug", sessionId: args.id, message: `[event-drop] host ${reason}${event ? ` ${diagnosticEvent(args.id, event)}` : ""}` } satisfies HostToClient)}\n`;
		writeClient(c, line);
	}
}

process.on("uncaughtException", err => log("uncaught", String(err?.stack ?? err)));
process.on("unhandledRejection", err => log("unhandled", String(err)));
process.on("SIGHUP", () => log("SIGHUP ignored"));
process.on("SIGTERM", () => void stop("SIGTERM"));
process.on("SIGINT", () => void stop("SIGINT"));

// ---------- meta ----------
const IS_WINDOWS = process.platform === "win32";
/** Windows uses a named pipe with a fresh random name per start (clients read it from meta.socket, so
 * other users can neither guess nor squat it); elsewhere a Unix socket, falling back to a private tmp
 * folder when the state dir would exceed the ~104-byte sun_path limit. Throws when that folder isn't safe to use. */
function computeSocketPath(): string {
	if (IS_WINDOWS) return randomPipeName(`omp-pilot-${args.id}`);
	const preferred = path.join(dir, "s.sock");
	if (Buffer.byteLength(preferred) < 100) return preferred;
	return path.join(privateSocketDir(), `${args.id}.sock`);
}
/** Why the host can't start (reported in meta, then it exits). */
let startupError: string | undefined;
let socketPath = "";
try {
	socketPath = computeSocketPath();
} catch (err) {
	startupError = err instanceof Error ? err.message : String(err);
}
const previous = readJson<SessionMeta>(metaPath);
// Restarting an opted-in session must not re-enable legacy checkpoint file writes.
args.reviewRestore = previous?.reviewRestore === true || (args.reviewRestore === true && recordedRestorePlatformSupported);
/** A crashed turn may have performed side effects; only an explicit user action may restart it. */
const crashedMidTurn = !!previous && settleDeadHost(previous, false).exitReason === HOST_CRASHED;
const meta: SessionMeta = {
	id: args.id,
	parentSessionId: args.forkFrom?.sessionId ?? previous?.parentSessionId,
	cwd: args.cwd,
	reviewRestore: args.reviewRestore === true || undefined,
	title: args.title || previous?.title || "New session",
	status: "starting",
	pid: process.pid,
	hostProcess: processStamp(),
	ompDescendantsUnknown: previous?.ompDescendantsUnknown === true || (IS_WINDOWS && previous !== undefined && previous.ompDescendantsUnknown !== false)
		|| (args.reviewRestore === true && !!previous?.ompPid && pidAlive(previous.ompPid)),
	socket: socketPath,
	createdAt: previous?.createdAt ?? Date.now(),
	// Confirm zero from the transcripts rather than inheriting it after a restart.
	cost: previous?.cost === 0 ? undefined : previous?.cost,
	updatedAt: Date.now(),
	ompSessionFile: args.resume ?? previous?.ompSessionFile,
	ompSessionFiles: previous?.ompSessionFiles,
	hostVersion: args.hostVersion,
	hostPath: path.resolve(process.argv[1]),
	launchedBy: args.launchedBy,
	userActiveAt: previous?.userActiveAt,
	lastFailure: previous?.lastFailure,
	changedFiles: 0,
};

function readJson<T>(file: string): T | undefined {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as T;
	} catch {
		return undefined;
	}
}

function rec(v: unknown): Record<string, unknown> | undefined {
	// Plain JSON object from omp frames; arrays/primitives excluded.
	return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}
function str(v: unknown): string | undefined {
	return typeof v === "string" ? v : undefined;
}
function modelLabel(model: unknown): string | undefined {
	const m = rec(model);
	const provider = str(m?.provider);
	const id = str(m?.id);
	return provider && id ? `${provider}/${id}` : undefined;
}

const META_WRITE_DELAY_MS = 150;
let metaTimer: NodeJS.Timeout | undefined;
let costOnFlush = false;
/** `activity: false` for presence-only changes (who is attached): they must not look like the session did something. */
function saveMeta(now = false, activity = true): void {
	if (activity) meta.updatedAt = Date.now();
	if (now) {
		clearTimeout(metaTimer);
		writeMeta();
		if (costOnFlush) saveMeta(false, false);
	} else metaTimer ??= setTimeout(flushMeta, META_WRITE_DELAY_MS);
}

async function flushMeta(): Promise<void> {
	// Keep this flush armed while reading so the cost publication joins it, even on a slow disk.
	const pending = metaTimer;
	while (costOnFlush) {
		costOnFlush = false;
		await refreshCost();
		if (metaTimer !== pending) return; // Forced persistence or a new turn superseded us.
	}
	writeMeta();
}

function writeMeta(): void {
	metaTimer = undefined;
	if (meta.status === "stopped" && meta.exitReason && meta.exitReason !== "stopped" && meta.exitReason !== "exited") {
		meta.lastFailure = { reason: meta.exitReason, code: meta.exitCode ?? null };
	}
	const tmp = `${metaPath}.${process.pid}.tmp`;
	// A failed write (session folder deleted, disk full) must not throw out of shutdown and wedge the host.
	try {
		fs.writeFileSync(tmp, JSON.stringify(meta, null, 1));
		fs.renameSync(tmp, metaPath);
	} catch (err) {
		log("meta write failed", String(err));
	}
}

function publishMeta(activity = true): void {
	saveMeta(false, activity);
	broadcast({ t: "meta", meta });
}

function setAwaitingAsyncWork(awaiting: boolean): boolean {
	if (awaiting === (meta.awaitingAsyncWork === true)) return false;
	if (awaiting) meta.awaitingAsyncWork = true;
	else delete meta.awaitingAsyncWork;
	return true;
}

// ---------- transcript mirror ----------
let messages: unknown[] = [];
/** Client `bash` requests in flight (rewritten id → command), recorded into the mirror on response. */
const pendingBash = new Map<string, string>();
/** Keep the origin through delayed RPC admissions, including a conversation change or client disconnect. */
const pendingSubagentSteering = new Map<string, { sessionId: string; subagentId: string; agent?: string; text: string }>();
let rpcCorrelationSequence = 0;
/** Client `set_model` requests in flight (rewritten id → `provider/modelId`), persisted for resume on success. */
const pendingModel = new Map<string, string>();
const pendingThinking = new Map<string, { level: string; generation: number }>();
const CONTEXT_OPERATION_KINDS = ["manualCompactionPending", "autoCompactionPending"] as const;
type ContextOperationKind = typeof CONTEXT_OPERATION_KINDS[number];
interface ContextOperation {
	kind: ContextOperationKind;
	generation: number;
	sessionId: string;
	enabled?: boolean;
}
const pendingContextOperations = new Map<string, ContextOperation>();
const activeCompactionReceipts = new Set<"manual" | "auto">();
let compactionReceiptRevision = 0;
let inflight: TranscriptInflight = null;
const running = new Map<string, RunningTool>();
const pendingUi: UiRequest[] = [];
let commands: unknown[] = [];
let state: Record<string, unknown> | null = null;
let agentActive = false;
let sessionSettled = false;
/** True only after an acknowledgement that proves the prompt passed admission. */
const promptAdmissions = new Map<string, boolean>();
let activityRevision = 0;
let supportsBashExcludeFromContext = false;
let initialized = false;
let policyChanging = false;
const changes: FileChange[] = [];
let presentation = emptyPresentation();
const messageNamespace = crypto.randomUUID();
const transcriptPages = new TranscriptPageIndex(messageNamespace);
const indexSubagent: NonNullable<ConstructorParameters<typeof SubagentPresentationStore>[1]> = (frame, rows) => {
	if (rows) transcriptPages.updateSubagent(frame, rows);
	else transcriptPages.replaceSubagent(frame);
};
let subagents = new SubagentPresentationStore([], indexSubagent);
let transcriptWatermark = 0;
let subagentReceipt = 0;
const rootToolPlacements = new Map<string, SubagentPlacement>();
const rootToolOwners = new Set<string>();
const childSnapshots = new Map<string, OmpFrame>();
const rootStreamAttempts = new Map<string, { attempt: number; abandoned?: string[] }>();
type ChildStream = { identity: unknown; wireIdentity: unknown; attempt: number };
const childStreams = new Map<string, ChildStream>();
const settledChildStreams = new Map<string, Map<unknown, ChildStream>>();
let settledChildStreamEntries = 0;
let runtimeEvents = new RuntimeEventStore();
const completedMessages = new Set<string>();
let retryAssistantIndex: number | undefined;
let activeTreeMessageId: string | undefined;
const indexRoot = (index: number, value: unknown) => transcriptPages.updateRoot(index, value);
const indexRuntime = (frame: OmpFrame, before?: OmpFrame) => transcriptPages.updateRuntime(frame, messages.length, ++subagentReceipt, before);
let transcriptOutput = new TranscriptOutput(messageNamespace);
interface VoiceRun {
	segment?: string;
	nativeId?: string;
	starting?: boolean;
	stopping?: boolean;
	errorPhase?: boolean;
	ended?: "failed" | "clean";
	deferredEnd?: OmpFrame;
}
let voiceRun: VoiceRun | undefined;
let voiceNeedsStart = false;
const retiredVoiceIds = new Set<string>();
const pendingVoiceStarts = new Map<string, VoiceRun>();
const pendingVoiceStops = new Map<string, VoiceRun>();
let voiceSequence = 0;
let bindingGeneration = 0;
let btwRevision = 0;
const btwRevisions = new Map<string, number>();
let btwHistoryFailure: string | undefined;
const retainedNotifications = new Set<string>();
const endedTools = new Set<string>();

function rootToolCallId(value: unknown): string {
	const block = rec(value);
	return block?.type === "toolCall" ? str(block.id) ?? "" : "";
}

function indexRootToolOwners(value: unknown): void {
	const message = rec(value);
	if (message?.role === "toolResult") {
		const id = str(message.toolCallId);
		if (id) rootToolOwners.add(id);
	} else if (message?.role === "assistant" && message.display !== false) {
		for (const block of Array.isArray(message.content) ? message.content : [message.content]) {
			const id = rootToolCallId(block);
			if (id) rootToolOwners.add(id);
		}
	}
}

/** A detached card keeps the first receipt even when its retained frame is coalesced. */
function stampRootTool(frame: OmpFrame): OmpFrame {
	const id = str(frame.toolCallId) ?? "";
	let placement = rootToolPlacements.get(id);
	if (!placement && id && !endedTools.has(id) && !rootToolOwners.has(id)) {
		const message = rec(inflight?.message);
		const attached = message?.role === "assistant" && message.display !== false &&
			(Array.isArray(message.content) ? message.content.some(block => rootToolCallId(block) === id) : rootToolCallId(message.content) === id);
		if (!attached) rootToolPlacements.set(id, placement = { transcriptIndex: messages.length, receipt: ++subagentReceipt });
	}
	if (placement) return { ...frame, pilotPlacement: placement };
	if (!Object.hasOwn(frame, "pilotPlacement")) return frame;
	const { pilotPlacement: _placement, ...attached } = frame;
	return attached;
}

/** History merges are the only time the retained root boundary coordinates change. */
function mergeHostHistory(history: unknown[]): boolean {
	const previousLength = messages.length;
	const previousTreeMessageId = meta.activeTreeEntry?.messageId;
	const historyStarted = startScaleTiming();
	let rebaseRoot: ((index: number) => number) | undefined;
	try {
		const merged = mergeRetainedHistory(history, messages, indexRootToolOwners);
		messages = merged.messages;
		placeActiveTreeMarker();
		if (initialized && previousTreeMessageId !== meta.activeTreeEntry?.messageId) publishMeta();
		transcriptPages.rebuildRoot(messages);
		rebaseRoot = merged.rebase;
	} finally {
		finishScaleTiming("hostRootHistoryMerge", historyStarted);
	}
	const rebase = rebaseRoot;
	if (rebase && retryAssistantIndex !== undefined) retryAssistantIndex = rebase(retryAssistantIndex);
	if (!rebase) return messages.length !== previousLength;
	if (inflight) inflight = { ...inflight, message: rebasePilotPlacement(inflight.message, rebase) };
	for (const [id, placement] of rootToolPlacements) rootToolPlacements.set(id, rebasePlacement(placement, rebase));
	for (const tool of running.values()) if (tool.preview) tool.preview = rebasePilotPlacement(tool.preview, rebase);
	const runtimeStarted = startScaleTiming();
	try {
		const runtimeBefore = runtimeEvents.capture();
		const scaleWork = getScaleWork();
		if (scaleWork) scaleWork.runtimeVisited += 2 * runtimeBefore.length;
		const runtimeAfter = runtimeBefore.map(event => rebasePilotPlacement(event, rebase));
		runtimeEvents = new RuntimeEventStore(runtimeAfter);
		transcriptPages.rebaseRuntime(runtimeBefore, runtimeAfter, rebase);
	} finally {
		finishScaleTiming("hostRuntimeRebase", runtimeStarted);
	}
	const childStarted = startScaleTiming();
	try {
		subagents.rebasePlacements(rebase);
	} finally {
		finishScaleTiming("hostChildRebase", childStarted);
	}
	return true;
}

function publishHistoryReset(reason: "history" | "binding" | "stopped" = "history", resetState = state): void {
	const startedAt = startScaleTiming();
	try {
		if (reason !== "binding") transcriptPages.invalidate();
		const stopped = reason === "stopped";
		const control = { t: "reset" as const, state: resetState, inflight: stopped ? null : inflight, runningTools: stopped ? [] : [...running.values()], presentation, conversationId };
		let paged: string | undefined;
		let legacy: string | undefined;
		for (const c of clients) {
			if (!c.helloed || c.sock.destroyed) continue;
			if (c.pagedTranscript) {
				paged ??= `${JSON.stringify({ ...control, messages: [], subagents: [], pendingUi, transcriptPage: buildTranscriptPage(null, undefined, undefined, !stopped) } satisfies HostToClient)}\n`;
				writeClient(c, paged);
			} else if (reason !== "binding") {
				legacy ??= `${JSON.stringify({ ...control, messages, subagents: stopped ? [] : subagents.capture(), runtimeEvents: stopped ? undefined : runtimeEvents.capture() } satisfies HostToClient)}\n`;
				writeClient(c, legacy);
			}
		}
	} finally {
		finishScaleTiming("hostHistoryReset", startedAt);
	}
}

function appendRoot(value: unknown): void {
	const index = messages.length;
	messages.push(value);
	indexRoot(index, value);
}

function retainOutput(frame: OmpFrame): void {
	const startedAt = startScaleTiming();
	try {
		retainHostRow(messages, frame, indexRoot);
		runtimeEvents.retain(frame, indexRuntime);
	} finally {
		finishScaleTiming("hostEventRetention", startedAt);
	}
}

function publishTranscript(frame: { type: "message_end"; messageId: string; message: unknown } | undefined, sessionId = conversationId): void {
	if (!frame || sessionId !== conversationId) return;
	completedMessages.add(frame.messageId);
	retainOutput(frame);
	broadcast({ t: "event", ev: frame });
}

function steeringReceiptsPath(sessionId: string): string {
	const key = crypto.createHash("sha256").update(sessionId).digest("hex");
	return path.join(dir, `steering-${key}.jsonl`);
}

let subagentRevision = 0;
const subagentRevisions = new Map<string, number>();
let conversationId: string | undefined;
let subtaskRosterTimer: NodeJS.Timeout | undefined;

function subtaskStatus(payload: Record<string, unknown> | undefined): string | undefined {
	const status = rec(payload?.progress)?.status;
	if (status === "completed" || status === "failed" || status === "aborted") return status;
	if (payload?.registryInactive === true) return "registry-absent";
	if (status === "running" || status === "pending") return status;
	return undefined;
}

function subtaskLogFields(payload: Record<string, unknown>, status: string) {
	const progress = rec(payload.progress);
	const active = status === "running" || status === "pending";
	const streaming = rec(progress?.streaming);
	const duration = (active ? undefined : rec(payload.result)?.durationMs) ?? progress?.durationMs;
	return {
		id: payload.id,
		agent: typeof payload.agent === "string" ? payload.agent : typeof progress?.agent === "string" ? progress.agent : null,
		status,
		durationMs: typeof duration === "number" && Number.isFinite(duration) && duration >= 0 ? duration : null,
		currentTool: !active ? null : typeof progress?.currentTool === "string" ? progress.currentTool : streaming?.kind === "call" && typeof streaming.tool === "string" ? streaming.tool : null,
		parentToolCallId: typeof payload.parentToolCallId === "string" && payload.parentToolCallId ? payload.parentToolCallId : null,
		parentAgentId: typeof payload.parentAgentId === "string" && payload.parentAgentId ? payload.parentAgentId : null,
		detached: typeof payload.detached === "boolean" ? payload.detached : null,
	};
}

function logSubtaskTransition(previous: OmpFrame | undefined, next: OmpFrame | undefined): boolean {
	if (previous === next) return false;
	const payload = rec(next?.payload);
	const status = subtaskStatus(payload);
	const previousStatus = subtaskStatus(rec(previous?.payload));
	if (!payload || !status || status === previousStatus) return false;
	log("[subtask] status", { previousStatus: previousStatus ?? null, ...subtaskLogFields(payload, status) });
	return true;
}

function logSubtaskRoster(reason: "periodic" | "inactive"): void {
	log("[subtask] roster", { reason, tasks: Array.from(subagents.values(), frame => {
		const payload = rec(frame.payload)!;
		return subtaskLogFields(payload, subtaskStatus(payload) ?? "unknown");
	}) });
}

function stopSubtaskRosterLog(): void {
	clearInterval(subtaskRosterTimer);
	subtaskRosterTimer = undefined;
}

function syncSubtaskRosterLog(): void {
	const active = Array.from(subagents.values()).some(frame => {
		const status = subtaskStatus(rec(frame.payload));
		return status === "running" || status === "pending";
	});
	if (active) {
		subtaskRosterTimer ??= setInterval(() => logSubtaskRoster("periodic"), 5000).unref();
	} else if (subtaskRosterTimer) {
		stopSubtaskRosterLog();
		logSubtaskRoster("inactive");
	}
}

const userTitlesPath = path.join(dir, "user-titles.json");
const userTitles = readJson<Record<string, string>>(userTitlesPath) ?? {};
const presentationToken = crypto.randomBytes(24).toString("hex");
let userTitle = !!args.title || !!(previous?.ompSessionId && typeof userTitles[previous.ompSessionId] === "string");
let runtimeTitle = false;
/** Events after a session command's response belong to the new conversation, even before get_state resolves its ID. */
let transitionFrames: OmpFrame[] | undefined;
function clearActiveTreeEntry(): boolean {
	activeTreeMessageId = undefined;
	if (!meta.activeTreeEntry) return false;
	delete meta.activeTreeEntry;
	return true;
}

function placeActiveTreeMarker(): number | undefined {
	const activeTreeEntry = meta.activeTreeEntry;
	if (!activeTreeEntry || activeTreeEntry.entryId === null || !activeTreeMessageId) return;
	const placement = markTreeLeaf(messages, activeTreeEntry, activeTreeMessageId);
	meta.activeTreeEntry = placement.activeTreeEntry;
	return placement.index;
}
async function verifyActiveTreeEntry(current: () => boolean, expected?: string | null): Promise<void> {
	const response = await request({ type: "get_entries" });
	if (!current() || finished || stopping || !response.success) return;
	const leaf = recordedTreeLeaf(response.data);
	if (!leaf || (expected !== undefined && leaf.entryId !== expected)) return;
	meta.activeTreeEntry = { entryId: leaf.entryId };
	activeTreeMessageId = leaf.messageId;
	const index = placeActiveTreeMarker();
	if (index !== undefined) indexRoot(index, messages[index]);
	if (initialized) publishMeta();
}

/** A history refresh is not a conversation replacement, including failed session commands. */
function bindConversation(id: unknown, nextState: typeof state = null): void {
	if (typeof id !== "string") return;
	if (id === conversationId) return;
	childSnapshots.clear();
	const phaseChanged = conversationId !== undefined && setAwaitingAsyncWork(false);
	const treeChanged = clearActiveTreeEntry();
	if (conversationId !== undefined && args.reviewRestore && reviewSupported) recordedReview.invalidate(true);
	bindingGeneration++;
	activeCompactionReceipts.clear();
	resetScaleWork();
	btwRevisions.clear();
	btwHistoryFailure = undefined;
	if (voiceRun?.nativeId) retiredVoiceIds.add(voiceRun.nativeId);
	voiceNeedsStart ||= voiceRun !== undefined;
	if (voiceRun && conversationId === undefined) presentation.voicePhase = null;
	voiceRun = undefined;
	pendingVoiceStarts.clear();
	pendingVoiceStops.clear();
	if (conversationId !== undefined) {
		rootStreamAttempts.clear();
		childStreams.clear();
		settledChildStreams.clear();
		settledChildStreamEntries = 0;
		for (const frame of transcriptOutput.interrupt()) publishTranscript(frame);
		transcriptOutput = new TranscriptOutput(`${messageNamespace}:${crypto.randomUUID()}`);
		retainedNotifications.clear();
		messages = [];
		retryAssistantIndex = undefined;
		runtimeEvents = new RuntimeEventStore();
		transcriptPages.clear();
		completedMessages.clear();
		inflight = null;
		running.clear();
		endedTools.clear();
		rootToolPlacements.clear();
		rootToolOwners.clear();
		presentation = emptyPresentation();
		stopSubtaskRosterLog();
		subagents = new SubagentPresentationStore([], indexSubagent);
		subagentReceipt = 0;
		subagentRevisions.clear();
		subagentRevision++;
		userTitle = typeof userTitles[id] === "string";
		runtimeTitle = false;
		meta.title = userTitle ? userTitles[id] : "New session";
	}
	conversationId = id;
	for (const line of safeRead(steeringReceiptsPath(id)).split("\n")) {
		if (!line) continue;
		const message = parseTranscriptLine(line);
		if (message?.role !== "custom" || message.customType !== SUBAGENT_STEERING_TYPE || typeof message.messageId !== "string") continue;
		completedMessages.add(message.messageId);
		appendRoot(message);
	}
	if (initialized) scheduleCost();
	if (conversationId && typeof userTitles[conversationId] === "string") {
		userTitle = true;
		meta.title = userTitles[conversationId];
	}
	if (args.title && !initialized) {
		userTitle = true;
		meta.title = args.title;
		if (userTitles[id] !== args.title) persistUserTitle(args.title);
	}
	if (phaseChanged || treeChanged) publishMeta();
	if (initialized) publishHistoryReset("binding", nextState);
}

function persistUserTitle(title: string): void {
	if (!conversationId) return;
	userTitles[conversationId] = title;
	const temporary = `${userTitlesPath}.${process.pid}.tmp`;
	fs.writeFileSync(temporary, JSON.stringify(userTitles), { mode: 0o600 });
	fs.renameSync(temporary, userTitlesPath);
}
const changesPath = path.join(dir, "changes.jsonl");

// ---------- cost ----------
// meta.cost and task costs come from the session's transcripts (main agent, subagents, side calls;
// src/shared/cost.ts): the numbers the VS Code dashboard shows too.
const usage = new TranscriptUsage();
const responses = new TranscriptResponses();
let responseSummary = summarizeResponseUsage([]);
let responseRefresh: Promise<void> | undefined;

/** Refresh independently of billed cost: free calls and missing usage still count as responses. */
function refreshResponseUsage(): Promise<void> {
	responseRefresh ??= (async () => {
		for (;;) {
			const files = sessionTranscripts(meta);
			const summary = await responses.summary(files);
			if (JSON.stringify(files) !== JSON.stringify(sessionTranscripts(meta))) continue;
			if (JSON.stringify(summary) !== JSON.stringify(responseSummary)) {
				responseSummary = summary;
				if (state) {
					state = { ...state, responseUsage: summary };
					broadcast({ t: "state", state });
				}
			}
			return;
		}
	})().finally(() => { responseRefresh = undefined; });
	return responseRefresh;
}
let costTimer: NodeJS.Timeout | undefined;
let costRead: Promise<void> | undefined;
let costDirty = false;

/** Cost of every transcript this session used. */
async function sessionCost(): Promise<number> {
	return totalCost(await usage.records(sessionTranscripts(meta)));
}

function scheduleCost(settled = false): void {
	clearTimeout(costTimer);
	// The caller publishes metadata in the same turn. Use its existing deadline, not a second timer.
	if (settled) costOnFlush = true;
	if (!costOnFlush) costTimer = setTimeout(refreshCost, 500).unref();
}

function refreshCost(): Promise<void> {
	// A read already in flight may have scanned the transcript before the final message landed.
	costDirty = true;
	costRead ??= (async () => {
		while (costDirty && !finished) {
			costDirty = false;
			void refreshResponseUsage().catch(err => log("response usage", String(err)));
			try {
				const cost = await usage.estimate(sessionTranscripts(meta));
				if (finished || costDirty || cost === meta.cost) continue;
				meta.cost = cost;
				// Not activity: the turn that caused it already stamped updatedAt.
				publishMeta(false);
			} catch (err) {
				log("cost", String(err));
			}
		}
	})().finally(() => { costRead = undefined; });
	return costRead;
}

/** omp now writes `file` (new/switched/forked session, or a sibling file): the previous one still counts for the cost. */
function setSessionFile(file: string | undefined): void {
	if (!file || file === meta.ompSessionFile) return;
	if (clearActiveTreeEntry() && initialized) publishMeta();
	if (meta.ompSessionFile) meta.ompSessionFiles = [...new Set([...(meta.ompSessionFiles ?? []), meta.ompSessionFile])].filter(f => f !== file);
	meta.ompSessionFile = file;
}

// ---------- task queue ----------
// The runner (queue-runner.ts) owns queue.json, dispatch, per-task options, and concurrency slots.
const queueRunner = new QueueRunner(args.id, path.join(dir, "queue.json"), {
	get inputLimit() { return inputLimit; },
	sendOmp: cmd => {
		const error = sendOmp(cmd);
		if (error) throw new Error(error);
	},
	log,
	request,
	sessionCost,
	idle: () => initialized && sessionSettled && promptAdmissions.size === 0 && !agentActive && pendingUi.length === 0 && !recordedReview.applying && dispatchProblem() === undefined,
	setBusy: busy => {
		agentActive = busy;
		recomputeStatus();
	},
	sessionReset: async () => {
		await resync();
		refreshState();
	},
	notice: addNotice,
	changed: (queue, summary) => {
		meta.queue = queueRunner.snapshotQueue === null ? undefined : summary;
		meta.queueError = queueRunner.queueError;
		broadcast({ t: "queue", queue: queueRunner.snapshotQueue });
		publishMeta();
	},
});
for (const line of safeRead(changesPath).split("\n")) {
	if (!line) continue;
	try {
		changes.push(JSON.parse(line) as FileChange);
	} catch {
		/* ignore torn line */
	}
}
const touched = new Set(changes.flatMap(c => c.files.map(f => f.path)));
meta.changedFiles = touched.size;

function safeRead(file: string): string {
	try {
		return fs.readFileSync(file, "utf8");
	} catch {
		return "";
	}
}

function recomputeStatus({ publish = true, phaseChanged = false } = {}): void {
	if (meta.status === "stopped") return;
	if (!initialized) return;
	const next = pendingUi.length > 0 ? "waiting" : agentActive || state?.isCompacting === true ? "working" : "idle";
	if (next !== meta.status || phaseChanged) {
		meta.status = next;
		if (publish) {
			// prompt_result and session_settled can publish idle before get_state returns.
			if (next === "idle" && sessionSettled) scheduleCost(true);
			else if (costOnFlush || costRead) {
				// A new turn or question must not wait behind the previous turn's transcript I/O.
				clearTimeout(metaTimer);
				metaTimer = undefined;
				costOnFlush = false;
				scheduleCost();
			}
			publishMeta();
		}
	}
}

// ---------- blobs / file snapshots ----------
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
const beforeSnapshots = new Map<string, Map<string, string | null>>();

function storeBlob(content: Buffer): string {
	const hash = crypto.createHash("sha1").update(content).digest("hex");
	const file = blobPath(args.id, hash);
	if (!fs.existsSync(file)) fs.writeFileSync(file, content);
	return hash;
}

/** Hash of current file content; null when absent; undefined when unreadable/too large. */
function snapshotFile(file: string): string | null | undefined {
	const startedAt = startScaleTiming();
	try {
		const st = fs.statSync(file);
		if (!st.isFile() || st.size > MAX_SNAPSHOT_BYTES) return undefined;
		const content = fs.readFileSync(file);
		return content.length === 0 ? EMPTY_BLOB : storeBlob(content);
	} catch (err) {
		return rec(err)?.code === "ENOENT" ? null : undefined;
	} finally {
		finishScaleTiming("hostToolFileSnapshot", startedAt);
	}
}

function resolvePath(p: string): string {
	const expanded = p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
	return path.resolve(args.cwd, expanded);
}

function candidatePaths(toolArgs: unknown): string[] {
	const out = new Set<string>();
	const record = rec(toolArgs) ?? {};
	for (const key of ["path", "file", "file_path", "notebook_path", "notebook"]) {
		const value = record[key];
		if (typeof value === "string" && value && !value.includes("://")) out.add(resolvePath(value));
	}
	if (Array.isArray(record.paths)) {
		for (const value of record.paths) if (typeof value === "string" && !value.includes("://")) out.add(resolvePath(value));
	}
	const input = record.input ?? record.patch;
	if (typeof input === "string") {
		for (const m of input.matchAll(/^\[([^\]\n#]+)#[0-9A-Za-z]{2,8}\]/gm)) out.add(resolvePath(m[1].trim()));
		for (const m of input.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) out.add(resolvePath(m[1].trim()));
		for (const m of input.matchAll(/^\*\*\* Move to: (.+)$/gm)) out.add(resolvePath(m[1].trim()));
		for (const m of input.matchAll(/^MV\s+"?([^"\n]+)"?\s*$/gm)) out.add(resolvePath(m[1].trim()));
	}
	return [...out];
}

function detailPaths(details: unknown): { paths: string[]; oldText: Map<string, string> } {
	const paths = new Set<string>();
	const oldText = new Map<string, string>();
	const visit = (d: unknown) => {
		const r = rec(d);
		if (!r) return;
		for (const key of ["path", "sourcePath", "resolvedPath", "move"]) {
			const v = r[key];
			if (typeof v === "string" && v && !v.includes("://")) paths.add(resolvePath(v));
		}
		if (typeof r.path === "string" && !r.path.includes("://") && typeof r.oldText === "string") oldText.set(resolvePath(r.sourcePath && typeof r.sourcePath === "string" ? r.sourcePath : r.path), r.oldText);
		if (Array.isArray(r.perFileResults)) for (const f of r.perFileResults) visit(f);
	};
	visit(details);
	return { paths: [...paths], oldText };
}

/**
 * Takes "before" snapshots for a mutating tool call. Called when the assistant message that
 * contains the call ends (omp runs tools only after that), and again at tool_execution_start as a
 * fallback; the first snapshot wins, so a fast tool can't race the host into a stale "before".
 */
function onToolStart(toolCallId: string, toolName: string, toolArgs: unknown): void {
	if (!EDIT_TOOLS[toolName] || beforeSnapshots.has(toolCallId)) return;
	const snaps = new Map<string, string | null>();
	for (const p of candidatePaths(toolArgs)) {
		const h = snapshotFile(p);
		if (h !== undefined) snaps.set(p, h);
	}
	beforeSnapshots.set(toolCallId, snaps);
}

function onToolEnd(toolCallId: string, toolName: string, result: unknown): void {
	if (!EDIT_TOOLS[toolName]) return;
	// Device writes carry inner tool details, not filesystem edits at those reported paths.
	if (toolName === "write" && rec(rec(result)?.details)?.xdev) { beforeSnapshots.delete(toolCallId); return; }
	const snaps = beforeSnapshots.get(toolCallId) ?? new Map<string, string | null>();
	beforeSnapshots.delete(toolCallId);
	const details = rec(result)?.details;
	const fromDetails = detailPaths(details);
	const all = new Set([...snaps.keys(), ...fromDetails.paths]);
	const files: FileChangeEntry[] = [];
	for (const p of all) {
		// omp's own oldText is authoritative when present; the host snapshot covers everything else.
		const old = fromDetails.oldText.get(p);
		const before = old !== undefined ? (old.length === 0 ? EMPTY_BLOB : storeBlob(Buffer.from(old))) : snaps.get(p);
		const after = snapshotFile(p);
		if (after === undefined || before === undefined || before === after) continue;
		files.push({ path: p, op: before === null ? "create" : after === null ? "delete" : "update", before, after });
	}
	if (files.length === 0) return;
	const change: FileChange = { toolCallId, toolName, timestamp: Date.now(), files };
	changes.push(change);
	fs.appendFileSync(changesPath, `${JSON.stringify(change)}\n`);
	for (const f of files) touched.add(f.path);
	meta.changedFiles = touched.size;
	broadcast({ t: "change", change });
	publishMeta();
}

// ---------- omp child ----------
// The chat panel is an interactive frontend, so goals should keep running between turns as they
// do in the TUI (omp only auto-continues goals for "interactive" by default).
const overlayPath = path.join(dir, "omp-overlay.yml");
fs.writeFileSync(overlayPath, "goal:\n  continuationModes:\n    - interactive\n    - rpc\n");
let forkSourceId: string | undefined;
if (args.forkFrom) {
	try {
		forkSourceId = validateForkLaunch(args.id, args.forkFrom, args.ompArgs);
	} catch (error) {
		startupError ??= error instanceof Error ? error.message : String(error);
	}
} else if (meta.parentSessionId && !meta.ompSessionFile) {
	startupError ??= "This fork never recorded its own OMP transcript. Start a new fork from the original conversation.";
}
// Archived transcripts are restored before launch; a failed resume must never start a new conversation.
const resume = meta.ompSessionFile ? prepareResume(meta.ompSessionFile) : undefined;
let resumeNotice: { level: "info"; message: string } | undefined;
if (resume?.kind === "restored") {
	meta.ompSessionFile = resume.file;
	resumeNotice = { level: "info", message: `Restored the omp transcript from omp's archive (${resume.archive}).` };
} else if (resume?.kind === "missing") {
	startupError ??= `Could not resume the omp transcript ${resume.file}: ${resume.reason}. No new conversation was started.`;
}
if (resumeNotice) log("resume", resumeNotice.message);
const ompArgv = [
	"--mode",
	"rpc-ui",
	"--cwd",
	args.cwd,
	"--config",
	overlayPath,
	...(args.forkFrom ? ["--fork", args.forkFrom.file] : resume && resume.kind !== "missing" ? ["--resume", resume.file] : []),
	// Pilot owns only this session's native approval setting; never answer approval dialogs.
	...withoutApprovalArgs(args.ompArgs),
];
const env = { ...process.env };
env.OMP_PILOT_PRESENTATION_TOKEN = presentationToken;
// Canonical RPC UI emits setTitle only when this native opt-in is enabled.
env.PI_RPC_EMIT_TITLE = "1";
// GUI-launched editors (macOS Dock, Windows Start) often lack the shell PATH that holds omp/bun.
const extraPath = [
	path.join(os.homedir(), ".bun", "bin"),
	path.join(os.homedir(), ".local", "bin"),
	path.join(os.homedir(), ".npm-global", "bin"),
	...(IS_WINDOWS ? [] : ["/opt/homebrew/bin", "/usr/local/bin"]),
];
const pathKey = Object.keys(env).find(k => k.toUpperCase() === "PATH") ?? "PATH";
const currentPath = env[pathKey] ?? "";
env[pathKey] = [...extraPath.filter(p => !currentPath.split(path.delimiter).includes(p) && fs.existsSync(p)), currentPath].filter(Boolean).join(path.delimiter);
delete env.ELECTRON_RUN_AS_NODE;
delete env.VSCODE_IPC_HOOK_CLI;
const requestedMode = permissionModeInArgs(args.ompArgs) ?? readLauncherSettings().mode;
let nativePolicy!: NativePolicy;
try {
	nativePolicy = new NativePolicy(dir, args.cwd, args.id, requestedMode, process.argv[1]);
	Object.assign(env, { OMP_PILOT_POLICY_STATE: nativePolicy.stateFile, OMP_PILOT_POLICY_ACK: nativePolicy.ackFile, OMP_PILOT_POLICY_CONFIG: nativePolicy.configFile });
	meta.permissionState = { status: "initializing", requested: requestedMode, revision: nativePolicy.state.revision };
} catch (error) {
	startupError ??= `OMP policy initialization failed: ${String(error)}`;
}
const fatal = startupError ?? (fs.existsSync(args.cwd) ? undefined : `folder not found: ${args.cwd}`);
if (fatal) {
	log("cannot start:", fatal);
	Object.assign(meta, { status: "stopped", exitCode: 1, exitReason: fatal });
	saveMeta(true);
	process.exit(1);
}
// Per-session skills/tools/MCP toggles (omp: Session Settings) as one more settings overlay.
ompArgv.push(...sessionOverlayArgs(dir, args.omp, args.cwd, env, log));
ompArgv.push(...bridgeOmpArgs(dir, args.cwd, path.join(path.dirname(process.argv[1]), "mcp.js"), process.execPath));
ompArgv.push("--config", nativePolicy!.configFile, "--extension", nativePolicy!.extensionFile);
if (terminalHandoffActive(args.id)) {
	meta.status = "stopped";
	meta.exitReason = "Session reserved for terminal handoff; OMP was not started";
	meta.exitCode = 1;
	saveMeta(true);
	process.exit(1);
}
log("spawn", args.omp, ompArgv);
// npm/bun shims on Windows are .cmd files: started through cmd.exe with every argument escaped.
const target = spawnTarget(args.omp, ompArgv);
let child: ChildProcessWithoutNullStreams;
try {
	child = withWorktreeLaunch(args.cwd, () => {
		const spawned = spawn(target.file, target.args, { cwd: args.cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, windowsVerbatimArguments: target.windowsVerbatimArguments });
		meta.ompPid = spawned.pid;
		meta.ompProcess = spawned.pid === undefined ? undefined : processStamp(spawned.pid);
		meta.ompDescendantsUnknown = meta.ompDescendantsUnknown === true || (IS_WINDOWS && /\.(cmd|bat)$/i.test(args.omp));
		saveMeta(true);
		return spawned;
	});
	releaseWorktreeTicket?.();
} catch (error) {
	meta.status = "stopped";
	meta.exitCode = 1;
	meta.exitReason = `OMP launch refused: ${error instanceof Error ? error.message : String(error)}`;
	saveMeta(true);
	process.exit(1);
}

const versionTarget = spawnTarget(args.omp, ["--version"]);
const { OMP_PILOT_POLICY_STATE: _state, OMP_PILOT_POLICY_ACK: _ack, OMP_PILOT_POLICY_CONFIG: _config, ...versionEnv } = env;
const reviewVersion = spawnSync(versionTarget.file, versionTarget.args, { cwd: args.cwd, env: versionEnv, encoding: "utf8", timeout: 2000, maxBuffer: 4096, windowsHide: true, windowsVerbatimArguments: versionTarget.windowsVerbatimArguments });
const reviewMajor = reviewVersion.status === 0 && /^omp(?:\/| v?)(\d+)\.\d+\.\d+(?:\s|$)/m.exec(reviewVersion.stdout);
reviewSupported = !!reviewMajor && Number(reviewMajor[1]) >= 19;

/** Bound unterminated lines too. Never log the unsanitized continuation of a cut credential. */
const stderrDecoder = new StringDecoder("utf8");
let stderrTail = "";
let stderrTruncated = false;
let lastStderr = "";
let stderrError = "";
let fatalDiagnostic = "";
function safeDiagnostic(line: string): string {
	// The one-shot parent path does not belong in the child's persisted startup errors.
	const redacted = args.forkFrom ? line.replaceAll(args.forkFrom.file, "[fork source]") : line;
	// Strip CSI and ISO 2022 escapes with intermediate bytes before Node's partial terminal filter.
	// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escapes start with ESC or C1 CSI
	const plain = stripVTControlCharacters(redacted.replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|\u001b[ -/]+[0-~]/g, ""));
	// biome-ignore lint/suspicious/noControlCharactersInRegex: preserve word boundaries around tab-separated credentials
	return plain.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
		// A residual terminal byte or an adjacent label must not hide a recognizable credential.
		.replace(/sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}/g, "[REDACTED]")
		.replace(/((?:api[_-]?key|(?:access[_-]?)?token|authorization|password|secret)\s*[=:]\s*)(?:Bearer\s+)?[^\s,;]+/gi, "$1[REDACTED]")
		.replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [REDACTED]").trim().slice(0, 320);
}
function stderrText(text: string, final = false): void {
	let start = 0;
	while (start < text.length || final && stderrTail) {
		const newline = text.indexOf("\n", start);
		const end = newline < 0 ? text.length : newline;
		const limit = start + 4096 - stderrTail.length;
		stderrTail += text.slice(start, Math.min(end, limit));
		stderrTruncated ||= end > limit;
		if (newline < 0 && !final) break;
		const diagnostic = stderrTruncated ? "OMP stderr line exceeded the diagnostic size limit" : safeDiagnostic(stderrTail);
		stderrTail = "";
		stderrTruncated = false;
		if (diagnostic) {
			log("omp stderr", diagnostic);
			lastStderr = diagnostic;
			if (/\bRPC output (?:delivery failed|spool limit)\b/i.test(diagnostic)) fatalDiagnostic = diagnostic;
			else if (/^(?:error|fatal|[A-Za-z]*Error)\b|\b(?:failed|exception):/i.test(diagnostic)) stderrError = diagnostic;
		}
		start = end + 1;
	}
}
child.stderr.on("data", (data: Buffer) => stderrText(stderrDecoder.write(data)));
child.stderr.on("end", () => stderrText(stderrDecoder.end(), true));
child.stdout.on("error", err => failTransport(`stdout error: ${String(err)}`, "stdout"));
child.stderr.on("error", err => log("stderr error", String(err)));
child.on("error", err => {
	log("child error", String(err));
	meta.exitReason ??= `failed to start omp: ${err.message}`;
});
// Stop dispatch immediately, but do not finish or close either output stream here.
let childExited = false;
child.once("exit", () => {
	childExited = true;
	startupDeadline.cancel();
	clearTimeout(stateTimer);
});
// `close`, unlike `exit`, follows EOF on both output streams. Never discard a final response/notice.
child.on("close", (code, signal) => {
	try {
		if (!transportFailed) frameDecoder.end();
	} catch (err) {
		debugEvent("discarded an incomplete OMP frame at end of stream");
		meta.exitReason ??= `OMP transport failed: ${err instanceof Error ? err.message : String(err)}`;
	}
	if (stdinFailure && child.killed && meta.exitReason === undefined) {
		const reason = `OMP transport failed: ${stdinFailure}`;
		addNotice("error", reason);
		finish(code, reason);
		return;
	}
	const diagnostic = fatalDiagnostic || stderrError || (!readySeen ? lastStderr : "");
	const outcome = signal ? `signal ${signal}` : code === 0 ? "exited" : `exit code ${code}`;
	const reason = diagnostic && (code !== 0 || fatalDiagnostic) ? `${outcome}: ${diagnostic}` : outcome;
	const stoppedReason = args.forkFrom && !meta.ompSessionFile
		? `${reason} (could not fork requested conversation)`
		: readySeen ? reason : `${reason} (OMP exited before ready${resume ? "; could not resume requested conversation" : ""})`;
	// Only a terminal RPC failure supersedes an intentional stop, not an earlier recoverable error.
	if (meta.exitReason === "stopped" && fatalDiagnostic) meta.exitReason = stoppedReason;
	finish(code, stoppedReason);
});
child.stdin.on("error", err => failStdin(String(err)));

const frameDecoder = new RpcFrameDecoder();
let transportFailed = false;
let stdinFailure: string | undefined;
let readySeen = false;
let negotiated = false;
let inputLimit = MAX_RPC_FRAME_BYTES;
setScaleWorkEnabled(process.env.OMP_PILOT_SCALE_MEASURE === "1");
function timeoutMs(name: string, fallback: number): number {
	const value = Number(process.env[name]);
	return Number.isSafeInteger(value) && value > 0 && value <= 300000 ? value : fallback;
}
interface Deadline {
	pause(): void;
	resume(): void;
	cancel(): void;
}

/** Human response time is not OMP execution time; retain the remaining monotonic budget. */
function deadline(milliseconds: number, expired: () => void): Deadline {
	let remaining = milliseconds;
	let started = 0;
	let timer: NodeJS.Timeout | undefined;
	let cancelled = false;
	const result: Deadline = {
		pause: () => {
			if (!timer) return;
			clearTimeout(timer);
			timer = undefined;
			remaining = Math.max(0, remaining - (performance.now() - started));
		},
		resume: () => {
			if (cancelled || timer) return;
			started = performance.now();
			timer = setTimeout(() => {
				timer = undefined;
				cancelled = true;
				expired();
			}, remaining);
		},
		cancel: () => {
			cancelled = true;
			clearTimeout(timer);
			timer = undefined;
		},
	};
	result.resume();
	return result;
}

const requestTimeout = timeoutMs("OMP_PILOT_RPC_TIMEOUT_MS", 30000);
const startupDeadline = deadline(timeoutMs("OMP_PILOT_STARTUP_TIMEOUT_MS", 60000), () => failTransport("startup timed out before OMP was ready"));
const startupRequests = new Set<Deadline>();
function updateStartupDeadlines(): void {
	if (initialized || stopping || finished) return;
	const operation = pendingUi.length > 0 ? "pause" : "resume";
	startupDeadline[operation]();
	for (const pending of startupRequests) pending[operation]();
}

function failStdin(detail: string): void {
	if (stopping || finished) return;
	// A dead child can break a pending write before Node reports its exit. Drain stdout
	// and use this reason only if the host has to signal a child that stays alive.
	stdinFailure = `stdin error: ${detail}`;
	void stop(stdinFailure);
}

type TransportSource = "local" | "stdout";
function failTransport(detail: string, source: TransportSource = "local"): void {
	// An RPC rejected during stdin teardown is not a new cause. Corrupt output still is.
	if (transportFailed || finished || ((stdinFailure || childExited || stopping) && source !== "stdout")) return;
	transportFailed = true;
	meta.exitReason ??= `OMP transport failed: ${safeDiagnostic(detail)}`;
	log(meta.exitReason);
	addNotice("error", meta.exitReason);
	void stop("transport failure");
}

function contextOperationKind(cmd: Record<string, unknown>): ContextOperationKind | undefined {
	if (cmd.type === "set_auto_compaction") return "autoCompactionPending";
	if (cmd.type === "compact" || ((cmd.type === "prompt" || cmd.type === "abort_and_prompt") &&
		isManualCompactionPrompt(cmd.message))) return "manualCompactionPending";
}

function contextOperationPending(kind?: ContextOperationKind): boolean {
	for (const operation of pendingContextOperations.values()) {
		if (operation.generation === bindingGeneration && (kind === undefined || kind === operation.kind)) return true;
	}
	return false;
}

function projectContextActivity(next: Record<string, unknown>): Record<string, unknown> {
	for (const kind of CONTEXT_OPERATION_KINDS) {
		if (next.sessionId === conversationId && contextOperationPending(kind)) next[kind] = true;
		else delete next[kind];
	}
	// Nonblocking native compaction can report isCompacting:false in get_state.
	if (next.sessionId === conversationId && activeCompactionReceipts.size) next.contextCompacting = true;
	else delete next.contextCompacting;
	return next;
}

function publishContextPending(): void {
	if (!state) return;
	state = projectContextActivity({ ...state });
	broadcast({ t: "state", state });
}

function contextOperationCurrent(operation: ContextOperation): boolean {
	return operation.generation === bindingGeneration && operation.sessionId === meta.ompSessionId && !stopping && !finished;
}

function finishContextOperation(id: string, operation: ContextOperation, enabled?: boolean): void {
	pendingContextOperations.delete(id);
	if (!contextOperationCurrent(operation)) return;
	if (typeof enabled === "boolean") {
		// Invalidate get_state requests already in flight when OMP confirmed this setting.
		activityRevision++;
		state = { ...state, autoCompactionEnabled: enabled };
	}
	publishContextPending();
}

/** The watchdog provides visibility only. Admission always revalidates the live acknowledgement. */
function dispatchProblem(): string | undefined {
	if (childExited || stopping || finished) return "OMP is stopping";
	if (meta.permissionState?.status !== "ready" || policyChanging) return meta.permissionState?.error ?? "OMP policy is not acknowledged; dispatch is blocked";
	try { nativePolicy.ack(child.pid!, meta.ompSessionId ?? ""); }
	catch (error) {
		policyFailure(error);
		return "OMP policy acknowledgement is missing or stale; dispatch is blocked";
	}
}

function sendOmp(cmd: Record<string, unknown>, delivered?: (error?: Error | null) => void): string | undefined {
	const policySync = cmd.type === "prompt" && cmd.message === `/${POLICY_SYNC_COMMAND}`;
	const unsupportedReply = (cmd.type === "host_tool_result" || cmd.type === "host_uri_result") && cmd.isError === true;
	const control = unsupportedReply || (typeof cmd.type === "string" && (cmd.type.startsWith("get_") || ["abort", "abort_bash", "abort_python", "live_stop", "set_ask_dialog", "negotiate_protocol", "set_subagent_subscription", "extension_ui_response"].includes(cmd.type)));
	if (!control && recordedReview.applying) return "A recorded editor restore is in progress";
	if (!policySync && !control) {
		const blocked = dispatchProblem();
		if (blocked) return blocked;
		if (meta.permissionMode === "plan") {
			const problem = planCommandProblem(cmd);
			if (problem) return problem;
		}
	}
	if (childExited || !child.stdin.writable || child.stdin.destroyed || finished) {
		const error = "OMP is not accepting commands";
		failStdin(error);
		return error;
	}
	const contextKind = contextOperationKind(cmd);
	if (contextKind) {
		if (!initialized || !conversationId || conversationId !== meta.ompSessionId || transitionFrames) return "The active conversation is not ready for context changes";
		if (contextOperationPending(contextKind)) return contextKind === "manualCompactionPending" ? "Compaction is already in progress" : "An auto-compaction change is already pending";
		if (contextKind === "manualCompactionPending" && (activeCompactionReceipts.size || state?.isCompacting === true)) return "Compaction is already in progress";
		if (contextKind === "autoCompactionPending" && typeof state?.autoCompactionEnabled !== "boolean") return "OMP has not reported the auto-compaction setting";
	}
	if (typeof cmd.type === "string" && SESSION_CHANGING[cmd.type] && (contextOperationPending() || activeCompactionReceipts.size || state?.isCompacting === true)) {
		return "Wait for the context change to finish before changing conversations";
	}
	const json = JSON.stringify(cmd);
	if (Buffer.byteLength(json) + 1 > inputLimit) return "OMP command exceeds the physical frame limit";
	if (!policySync && !control) {
		const opaque = typeof cmd.type === "string" && (SESSION_CHANGING[cmd.type] || ["bash", "run_python", "live_start", "live_connect"].includes(cmd.type) || (typeof cmd.message === "string" && /^[!/]/.test(cmd.message.trimStart())));
		if (!recordedReview.invalidate(!!opaque && args.reviewRestore === true && reviewSupported)) return "Could not persist the recorded-review source fence. OMP command was not dispatched.";
	}
	if (!policySync && (cmd.type === "prompt" || cmd.type === "abort_and_prompt") && typeof cmd.id === "string") {
		promptAdmissions.set(cmd.id, false);
		activityRevision++;
		agentActive = true;
		recomputeStatus();
		sessionSettled = false;
	}
	if (typeof cmd.type === "string" && SESSION_CHANGING[cmd.type]) {
		const mode = meta.permissionMode;
		nativePolicy.prepare(mode);
		meta.permissionMode = undefined;
		meta.permissionState = { status: "initializing", requested: mode, revision: nativePolicy.state.revision };
		publishMeta();
	}
	if (typeof cmd.id === "string") {
		if (isVoiceStart(cmd.type) && !voiceRun) {
			voiceRun = { starting: true };
			pendingVoiceStarts.set(cmd.id, voiceRun);
		} else if (cmd.type === "live_stop" && voiceRun) {
			voiceRun.stopping = true;
			pendingVoiceStops.set(cmd.id, voiceRun);
		}
	}
	const line = `${json}\n`;
	if (delivered) child.stdin.write(line, delivered);
	else child.stdin.write(line);
	if (contextKind && conversationId && typeof cmd.id === "string") {
		pendingContextOperations.set(cmd.id, {
			kind: contextKind, generation: bindingGeneration, sessionId: conversationId,
			enabled: typeof cmd.enabled === "boolean" ? cmd.enabled : undefined,
		});
		publishContextPending();
	}
	// Record the call after dispatch. Extension UI replies may contain secret answers.
	traceFrame(cmd.type === "extension_ui_response" ? JSON.stringify({ type: cmd.type, id: cmd.id }) : json);
	return undefined;
}

let hostSeq = 0;
const hostPending = new Map<string, (res: OmpFrame, source: TransportSource) => void>();
/** Apply snapshots inside the response handler, before later events in the same stdout buffer. */
function request(cmd: Record<string, unknown>, apply?: (res: OmpFrame) => void): Promise<OmpFrame> {
	if (finished || stopping) return Promise.resolve({ type: "response", success: false, command: cmd.type, error: "OMP is stopping" });
	const id = `h:${++hostSeq}`;
	const { promise, resolve } = Promise.withResolvers<OmpFrame>();
	const timer = deadline(requestTimeout, () => {
		hostPending.get(id)?.({ type: "response", id, command: cmd.type, success: false, error: "OMP request timed out" }, "local");
		failTransport(`request ${String(cmd.type)} timed out`);
	});
	if (!initialized) {
		startupRequests.add(timer);
		if (pendingUi.length > 0) timer.pause();
	}
	hostPending.set(id, (res, source) => {
		hostPending.delete(id);
		timer.cancel();
		startupRequests.delete(timer);
		try {
			apply?.(res);
		} catch (err) {
			resolve({ type: "response", id, command: cmd.type, success: false, error: String(err) });
			failTransport(`invalid ${String(cmd.type)} response: ${String(err)}`, source);
			return;
		}
		resolve(res);
	});
	const error = sendOmp({ ...cmd, id });
	if (error) hostPending.get(id)?.({ type: "response", id, command: cmd.type, success: false, error }, "local");
	return promise;
}

child.stdout.on("data", (data: Buffer) => {
	if (transportFailed) return; // Continue draining even after a fatal framing failure.
	const work = getScaleWork();
	if (work) work.ompInputBytes += data.length;
	const startedAt = startScaleTiming();
	try {
		frameDecoder.write(data, (frame, encodedBytes) => {
			largestOmpFrameBytes = Math.max(largestOmpFrameBytes, encodedBytes);
			if (work) {
				work.ompInputFrames++;
				const type = frame.type;
				const category = typeof type === "string" && type.startsWith("message_") ? "Message"
					: typeof type === "string" && type.startsWith("tool_") ? "Tool"
					: typeof type === "string" && type.startsWith("subagent_") ? "Subagent"
					: type === "response" ? "Response"
					: ["ready", "agent_start", "agent_end", "agent_pause", "turn_start", "turn_end", "prompt_result", "session_settled"].includes(String(type)) ? "Lifecycle" : "Other";
				const countKey = `omp${category}Frames` as keyof typeof work;
				const bytesKey = `omp${category}Bytes` as keyof typeof work;
				work[countKey] = (Number(work[countKey]) || 0) + 1;
				work[bytesKey] = (Number(work[bytesKey]) || 0) + encodedBytes;
			}
			if (frame.type === "rpc_chunk" || typeof frame.type !== "string") throw new Error("invalid RPC frame type");
			traceFrame(frame as OmpFrame);
			if (!readySeen && frame.type !== "ready") throw new Error("OMP emitted an RPC frame before ready");
			// Route registrations before buffering frames across conversation transitions.
			const registration = frame.type === "notice" ? toolCommandChanges(frame) : undefined;
			if (registration) {
				if (isVSCodeToolRegistration(registration)) {
					log(`${toolCommandSummary(registration)}: ${registration.added.map(toolCommandLabel).join(", ")}`);
					debugEvent("routed a VS Code tool registration notice to host diagnostics instead of the transcript");
					return;
				}
				log(frame.message);
				if (!initialized) {
					debugEvent("routed a startup tool registration notice to host diagnostics instead of the transcript");
					return;
				}
			}
			handleFrame(frame as OmpFrame);
		});
	} catch (err) {
		debugEvent("rejected OMP ingress after a framing or frame-processing error");
		failTransport(err instanceof Error ? err.message : String(err), "stdout");
	} finally {
		finishScaleTiming("hostStdoutIngest", startedAt);
	}
});

const STATE_KEYS = [
	"model",
	"isStreaming",
	"isCompacting",
	"sessionFile",
	"sessionId",
	"sessionName",
	"fastModeEnabled",
	"autoCompactionEnabled",
	"messageCount",
	"queuedMessages",
	"todoPhases",
	"contextUsage",
	"tokensPerSecond",
	"usageLimit",
	"dumpTools",
	"hasPendingAsyncWork",
	"isSettled",
	"configWarnings",
	"effectiveThinkingLevel",
	"resolvedThinkingLevel",
];
function slimState(data: unknown): Record<string, unknown> {
	const src = rec(data) ?? {};
	const out: Record<string, unknown> = {};
	if (Array.isArray(src.dumpTools)) out.toolRegistry = { source: "observed", scope: "current runtime get_state.dumpTools", tools: src.dumpTools };
	if (btwHistoryFailure) out.btwHistoryUnavailable = btwHistoryFailure;
	out.supportsBashExcludeFromContext = supportsBashExcludeFromContext;
	for (const k of STATE_KEYS) if (src[k] !== undefined) out[k] = src[k];
	// get_state wraps the goal in GoalModeState; goal_updated carries the Goal directly.
	out.goal = rec(rec(src.goal)?.goal) ?? null;
	out.responseUsage = responseSummary;
	// OMP get_state.thinkingLevel is effective, not the configured auto selector.
	out.effectiveThinkingLevel = src.effectiveThinkingLevel ?? src.thinkingLevel;
	if ((!state?.sessionId || src.sessionId === state.sessionId) && typeof state?.thinkingLevel === "string") {
		out.thinkingLevel = state.thinkingLevel;
		if (out.resolvedThinkingLevel === undefined) out.resolvedThinkingLevel = state.resolvedThinkingLevel;
	}
	const model = rec(src.model);
	if (model) out.model = { provider: model.provider, id: model.id, name: model.name, contextWindow: model.contextWindow, reasoning: model.reasoning, thinkingDefaultLevel: modelDefaultThinkingLevel(model) };
	return projectContextActivity(out);
}

let stateTimer: NodeJS.Timeout | undefined;
let refreshSubagentRegistry = false;
function refreshState(checkSubagents = false): void {
	if (stopping || finished || (forkSourceId && !state)) return;
	refreshSubagentRegistry ||= checkSubagents;
	stateTimer ??= setTimeout(() => {
		stateTimer = undefined;
		const checkRegistry = refreshSubagentRegistry;
		refreshSubagentRegistry = false;
		const revision = activityRevision;
		const generation = bindingGeneration;
		void request({ type: "get_state" }, res => {
			if (!res.success) return;
			if (revision !== activityRevision || generation !== bindingGeneration) {
				refreshState(checkRegistry);
				return;
			}
			const next = slimState(res.data);
			const quiescent = next.isSettled === true && next.hasPendingAsyncWork === false && next.isStreaming === false && next.isCompacting === false;
			if (quiescent && promptAdmissions.size && conversationId !== undefined && next.sessionId === conversationId) {
				let retired = false;
				for (const [id, acknowledged] of promptAdmissions) {
					if (acknowledged && promptAdmissions.delete(id)) retired = true;
				}
				// Quiescence repairs activity, not the outcome of an individual prompt.
				if (retired) debugEvent("reconciled settled prompt admissions without results from quiescent OMP state");
			}
			bindConversation(next.sessionId, next);
			if (state?.subagentsUnavailable !== undefined) next.subagentsUnavailable = state.subagentsUnavailable;
			if (state?.configWarningsUnavailable !== undefined && next.configWarnings === undefined) next.configWarningsUnavailable = state.configWarningsUnavailable;
			const prevSession = state?.sessionId;
			state = next;
			const wasSettled = sessionSettled;
			sessionSettled = next.isSettled === true && next.hasPendingAsyncWork !== true && promptAdmissions.size === 0;
			if (sessionSettled) setAwaitingAsyncWork(false);
			if (!sessionSettled) agentActive = true;
			else if (next.isStreaming !== true && next.isCompacting !== true) agentActive = false;
			recomputeStatus();
			meta.model = modelLabel(next.model) ?? meta.model;
			setSessionFile(str(next.sessionFile));
			meta.ompSessionId = str(next.sessionId) ?? meta.ompSessionId;
			meta.plan = Array.isArray(next.todoPhases) ? (next.todoPhases as SessionMeta["plan"]) : meta.plan;
			if (!userTitle && !runtimeTitle && typeof next.sessionName === "string" && next.sessionName && next.sessionName !== meta.title) meta.title = next.sessionName;
			scheduleCost(quiescent && sessionSettled);
			publishMeta();
			if (prevSession && next.sessionId && prevSession !== next.sessionId) void resync();
			else {
				broadcast({ t: "state", state });
				if (initialized && quiescent && sessionSettled && !wasSettled) {
					// Idle metadata alone does not clear the panel's turn timer.
					broadcast({ t: "event", ev: { type: "session_settled" } });
				}
				if (checkRegistry && initialized) void loadSubagents(true);
			}
			if (sessionSettled) {
				if (!wasSettled) queueRunner.onSettled();
				queueRunner.schedule();
			}
		});
	}, 120);
}

let historyRevision = 0;
let historyGeneration = 0;
let historyLoads = 0;
let historyLoadingRows = 0;

function publishHistoryLoad(progress: NonNullable<SessionMeta["historyLoad"]>): void {
	if (stopping || finished) return;
	meta.historyLoad = progress;
	// Retain the latest progress for new clients without writing meta.json for each page.
	broadcast({ t: "meta", meta });
}

async function loadMessages(apply: (history: unknown[]) => void, startup = false): Promise<void> {
	const revision = historyRevision;
	const history: unknown[] = [];
	const startedAt = startScaleTiming();
	historyLoads++;
	try {
		const cursors = new Set<string>();
		let cursor: string | undefined;
		let total: number | undefined;
		if (startup) publishHistoryLoad({ phase: "reading" });
		let lastUpdate = -Infinity;
		for (;;) {
			let fallback = false;
			let next: string | undefined;
			const response = await request({ type: "get_messages_page", limit: 100, ...(cursor ? { cursor } : {}) }, res => {
				if (!res.success) {
					if (res.code === "session_busy" || res.code === "stale_cursor") fallback = true;
					return;
				}
				const data = rec(res.data);
				if (!data || !Array.isArray(data.messages) || typeof data.totalMessages !== "number" ||
					!Number.isSafeInteger(data.totalMessages) || data.totalMessages < 0 ||
					(total !== undefined && total !== data.totalMessages)) throw new Error("invalid message page");
				total = data.totalMessages;
				history.push(...data.messages);
				historyLoadingRows += data.messages.length;
				if (history.length > total) throw new Error("message page exceeds total");
				if (data.nextCursor !== undefined) {
					if (typeof data.nextCursor !== "string" || !data.nextCursor || data.nextCursor.length > 2048 ||
						!data.messages.length || cursors.has(data.nextCursor) || history.length >= total) throw new Error("invalid message page cursor");
					next = data.nextCursor;
					cursors.add(next);
				} else {
					if (history.length !== total) throw new Error("incomplete message history");
					if (revision === historyRevision) apply(history);
					else fallback = true;
				}
			});
			if (fallback) {
				// OMP's supported best-effort snapshot for a busy session or a stale paging cursor.
				if (startup) publishHistoryLoad({ phase: "reading" });
				const snapshot = await request({ type: "get_messages" }, res => {
					if (!res.success) return;
					const data = rec(res.data);
					if (!Array.isArray(data?.messages)) throw new Error("invalid message snapshot");
					apply(data.messages);
				});
				if (!snapshot.success) throw new Error(String(snapshot.error));
				return;
			}
			if (!response.success) throw new Error(String(response.error));
			if (startup && revision === historyRevision && total !== undefined && total > 0) {
				const now = performance.now();
				if (!next || now - lastUpdate >= 250) {
					publishHistoryLoad({ phase: "reading", received: history.length, total });
					lastUpdate = now;
				}
			}
			if (!next) return;
			cursor = next;
		}
	} finally {
		historyLoads--;
		historyLoadingRows -= history.length;
		finishScaleTiming("hostHistoryLoadWall", startedAt);
	}
}

/** BTW is separate native history; unavailable recovery does not break the main session. */
async function loadBtwHistory(): Promise<void> {
	const generation = bindingGeneration;
	const history = historyGeneration;
	const revision = btwRevision;
	const current = (): boolean => generation === bindingGeneration && history === historyGeneration && !finished;
	try {
		const response = await request({ type: "get_btw_history" });
		if (!current()) return;
		const records = rec(response.data)?.records;
		if (!response.success || !Array.isArray(records) || records.some(value => typeof rec(value)?.id !== "string")) throw new Error(String(response.error ?? "invalid BTW history"));
		for (const value of [...records].reverse()) {
			const incoming = rec(value)!;
			const previous = messages.find(value => rec(value)?.role === "sideQuestion" && rec(rec(value)?.record)?.id === incoming.id);
			const merged = mergeBtwHistory(rec(rec(previous)?.record), incoming, (btwRevisions.get(String(incoming.id)) ?? 0) > revision);
			retainOutput({ type: "btw_record", record: merged, timestamp: incoming.createdAt });
		}
		btwHistoryFailure = undefined;
		if (state) delete state.btwHistoryUnavailable;
	} catch (error) {
		if (!current()) return;
		const message = `Side-question history unavailable: ${String(error)}`;
		btwHistoryFailure = message;
		state = { ...state, btwHistoryUnavailable: message };
		broadcast({ t: "state", state });
		addNotice("warning", message);
	}
}

let subagentRequest = 0;
let appliedSubagentRequest = 0;

async function loadSubagents(publish = false): Promise<void> {
	const sequence = ++subagentRequest;
	const revision = subagentRevision;
	const generation = bindingGeneration;
	const history = historyGeneration;
	const session = conversationId;
	await request({ type: "get_subagents" }, response => {
		if (session !== conversationId || generation !== bindingGeneration || history !== historyGeneration || transitionFrames || finished || sequence <= appliedSubagentRequest) return;
		appliedSubagentRequest = sequence;
		const snapshot = response.success ? subagentSnapshotFrames(response.data) : undefined;
		if (!snapshot) {
			const message = response.success ? "OMP returned an invalid subagent snapshot" : `Subagent state unavailable: ${String(response.error ?? "unknown error")}`;
			if (state?.subagentsUnavailable === message) return;
			state = { ...state, subagentsUnavailable: message };
			broadcast({ t: "state", state });
			addNotice("warning", message);
			return;
		}
		const active = new Set<string>();
		const previous = Array.from(subagents.values());
		const inactive = new Set(previous.flatMap(frame => {
			const payload = rec(frame.payload);
			return payload?.registryInactive === true && typeof payload.id === "string" ? [payload.id] : [];
		}));
		let statusChanged = false;
		const apply = (id: string, frame: OmpFrame) => {
			const before = subagents.get(id);
			const next = subagents.apply(frame);
			if (!next) return;
			childSnapshots.delete(id);
			if (publish) broadcast({ t: "event", ev: frame });
			if (logSubtaskTransition(before, next)) statusChanged = true;
		};
		for (const frame of snapshot) {
			const payload = rec(frame.payload)!;
			const id = payload.id as string;
			active.add(id);
			if ((subagentRevisions.get(id) ?? 0) > revision) continue;
			apply(id, inactive.has(id) ? { ...frame, payload: { ...payload, registryInactive: false } } : frame);
		}
		// The registry is complete for live work, not a history of task outcomes.
		for (const frame of previous) {
			const payload = rec(frame.payload);
			const id = payload?.id;
			if (typeof id !== "string" || active.has(id) || inactive.has(id) || (subagentRevisions.get(id) ?? 0) > revision) continue;
			if (rec(payload?.progress)?.status !== "running") continue;
			apply(id, { type: "subagent_progress", payload: { id, registryInactive: true } });
		}
		if (statusChanged) syncSubtaskRosterLog();
		if (state?.subagentsUnavailable !== undefined) {
			delete state.subagentsUnavailable;
			if (publish) broadcast({ t: "state", state });
		}
	});
}

/** A file in OMP's roster owns its RPC transcript; finished children may only exist on disk. */
async function loadSubagentHistory(sessionId: string, sessionFile: string | undefined): Promise<void> {
	const binding = bindingGeneration;
	const current = (): boolean => binding === bindingGeneration && !transitionFrames && !stopping && !finished;
	const rpcFiles = new Set<string>();
	const apply = (frame: OmpFrame): void => subagents.prependRecorded(frame, state?.subagentsUnavailable === undefined);
	// Copy only request metadata before awaiting: the indexed roster continues to receive events.
	const requests = Array.from(subagents.values()).flatMap(({ payload: value }) => {
		const payload = rec(value);
		return typeof payload?.id === "string" && typeof payload.sessionFile === "string" && payload.registryInactive !== true ? [{ id: payload.id, sessionFile: payload.sessionFile }] : [];
	});
	for (const payload of requests) {
		if (!current()) return;
		const response = await request({ type: "get_subagent_messages", subagentId: payload.id });
		if (!current()) return;
		const data = rec(response.data);
		if (!response.success || data?.sessionFile !== payload.sessionFile || !Array.isArray(data.messages) || !data.messages.length) continue;
		const transcript = new SubagentTranscriptStore(undefined, false);
		for (const message of data.messages) transcript.event({ type: "message_end", message });
		rpcFiles.add(payload.sessionFile);
		apply({ type: "subagent_progress", payload: { id: payload.id, sessionFile: payload.sessionFile, transcript: transcript.capture() } });
	}
	if (!sessionFile || !current()) return;
	const recorded = await loadRecordedSubagents(sessionFile, sessionId, rpcFiles).catch(error => {
		log(`Could not read OMP child history: ${String(error)}`);
		return [];
	});
	if (current()) for (const frame of recorded) apply(frame);
}

let restoringSubagents: { binding: number; promise: Promise<void> } | undefined;

function restoreSubagentHistory(): Promise<void> | undefined {
	if (!conversationId || transitionFrames) return;
	if (restoringSubagents?.binding !== bindingGeneration) {
		restoringSubagents = { binding: bindingGeneration, promise: loadSubagentHistory(conversationId, str(state?.sessionFile)) };
	}
	return restoringSubagents.promise;
}

async function resync(confirmTreeSelection = false): Promise<void> {
	const generation = ++historyGeneration;
	try {
		if (initialized && meta.permissionState?.status === "initializing") {
			const response = await request({ type: "get_state" });
			const next = rec(response.data);
			if (!response.success || typeof next?.sessionId !== "string") throw new Error("Cannot bind policy to the new OMP session");
			if (generation !== historyGeneration || finished) return;
			state = slimState(next);
			bindConversation(next.sessionId, state);
			setSessionFile(str(next.sessionFile));
			meta.ompSessionId = next.sessionId;
			if (confirmTreeSelection) {
				const binding = bindingGeneration;
				const current = () => generation === historyGeneration && binding === bindingGeneration;
				await verifyActiveTreeEntry(current);
				if (!current() || finished || stopping) return;
			}
			const frames = transitionFrames;
			transitionFrames = undefined;
			if (frames) {
				let index = 0;
				try {
					for (; index < frames.length; index++) handleFrame(frames[index]);
				} catch (error) {
					debugEvent("rejected a buffered conversation-transition event during replay");
					for (index++; index < frames.length; index++) debugEvent("discarded a buffered conversation-transition event after replay failed");
					throw error;
				}
			}
			await synchronizePolicy(true);
		}
		const binding = bindingGeneration;
		await loadSubagents();
		if (generation !== historyGeneration || binding !== bindingGeneration || finished) return;
		await restoreSubagentHistory();
		if (generation !== historyGeneration || binding !== bindingGeneration || finished) return;
		await loadBtwHistory();
		if (generation !== historyGeneration || binding !== bindingGeneration || finished) return;
		await loadMessages(history => {
			if (generation !== historyGeneration || binding !== bindingGeneration || finished) return;
			mergeHostHistory(history);
			// A best-effort busy snapshot does not invalidate live streams or tools.
			if (!agentActive) {
				inflight = null;
				running.clear();
			}
			publishHistoryReset();
		});
	} catch (err) {
		if (!finished && generation === historyGeneration) failTransport(`history synchronization failed: ${String(err)}`);
	}
}

const SESSION_CHANGING: Record<string, true> = { new_session: true, switch_session: true, branch: true, fork: true, open_session: true, navigate_tree: true };

async function onReady(): Promise<void> {
	// Startup extensions may be awaiting a dialog before ordinary commands are processed.
	const ask = await request({ type: "set_ask_dialog", enabled: true });
	if (!ask.success) throw new Error(`set_ask_dialog failed: ${String(ask.error)}`);
	const protocol = await request({ type: "negotiate_protocol", protocolVersion: 2 }, res => {
		if (res.success && rec(res.data)?.protocolVersion === 2) {
			negotiated = true;
			frameDecoder.enableChunks();
		}
	});
	if (!protocol.success || !negotiated) throw new Error("OMP did not negotiate protocol v2");
	const subscription = await request({ type: "set_subagent_subscription", level: "events" });
	if (!subscription.success) throw new Error(`subagent subscription failed: ${String(subscription.error)}`);
	const st = await request({ type: "get_state" }, res => {
		if (!res.success || !rec(res.data)) return;
		const next = slimState(res.data);
		if (args.forkFrom && forkSourceId) {
			const file = str(next.sessionFile);
			const head = file && path.isAbsolute(file) && readTranscriptHead(file);
			// Never bind or title the source, or present a fresh blank session as a successful fork.
			if (!head || !head.id || head.id === forkSourceId || head.id !== next.sessionId || file === args.forkFrom.file ||
				(head.parentSession !== forkSourceId && head.parentSession !== args.forkFrom.file)) {
				throw new Error("OMP did not confirm a separate fork transcript");
			}
		}
		state = next;
		bindConversation(state.sessionId);
		sessionSettled = state.isSettled === true && state.hasPendingAsyncWork !== true;
		if (sessionSettled) setAwaitingAsyncWork(false);
		agentActive = !sessionSettled || state.isStreaming === true || state.isCompacting === true;
	});
	if (!st.success || !state) throw new Error(`get_state failed: ${String(st.error)}`);
	// A new session can stop before the initial history snapshot is sent. Keep its file recoverable.
	if (!meta.ompSessionFile && typeof state.sessionFile === "string" && state.sessionFile) {
		setSessionFile(state.sessionFile);
		saveMeta(false, false);
	}
	const generation = bindingGeneration;
	const history = historyGeneration;
	// A detached panel can reopen on the same host without a query. A restarted OMP may
	// reconstruct a different leaf from disk, so verify before carrying the selection over.
	if (previous?.activeTreeEntry && previous.ompSessionId === state.sessionId && previous.ompSessionFile === state.sessionFile) {
		await verifyActiveTreeEntry(() => generation === bindingGeneration && history === historyGeneration, previous.activeTreeEntry.entryId);
	}
	const historyStarted = performance.now();
	await loadMessages(values => { if (generation === bindingGeneration && history === historyGeneration) mergeHostHistory(values); }, true);
	const historyElapsed = performance.now() - historyStarted;
	publishHistoryLoad({ phase: "restoring" });
	await loadSubagents();
	await restoreSubagentHistory();
	await loadBtwHistory();
	if (finished || stopping) return;
	if (resumeNotice) retainOutput({ type: "notice", ...resumeNotice });
	meta.model = modelLabel(state?.model) ?? meta.model;
	setSessionFile(str(state?.sessionFile));
	meta.ompSessionId = str(state?.sessionId) ?? meta.ompSessionId;
	await refreshResponseUsage();
	meta.plan = Array.isArray(state?.todoPhases) ? (state.todoPhases as SessionMeta["plan"]) : meta.plan;
	await synchronizePolicy(false);
	// omp names the session itself (generated title, /rename): adopt that. Only an explicit title
	// (`--title`, a rename) is sent as the session name: omp then keeps it and stops generating one.
	if (args.title && args.title !== state?.sessionName) {
		const error = sendOmp({ type: "set_session_name", name: args.title });
		if (error) throw new Error(error);
	}
	else if (!userTitle && !runtimeTitle && typeof state?.sessionName === "string" && state.sessionName) meta.title = state.sessionName;
	initialized = true;
	delete meta.historyLoad;
	refreshRecordedReview();
	startupDeadline.cancel();
	meta.queue = queueRunner.snapshotQueue === null ? undefined : queueRunner.summary();
	meta.queueError = queueRunner.queueError;
	if (meta.queueError) addNotice("error", `Queue paused: ${meta.queueError}`);
	recomputeStatus({ publish: false });
	saveMeta();
	scheduleCost();
	setInterval(dispatchProblem, 250).unref();
	if (crashedMidTurn) {
		addNotice("warning", queueRunner.hasInterrupted
			? "The session host stopped mid-turn. The queued task is interrupted and the queue is paused; run it explicitly to restart it. Previous side effects may already have occurred."
			: "The session host stopped mid-turn. It was not continued automatically because previous side effects may already have occurred. Send a message to continue explicitly.");
	}
	// Usage was refreshed above. Deliver the authoritative transcript before announcing ready.
	transcriptPages.invalidate();
	for (const c of clients) if (c.helloed) sendCurrentSnapshot(c);
	broadcast({ t: "meta", meta });
	log(`startup history ${historyElapsed.toFixed(1)} ms; preparation ${(performance.now() - historyStarted - historyElapsed).toFixed(1)} ms`);
	queueRunner.schedule(1000);
	const models = await request({ type: "get_available_models" });
	const available = rec(models.data)?.models;
	if (models.success && Array.isArray(available) && available.length === 0) noteAuthProblem("no model is available");
	if (args.goal && !previous) {
		// A local placeholder until omp titles the session.
		if (meta.title === "New session") {
			meta.title = titleFromPrompt(`Goal: ${args.goal}`);
			publishMeta();
		}
		const res = await request({ type: "goal", op: "create", objective: args.goal });
		if (!res.success) {
			log("goal create failed", res.error);
			broadcast({ t: "event", ev: { type: "notice", level: "error", message: `Could not start goal: ${String(res.error)}` } });
		}
	}
}


/** Persistent notice in the session timeline. */
function addNotice(level: "info" | "warning" | "error", message: string, markdown?: true): void {
	const frame: OmpFrame = { type: "notice", level, message, markdown, messageId: `${messageNamespace}:${crypto.randomUUID()}`, timestamp: Date.now() };
	retainOutput(frame);
	broadcast({ t: "event", ev: frame });
}

/**
 * omp can't use any model (no provider logged in, missing/rejected API key): say so once in the
 * chat with a login link and flag it in meta so the extension can notify. Deferred so the frame
 * that revealed it reaches clients first.
 */
function noteAuthProblem(detail: string): void {
	setImmediate(() => {
		if (meta.authProblem || meta.status === "stopped") return;
		meta.authProblem = detail.slice(0, 300);
		const shown = meta.authProblem.replace(/[\\`*_[\]<>]/g, "\\$&");
		const message = `**omp can't use a model** (${shown}). Log in to a provider with [omp login](command:ompPilot.login) or configure an API key, then send your message again. Still stuck? [Run omp Doctor](command:ompPilot.doctor)`;
		log("auth problem:", detail);
		addNotice("warning", message, true);
		publishMeta();
	});
}

function textOf(message: unknown): string {
	const content = rec(message)?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b): b is { type: string; text: string } => b?.type === "text" && typeof b.text === "string")
		.map(b => b.text)
		.join("\n");
}

/** Compare decoded envelope fields without copying the incoming snapshot to omit its delta. */
function sameSnapshotFields(before: Record<string, unknown>, after: Record<string, unknown>, omit: string): boolean {
	let count = 0;
	for (const key in before) {
		if (key === omit || !Object.hasOwn(before, key)) continue;
		if (!Object.hasOwn(after, key) || !sameReceived(before[key], after[key])) return false;
		count++;
	}
	for (const key in after) if (key !== omit && Object.hasOwn(after, key)) count--;
	return count === 0;
}

function settleChildStream(id: string, stream: ChildStream): void {
	if (stream.wireIdentity == null) return;
	let settled = settledChildStreams.get(id);
	if (!settled) { settled = new Map(); settledChildStreams.set(id, settled); }
	// Count inner entries, not just owners; do not walk the nested maps on a sample.
	const previousSize = settled.size;
	settled.set(stream.wireIdentity, stream);
	settledChildStreamEntries += settled.size - previousSize;
}

/** Raw child events do not get RPC message IDs; a restart can change their provider timestamp. */
function projectChildAssistant(id: string, event: Record<string, unknown>): Record<string, unknown> {
	const current = childStreams.get(id);
	if (event.type === "tool_stream_update" && current?.identity != null) return { ...event, pilotPreviewStream: { messageId: String(current.identity), attempt: current.attempt } };
	const message = rec(event.message);
	if (message?.role !== "assistant" || (event.type !== "message_start" && event.type !== "message_update" && event.type !== "message_end")) return event;
	const wireIdentity = event.messageId ?? message.id ?? message.timestamp;
	// Late receipts still belong to their completed row, but cannot own a new preview or clear another active stream.
	let stream = settledChildStreams.get(id)?.get(wireIdentity);
	if (!stream) {
		const restart = isAssistantStreamRestart(event);
		if (!restart && event.type !== "message_start" && current?.attempt && current.wireIdentity !== wireIdentity) return event;
		stream = restart ? { identity: current ? current.identity : wireIdentity, wireIdentity, attempt: (current?.attempt ?? 0) + 1 } :
			current && event.type !== "message_start" && current.wireIdentity === wireIdentity ? current : { identity: wireIdentity, wireIdentity, attempt: 0 };
		if (event.type === "message_end") {
			if (current === stream) childStreams.delete(id);
			settleChildStream(id, stream);
		} else if (stream !== current) childStreams.set(id, stream);
	}
	if (!stream.attempt) return event;
	return { ...event, ...(stream.identity != null ? { messageId: String(stream.identity) } : {}), message: { ...message, pilotStreamAttempt: stream.attempt } };
}

function handleFrame(frame: OmpFrame): void {
	if (transitionFrames && frame.type !== "response" && frame.type !== "extension_ui_request" && !frame.type.startsWith("host_")) {
		transitionFrames.push(frame);
		return;
	}
	const startedAt = startScaleTiming();
	try {
		applyFrame(frame);
	} finally {
		finishScaleTiming("hostFrameHandle", startedAt);
	}
}

function isVoiceStart(type: unknown): boolean {
	return type === "live_start" || type === "live_connect";
}

function voiceErrorWithHint(error: string): string {
	const hint = /\b(?:alsa|audio device|no (?:default )?(?:input|capture) device|no microphone)\b/i.test(error)
		? "Check that an audio input device is available where OMP is running, then retry."
		: /unknown command|unsupported (?:command|rpc)/i.test(error)
			? "This OMP has no realtime voice: update it (OMP Pilot: Update omp)."
			: isAuthError(error) || /\b(?:auth|login|credentials?|token|401|403)\b/i.test(error)
				? "Voice uses OpenAI's realtime model through a ChatGPT login: run /login and pick OpenAI (ChatGPT)."
				: undefined;
	return hint ? `${error}\n${hint}` : error;
}

function isVoiceStartCancellation(error: string): boolean {
	return /\babort(?:ed)?\b|live session (?:has already )?stopped/i.test(error);
}

function publishVoiceFrame(run: VoiceRun, frame: OmpFrame): void {
	if (frame.type !== "live_levels") {
		presentation = reducePresentation(presentation, frame);
		if (!run.segment) {
			run.segment = `${conversationId ?? "unbound"}:${messageNamespace}:voice:${++voiceSequence}`;
			publishTranscript(transcriptOutput.beginVoice(run.segment));
		}
		frame = { ...frame, voiceSegment: run.segment, timestamp: frame.timestamp ?? Date.now() };
		publishTranscript(transcriptOutput.voice(frame));
	}
	retainOutput(frame);
	broadcast({ t: "event", ev: frame });
}

function endVoice(run: VoiceRun, frame: OmpFrame, error?: string): void {
	const intentionalStartupStop = run.stopping && run.starting && !!error && isVoiceStartCancellation(error);
	const failure = intentionalStartupStop ? undefined : error;
	run.ended = failure ? "failed" : "clean";
	if (run.nativeId) retiredVoiceIds.add(run.nativeId);
	voiceRun = undefined;
	voiceNeedsStart = true;
	// Strip native error fields when Stop interrupted startup; it is not an actionable failure.
	const { error: _error, errorMessage: _errorMessage, ...terminal } = frame;
	publishVoiceFrame(run, failure ? { ...terminal, error: voiceErrorWithHint(failure) } : terminal);
}

function applyVoiceFrame(frame: OmpFrame): void {
	const nativeId = str(frame.sessionId);
	if (nativeId && (retiredVoiceIds.has(nativeId) || voiceRun?.nativeId && nativeId !== voiceRun.nativeId)) return;
	const connecting = frame.type === "live_phase" && frame.phase === "connecting";
	// Native RPC frames are ID-less and ordered: only a new connecting phase can
	// re-open the stream after its terminal frame. Known retired IDs never re-open it.
	if (!voiceRun?.segment && voiceNeedsStart && !connecting && !nativeId) return;
	if (frame.type === "live_levels" && !voiceRun?.segment) return;
	const run = voiceRun ??= {};
	if (run.starting && !run.segment && !connecting && frame.type === "live_end") return;
	if (connecting && run.segment || run.deferredEnd) return;
	run.nativeId ??= nativeId;
	voiceNeedsStart = false;
	if (frame.type === "live_end") {
		const error = str(frame.error) || str(frame.errorMessage);
		if (!error && run.starting && !run.stopping) run.deferredEnd = frame;
		else endVoice(run, frame, error);
	} else if (!run.errorPhase) {
		run.errorPhase = frame.type === "live_phase" && frame.phase === "error";
		publishVoiceFrame(run, frame);
	}
}

function normalizeVoiceResponse(id: string, frame: OmpFrame): OmpFrame {
	if (frame.command === "live_stop") {
		const run = pendingVoiceStops.get(id);
		pendingVoiceStops.delete(id);
		if (run && voiceRun === run) {
			if (frame.success) endVoice(run, run.deferredEnd ?? { type: "live_end" });
			else run.stopping = false;
		}
		return frame;
	}
	const run = pendingVoiceStarts.get(id);
	if (!run) return frame;
	pendingVoiceStarts.delete(id);
	run.starting = false;
	if (frame.success) {
		if (voiceRun === run) {
			if (run.deferredEnd) endVoice(run, run.deferredEnd);
			else voiceNeedsStart = false;
		}
		return frame;
	}
	if (run.ended === "failed") return { ...frame, voiceFailureReported: true };
	const error = str(frame.error) || "Voice connection failed";
	if (/already active/i.test(error)) {
		// The RPC bridge may still be retiring an earlier controller; this reply
		// does not describe a failure of the live session.
		if (voiceRun === run && !run.segment) voiceRun = undefined;
		return frame;
	}
	const cancelled = run.stopping && (run.ended === "clean" || isVoiceStartCancellation(error));
	if (voiceRun === run) {
		endVoice(run, run.deferredEnd ?? { type: "live_end" }, cancelled ? undefined : error);
		if (!cancelled) return { ...frame, voiceFailureReported: true };
	}
	return cancelled ? { ...frame, voiceStartCancelled: true } : frame;
}

function applyFrame(frame: OmpFrame): void {
	if (frame.type === "irc_message" && !ircEventMessage(frame.message)) {
		debugEvent("discarded a malformed IRC message event");
		return;
	}
	if ((frame.type === "message_start" || frame.type === "message_update" || frame.type === "message_end") && typeof frame.messageId === "string") frame = { ...frame, messageId: `${messageNamespace}:${frame.messageId}` };
	if (frame.type === "notice" || frame.type === "command_output") frame = { ...frame, messageId: `${messageNamespace}:${crypto.randomUUID()}`, timestamp: frame.timestamp ?? Date.now() };
	if (frame.type === "live_phase" || frame.type === "live_transcript" || frame.type === "live_levels" || frame.type === "live_end") {
		applyVoiceFrame(frame);
		return;
	}
	if (frame.type === "btw_record" || frame.type === "btw_delta") {
		const id = rec(frame.record)?.id ?? frame.recordId;
		if (typeof id === "string") btwRevisions.set(id, ++btwRevision);
	}
	if ((frame.type === "dictation_state" || frame.type === "dictation_end") && (typeof frame.error === "string" || typeof frame.errorMessage === "string")) {
		const notice: OmpFrame = { type: "notice", level: "error", source: "dictation", message: frame.error ?? frame.errorMessage,
			messageId: `${messageNamespace}:dictation:${String(frame.captureId ?? crypto.randomUUID())}`, timestamp: Date.now() };
		if (!messages.some(value => rec(value)?.messageId === notice.messageId)) { retainOutput(notice); broadcast({ t: "event", ev: notice }); }
	}
	if (["message_end", "agent_start", "auto_compaction_end", "manual_compaction_end", "session_info_update"].includes(frame.type)) historyRevision++;
	let historyChanged = false;
	switch (frame.type) {
		case "host_tool_call":
		case "host_tool_cancel":
		case "host_uri_request":
		case "host_uri_cancel": {
			const response = unsupportedHostResponse(frame);
			debugEvent("declined an unsupported host-owned tool or URI operation");
			if (response) {
				const error = sendOmp(response);
				if (error) failTransport(`could not decline unsupported ${frame.type}: ${error}`);
			}
			const message = `Unsupported ${frame.type}: Pilot has not advertised host-owned tools or URI handlers.`;
			if (transitionFrames) transitionFrames.push({ type: "notice", level: "error", message });
			else addNotice("error", message);
			break;
		}
		case "ready": {
			if (readySeen) throw new Error("duplicate OMP ready frame");
			if (frame.protocolVersion !== 1 || !Array.isArray(frame.supportedProtocolVersions) || !frame.supportedProtocolVersions.includes(2) ||
				typeof frame.maxFrameBytes !== "number" || typeof frame.maxReassembledFrameBytes !== "number") throw new Error("OMP does not advertise the required lossless protocol v2 capabilities");
			frameDecoder.setLimits(frame.maxFrameBytes, frame.maxReassembledFrameBytes);
			inputLimit = frame.maxFrameBytes;
			supportsBashExcludeFromContext = frame.supportsBashExcludeFromContext === true;
			broadcast({ t: "event", ev: frame });
			readySeen = true;
			void onReady().catch(err => { if (!finished) failTransport(`startup failed: ${String(err)}`); });
			return;
		}
		case "rpc_frame_error":
			throw new Error("OMP reported a lost event: RPC frame exceeded the transport limit");
		case "response": {
			const id = typeof frame.id === "string" ? frame.id : "";
			if (id.startsWith("h:")) {
				hostPending.get(id)?.(frame, "stdout");
				return;
			}
			if (isVoiceStart(frame.command) || frame.command === "live_stop") frame = normalizeVoiceResponse(id, frame);
			if (!frame.success && frame.command === "prompt" && isAuthError(str(frame.error))) noteAuthProblem(String(frame.error));
			if (frame.command === "prompt" || frame.command === "abort_and_prompt") {
				const agentInvoked = rec(frame.data)?.agentInvoked;
				if (!frame.success || agentInvoked === false) {
					if (promptAdmissions.delete(id)) activityRevision++;
					refreshState();
				} else if (frame.command === "prompt" && agentInvoked === undefined && promptAdmissions.get(id) === false) {
					// OMP sends a plain acknowledgement after ordinary admission. An explicit
					// agentInvoked:true may instead acknowledge a scheduled builtin like /retry.
					promptAdmissions.set(id, true);
					activityRevision++;
				}
			}
			if (queueRunner.onResponse(frame)) return;
			const steering = pendingSubagentSteering.get(id);
			if (steering) {
				pendingSubagentSteering.delete(id);
				if (frame.command === "steer_subagent" && frame.success === true) {
					const messageId = `${messageNamespace}:steer:${crypto.randomUUID()}`;
					const message = {
						role: "custom", customType: SUBAGENT_STEERING_TYPE, messageId, timestamp: Date.now(),
						content: steering.text, record: { status: "accepted", subagentId: steering.subagentId, agent: steering.agent },
					};
					// Record the admission even when its originating conversation is inactive.
					try {
						fs.appendFileSync(steeringReceiptsPath(steering.sessionId), `${JSON.stringify(message)}\n`, { mode: 0o600 });
					} catch (error) {
						log("Could not save accepted subagent steering receipt", String(error));
					}
					publishTranscript({ type: "message_end", messageId, message }, steering.sessionId);
				}
			}
			const m = /^c(\d+)(?:\.\d+)?:(.*)$/s.exec(id);
			const res = { ...frame, id: m ? m[2] : frame.id };
			const client = m ? clients.find(c => c.num === Number(m[1])) : undefined;
			const context = pendingContextOperations.get(id);
			if (context) {
				if (!contextOperationCurrent(context)) {
					finishContextOperation(id, context);
					if (client) send(client, { t: "response", res: { ...res, success: false, error: "The active conversation changed before OMP confirmed the context action" } });
					return;
				}
				if (context.kind === "autoCompactionPending" && frame.success === true) {
					// The native setter returns no data; read the effective setting, not the requested value.
					void request({ type: "get_state" }, check => {
						const data = rec(check.data);
						const enabled = contextOperationCurrent(context) && check.success === true && data?.sessionId === context.sessionId
							? data.autoCompactionEnabled : undefined;
						finishContextOperation(id, context, typeof enabled === "boolean" ? enabled : undefined);
						if (client) send(client, { t: "response", res: typeof enabled === "boolean" && enabled === context.enabled
							? { ...res, data: { enabled } }
							: { ...res, success: false, error: "OMP did not confirm the requested auto-compaction setting" } });
					});
					return;
				}
				if (frame.command === "prompt" && frame.success === true && rec(frame.data)?.agentInvoked === false &&
					!activeCompactionReceipts.size && state?.isCompacting !== true) {
					// An option-bearing native /compact acknowledges the slash command before the
					// blocking compaction emits its first progress event. Transfer the reservation
					// to OMP's busy state without opening a second dispatch window.
					const revision = compactionReceiptRevision;
					void request({ type: "get_state" }, check => {
						const current = contextOperationCurrent(context);
						const data = rec(check.data);
						if (current && revision === compactionReceiptRevision && check.success === true && data?.sessionId === context.sessionId && data.isCompacting === true) {
							activityRevision++;
							state = { ...state, isCompacting: true };
							recomputeStatus();
						}
						finishContextOperation(id, context);
						if (client && current) send(client, { t: "response", res });
						else if (client) send(client, { t: "response", res: { ...res, success: false, error: "The active conversation changed before OMP confirmed the context action" } });
					});
					return;
				}
				finishContextOperation(id, context);
			}
			if (client) send(client, { t: "response", res });
			const thinking = pendingThinking.get(id);
			if (thinking) {
				pendingThinking.delete(id);
				if (frame.success && thinking.generation === bindingGeneration) {
					state = { ...state, thinkingLevel: thinking.level };
					broadcast({ t: "state", state });
				}
			}
			const bashCommand = pendingBash.get(id);
			if (bashCommand !== undefined) {
				pendingBash.delete(id);
				const data = rec(frame.data);
				// omp records `bash` output in its transcript but emits no message events for it.
				if (frame.success && data) appendRoot({ role: "bashExecution", command: bashCommand, output: data.output, exitCode: data.exitCode, cancelled: data.cancelled, timestamp: Date.now() });
			}
			const model = pendingModel.get(id);
			if (model !== undefined) {
				pendingModel.delete(id);
				// A person switched the model: the next resume starts on it too (launch.json `--model`).
				if (frame.success) {
					try {
						setLaunchModel(args.id, model);
					} catch (err) {
						log("launch.json write failed", String(err));
					}
				}
			}
			if (frame.command === "compact" && frame.success) void resync();
			if (typeof frame.command === "string") {
				if (SESSION_CHANGING[frame.command]) {
					transitionFrames ??= [];
					// A rejected/cancelled transition also invalidated the old ack before dispatch.
					// Rebind to get_state's actual session; the gate still rejects busy Plan acks.
					const tree = frame.command === "navigate_tree" && frame.success === true;
					const navigation = tree ? rec(frame.data) : undefined;
					const changed = tree && navigation?.cancelled !== true && navigation?.aborted !== true;
					if (changed && clearActiveTreeEntry()) publishMeta();
					void resync(changed && navigation?.cancelled === false).then(() => refreshState());
				}
				else if (frame.success && !frame.command.startsWith("get_")) refreshState();
			}
			return;
		}
		case "message_start":
		case "message_update": {
			const id = typeof frame.messageId === "string" ? frame.messageId : "";
			if (completedMessages.has(id)) {
				debugEvent("discarded a message stream event after the message completed");
				return;
			}
			retryAssistantIndex = undefined;
			let stream = rootStreamAttempts.get(id);
			if (isAssistantStreamRestart(frame)) {
				const abandoned = new Set(stream?.abandoned);
				const retracted = new Set<string>();
				for (const [toolId, tool] of running) {
					if (!tool.previewOnly || toolPreviewStream(tool.preview)?.messageId !== id) continue;
					running.delete(toolId);
					rootToolPlacements.delete(toolId);
					retracted.add(toolId);
					abandoned.add(toolId);
				}
				if (retracted.size) {
					const startedAt = startScaleTiming();
					try {
						for (const id of retracted) {
							const event = runtimeEvents.retractPreview(id);
							if (event) transcriptPages.updateRuntime(undefined, 0, 0, event);
						}
					} finally {
						finishScaleTiming("hostRuntimeRetract", startedAt);
					}
				}
				stream = { attempt: (stream?.attempt ?? 0) + 1, ...(abandoned.size ? { abandoned: [...abandoned] } : {}) };
				rootStreamAttempts.set(id, stream);
			}
			const message = rec(frame.message);
			if (message?.role === "assistant" && (id || stream)) {
				const known = inflight?.messageId === id ? rec(rec(inflight.message)?.pilotPlacement) : undefined;
				const content = message.content;
				const visible = (block: unknown) => assistantBlockHasOutput(block) && !rootToolPlacements.has(rootToolCallId(block));
				const pilotPlacement = id ? known ?? (message.display !== false && (Array.isArray(content) ? content.some(visible) : content !== undefined && content !== "" && visible(content))
					? { transcriptIndex: messages.length, receipt: ++subagentReceipt } : undefined) : undefined;
				frame = { ...frame, message: { ...message, ...(pilotPlacement ? { pilotPlacement } : {}), ...(stream ? { pilotStreamAttempt: stream.attempt, ...(stream.abandoned ? { pilotAbandonedToolPreviews: stream.abandoned } : {}) } : {}) } };
			}
			if (Object.hasOwn(frame, "assistantMessageEvent")) {
				const { assistantMessageEvent: _delta, ...snapshot } = frame;
				frame = snapshot;
			}
			inflight = { messageId: id, message: frame.message };
			break;
		}
		case "message_end": {
			if (runtimeEvents.wrongBackgroundResult(frame.message)) {
				debugEvent("discarded a background tool result that did not match the established job");
				return;
			}
			const id = typeof frame.messageId === "string" ? frame.messageId : undefined;
			if (id && completedMessages.has(id)) {
				debugEvent("discarded a duplicate message completion");
				return;
			}
			const stream = rootStreamAttempts.get(id ?? "");
			rootStreamAttempts.delete(id ?? "");
			const message = rec(frame.message);
			const failedAssistant = isVisibleAssistantFailure(message);
			const retainedId = id || (failedAssistant ? `${messageNamespace}:${crypto.randomUUID()}` : undefined);
			if (message && (retainedId || stream && message.role === "assistant")) {
				const known = inflight?.messageId === (id ?? "") && message.role === "assistant" ? rec(rec(inflight.message)?.pilotPlacement) : undefined;
				const pilotPlacement = known ?? (retainedId && message.role === "assistant" && message.display !== false ? { transcriptIndex: messages.length, receipt: ++subagentReceipt } : undefined);
				frame = { ...frame, message: { ...message, ...(retainedId ? { messageId: retainedId } : {}), ...(pilotPlacement ? { pilotPlacement } : {}), ...(stream && message.role === "assistant" ? { pilotStreamAttempt: stream.attempt, ...(stream.abandoned ? { pilotAbandonedToolPreviews: stream.abandoned } : {}) } : {}) } };
			}
			const msg = rec(frame.message);
			const index = retainIrcHistoryMessage(messages, frame.message);
			if (index === undefined) {
				appendRoot(frame.message);
				const placement = revalidateTreeLeafAfterAppend(messages, meta.activeTreeEntry, activeTreeMessageId, msg);
				if (placement) {
					const previousMessageId = meta.activeTreeEntry?.messageId;
					meta.activeTreeEntry = placement.activeTreeEntry;
					if (placement.index !== undefined) indexRoot(placement.index, messages[placement.index]);
					if (initialized && previousMessageId !== meta.activeTreeEntry?.messageId) publishMeta();
				}
			} else indexRoot(index, messages[index]);
			retryAssistantIndex = failedAssistant ? index ?? messages.length - 1 : undefined;
			if (id) completedMessages.add(id);
			if (!inflight || id === undefined || inflight.messageId === id) inflight = null;
			if (msg?.role === "custom" && msg.customType === "async-result") {
				const jobs = rec(msg.details)?.jobs;
				if (Array.isArray(jobs) && jobs.some(value => {
					const job = rec(value);
					return job?.type === "task" && (job.status === "completed" || job.status === "failed" || job.status === "cancelled");
				})) refreshState(true);
			}
			if (msg?.role === "assistant") {
				const text = textOf(msg).trim();
				if (text) meta.lastText = text.slice(0, 300);
				saveMeta();
				scheduleCost();
				queueRunner.onAssistantMessage(msg);
				if (msg.stopReason === "error" && isAuthError(str(msg.errorMessage))) noteAuthProblem(String(msg.errorMessage));
				else if (msg.stopReason !== "error" && msg.stopReason !== "aborted" && meta.authProblem) {
					meta.authProblem = undefined;
					publishMeta();
				}
				// Snapshot files the upcoming tool calls will touch before omp executes them.
				if (Array.isArray(msg.content)) {
					for (const block of msg.content) {
						const b = rec(block);
						if (b?.type === "toolCall" && typeof b.id === "string" && typeof b.name === "string") onToolStart(b.id, b.name, b.arguments);
					}
				}
			}
			break;
		}
		case "tool_execution_start":
			if (endedTools.has(String(frame.toolCallId))) {
				debugEvent("discarded a late tool start for a completed tool call");
				return;
			}
			frame = stampRootTool(frame);
			if (args.reviewRestore && reviewSupported && !["edit", "write", "read", "grep", "find", "ls", "ask", "todo"].includes(String(frame.toolName))) recordedReview.invalidate(true);
			const existing = running.get(frame.toolCallId as string);
			if (existing) delete existing.previewOnly;
			running.set(frame.toolCallId as string, {
				...existing,
				toolCallId: frame.toolCallId as string,
				toolName: frame.toolName as string,
				args: frame.args,
				intent: frame.intent as string | undefined,
			});
			onToolStart(frame.toolCallId as string, frame.toolName as string, frame.args);
			break;
		case "tool_execution_update": {
			frame = stampRootTool(frame);
			if (endedTools.has(String(frame.toolCallId))) break;
			const r: RunningTool = running.get(frame.toolCallId as string) ?? { toolCallId: String(frame.toolCallId), toolName: String(frame.toolName ?? "tool"), args: frame.args };
			delete r.previewOnly;
			r.partialResult = frame.partialResult;
			if (frame.args !== undefined) r.args = frame.args;
			running.set(r.toolCallId, r);
			break;
		}
		case "tool_stream_update": {
			frame = stampRootTool(frame);
			if (endedTools.has(String(frame.toolCallId))) break;
			const tool: RunningTool = running.get(String(frame.toolCallId)) ?? { toolCallId: String(frame.toolCallId), toolName: String(frame.toolName ?? "tool"), args: frame.args, previewOnly: true };
			if (inflight && rec(inflight.message)?.role === "assistant") {
				frame = { ...frame, pilotPreviewStream: { messageId: inflight.messageId, attempt: rootStreamAttempts.get(inflight.messageId)?.attempt ?? 0 } };
			}
			tool.preview = frame;
			running.set(tool.toolCallId, tool);
			break;
		}
		case "tool_execution_end": {
			frame = stampRootTool(frame);
			endedTools.add(String(frame.toolCallId));
			running.delete(frame.toolCallId as string);
			onToolEnd(frame.toolCallId as string, frame.toolName as string, frame.result);
			const tool = frame.toolName === "write" ? effectiveTool("write", frame.args, rec(frame.result)?.details).toolName : frame.toolName;
			if (tool === "task" || tool === "wait") refreshState(true);
			break;
		}
		case "agent_start":
			retryAssistantIndex = undefined;
			activityRevision++;
			if (Array.isArray(frame.resumedToolCallIds)) {
				for (const id of frame.resumedToolCallIds) {
					if (typeof id !== "string" || running.has(id) || endedTools.has(id)) continue;
					for (const value of messages) {
						const content = rec(value)?.content;
						if (!Array.isArray(content)) continue;
						const call = content.map(rec).find(block => block?.type === "toolCall" && block.id === id);
						if (call) running.set(id, { toolCallId: id, toolName: String(call.name), args: call.arguments });
					}
				}
			}
			sessionSettled = false;
			agentActive = true;
			recomputeStatus({ phaseChanged: setAwaitingAsyncWork(false) });
			break;
		case "agent_end": {
			activityRevision++;
			rootStreamAttempts.clear();
			historyChanged = Array.isArray(frame.messages) && mergeHostHistory(frame.messages);
			if (historyChanged) historyRevision++;
			const awaiting = !stopping && !finished && frame.isTerminal === false && frame.yielded === true && frame.awaitingAsyncWork === true;
			if (setAwaitingAsyncWork(awaiting)) publishMeta();
			refreshState();
			break;
		}
		case "prompt_result":
			if (typeof frame.id === "string" && promptAdmissions.delete(frame.id)) activityRevision++;
			if (frame.sessionSettled === true && promptAdmissions.size) {
				debugEvent("deferred prompt-result settlement while another prompt admission is pending; forwarded the result");
				frame = { ...frame, sessionSettled: false };
			}
			queueRunner.onPromptResult(frame);
			if (frame.sessionSettled === true) {
				retryAssistantIndex = undefined;
				activityRevision++;
				sessionSettled = true;
				agentActive = false;
				recomputeStatus({ phaseChanged: setAwaitingAsyncWork(false) });
				queueRunner.schedule();
			}
			refreshState(frame.sessionSettled === true);
			break;
		case "session_settled":
			retryAssistantIndex = undefined;
			activityRevision++;
			if (promptAdmissions.size) {
				// A newer input may still be entering OMP. Reconcile against a fresh state
				// instead of publishing a completion that the panel or toast will act on.
				debugEvent("deferred session settlement while prompt admission is pending; requested fresh OMP state");
				refreshState(true);
				return;
			}
			sessionSettled = true;
			agentActive = false;
			recomputeStatus({ phaseChanged: setAwaitingAsyncWork(false) });
			queueRunner.onSettled();
			queueRunner.schedule();
			refreshState(true);
			break;
		case "subagent_lifecycle":
		case "subagent_progress":
		case "subagent_event": {
			if (args.reviewRestore && reviewSupported) recordedReview.invalidate(true);
			let payload = rec(frame.payload);
			const progressId = rec(payload?.progress)?.id;
			const id = progressId ?? payload?.id;
			let event = frame.type === "subagent_event" ? rec(payload?.event) : undefined;
			if (typeof id === "string" && id && payload?.id === id) {
				if (event) {
					let projectedEvent = projectChildAssistant(id, event);
					if (projectedEvent.type === "message_update" && Object.hasOwn(projectedEvent, "assistantMessageEvent")) {
						const { assistantMessageEvent: _delta, ...snapshot } = projectedEvent;
						projectedEvent = snapshot;
					}
					if (projectedEvent !== event) {
						event = projectedEvent;
						payload = { ...payload, event };
						frame = { ...frame, payload };
					}
				} else if (frame.type === "subagent_lifecycle") childStreams.delete(id);
			}
			const message = rec(event?.message);
			const messageId = event?.messageId ?? message?.id;
			const timestamp = message?.timestamp;
			let cacheSnapshot = false;
			if (conversationId && typeof id === "string" && id && payload?.id === id &&
				event?.type === "message_update" && message?.role === "assistant" && payload.transcript === undefined &&
				(Array.isArray(message.content) || typeof message.content === "string") &&
				(messageId != null ? typeof messageId === "string" && messageId.length > 0 :
					typeof timestamp === "number" && Number.isSafeInteger(timestamp) && timestamp >= 0)) {
				const candidate = childSnapshots.get(id);
				const previous = rec(candidate?.payload);
				if (candidate && previous && sameSnapshotFields(candidate, frame, "payload") &&
					sameSnapshotFields(previous, payload, "event") && sameReceived(previous.event, event)) {
					// The receipt still outranks a registry request started before it arrived.
					subagentRevisions.set(id, ++subagentRevision);
					debugEvent("coalesced a duplicate child assistant snapshot", frame);
					return;
				}
				cacheSnapshot = true;
			} else {
				// Ambiguous envelopes cannot match; fence both possible owners.
				if (typeof id === "string") childSnapshots.delete(id);
				if (typeof payload?.id === "string" && payload.id !== id) childSnapshots.delete(payload.id);
			}
			const before = typeof id === "string" ? subagents.get(id) : undefined;
			const retained = rec(before?.payload);
			const placement = { transcriptIndex: messages.length, receipt: ++subagentReceipt };
			// A later live receipt cannot establish where an already-known, unplaced header first appeared.
			const headerPlacement = before ? retained?.headerPlacement : placement;
			const transcriptIndex = before ? retained?.transcriptIndex : placement.transcriptIndex;
			const projected = { ...frame, payload: { ...payload, transcriptIndex, headerPlacement, placement } };
			const next = subagents.apply(projected);
			if (cacheSnapshot && typeof id === "string") {
				// A rejected transcript update can still change envelope metadata on first receipt.
				// Leave those updates to the reducer so a repeat cannot veto a registry response.
				const updated = rec(next?.payload);
				if (updated && updated.transcript !== retained?.transcript) {
					childSnapshots.set(id, frame);
				} else childSnapshots.delete(id);
			}
			frame = projected;
			if (typeof id === "string" && (frame.type !== "subagent_event" || next)) subagentRevisions.set(id, ++subagentRevision);
			if (next && logSubtaskTransition(before, next)) syncSubtaskRosterLog();
			break;
		}
		case "extension_ui_request": {
			if (frame.method === "setStatus" && frame.statusKey === "__omp_pilot_session" && typeof frame.statusText === "string" && frame.statusText.startsWith(`${presentationToken}:`)) {
				const previousBinding = bindingGeneration;
				bindConversation(frame.statusText.slice(presentationToken.length + 1));
				if (initialized && previousBinding !== bindingGeneration && !transitionFrames) void resync();
				debugEvent("consumed a private conversation-binding status instead of forwarding it");
				return;
			}
			const method = frame.method as string;
			presentation = reducePresentation(presentation, frame);
			if (method === "notify") {
				if ((frame.notifyType === undefined || frame.notifyType === "info") && typeof frame.message === "string" && /^Refreshed [0-9]+ Plexus models$/.test(frame.message)) {
					debugEvent("suppressed a routine Plexus model refresh notification");
					return;
				}

				const identity = typeof frame.id === "string" ? frame.id : undefined;
				if (identity && retainedNotifications.has(identity)) {
					debugEvent("discarded a duplicate extension notification");
					return;
				}
				if (identity) retainedNotifications.add(identity);
				const level = frame.notifyType === "error" || frame.notifyType === "warning" ? frame.notifyType : frame.notifyType === "warn" ? "warning" : "info";
				const notice: OmpFrame = { type: "notice", level, message: typeof frame.message === "string" ? frame.message : "", markdown: frame.markdown === true,
					source: frame.source ?? frame.extensionName ?? frame.extensionId ?? "extension", messageId: `${messageNamespace}:notify:${identity ?? crypto.randomUUID()}`, timestamp: frame.timestamp ?? Date.now() };
				retainOutput(notice);
				broadcast({ t: "event", ev: notice });
				return;
			}
			// Every native approval/safety dialog remains interactive, in every mode.
			if (typeof frame.id === "string" && Object.hasOwn(DIALOG_METHODS, method)) {
				const blocksStartup = !initialized && !stopping && !finished && pendingUi.length === 0;
				if (!pendingUi.some(request => request.id === frame.id)) pendingUi.push(frame as unknown as UiRequest);
				publishTranscript(transcriptOutput.question(frame as UiRequest));
				updateStartupDeadlines();
				// Early clients can have an empty starting snapshot. The ready snapshot waits for their answer.
				if (blocksStartup) {
					for (const c of clients) if (c.snapshotSent) sendCurrentSnapshot(c);
				}
				recomputeStatus();
			} else if (method === "cancel") {
				const status = frame.reason === "timeout" || frame.timedOut === true ? "timed-out" : "withdrawn";
				publishTranscript(transcriptOutput.resolveQuestion(String(frame.targetId), status, undefined, { ...(typeof frame.reason === "string" ? { reason: frame.reason } : {}), ...(typeof frame.error === "string" ? { error: frame.error } : {}) }));
				removePending(frame.targetId as string);
			} else if (method === "setTitle" && typeof frame.title === "string" && !userTitle) {
				runtimeTitle = true;
				meta.title = frame.title;
				publishMeta();
			}
			break;
		}
		case "auto_retry_start": {
			if (Object.hasOwn(frame, "pilotRetryMessageId")) {
				const { pilotRetryMessageId: _pilotRetryMessageId, ...upstream } = frame;
				frame = upstream;
			}
			if (retryAssistantIndex !== undefined) {
				const failed = rec(messages[retryAssistantIndex]);
				if (failed && matchesAssistantRetry(failed, frame)) {
					const linked = { ...failed, pilotRetryStatus: retryStatus(frame) };
					messages[retryAssistantIndex] = linked;
					indexRoot(retryAssistantIndex, linked);
					frame = { ...frame, pilotRetryMessageId: failed.messageId, pilotPlacement: failed.pilotPlacement };
				}
			}
			retryAssistantIndex = undefined;
			break;
		}
		case "turn_start":
		case "auto_retry_end":
			retryAssistantIndex = undefined;
			break;
		case "command_output":
		case "notice":
		case "btw_record":
		case "btw_delta":
			break;
		case "available_commands_update":
			commands = (frame.commands as unknown[]) ?? [];
			break;
		case "session_info_update":
		case "config_update":
		case "config_warnings_changed":
		case "advisor_cost_changed":
		case "advisor_yielded":
		case "todo_reminder":
		case "todo_auto_clear":
		case "manual_compaction_start":
		case "manual_compaction_end":
		case "auto_compaction_start":
		case "goal_updated":
		case "model_changed":
		case "thinking_level_changed":
		case "queue_update":
		case "auto_compaction_end":
			if (frame.type === "goal_updated") {
				state = { ...state, goal: rec(frame.goal) ?? null };
				activityRevision++;
			}
			if (frame.type === "config_warnings_changed") state = { ...state, configWarningsUnavailable: "OMP reports changed configuration warnings, but its public RPC does not expose their details." };
			if (frame.type === "thinking_level_changed") {
				state = { ...state, thinkingLevel: str(frame.configured) || str(frame.thinkingLevel) || undefined, effectiveThinkingLevel: frame.thinkingLevel, resolvedThinkingLevel: frame.resolved };
				broadcast({ t: "state", state });
			}
			if (frame.type.endsWith("compaction_start") || frame.type.endsWith("compaction_end")) {
				activityRevision++;
				compactionReceiptRevision++;
				const kind = frame.type.startsWith("manual") ? "manual" : "auto";
				const starting = frame.type.endsWith("_start");
				if (starting) activeCompactionReceipts.add(kind);
				else activeCompactionReceipts.delete(kind);
				state = projectContextActivity({ ...state, isCompacting: starting });
				recomputeStatus();
				broadcast({ t: "state", state });
			}
			if (frame.type === "advisor_cost_changed") scheduleCost();
			if (frame.type === "todo_auto_clear") {
				meta.plan = [];
				state = { ...state, todoPhases: [] };
				publishMeta();
				broadcast({ t: "state", state });
			}
			if ((frame.type === "manual_compaction_end" || frame.type === "auto_compaction_end") && frame.result) void resync();
			refreshState();
			break;
	}
	// A child frame between root updates must reach the panel: removing it can
	// make the panel coalesce two root updates and discard the earlier output.
	if (childSnapshots.size && (frame.type === "message_update" || frame.type === "tool_execution_update")) childSnapshots.clear();
	if (frame.type === "message_end") indexRootToolOwners(frame.message);
	retainOutput(frame);
	broadcast({ t: "event", ev: frame });
	if (initialized && historyChanged) publishHistoryReset();
}

function removePending(id: string): void {
	const idx = pendingUi.findIndex(r => r.id === id);
	if (idx < 0) return;
	pendingUi.splice(idx, 1);
	updateStartupDeadlines();
	broadcast({ t: "ui_resolved", id });
	recomputeStatus();
}

// ---------- socket server ----------
interface Client {
	num: number;
	sock: net.Socket;
	helloed: boolean;
	traceOwner?: string;
	debug: boolean;
	snapshotSent: boolean;
	deliveryGap?: boolean;
	traceGap?: "pending" | "reported";
	pagedTranscript?: boolean;
	transcriptAnchor?: string;
	traceQueue?: { lines: string[]; offset: number; startupFrames: number; liveBytes: number };
	largeWrite?: { data: Buffer; offset: number; following: string[]; queuedBytes: number };
	drainPending?: boolean;
	name: string;
}
const MAX_CLIENT_PENDING_BYTES = 16 * 1024 * 1024;
const MAX_INLINE_BYTES = MAX_CLIENT_PENDING_BYTES / 2;
let deliveryGaps = 0;
let largestOmpFrameBytes = 0;
let socketPendingHighWaterBytes = 0;
const deliveryGapClients = new Set<string>();
let clientSeq = 0;

// The launching window alone can claim startup frames. Once claimed, they share
// its live queue until the first snapshot is sent and the socket drains.
let startupTrace: string[] | undefined = args.traceClient ? [] : undefined;
let startupTraceBytes = 0;
const MAX_STARTUP_TRACE_BYTES = MAX_CLIENT_PENDING_BYTES;
const MAX_LIVE_TRACE_BYTES = 1024 * 1024;
let startupTraceGap = false;

/** A reconnect can change Trace periods without changing the window that lost output. */
function clientWindow(name: string): string {
	return name.replace(/^(vscode:[^/]+)\/\d+$/, "$1");
}
const startupTraceWindow = args.traceClient && clientWindow(args.traceClient);

function traceReplay(lines: string[] = []) {
	return { lines, offset: 0, startupFrames: lines.length, liveBytes: 0 };
}

/** Honor socket backpressure; new traffic joins the same queue until it drains. */
function drainTrace(c: Client): void {
	const queue = c.traceQueue;
	if (!queue || !c.snapshotSent || c.drainPending || c.sock.destroyed) return;
	while (queue.offset < queue.lines.length) {
		const line = queue.lines[queue.offset];
		const bytes = Buffer.byteLength(line);
		if (queue.offset >= queue.startupFrames) queue.liveBytes -= bytes;
		queue.lines[queue.offset++] = "";
		if (!writeTrace(c, line, bytes)) return;
	}
	c.traceQueue = undefined;
}

function reportTraceGap(c: Client): void {
	// The warning itself must not evict an application record. Flush it on snapshot or drain.
	if (!c.snapshotSent || clientBacklog(c) > MAX_INLINE_BYTES) {
		c.traceGap = "pending";
		return;
	}
	c.traceGap = "reported";
	send(c, { t: "delivery_gap", traceOwner: c.traceOwner, generation: bindingGeneration, message: "Trace delivery was truncated at its per-client bound. The session snapshot is authoritative; commands were not replayed." });
}

/** Trace runs before routing the same frame. Reserve the large-record slot and half the backlog for application traffic. */
function writeTrace(c: Client, line: string, bytes: number): boolean {
	if (c.traceGap === "pending") return false;
	if (clientBacklog(c) + bytes > MAX_INLINE_BYTES) {
		if (!c.traceGap) reportTraceGap(c);
		return !c.drainPending;
	}
	c.traceGap = undefined;
	return writeClient(c, line, bytes);
}

function send(c: Client, msg: HostToClient): void {
	writeClient(c, `${JSON.stringify(msg)}\n`);
}

function setClientDebug(c: Client, enabled: boolean): void {
	if (c.debug === enabled) return;
	c.debug = enabled;
	setScaleWorkEnabled(!stopping && !finished && (process.env.OMP_PILOT_SCALE_MEASURE === "1" || clients.some(other => other.debug && !other.sock.destroyed)));
}

function sendScaleSample(c: Client, id: number): void {
	if (!c.debug || c.sock.destroyed || stopping || finished || !Number.isSafeInteger(id)) return;
	const { childRows, childInvocations, jobEntries, previewEntries, priorOutputs, priorDiagnostics } = transcriptPages.scaleCounts;
	let clientSocketPendingBytes = 0;
	let queuedSocketBytes = 0;
	let slowClients = 0;
	let clientTraceQueuedFrames = 0;
	for (const client of clients) {
		if (client.sock.destroyed) continue;
		clientSocketPendingBytes += client.sock.writableLength;
		const active = client.largeWrite;
		const backlog = clientBacklog(client);
		queuedSocketBytes += backlog + (active ? active.data.length - active.offset : 0);
		if (backlog >= MAX_INLINE_BYTES) slowClients++;
		// Drained slots are retained as empty strings until the queue catches up.
		if (client.traceQueue) clientTraceQueuedFrames += client.traceQueue.lines.length - client.traceQueue.offset;
	}
	const taskQueue = queueRunner.snapshotQueue;
	send(c, { t: "scale_sample", id, generation: bindingGeneration, stats: {
		...getScaleWork(),
		rootRows: transcriptPages.rootCount, childRows, runtimeSlots: runtimeEvents.size,
		// Count occupied entries, not distinct call IDs shared by different indexes.
		invocationEntries: rootToolOwners.size + rootToolPlacements.size + running.size + endedTools.size + childInvocations,
		jobEntries, previewEntries, childPriorOutputs: priorOutputs, childPriorDiagnostics: priorDiagnostics,
		pageEntries: transcriptPages.rowCount, transcriptEntries: usage.cacheSize + responses.cacheSize,
		socketPendingBytes: c.sock.writableLength,
		clientSocketPendingBytes, clientTraceQueuedFrames, startupTraceFrames: startupTrace?.length ?? 0,
		queuedSocketBytes, slowClients, deliveryGaps, ompLargestFrameBytes: largestOmpFrameBytes, socketPendingHighWaterBytes,
		ompStdinPendingBytes: child.stdin.writableLength, ompStdoutBufferedBytes: child.stdout.readableLength,
		pendingTransitionFrames: transitionFrames?.length ?? 0, pendingOmpRequests: hostPending.size,
		pendingPromptAdmissions: promptAdmissions.size, pendingDialogs: pendingUi.length,
		pendingBashRequests: pendingBash.size, pendingModelRequests: pendingModel.size,
		pendingThinkingRequests: pendingThinking.size, pendingSubagentSteering: pendingSubagentSteering.size,
		historyLoads, historyLoadingRows, usageCacheEntries: usage.cacheSize, responseCacheEntries: responses.cacheSize,
		rootToolOwners: rootToolOwners.size, rootToolPlacements: rootToolPlacements.size,
		runningTools: running.size, endedTools: endedTools.size, childInvocations,
		completedMessageEntries: completedMessages.size, rootStreamEntries: rootStreamAttempts.size,
		childStreamEntries: childStreams.size, settledChildStreamEntries, childSnapshotEntries: childSnapshots.size,
		subagentRevisionEntries: subagentRevisions.size, btwRevisionEntries: btwRevisions.size,
		retainedNotificationEntries: retainedNotifications.size,
		pendingToolSnapshots: beforeSnapshots.size, fileChangeEntries: changes.length,
		...(taskQueue ? { taskQueueEntries: taskQueue.tasks.length } : {}),
	} });
}

function broadcast(msg: HostToClient): void {
	const startedAt = msg.t === "event" ? startScaleTiming() : undefined;
	try {
		if (msg.t === "event") transcriptWatermark++;
		let line: string | undefined;
		let lineBytes: number | undefined;
		let paged: string | undefined;
		let pagedBytes: number | undefined;
		for (const c of clients) {
			if (!c.helloed || c.sock.destroyed) continue;
			if (c.pagedTranscript && msg.t === "event") {
				if (paged === undefined) {
					const ev = pageLiveEvent(msg.ev);
					const transcriptReceipt = { watermark: transcriptWatermark, generation: transcriptPages.generation, rootCount: messages.length };
					paged = `${JSON.stringify({ t: "event", ev, transcriptReceipt } satisfies HostToClient)}\n`;
					pagedBytes = Buffer.byteLength(paged);
				}
				writeClient(c, paged, pagedBytes);
			} else {
				line ??= `${JSON.stringify(msg)}\n`;
				lineBytes ??= Buffer.byteLength(line);
				writeClient(c, line, lineBytes);
			}
		}
	} finally {
		finishScaleTiming("hostEventBroadcast", startedAt);
	}
}

/** Loop history was already indexed on receipt. It is not part of the live delta. */
function pageLiveEvent(frame: OmpFrame): OmpFrame {
	if ((frame.type === "agent_end" || frame.type === "agent_pause") && Object.hasOwn(frame, "messages")) {
		const { messages: _history, ...event } = frame;
		return frame.type === "agent_pause" ? { ...event, messages: [] } : event;
	}
	if (frame.type !== "subagent_event" && frame.type !== "subagent_progress" && frame.type !== "subagent_lifecycle") return frame;
	const payload = rec(frame.payload);
	if (!payload) return frame;
	const nested = rec(payload.event);
	const event = nested && (nested.type === "agent_end" || nested.type === "agent_pause") && Object.hasOwn(nested, "messages") ? { ...nested, messages: [] } : payload.event;
	const transcript = rec(payload.transcript);
	if (!transcript && event === payload.event) return frame;
	if (!transcript) return { ...frame, payload: { ...payload, event } };
	const { activity: _activity, entries, ...metadata } = transcript;
	return { ...frame, payload: { ...payload, event, transcript: { ...metadata, entries: Array.isArray(entries) ? entries.slice(-TRANSCRIPT_PAGE_SIZE) : [] } } };
}

/** A serialized command has already been dispatched; a decoded frame has not been handled yet. */
function traceFrame(frame: OmpFrame | string): void {
	let line: string | undefined;
	let lineBytes: number | undefined;
	for (const c of clients) {
		if (!c.helloed || c.traceOwner === undefined || c.sock.destroyed) continue;
		line ??= traceLine(frame);
		lineBytes ??= Buffer.byteLength(line);
		const queue = c.traceQueue;
		if (queue) {
			if (queue.liveBytes + lineBytes <= MAX_LIVE_TRACE_BYTES) {
				queue.lines.push(line);
				queue.liveBytes += lineBytes;
			} else {
				c.traceQueue = undefined;
				reportTraceGap(c);
			}
		} else if (c.snapshotSent) writeTrace(c, line, lineBytes);
	}
	if (startupTrace) {
		const startupLine = line ?? traceLine(frame);
		const bytes = line === undefined ? Buffer.byteLength(startupLine) : lineBytes!;
		if (startupTraceBytes + bytes <= MAX_STARTUP_TRACE_BYTES) {
			startupTrace.push(startupLine);
			startupTraceBytes += bytes;
		} else {
			startupTrace = undefined;
			startupTraceBytes = 0;
			startupTraceGap = true;
		}
	}
}

function traceLine(frame: OmpFrame | string): string {
	if (typeof frame === "string") return `{"t":"trace","sessionId":${JSON.stringify(meta.id)},"direction":"send","frame":${frame}}\n`;
	return `${JSON.stringify({ t: "trace", sessionId: meta.id, frame } satisfies HostToClient)}\n`;
}

function refreshRecordedReview(force = false) {
	const sessionId = meta.ompSessionId;
	const sessionFile = initialized && sessionId && !transitionFrames && meta.permissionState?.status !== "initializing" ? meta.ompSessionFile : undefined;
	const review = recordedReview.snapshot(sessionFile, reviewSupported, sessionId);
	if (force || publishedReviewRevision !== review.revision) {
		publishedReviewRevision = review.revision;
		broadcast({ t: "recorded_review", review });
	}
	return review;
}

const reviewPoll = setInterval(() => {
	if (!initialized || finished || !reviewSupported) return;
	try { refreshRecordedReview(); } catch { /* Import can be retried; a command always rechecks. */ }
}, 1000);
reviewPoll.unref();
async function sendSnapshot(c: Client): Promise<void> {
	if (!c.pagedTranscript) {
		try { await refreshResponseUsage(); }
		catch (err) { log("response usage", String(err)); }
	}
	if (c.sock.destroyed) return;
	sendCurrentSnapshot(c);
	if (c.snapshotSent || c.sock.destroyed) return;
	c.snapshotSent = true;
	if (deliveryGapClients.delete(clientWindow(c.name))) send(c, { t: "delivery_gap", generation: bindingGeneration, message: "Client output backlog exceeded its bounded transport budget. This connection received an authoritative snapshot; interrupted commands were not replayed." });
	if (c.traceGap) reportTraceGap(c);
	for (const entry of diagnostics) send(c, entry);
	log("client hello", c.num, c.name);
	drainTrace(c);
}

function buildTranscriptPage(before: null, anchor?: string, direction?: "newer", includeActive?: boolean): ChatTranscriptPage;
function buildTranscriptPage(before: string | null, anchor?: string, direction?: TranscriptPageDirection, includeActive?: boolean): ChatTranscriptPage | null;
function buildTranscriptPage(before: string | null, anchor?: string, direction?: TranscriptPageDirection, includeActive?: boolean): ChatTranscriptPage | null {
	const startedAt = startScaleTiming();
	try {
		return transcriptPages.page(transcriptWatermark, before, anchor, direction, includeActive);
	} finally {
		finishScaleTiming("hostTranscriptPage", startedAt);
	}
}

function sendCurrentSnapshot(c: Client): void {
	const startedAt = startScaleTiming();
	try {
		const transcriptPage = c.pagedTranscript ? buildTranscriptPage(null, c.transcriptAnchor) : undefined;
		c.transcriptAnchor = undefined;
		send(c, {
			protocolVersion: HOST_PROTOCOL_VERSION,
			t: "snapshot",
			meta,
			messages: transcriptPage ? [] : messages,
			transcriptPage,
			inflight,
			runningTools: [...running.values()],
			pendingUi,
			presentation,
			subagents: transcriptPage ? [] : subagents.capture(),
			runtimeEvents: transcriptPage ? undefined : runtimeEvents.capture(),
			conversationId,
			state,
			commands,
			changes,
			queue: queueRunner.snapshotQueue,
			queueMoves: true,
			queueAttachments: true,
			queueReplayGuards: true,
			contextActionGuards: true,
			review: refreshRecordedReview(),
		});
	} finally {
		finishScaleTiming("hostSnapshotBuild", startedAt);
	}
}

function titleFromPrompt(text: string): string {
	const line = text.trim().split("\n")[0].replace(/\s+/g, " ");
	return line.length > 60 ? `${line.slice(0, 57)}…` : line;
}

/** Clients that are people looking at the session (chat panels, `omp-pilot attach`), not the omp-pilot server or a one-shot `omp-pilot show`. */
function updateViewers(): void {
	const viewers = clients.filter(c => c.helloed && !c.name.startsWith("omp-pilot-server") && c.name !== "omp-pilot-show").length;
	if ((meta.viewers ?? 0) === viewers) return;
	meta.viewers = viewers;
	publishMeta(false);
}

function markUserActive(): void {
	meta.userActiveAt = Date.now();
	saveMeta();
}

function onClientMessage(c: Client, msg: ClientToHost): void {
	if ((msg.t === "hello" && msg.protocolVersion !== HOST_PROTOCOL_VERSION) || (msg.t !== "hello" && !c.helloed)) {
		const received = msg.t === "hello" && typeof msg.protocolVersion === "number" ? msg.protocolVersion : undefined;
		send(c, { t: "protocol_error", expected: HOST_PROTOCOL_VERSION, received,
			message: "Incompatible OMP Pilot host protocol. Upgrade the extension and restart this session host before reconnecting." });
		c.sock.end();
		return;
	}
	if ((msg.t === "rpc" || msg.t === "queue") && msg.guard) {
		const guard = msg.guard;
		const problem = (guard.sessionId !== undefined && guard.sessionId !== meta.ompSessionId) || (guard.sessionFile !== undefined && guard.sessionFile !== meta.ompSessionFile)
			? "The active conversation changed; nothing was admitted."
			: guard.busy && !agentActive ? "The agent is no longer working; nothing was admitted."
			: msg.t === "rpc" && msg.cmd.type === "set_auto_compaction" && guard.expectedAutoCompactionEnabled !== undefined &&
				guard.expectedAutoCompactionEnabled !== state?.autoCompactionEnabled ? "OMP's auto-compaction setting changed; try again."
			: stopping || finished || childExited || policyChanging || meta.permissionState?.status !== "ready" ? "Session permission policy is not ready; nothing was admitted."
			: msg.t === "queue" ? dispatchProblem() : undefined;
		if (problem) {
			send(c, { t: "response", res: { type: "response", id: msg.t === "rpc" ? msg.cmd.id : msg.requestId, command: msg.t === "rpc" ? msg.cmd.type : "queue", success: false, error: problem } });
			return;
		}
	}
	switch (msg.t) {
		case "hello":
			if (!c.helloed) {
				c.helloed = true;
				c.name = msg.client;
				if (msg.trace === true) c.traceOwner = c.name;
				setClientDebug(c, msg.debug === true);
				c.pagedTranscript = msg.pagedTranscript === true;
				const owner = c.name === args.traceClient;
				if (c.traceOwner !== undefined) {
					c.traceQueue = traceReplay(owner ? startupTrace : undefined);
					if (owner && startupTraceGap) c.traceGap = "pending";
				}
				// An inactive or later Trace period also retires the startup capture and its gap.
				if (clientWindow(c.name) === startupTraceWindow) {
					startupTrace = undefined;
					startupTraceBytes = 0;
					startupTraceGap = false;
				}
			}
			if (c.pagedTranscript) c.transcriptAnchor = msg.transcriptAnchor;
			void sendSnapshot(c);
			updateViewers();
			return;
		case "scale_sample":
			sendScaleSample(c, msg.id);
			return;
		case "transcript_page": {
			const includeSnapshot = msg.before === null && msg.direction !== "oldest";
			const page = c.pagedTranscript && msg.generation === transcriptPages.generation
				? buildTranscriptPage(msg.before, msg.anchor, msg.direction, includeSnapshot && !finished) : null;
			send(c, { t: "transcript_page", generation: msg.generation, requestId: msg.requestId, page,
				...(page && includeSnapshot ? { inflight, runningTools: [...running.values()] } : {}) });
			return;
		}
		case "trace": {
			const owner = msg.enabled === true ? msg.owner ?? c.name : undefined;
			if (msg.debug !== undefined) setClientDebug(c, msg.debug === true);
			if (c.traceOwner !== owner) {
				c.traceOwner = owner;
				c.traceQueue = owner !== undefined && !c.snapshotSent ? traceReplay() : undefined;
				c.traceGap = undefined;
			}
			return;
		}
		case "rpc": {
			// These operations may settle after a newer command from the same client.
			const correlated = msg.cmd.type === "steer_subagent" || isVoiceStart(msg.cmd.type) || msg.cmd.type === "live_stop" || contextOperationKind(msg.cmd) !== undefined;
			const correlation = correlated ? `${c.num}.${++rpcCorrelationSequence}` : c.num;
			const cmd: { type: string; id: string; [k: string]: unknown } = { ...msg.cmd, id: `c${correlation}:${msg.cmd.id ?? ""}` };
			if (cmd.type === "pilot_review") {
				try {
					const review = refreshRecordedReview();
					const ready = recordedRestorePlatformSupported && args.reviewRestore === true && reviewSupported && initialized && sessionSettled && !stopping && !finished && !agentActive && !policyChanging && !transitionFrames && !voiceRun && !pendingUi.length && !pendingBash.size && !running.size && !promptAdmissions.size && meta.permissionState?.status === "ready" && meta.permissionMode !== "plan" && c.helloed && !clients.some(other => other !== c && other.helloed);
					if (cmd.op === "disable" && (!c.helloed || !args.reviewRestore || recordedReview.applying || !recordedReview.invalidate(true))) {
						throw new Error("Recorded restore could not be disabled. Wait for any active restore and retry.");
					}
					const data = cmd.op === "disable" ? undefined : recordedReview.command(cmd, c.num, review, ready, () => acquireReviewAuthority(args.cwd, args.id));
					send(c, { t: "response", res: { type: "response", id: msg.cmd.id, command: cmd.type, success: true, data } });
					if (cmd.op === "mark" || cmd.op === "outcome" || cmd.op === "disable") refreshRecordedReview();
					if (cmd.op === "outcome" && !recordedReview.applying) queueRunner.schedule();
				} catch (error) {
					send(c, { t: "response", res: { type: "response", id: msg.cmd.id, command: cmd.type, success: false, error: error instanceof Error ? error.message : String(error) } });
				}
				return;
			}
			if (cmd.type === "set_host_tools" || cmd.type === "set_host_uri_schemes") {
				send(c, { t: "response", res: { type: "response", id: msg.cmd.id, command: cmd.type, success: false, error: "Pilot does not implement host-owned tool or URI handlers and cannot advertise them" } });
				return;
			}
			// Queries (get_*) are clients syncing; anything else is a person acting on the session.
			if (!cmd.type.startsWith("get_")) markUserActive();
			const text = msg.cmd.message;
			if (msg.cmd.type === "extension_ui_response" || (typeof text === "string" && text.trim() === `/${POLICY_SYNC_COMMAND}`)) {
				send(c, { t: "response", res: { type: "response", id: msg.cmd.id, command: msg.cmd.type, success: false, error: "Reserved Pilot policy command" } });
				return;
			}
			if (meta.permissionMode === "plan") {
				const problem = planCommandProblem(cmd);
				if (problem) {
					send(c, { t: "response", res: { type: "response", id: msg.cmd.id, command: cmd.type, success: false, error: problem } });
					return;
				}
			}
			// A local placeholder until omp titles the session itself (never sent: omp would treat it as a user title).
			if (cmd.type === "prompt" && meta.title === "New session" && typeof text === "string" && !text.startsWith("/")) {
				meta.title = titleFromPrompt(text);
				publishMeta();
			}
			if (["prompt", "abort_and_prompt"].includes(cmd.type) && meta.permissionMode === "plan" && typeof text === "string" && !/^[/!]/.test(text) && !text.startsWith(PLAN_PROMPT_PREFIX)) cmd.message = PLAN_PROMPT_PREFIX + text;
			if (cmd.type === "bash" && typeof msg.cmd.command === "string") pendingBash.set(cmd.id, msg.cmd.command);
			if (cmd.type === "set_model" && typeof msg.cmd.provider === "string" && typeof msg.cmd.modelId === "string") pendingModel.set(cmd.id, `${msg.cmd.provider}/${msg.cmd.modelId}`);
			if (cmd.type === "set_thinking_level" && typeof cmd.level === "string") pendingThinking.set(cmd.id, { level: cmd.level, generation: bindingGeneration });
			if (cmd.type === "steer_subagent" && typeof cmd.subagentId === "string" && typeof text === "string") {
				if (!conversationId) {
					send(c, { t: "response", res: { type: "response", id: msg.cmd.id, command: cmd.type, success: false, error: "The active conversation is not bound; nothing was admitted." } });
					return;
				}
				const subagentId = cmd.subagentId;
				const recipient = rec(subagents.get(subagentId)?.payload);
				pendingSubagentSteering.set(cmd.id, { sessionId: conversationId, subagentId, agent: str(recipient?.agent) || undefined, text });
			}
			const error = stopping ? "OMP is stopping" : sendOmp(cmd);
			if (error) {
				pendingBash.delete(cmd.id);
				pendingModel.delete(cmd.id);
				pendingThinking.delete(cmd.id);
				pendingSubagentSteering.delete(cmd.id);
				send(c, { t: "response", res: { type: "response", id: msg.cmd.id, command: cmd.type, success: false, error } });
			}
			return;
		}
		case "ui_response":
			{
				const pending = pendingUi.find(request => request.id === msg.res.id);
				if (!pending) {
					send(c, { t: "ui_resolved", id: msg.res.id });
					return;
				}
				if (policyChanging || !validUiResponse(pending, msg.res)) {
					send(c, { t: "ui_rejected", id: msg.res.id, message: policyChanging ? "Permission mode is changing; try again" : "OMP rejected this dialog answer; review it and try again" });
					return;
				}
				removePending(msg.res.id); // Consume before forwarding: first valid answer wins.
				let settled = false;
				const output = transcriptOutput;
				const completed = (error?: string, onFailure = failTransport): void => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					if (output === transcriptOutput) publishTranscript(output.resolveQuestion(msg.res.id, error ? "failed" : msg.res.cancelled === true ? "cancelled" : "resolved", error ? undefined : msg.res, error ? { error } : undefined));
					if (error) onFailure(error);
					else if (!stopping && !finished) { markUserActive(); queueRunner.schedule(); }
				};
				const timer = setTimeout(() => completed("Timed out delivering the extension dialog answer to OMP"), requestTimeout);
				try {
					const error = sendOmp({ ...msg.res, type: "extension_ui_response" }, failure => {
						if (failure) completed(`Could not deliver the extension dialog answer: ${String(failure)}`, failStdin);
						else completed();
					});
					if (error) completed(error);
				} catch (failure) { completed(String(failure)); }
			}
			return;
		case "queue": {
			if (msg.move !== undefined) {
				let move: QueueMoveResult;
				try {
					move = stopping || finished
						? { kind: "rejected", message: "The session is stopping; the queue operation was not applied." }
						: queueRunner.moveQueue(msg.move);
				} catch (error) {
					log("queue move failed", String(error));
					move = { kind: "unknown", message: "The queue owner could not confirm the result of the task move operation." };
				}
				// Publish the move's queue summary before its receipt, not in a later watcher cycle.
				if (move.kind === "admitted" || move.kind === "released" || (move.kind === "removed" && move.count > 0)) {
					saveMeta(true, false);
				}
				send(c, { t: "response", res: { type: "response", id: msg.requestId, command: "queue", success: move.kind !== "rejected" && move.kind !== "unknown", move } });
				return;
			}
			if (!Array.isArray(msg.ops)) {
				if (msg.requestId) send(c, { t: "response", res: { type: "response", id: msg.requestId, command: "queue", success: false, error: "The queue operation was missing." } });
				return;
			}
			try {
				if (stopping || finished) throw new Error("Session is stopping; task was not admitted.");
				const accepted = queueRunner.apply(msg.ops, msg.requestId !== undefined);
				if (msg.requestId) send(c, { t: "response", res: { type: "response", id: msg.requestId, command: "queue", success: accepted, ...(accepted ? {} : { error: queueRunner.queueError ?? "Could not persist the task queue." }) } });
			} catch (error) {
				if (msg.requestId) send(c, { t: "response", res: { type: "response", id: msg.requestId, command: "queue", success: false, error: String(error) } });
				else retainOutput({ type: "notice", level: "error", message: String(error) });
			}
			return;
		}
		case "mode":
			if (recordedReview.applying) { addNotice("warning", "Wait for the recorded editor restore before changing permission mode."); return; }
			if (isPermissionMode(msg.mode) && !policyChanging && (msg.mode !== meta.permissionMode || meta.permissionState?.status !== "ready")) {
				markUserActive();
				void setPermissionMode(msg.mode);
			}
			return;
		case "note":
			retainOutput({ type: "notice", level: msg.level, message: msg.message, markdown: msg.markdown });
			return;
		case "rename":
			if (recordedReview.applying) { addNotice("warning", "Wait for the recorded editor restore before renaming the session."); return; }
			meta.title = msg.title;
			userTitle = true;
			persistUserTitle(msg.title);
			{
				const error = sendOmp({ type: "set_session_name", name: msg.title });
				if (error && meta.permissionState?.status === "ready") failTransport(error);
			}
			publishMeta();
			return;
		case "stop":
			void stop("client request");
			return;
	}
}


/** A failed transition never leaves an active-mode claim or dispatch permission behind. */
function policyFailure(error: unknown): void {
	if (childExited || stopping || finished || meta.permissionState?.status === "error") return;
	const message = error instanceof Error && !(error instanceof SyntaxError) && !("code" in error)
		? safeDiagnostic(error.message) : "Could not read or update the permission policy";
	meta.permissionMode = undefined;
	try { nativePolicy.block(); } catch { log("Could not publish the blocked policy; host dispatch remains disabled"); }
	// This is live state, not a permanent transcript incident. A root shutdown also removes the ack.
	meta.permissionState = { status: "error", requested: nativePolicy.state.mode, revision: nativePolicy.state.revision, error: message };
	publishMeta();
}

async function synchronizePolicy(invoke: boolean): Promise<void> {
	meta.permissionMode = undefined;
	meta.permissionState = { status: "initializing", requested: nativePolicy.state.mode, revision: nativePolicy.state.revision };
	publishMeta();
	try {
		if (invoke) {
			const response = await request({ type: "prompt", message: `/${POLICY_SYNC_COMMAND}` });
			if (!response.success) throw new Error(`Policy synchronization command failed: ${String(response.error)}`);
		}
		const mode = await nativePolicy.wait(child.pid!, meta.ompSessionId ?? "", requestTimeout);
		if (childExited || stopping || finished) throw new Error("OMP stopped during policy synchronization");
		meta.permissionMode = mode;
		meta.permissionState = { status: "ready", requested: mode, revision: nativePolicy.state.revision };
		publishMeta();
	} catch (error) {
		policyFailure(error);
		throw error;
	}
}

/** Abort before any restrictive cutover; active external writers are not revoked by a mode flag. */
async function setPermissionMode(mode: PermissionMode): Promise<void> {
	policyChanging = true;
	meta.permissionMode = undefined;
	meta.permissionState = { status: "initializing", requested: mode, revision: nativePolicy.state.revision + 1 };
	publishMeta();
	try {
		nativePolicy.block();
		if (agentActive || running.size || pendingUi.length || pendingBash.size || promptAdmissions.size) {
			const aborted = await request({ type: "abort" });
			if (!aborted.success) throw new Error(`Could not stop the current turn: ${String(aborted.error)}`);
		}
		const end = performance.now() + requestTimeout;
		let settled = false;
		while (performance.now() < end) {
			const response = await request({ type: "get_state" });
			const next = rec(response.data);
			if (!response.success || !next) throw new Error("Could not establish OMP quiescence");
			if (next.isSettled === true && next.hasPendingAsyncWork === false && next.isStreaming === false && next.isCompacting === false && running.size === 0 && pendingBash.size === 0 && pendingUi.length === 0 && promptAdmissions.size === 0) { settled = true; break; }
			await delay(25);
		}
		if (!settled || voiceRun) throw new Error("Cannot change mode until live, background and current work has stopped");
		const subagents = await request({ type: "get_subagents" });
		const children = rec(subagents.data)?.subagents;
		if (!subagents.success || !Array.isArray(children) || children.some(child => !["completed", "failed", "cancelled", "aborted", "error", "done"].includes(String(rec(child)?.status)))) throw new Error("Cannot change mode while subagents may still write");
		nativePolicy.prepare(mode);
		await synchronizePolicy(true);
		const launchFile = path.join(dir, "launch.json");
		const launch = readJson<Record<string, unknown>>(launchFile) ?? {};
		const current = Array.isArray(launch.ompArgs) ? launch.ompArgs.filter((argument): argument is string => typeof argument === "string") : args.ompArgs;
		const temporary = `${launchFile}.${process.pid}.tmp`;
		fs.writeFileSync(temporary, JSON.stringify({ ...launch, ompArgs: applyFlags(withoutApprovalArgs(current), { ...readFlags(current), approvalMode: mode }) }), { mode: 0o600 });
		fs.renameSync(temporary, launchFile);
		addNotice("info", `Permission mode: ${PERMISSION_MODE_INFO[mode].label}. ${PERMISSION_MODE_INFO[mode].detail}.`);
	} catch (error) {
		policyFailure(error);
	} finally {
		policyChanging = false;
		queueRunner.schedule();
	}
}

// We hold the session lock: a socket file left at our path belongs to a dead (or exiting) host.
if (!IS_WINDOWS) {
	try {
		fs.unlinkSync(socketPath);
	} catch {
		/* not present */
	}
}
const server = net.createServer(sock => {
	const c: Client = { num: ++clientSeq, sock, helloed: false, debug: false, snapshotSent: false, name: "" };
	clients.push(c);
	const rl = readline.createInterface({ input: sock, crlfDelay: Infinity });
	rl.on("error", () => {});
	rl.on("line", line => {
		if (!line.trim()) return;
		try {
			onClientMessage(c, JSON.parse(line) as ClientToHost);
		} catch (err) {
			log("client message error", String(err));
		}
	});
	const drop = () => {
		const idx = clients.indexOf(c);
		if (idx < 0) return;
		sock.removeAllListeners("drain");
		c.largeWrite = undefined;
		c.traceQueue = undefined;
		if (c.deliveryGap && c.name) {
			if (deliveryGapClients.size >= 256) deliveryGapClients.delete(deliveryGapClients.values().next().value!);
			deliveryGapClients.add(clientWindow(c.name));
		}
		clients.splice(idx, 1);
		setClientDebug(c, false);
		recordedReview.disconnect(c.num);
		if (!recordedReview.applying) queueRunner.schedule();
		updateViewers();
	};
	sock.on("close", drop);
	sock.on("error", drop);
});
server.on("error", err => {
	log("socket server error", String(err));
	if (!finished) void stop("socket unavailable");
});
server.listen(socketPath, () => {
	if (!IS_WINDOWS) {
		try {
			fs.chmodSync(socketPath, 0o600);
		} catch (err) {
			log("chmod failed", String(err));
		}
	}
	log("listening", socketPath);
});

// ---------- shutdown ----------
let stopping = false;
async function stop(reason: string): Promise<void> {
	if (stopping) return;
	stopping = true;
	setScaleWorkEnabled(false);
	log("stopping:", reason);
	if (!stdinFailure) meta.exitReason ??= "stopped";
	if (setAwaitingAsyncWork(false)) publishMeta();
	startupDeadline.cancel();
	clearTimeout(stateTimer);
	// After stdin fails, OMP can still settle a dialog on stdout. Interrupt the rest in finish().
	if (!stdinFailure) {
		for (const frame of transcriptOutput.interrupt()) publishTranscript(frame);
		sendOmp({ type: "abort" });
	}
	setTimeout(() => child.stdin.end(), 300);
	setTimeout(() => child.kill("SIGTERM"), 6000).unref();
	setTimeout(() => child.kill("SIGKILL"), 10000).unref();
}

let finished = false;
function finish(code: number | null, reason: string): void {
	if (finished) return;
	finished = true;
	setScaleWorkEnabled(false);
	startupDeadline.cancel();
	clearTimeout(stateTimer);
	clearTimeout(costTimer);
	costOnFlush = false;
	stopSubtaskRosterLog();
	if (transitionFrames) {
		for (let index = 0; index < transitionFrames.length; index++) debugEvent("discarded a buffered conversation-transition event because the host stopped before replay");
		transitionFrames = undefined;
	}
	for (const frame of transcriptOutput.interrupt()) publishTranscript(frame);
	pendingContextOperations.clear();
	activeCompactionReceipts.clear();
	if (state) state = projectContextActivity({ ...state });
	if (meta.ompSessionId && state?.sessionId === meta.ompSessionId) {
		const { contextUsage, responseUsage } = state as SessionUsage;
		if (contextUsage || responseUsage) meta.stoppedUsage = { contextUsage, responseUsage };
	}
	for (const [id, resolve] of hostPending) resolve({ type: "response", id, success: false, error: `OMP stopped: ${reason}` }, "local");
	meta.status = "stopped";
	delete meta.awaitingAsyncWork;
	delete meta.historyLoad;
	meta.exitCode = code;
	meta.exitReason = meta.exitReason ?? reason;
	for (const ui of [...pendingUi]) broadcast({ t: "ui_resolved", id: ui.id });
	pendingUi.length = 0;
	presentation = emptyPresentation();
	inflight = null;
	running.clear();
	subagentRevisions.clear();
	childSnapshots.clear();
	rootStreamAttempts.clear();
	childStreams.clear();
	settledChildStreams.clear();
	settledChildStreamEntries = 0;
	publishHistoryReset("stopped");
	// Closing a listening Unix socket unlinks its path (libuv, by name). Do it while the path is surely
	// ours: before meta says "stopped", no successor host can start and bind there. Connected clients
	// stay connected and still get the final meta below.
	server.close();
	saveMeta(true);
	// meta says stopped: a successor may start now, while this process winds down.
	releaseLock(lockFile);
	broadcast({ t: "meta", meta });
	setTimeout(() => {
		for (const c of clients) c.sock.end();
		process.exit(0);
	}, 200);
}
