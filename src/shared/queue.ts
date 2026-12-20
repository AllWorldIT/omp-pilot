// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Task queue model shared by the session host (which runs it) and the extension (which edits
// queues of stopped sessions directly on disk). Pure apart from the small file helpers.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { attachedFilesPrompt, attachmentBasename } from "./attached-files";
import { type QueueFile, type QueueImage, type QueueMove, type QueueMoveResult, type QueueOp, type QueueTask, type QueueTaskOptions, type QueueTaskStatus, type SessionMeta, type TaskQueue, needsExtendedEdit, needsExtendedQueue, sessionDir, sessionsRoot } from "./protocol";
import { MAX_RPC_FRAME_BYTES } from "./rpc-frame";
import { isSessionId } from "./vscode-open";
import { fields, integer, isImageMimeType, validAttachmentPath, validAttachments, validFileMetadata, WEBVIEW_LIMITS } from "./webview-message";

const STATUSES: Record<QueueTaskStatus, true> = { pending: true, running: true, done: true, failed: true, skipped: true };
/** Longer task titles are cut: long prompts belong in the notes. */
export const MAX_TITLE = 500;
export const MAX_NOTES = WEBVIEW_LIMITS.text;
const MAX_TASKS = 500;
export const QUEUE_INPUT_UPGRADE = "This host cannot queue attachments or long prompts. Use Upgrade Session Host, or stop and resume the session when idle, then retry. The queue was not changed.";
export const MAX_SUBTASKS = 200;
export const MAX_RETRIES = 10;
/** A day; longer runs are almost certainly a typo. */
export const MAX_TIMEOUT_MINUTES = 24 * 60;
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"];

export function emptyQueue(): TaskQueue {
	return { tasks: [], autoRun: false };
}

function newId(): string {
	return crypto.randomBytes(5).toString("hex");
}

function cleanTitle(v: unknown): string {
	return typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, MAX_TITLE) : "";
}

/** Can a task or checklist title store this input without changing it? */
export function fitsTaskTitle(text: string): boolean {
	return text.length <= MAX_TITLE && cleanTitle(text) === text;
}

function clampIndex(index: unknown, length: number): number {
	const n = typeof index === "number" && Number.isFinite(index) ? Math.trunc(index) : length;
	return Math.max(0, Math.min(length, n));
}

function rec(v: unknown): Record<string, unknown> | undefined {
	// Parsed JSON object; arrays/primitives excluded.
	return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function finite(v: unknown): number | undefined {
	return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** Validated task options; undefined when nothing is set (so old/plain tasks stay plain). */
export function normalizeOptions(raw: unknown): QueueTaskOptions | undefined {
	const r = rec(raw);
	if (!r) return undefined;
	const out: QueueTaskOptions = {};
	const model = typeof r.model === "string" ? r.model.trim() : "";
	// `provider/modelId`; ids may contain further slashes (openrouter/anthropic/…).
	if (/^[^/\s]+\/\S+$/.test(model)) out.model = model;
	if (typeof r.thinking === "string" && THINKING_LEVELS.includes(r.thinking)) out.thinking = r.thinking;
	if (r.freshContext === true) out.freshContext = true;
	const retries = finite(r.retries);
	if (retries !== undefined && retries >= 1) out.retries = Math.min(MAX_RETRIES, Math.trunc(retries));
	const timeout = finite(r.timeoutMinutes);
	if (timeout !== undefined && timeout > 0) out.timeoutMinutes = Math.min(MAX_TIMEOUT_MINUTES, timeout);
	return Object.keys(out).length ? out : undefined;
}

/** Clears the outcome of a previous run so the task can run again from scratch. */
function resetRun(t: QueueTask): void {
	t.startedAt = undefined;
	t.finishedAt = undefined;
	t.summary = undefined;
	delete t.attempts;
	delete t.durationMs;
	delete t.cost;
	delete t.interrupted;
}

/**
 * A queue whose host died (crash, reboot) while a task ran: the task goes back to pending, marked
 * interrupted, and the whole queue stops (auto-run off, scheduled start dropped). Interrupted work
 * is excluded from dispatch until explicitly requeued with `run`, a status edit, or a schedule.
 * Simply enabling auto-run must not replay a possibly side-effected task. Returns false when no
 * task was running.
 */
export function settleInterrupted(q: TaskQueue, now = Date.now()): boolean {
	const running = q.tasks.filter(t => t.status === "running");
	if (running.length === 0) return false;
	for (const t of running) Object.assign(t, { status: "pending", interrupted: now, finishedAt: undefined, summary: "Interrupted: the session host stopped while this task ran (crash or reboot). Review its effects, then explicitly run it again to restart it." });
	q.autoRun = false;
	delete q.startAt;
	return true;
}

function subtaskInput(v: unknown): { title: string; done: boolean } | undefined {
	const r = rec(v);
	const title = cleanTitle(r ? r.title : v);
	return title ? { title, done: r?.done === true } : undefined;
}

type StoredAttachment = QueueImage | Extract<QueueFile, { sha256: string }>;

function isDigest(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

/** Never drop an unreadable input or interpret a supplied path as queue-owned storage. */
function restoreAttachments(task: QueueTask, source: { images?: unknown; files?: unknown }): void {
	const { images, files } = source;
	let total = 0;
	if (images !== undefined) {
		if (!Array.isArray(images) || !images.length || images.length > WEBVIEW_LIMITS.attachments) throw new Error("Invalid queued image list");
		task.images = images.map(item => {
			const image = rec(item);
			if (!image || !fields(image, ["sha256", "mimeType", "size"]) || !isDigest(image.sha256)
				|| !isImageMimeType(image.mimeType) || !integer(image.size, 1, WEBVIEW_LIMITS.attachmentBytes)) throw new Error("Invalid queued image reference");
			total += image.size;
			return { sha256: image.sha256, mimeType: image.mimeType, size: image.size };
		});
	}
	if (files !== undefined) {
		if (!Array.isArray(files) || !files.length || files.length + (task.images?.length ?? 0) > WEBVIEW_LIMITS.attachments) throw new Error("Invalid queued file list");
		task.files = files.map(item => {
			const file = rec(item);
			if (!file || !fields(file, ["name", "mimeType", "size", "path", "sha256"]) || !validFileMetadata(file)) throw new Error("Invalid queued file metadata");
			const { name, mimeType, size, path, sha256 } = file;
			if (validAttachmentPath(path) && sha256 === undefined) return { name, mimeType, size, path };
			if (path !== undefined || !isDigest(sha256) || !integer(size, 0, WEBVIEW_LIMITS.attachmentBytes)) throw new Error("Invalid queued file reference");
			total += size;
			return { name, mimeType, size, sha256 };
		});
	}
	if (total > WEBVIEW_LIMITS.totalAttachmentBytes) throw new Error("Queued attachments exceed the size limit");
}

/** Validates/normalizes anything read from disk or the wire into a well-formed queue. */
export function normalizeQueue(raw: unknown): TaskQueue {
	const r = rec(raw);
	if (!r) return emptyQueue();
	const seen = new Set<string>();
	const tasks: QueueTask[] = [];
	for (const t of Array.isArray(r.tasks) ? r.tasks : []) {
		const tr = rec(t);
		const title = cleanTitle(tr?.title);
		if (!tr || !title) continue;
		let id = typeof tr.id === "string" && tr.id ? tr.id : newId();
		if (seen.has(id)) id = newId();
		seen.add(id);
		const status = typeof tr.status === "string" && tr.status in STATUSES ? (tr.status as QueueTaskStatus) : "pending";
		const subSeen = new Set<string>();
		const subtasks = (Array.isArray(tr.subtasks) ? tr.subtasks : [])
			.map(s => rec(s))
			.filter((s): s is Record<string, unknown> => !!s && !!cleanTitle(s.title))
			.slice(0, MAX_SUBTASKS)
			.map(s => {
				let sid = typeof s.id === "string" && s.id ? s.id : newId();
				if (subSeen.has(sid)) sid = newId();
				subSeen.add(sid);
				return { id: sid, title: cleanTitle(s.title), done: s.done === true };
			});
		const task: QueueTask = {
			id,
			title,
			notes: typeof tr.notes === "string" && tr.notes.trim() ? tr.notes.slice(0, MAX_NOTES) : undefined,
			subtasks,
			status,
			createdAt: typeof tr.createdAt === "number" ? tr.createdAt : Date.now(),
			startedAt: typeof tr.startedAt === "number" ? tr.startedAt : undefined,
			finishedAt: typeof tr.finishedAt === "number" ? tr.finishedAt : undefined,
			summary: typeof tr.summary === "string" ? tr.summary.slice(0, 4000) : undefined,
		};
		// Newer fields only when present, so files from older versions round-trip unchanged.
		restoreAttachments(task, tr);
		const options = normalizeOptions(tr.options);
		if (options) task.options = options;
		const attempts = finite(tr.attempts);
		if (attempts !== undefined && attempts > 0) task.attempts = Math.trunc(attempts);
		const duration = finite(tr.durationMs);
		if (duration !== undefined && duration >= 0) task.durationMs = duration;
		const cost = finite(tr.cost);
		if (cost !== undefined && cost >= 0) task.cost = cost;
		const interrupted = finite(tr.interrupted);
		if (interrupted !== undefined && interrupted > 0 && status === "pending") task.interrupted = interrupted;
		tasks.push(task);
		if (tasks.length >= MAX_TASKS) break;
	}
	const q: TaskQueue = { tasks, autoRun: r.autoRun === true };
	const startAt = finite(r.startAt);
	if (startAt !== undefined && startAt > 0) q.startAt = startAt;
	return q;
}

function movableTask(task: QueueTask): boolean {
	// Crash recovery uses interrupted; an explicit abort of a running turn records this summary.
	return task.status !== "running" && task.interrupted === undefined && !(task.status === "pending" && task.summary === "Interrupted.");
}

// Persisted holds use a stable prefix so recovery wording can change without arming old copies.
const MOVE_HOLD_PREFIX = "Move pending:";
const MOVE_HOLD_SUMMARY = `${MOVE_HOLD_PREFIX} Check the source and destination queues before running this task. Review any earlier effects and keep only the copy you intend to run.`;

function heldForMove(task: QueueTask): boolean {
	return task.status === "pending" && task.interrupted !== undefined && task.summary?.startsWith(MOVE_HOLD_PREFIX) === true;
}

/** An earlier run may have had effects; a move's dispatch hold is not a run outcome. */
export function isInterruptedRun(task: QueueTask): boolean {
	return task.status === "pending" && task.interrupted !== undefined && !heldForMove(task);
}

function matchesInterruptions(tasks: QueueTask[], snapshot: unknown): boolean {
	if (!Array.isArray(snapshot)) return false;
	const current = new Map<string, number | undefined>();
	for (const task of tasks) if (isInterruptedRun(task)) current.set(task.id, task.interrupted);
	if (current.size !== snapshot.length) return false;
	for (const raw of snapshot) {
		const entry = rec(raw);
		if (typeof entry?.id !== "string" || typeof entry.interrupted !== "number" || current.get(entry.id) !== entry.interrupted) return false;
		current.delete(entry.id);
	}
	return true;
}

/** Compute one owner operation without changing the current queue. Publish the result after saving next. */

export interface QueueMovePlan {
	result: QueueMoveResult;
	next?: TaskQueue;
}
export function planQueueMove(queue: TaskQueue, move: QueueMove): QueueMovePlan {
	const reject = (message: string) => ({ result: { kind: "rejected" as const, message } });
	switch (move.op) {
		case "inspect": {
			if (!Array.isArray(move.ids)) return reject("The source selection is missing.");
			const ids = new Set(move.ids);
			const tasks = queue.tasks.filter(task => ids.has(task.id));
			if (!tasks.length || tasks.length !== ids.size) return reject("At least one selected task is no longer in the source queue.");
			if (tasks.some(task => !movableTask(task))) return reject("Running or interrupted tasks cannot be moved.");
			return { result: { kind: "inspected", tasks } };
		}
		// A distinct wire verb prevents an older owner from admitting a runnable copy.
		case "admitHeld": {
			if (!Array.isArray(move.tasks) || !move.tasks.length) return reject("The move selection is empty.");
			if (queue.tasks.length + move.tasks.length > MAX_TASKS) return reject("The destination queue does not have room for all selected tasks.");
			if (move.tasks.some(task => !movableTask(task))) return reject("Running or interrupted tasks cannot be moved.");
			const index = move.before === undefined ? queue.tasks.length : queue.tasks.findIndex(task => task.id === move.before);
			if (index < 0) return reject("The task at the drop position is no longer in the destination queue.");
			const now = Date.now();
			const next = applyQueueOps(queue, move.tasks.map((task, offset) => ({
				op: "add" as const,
				title: task.title,
				notes: task.notes,
				subtasks: task.subtasks.map(subtask => ({ title: subtask.title, done: subtask.done })),
				options: task.options,
				index: index + offset,
			})), now);
			if (next.tasks.length !== queue.tasks.length + move.tasks.length) return reject("The destination could not admit every selected task.");
			const used = new Set<string>();
			for (const { id } of queue.tasks) used.add(id);
			for (const { id } of move.tasks) used.add(id);
			const ids: string[] = [];
			for (let offset = 0; offset < move.tasks.length; offset++) {
				const task = next.tasks[index + offset];
				restoreAttachments(task, move.tasks[offset]);
				if (used.has(task.id)) return reject("Could not assign distinct destination task IDs.");
				used.add(task.id);
				ids.push(task.id);
				task.interrupted = now;
				task.summary = MOVE_HOLD_SUMMARY;
			}
			return { result: { kind: "admitted", ids }, next };
		}
		case "remove": {
			if (!Array.isArray(move.tasks) || !move.tasks.length) return reject("The source selection is missing.");
			const expected = new Map(move.tasks.map(task => [task.id, task]));
			const tasks = queue.tasks.filter(task => {
				const snapshot = expected.get(task.id);
				return !snapshot || !movableTask(task) || !isDeepStrictEqual(normalizeQueue({ tasks: [task] }).tasks[0], normalizeQueue({ tasks: [snapshot] }).tasks[0]);
			});
			const count = queue.tasks.length - tasks.length;
			return { result: { kind: "removed", count }, ...(count ? { next: { ...queue, tasks } } : {}) };
		}
		case "release": {
			if (!Array.isArray(move.ids) || !move.ids.length) return reject("The destination selection is missing.");
			const ids = new Set(move.ids);
			let count = 0;
			const tasks = queue.tasks.map(task => {
				if (!ids.has(task.id) || !heldForMove(task)) return task;
				const released = { ...task };
				delete released.interrupted;
				delete released.summary;
				count++;
				return released;
			});
			if (count !== move.ids.length) return reject("At least one destination task is missing or no longer held for this move.");
			return { result: { kind: "released" }, next: { ...queue, tasks } };
		}
		default:
			return reject("Unsupported task move operation; update and restart the session host.");
	}
}

/** These edits can push an existing attachment prompt over the transport limit. */
export function expandsTaskPrompt(op: QueueOp): op is Extract<QueueOp, { op: "addSubtask" | "updateSubtask" | "update" }> {
	return op?.op === "addSubtask" || (op?.op === "updateSubtask" && op.title !== undefined)
		|| (op?.op === "update" && (op.title !== undefined || op.notes !== undefined));
}

/** Apply owner edits, durably publishing inline bytes before their references can be saved. */
export function prepareQueueEdit(file: string, queue: TaskQueue, ops: QueueOp[], inputLimit = MAX_RPC_FRAME_BYTES): TaskQueue {
	const pending = ops.some(needsExtendedEdit) ? new Map<StoredAttachment, Buffer>() : undefined;
	const next = applyQueueOps(queue, ops, Date.now(), pending);
	if (!pending && !ops.some(expandsTaskPrompt)) return next;
	// Validate final inputs, including copies made before removing the edited original.
	const unchanged = new Set<string>();
	for (const task of queue.tasks) if (needsExtendedQueue(task)) unchanged.add(task.id);
	for (const op of ops) if (expandsTaskPrompt(op)) unchanged.delete(op.id);
	const writes = pending && new Map<string, Buffer>();
	for (const task of next.tasks) {
		if (!needsExtendedQueue(task) || unchanged.has(task.id)) continue;
		checkedTaskPrompt(file, task, inputLimit);
		if (pending && writes) for (const ref of storedAttachments(task)) {
			const bytes = pending.get(ref);
			if (bytes) writes.set(attachmentFile(file, ref), bytes);
		}
	}
	if (!writes) return next;
	try {
		for (const [location, bytes] of writes) writeDurableFile(location, bytes);
	} catch (error) {
		removeUnusedAttachments(file, new Set(writes.keys()), queue);
		throw error;
	}
	return next;
}

/** Only these outcomes may be discarded by Clear Finished Tasks. */
export function isFinishedTask(task: QueueTask): boolean {
	return task.status === "done" || task.status === "skipped";
}

/** Applies edits; a stale replay guard or invalid attachment rejects the whole edit. */
export function applyQueueOps(queue: TaskQueue, ops: QueueOp[], now = Date.now(), pendingAttachments?: Map<StoredAttachment, Buffer>): TaskQueue {
	const q: TaskQueue = { ...queue, tasks: queue.tasks.map(t => ({ ...t, subtasks: t.subtasks.map(s => ({ ...s })) })) };
	const find = (id: unknown) => q.tasks.findIndex(t => t.id === id);
	for (const op of Array.isArray(ops) ? ops : []) {
		const o = rec(op);
		if (!o) continue;
		switch (o.op) {
			case "add": {
				const attached = o.images !== undefined || o.files !== undefined;
				const title = cleanTitle(o.title);
				if (!title || q.tasks.length >= MAX_TASKS) {
					if (pendingAttachments || attached) throw new Error("Task queue could not admit every task. Check its capacity and task titles; nothing was added.");
					break;
				}
				const subtasks = (Array.isArray(o.subtasks) ? o.subtasks : [])
					.map(subtaskInput)
					.filter((s): s is { title: string; done: boolean } => !!s)
					.slice(0, MAX_SUBTASKS)
					.map(s => ({ id: newId(), ...s }));
				const notes = typeof o.notes === "string" && o.notes.trim() ? o.notes.slice(0, MAX_NOTES) : undefined;
				const task: QueueTask = { id: newId(), title, notes, subtasks, status: "pending", createdAt: now };
				if (attached) {
					if (!pendingAttachments || !validAttachments(o) || o.images?.length === 0 || o.files?.length === 0) {
						throw new Error("Invalid task attachments. Check the images, files and attachment limits. Nothing was queued.");
					}
					if (o.images && o.images.reduce((n, image) => n + image.data.length, 0) > MAX_RPC_FRAME_BYTES) throw new Error(PROMPT_SIZE_ERROR);
					const stage = <T extends { mimeType: string } | { name: string; mimeType?: string }>(data: string, metadata: T) => {
						const bytes = Buffer.from(data, "base64");
						const ref = { ...metadata, sha256: crypto.hash("sha256", bytes), size: bytes.length };
						pendingAttachments.set(ref, bytes);
						return ref;
					};
					if (o.images) task.images = o.images.map(({ mimeType, data }) => stage(data, { mimeType }));
					if (o.files) task.files = o.files.map(({ name, mimeType, size, path, data }) => data === undefined
						? { name, mimeType, size, path: path! } : stage(data, { name, mimeType }));
				}
				const options = normalizeOptions(o.options);
				if (options) task.options = options;
				if (o.done === true) Object.assign(task, { status: "done", finishedAt: now });
				q.tasks.splice(clampIndex(o.index, q.tasks.length), 0, task);
				break;
			}
			case "update": {
				const t = q.tasks[find(o.id)];
				if (!t) break;
				const title = cleanTitle(o.title);
				if (title) t.title = title;
				if (typeof o.notes === "string") t.notes = o.notes.trim() ? o.notes.slice(0, MAX_NOTES) : undefined;
				// The host owns a running task's outcome; clients can't flip it mid-run.
				if (typeof o.status === "string" && o.status in STATUSES && o.status !== "running" && t.status !== "running") {
					if (heldForMove(t)) delete t.summary;
					t.status = o.status as QueueTaskStatus;
					delete t.interrupted;
					if (t.status === "done" || t.status === "skipped") {
						t.finishedAt = now;
						if (t.status === "done") for (const s of t.subtasks) s.done = true;
					}
					if (t.status === "pending") resetRun(t);
				}
				break;
			}
			case "remove": {
				const i = find(o.id);
				if (i >= 0 && q.tasks[i].status !== "running") q.tasks.splice(i, 1);
				break;
			}
			case "move": {
				const i = find(o.id);
				if (i < 0) break;
				const [t] = q.tasks.splice(i, 1);
				q.tasks.splice(clampIndex(o.index, q.tasks.length), 0, t);
				break;
			}
			case "addSubtask": {
				const t = q.tasks[find(o.id)];
				const title = cleanTitle(o.title);
				if (t && title && t.subtasks.length < MAX_SUBTASKS) t.subtasks.push({ id: newId(), title, done: false });
				break;
			}
			case "updateSubtask": {
				const s = q.tasks[find(o.id)]?.subtasks.find(x => x.id === o.subtaskId);
				if (!s) break;
				const title = cleanTitle(o.title);
				if (title) s.title = title;
				if (typeof o.done === "boolean") s.done = o.done;
				break;
			}
			case "removeSubtask": {
				const t = q.tasks[find(o.id)];
				if (t) t.subtasks = t.subtasks.filter(s => s.id !== o.subtaskId);
				break;
			}
			case "moveSubtask": {
				const t = q.tasks[find(o.id)];
				const i = t ? t.subtasks.findIndex(s => s.id === o.subtaskId) : -1;
				if (!t || i < 0) break;
				const [s] = t.subtasks.splice(i, 1);
				t.subtasks.splice(clampIndex(o.index, t.subtasks.length), 0, s);
				break;
			}
			case "autoRun":
				q.autoRun = o.value === true;
				delete q.startAt;
				break;
			case "clearDone":
				q.tasks = q.tasks.filter(t => !isFinishedTask(t));
				break;
			case "run": {
				// Promote the task to the front of the pending work and arm the runner.
				const explicit = typeof o.id === "string";
				const i = explicit ? find(o.id) : q.tasks.findIndex(t => t.status === "pending");
				const task = q.tasks[i];
				if (o.expectedInterruption !== undefined && (!explicit || !task || task.status === "running" || (task.interrupted ?? null) !== o.expectedInterruption)) {
					throw new Error("This task changed. Review it again before using Run Now. The queue was not changed.");
				}
				if (task && task.status !== "running" && (explicit || !heldForMove(task))) {
					const [t] = q.tasks.splice(i, 1);
					t.status = "pending";
					resetRun(t);
					const firstOpen = q.tasks.findIndex(x => x.status === "pending" || x.status === "running");
					q.tasks.splice(firstOpen < 0 ? q.tasks.length : firstOpen, 0, t);
				}
				q.autoRun = true;
				delete q.startAt;
				break;
			}
			case "setOptions": {
				const t = q.tasks[find(o.id)];
				if (!t) break;
				const options = normalizeOptions(o.options);
				if (options) t.options = options;
				else delete t.options;
				break;
			}
			case "duplicate": {
				const i = find(o.id);
				if (i < 0 || q.tasks.length >= MAX_TASKS) break;
				const src = q.tasks[i];
				const copy: QueueTask = { id: newId(), title: src.title, notes: src.notes, subtasks: src.subtasks.map(s => ({ id: newId(), title: s.title, done: false })), status: "pending", createdAt: now };
				if (src.options) copy.options = { ...src.options };
				if (src.images) copy.images = src.images;
				if (src.files) copy.files = src.files;
				q.tasks.splice(i + 1, 0, copy);
				break;
			}
			case "retryFailed":
				for (const t of q.tasks) {
					if (t.status !== "failed") continue;
					t.status = "pending";
					resetRun(t);
				}
				break;
			case "schedule": {
				// A scheduled start means "not now": the runner waits for the time. Scheduling is a person
				// restarting the queue, but not choosing which copy to keep after an uncertain move.
				const at = finite(o.at);
				if (at !== undefined && at > 0) {
					if (o.expectedInterruptions !== undefined && !matchesInterruptions(q.tasks, o.expectedInterruptions)) {
						throw new Error("The interrupted tasks changed. Review them again before scheduling the queue. The queue was not changed.");
					}
					q.startAt = at;
					q.autoRun = false;
					for (const t of q.tasks) if (isInterruptedRun(t)) resetRun(t);
				} else if (o.at === null) delete q.startAt;
				break;
			}
		}
	}
	return q;
}

export function queueSummary(q: TaskQueue): NonNullable<SessionMeta["queue"]> {
	const out: NonNullable<SessionMeta["queue"]> = {
		pending: q.tasks.filter(t => t.status === "pending").length,
		running: q.tasks.filter(t => t.status === "running").length,
		done: q.tasks.filter(t => t.status === "done").length,
		total: q.tasks.length,
		autoRun: q.autoRun,
	};
	if (q.startAt) out.startAt = q.startAt;
	const interrupted = q.tasks.filter(isInterruptedRun).length;
	if (interrupted) out.interrupted = interrupted;
	return out;
}

/** Wait before auto-retry number `attempt` (1-based): base, 2×, 4×… capped at 5 minutes. */
export function retryDelay(attempt: number, baseMs = 10_000): number {
	return Math.min(5 * 60_000, baseMs * 2 ** Math.max(0, attempt - 1));
}

export function nextPending(q: TaskQueue): QueueTask | undefined {
	const next = q.tasks.find(t => t.status === "pending");
	return next?.interrupted === undefined ? next : undefined;
}

/** The prompt omp receives for a queued task. */
export function taskPrompt(task: QueueTask, position: { index: number; total: number }, file: string): string {
	const lines = [`[Task ${position.index}/${position.total} from the queue] ${task.title}`];
	if (task.notes) lines.push("", task.notes);
	if (task.subtasks.length) {
		lines.push("", "Subtasks:");
		for (const s of task.subtasks) lines.push(`- [${s.done ? "x" : " "}] ${s.title}`);
	}
	if (task.files) lines.push("", attachedFilesPrompt(task.files, ref => "path" in ref ? ref.path : attachmentFile(file, ref)));
	lines.push("", "Work through this task completely (track the subtasks with your todo tool), verify the result, and finish with a short summary of what you did.");
	return lines.join("\n");
}

const PROMPT_SIZE_ERROR = "The task exceeds OMP’s prompt size limit. Split the task, attach long text as a file, or use smaller images.";

/** OMP accepts one JSONL command. Count file paths, not file contents, and account for base64 without encoding images. */
function checkedTaskPrompt(file: string, task: QueueTask, limit: number, position = { index: MAX_TASKS, total: MAX_TASKS }): string {
	const message = taskPrompt(task, position, file);
	if (!needsExtendedQueue(task)) return message;
	const images = task.images?.map(({ mimeType }) => ({ type: "image", mimeType, data: "" }));
	const envelope = JSON.stringify({ type: "prompt", id: `q:${task.id}:${Date.now().toString(36)}`, message, images });
	const dataBytes = task.images?.reduce((n, image) => n + Math.ceil(image.size / 3) * 4, 0) ?? 0;
	if (Buffer.byteLength(envelope) + dataBytes + 1 > limit) throw new Error(PROMPT_SIZE_ERROR);
	return message;
}

/** Only inline attachments can be copied or removed by the queue. */
function* storedAttachments(task: QueueTask): IterableIterator<StoredAttachment> {
	if (task.images) yield* task.images;
	if (task.files) for (const ref of task.files) if ("sha256" in ref) yield ref;
}

function attachmentFile(file: string, ref: StoredAttachment): string {
	return "name" in ref ? `${file}.file-${ref.sha256}-${attachmentBasename(ref.name).toLowerCase()}` : `${file}.image-${ref.sha256}`;
}

/** Picking a queue-owned file must not create a reference that expires when its task is removed. */
export function isQueueAttachmentPath(location: string): boolean {
	return /^queue\.json\.(?:file-[0-9a-f]{64}-.+|image-[0-9a-f]{64})$/i.test(path.basename(location))
		&& isSessionId(path.relative(sessionsRoot(), path.dirname(location)));
}

/** Called only before publication on rejection, or after a confirmed durable edit. */
function removeUnusedAttachments(file: string, candidates: Set<string>, kept: TaskQueue): void {
	for (const task of kept.tasks) for (const ref of storedAttachments(task)) candidates.delete(attachmentFile(file, ref));
	for (const location of candidates) {
		try { fs.rmSync(location, { force: true }); }
		catch { /* The session owns any leftover attachment until removal. */ }
	}
}

function readAttachment(file: string, ref: StoredAttachment): Buffer {
	const source = attachmentFile(file, ref);
	const stat = fs.lstatSync(source, { throwIfNoEntry: false });
	if (stat?.isFile() && stat.size === ref.size) {
		const bytes = fs.readFileSync(source);
		if (crypto.hash("sha256", bytes) === ref.sha256) return bytes;
	}
	const kind = "name" in ref ? "file" : "image";
	throw new Error(`A queued ${kind} is missing or damaged. Restore it or queue the task again with the original ${kind}.`);
}

/** Check staged bytes before changing the conversation, model or thinking level. */
export function taskInput(file: string, task: QueueTask, inputLimit: number, position: { index: number; total: number }) {
	const message = checkedTaskPrompt(file, task, inputLimit, position);
	if (task.files) for (const ref of task.files) if ("sha256" in ref) readAttachment(file, ref);
	const images = task.images?.map(image => ({ type: "image", mimeType: image.mimeType, data: readAttachment(file, image).toString("base64") }));
	return images ? { message, images } : { message };
}

/** Copy at the destination owner, before the held receipt permits removing source tasks. */
export function prepareQueueMove(file: string, queue: TaskQueue, move: QueueMove, inputLimit = MAX_RPC_FRAME_BYTES): QueueMovePlan {
	const plan = planQueueMove(queue, move);
	if (move.op !== "admitHeld" || plan.result.kind !== "admitted" || !plan.next || !move.tasks.some(needsExtendedQueue)) return plan;
	const first = plan.result.ids[0];
	const index = plan.next.tasks.findIndex(task => task.id === first);
	const copied = new Set<string>();
	try {
		for (const [offset, source] of move.tasks.entries()) {
			const task = plan.next.tasks[index + offset];
			if (!needsExtendedQueue(task)) continue;
			if (typeof source.attachmentSource !== "string" || !isSessionId(source.attachmentSource)) throw new Error("Missing or invalid attachment source session.");
			checkedTaskPrompt(file, task, inputLimit);
			const from = path.join(sessionDir(source.attachmentSource), "queue.json");
			for (const ref of storedAttachments(task)) {
				const destination = attachmentFile(file, ref);
				if (copied.has(destination)) continue;
				const bytes = readAttachment(from, ref);
				copied.add(destination);
				writeDurableFile(destination, bytes);
			}
		}
	} catch (error) {
		removeUnusedAttachments(file, copied, queue);
		return { result: { kind: "rejected", message: `Could not copy task attachments: ${String(error)}` } };
	}
	return plan;
}

// Legacy hosts ignore unknown task fields. A different outer shape makes them stop
// instead of executing an incomplete copy or overwriting the attachment references.
function serializeQueue(queue: TaskQueue): string {
	return JSON.stringify(queue.tasks.some(needsExtendedQueue) ? { version: 3, queue } : queue, null, 1);
}

function readQueueDocument(file: string): unknown {
	const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
	const document = rec(raw);
	if (document?.version === undefined) return raw;
	if (document.version !== 2 && document.version !== 3) throw new Error("Unsupported queue version; update OMP Pilot");
	return document.queue;
}

export function readQueueFile(file: string): TaskQueue {
	let q: TaskQueue;
	try {
		const raw = readQueueDocument(file);
		const record = rec(raw);
		if (!record || !Array.isArray(record.tasks) || typeof record.autoRun !== "boolean") throw new Error("Invalid queue document");
		const ids = new Set<string>();
		for (const task of record.tasks) {
			const entry = rec(task);
			if (!entry || typeof entry.id !== "string" || !entry.id || ids.has(entry.id) || typeof entry.title !== "string" || !cleanTitle(entry.title) || typeof entry.status !== "string" || !(entry.status in STATUSES) || (entry.interrupted !== undefined && (typeof entry.interrupted !== "number" || !Number.isFinite(entry.interrupted) || entry.interrupted <= 0))) throw new Error("Invalid queue task; preserve its state for manual recovery");
			ids.add(entry.id);
		}
		q = normalizeQueue(raw);
		if (q.tasks.length !== record.tasks.length) throw new Error("Invalid queue task count");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`Cannot read queue ${file}: ${String(err)}. Repair queue storage before restarting it.`);
		q = emptyQueue();
	}
	// An outcome replacement may have reached rename but failed its directory flush. The
	// independently durable running snapshot wins until the outcome is known durable.
	try {
		const raw = readQueueDocument(`${file}.running`);
		const running = normalizeQueue(raw);
		const record = rec(raw);
		if (!record || !Array.isArray(record.tasks) || record.tasks.length !== running.tasks.length || running.tasks.length === 0 || record.tasks.some(task => {
			const entry = rec(task);
			return !entry || typeof entry.id !== "string" || !entry.id || entry.status !== "running" || !cleanTitle(entry.title);
		})) throw new Error("Invalid running-task recovery marker");
		for (const task of running.tasks) {
			const index = q.tasks.findIndex(t => t.id === task.id);
			if (index >= 0) q.tasks[index] = task;
			else q.tasks.push(task);
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`Cannot recover queue ${file}: ${String(err)}. Repair the running-task marker before restarting the queue.`);
	}
	return q;
}

/** Flush the replacement before rename, then the directory entry on platforms that support it. */
function writeDurableFile(file: string, content: string | Buffer): void {
	const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
	let fd: number | undefined;
	let directory: number | undefined;
	try {
		fd = fs.openSync(tmp, "wx", 0o600);
		fs.writeFileSync(fd, content);
		fs.fsyncSync(fd);
		fs.closeSync(fd);
		fd = undefined;
		fs.renameSync(tmp, file);
		// Node cannot open/flush directory handles on Windows. The file is still flushed and
		// atomically replaced there, but power-loss durability of the rename is not guaranteed.
		if (process.platform !== "win32") {
			directory = fs.openSync(path.dirname(file), "r");
			fs.fsyncSync(directory);
		}
	} finally {
		try {
			if (fd !== undefined) fs.closeSync(fd);
		} finally {
			try {
				if (directory !== undefined) fs.closeSync(directory);
			} finally {
				fs.rmSync(tmp, { force: true });
			}
		}
	}
}
/** Persist queue outcomes only after preserving a durable snapshot of any in-flight task. */
export function writeQueueFile(file: string, q: TaskQueue, previous?: TaskQueue): void {
	const marker = `${file}.running`;
	if (q.tasks.some(t => t.status === "running")) {
		writeDurableFile(marker, serializeQueue({ tasks: q.tasks.filter(t => t.status === "running"), autoRun: false }));
	}
	writeDurableFile(file, serializeQueue(q));
	if (!q.tasks.some(t => t.status === "running")) {
		// The outcome is already durable. Do not require a durable unlink: resurrecting this
		// marker after a crash merely asks for manual review instead of replaying work.
		fs.rmSync(marker, { force: true });
	}
	// Duplicated and completed tasks still need their images for the next run.
	if (previous && previous !== q && previous.tasks.some(needsExtendedQueue)) {
		const unused = new Set<string>();
		for (const task of previous.tasks) for (const ref of storedAttachments(task)) unused.add(attachmentFile(file, ref));
		removeUnusedAttachments(file, unused, q);
	}
}
