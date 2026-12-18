// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Host-side task queue runner: feeds pending tasks to omp one at a time, applies per-task
// options (model / thinking level / fresh context / timeout / retries), records results, starts
// the queue at its scheduled time, and takes a global concurrency slot (src/shared/scheduler.ts)
// for every queued task. Owns queue.json; main.ts wires omp frames into it.
import * as fs from "node:fs";
import * as path from "node:path";
import { readOrgFile, schedulingOrder } from "../shared/organize";
import { type OmpFrame, type QueueMove, type QueueMoveResult, type QueueOp, type QueueTask, type SessionMeta, type TaskQueue, stateRoot } from "../shared/protocol";
import { type QueueMovePlan, isInterruptedRun, nextPending, prepareQueueEdit, prepareQueueMove, queueSummary, readQueueFile, retryDelay, settleInterrupted, taskInput, writeQueueFile } from "../shared/queue";
import { type AcquireResult, leaveWaiting, releaseSlot, slotsDir, tryAcquireSlot } from "../shared/scheduler";

export interface QueueRunnerHost {
	readonly inputLimit: number;
	log(...parts: unknown[]): void;
	sendOmp(cmd: Record<string, unknown>): void;
	request(cmd: Record<string, unknown>): Promise<OmpFrame>;
	/** Cost (USD) of all of the session's transcripts so far, subagents and side calls included (src/shared/cost.ts). */
	sessionCost(): Promise<number>;
	/** omp is ready and idle, no dialog is open, and the host isn't shutting down. */
	idle(): boolean;
	/** Marks the agent busy/idle on the runner's behalf (session status, dispatch gating). */
	setBusy(busy: boolean): void;
	/** omp switched to a new session underneath (new_session): re-mirror the transcript. */
	sessionReset(): Promise<void>;
	/** Persistent notice in the session timeline. */
	notice(level: "info" | "warning" | "error", message: string): void;
	/** The queue (already written to disk) or its summary changed: broadcast and publish meta. */
	changed(queue: TaskQueue, summary: NonNullable<SessionMeta["queue"]>): void;
}

interface ActiveTask {
	id: string;
	promptId: string;
	/** performance.now() at dispatch: durations use the monotonic clock, as wall time can step (NTP, WSL2). */
	started: number;
	/** The prompt went out (false while switching model/session). */
	prompted: boolean;
	result?: "completed" | "aborted" | "error";
	error?: string;
	timedOut?: boolean;
	timeout?: NodeJS.Timeout;
	finishing?: boolean;
	/** A queue write failed while work was in flight; never auto-retry its uncertain outcome. */
	persistenceFailed?: boolean;
	/** Session cost when the prompt went out; the task's cost is what was added by the end. */
	costBase?: number;
	lastText?: string;
	restore: { model?: { provider: string; modelId: string }; thinking?: string };
}

/** setTimeout's ceiling (~24.8 days); longer waits re-arm. */
const MAX_TIMER_MS = 2 ** 31 - 1;

function rec(v: unknown): Record<string, unknown> | undefined {
	return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function textOf(message: Record<string, unknown>): string {
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map(b => (rec(b)?.type === "text" && typeof rec(b)?.text === "string" ? String(rec(b)?.text) : "")).join("\n");
}

function splitModel(label: string): { provider: string; modelId: string } {
	const i = label.indexOf("/");
	return { provider: label.slice(0, i), modelId: label.slice(i + 1) };
}

export class QueueRunner {
	queue: TaskQueue;
	private active: ActiveTask | null = null;
	private dispatchTimer: NodeJS.Timeout | undefined;
	private startTimer: NodeJS.Timeout | undefined;
	/** Auto-retry backoff: nothing is dispatched before this performance.now() time. */
	private holdUntil = 0;
	/** Set while the next task waits for a global concurrency slot. */
	private waiting: { position: number; since: number } | undefined;
	private watchers: fs.FSWatcher[] | undefined;
	/** Only a successful explicit queue edit may clear a storage/scheduler failure. */
	private blocked = false;
	private recoveryUnreadable = false;
	private failure: string | undefined;

	constructor(
		private readonly sessionId: string,
		private readonly file: string,
		private readonly host: QueueRunnerHost,
		private readonly retryBaseMs = Number(process.env.OMP_PILOT_RETRY_BASE_MS) || 10_000,
	) {
		try {
			this.queue = readQueueFile(file);
		} catch (err) {
			this.queue = { tasks: [], autoRun: false };
			this.blocked = true;
			this.recoveryUnreadable = true;
			this.failure = String(err);
			setImmediate(() => host.notice("error", `Queue paused: ${String(err)}`));
		}
		// Recover crashed work conservatively: auto-run alone cannot replay an interrupted task.
		if (settleInterrupted(this.queue)) {
			try {
				writeQueueFile(file, this.queue);
			} catch (err) {
				this.blocked = true;
				this.failure = `Could not persist interrupted-task recovery to ${file}: ${String(err)}. Repair storage before restarting the queue.`;
				host.log("queue save failed", String(err));
				setImmediate(() => host.notice("error", `Queue paused: could not persist interrupted-task recovery to ${file}: ${String(err)}. Repair storage, review the interrupted task's effects, then explicitly run it again.`));
			}
		}
		// Next tick: the host's broadcast plumbing isn't initialized while it constructs the runner.
		setImmediate(() => this.armStart());
		// Synchronous on purpose: "exit" handlers can't await. Dead pids make leftovers stale anyway.
		process.on("exit", () => {
			releaseSlot(sessionId);
			leaveWaiting(sessionId);
		});
	}

	summary(): NonNullable<SessionMeta["queue"]> {
		const s = queueSummary(this.queue);
		if (this.waiting) s.waiting = this.waiting;
		return s;
	}

	/** Unknown recovery state must never be presented as a known-empty queue. */
	get snapshotQueue(): TaskQueue | null {
		return this.recoveryUnreadable ? null : this.queue;
	}

	get queueError(): string | undefined {
		return this.failure;
	}

	/** A previous run's unconfirmed effects need review; a pending move isn't a failed run. */
	get hasInterrupted(): boolean {
		return this.queue.tasks.some(isInterruptedRun);
	}

	/** Prompt id of the task currently driving omp. */
	get activePromptId(): string | undefined {
		return this.active?.prompted ? this.active.promptId : undefined;
	}

	/** Returns success only after the edited queue has been persisted. */
	apply(ops: QueueOp[], requireAdmission = false): boolean {
		if (!this.recoverQueue()) return false;
		const next = prepareQueueEdit(this.file, this.queue, ops, this.host.inputLimit);
		if (requireAdmission && next.tasks.length < this.queue.tasks.length + ops.filter(op => op.op === "add").length && ops.every(op => op.op === "add")) throw new Error("Task queue could not admit every task. Check its capacity and task titles; nothing was added.");
		return this.commitEdit(next);
	}

	moveQueue(move: QueueMove): QueueMoveResult {
		if (!this.recoverQueue()) return { kind: "rejected", message: this.failure ?? "Cannot read the task queue." };
		let plan: QueueMovePlan;
		try { plan = prepareQueueMove(this.file, this.queue, move, this.host.inputLimit); }
		catch (error) {
			this.host.log("queue move planning failed", String(error));
			return { kind: "rejected", message: "The task move request could not be planned; it did not change the queue." };
		}
		const { result, next } = plan;
		if (next && !this.commitEdit(next)) return { kind: "unknown", message: this.failure ?? "Could not durably save the task queue." };
		return result;
	}

	private recoverQueue(): boolean {
		if (this.recoveryUnreadable) {
			try {
				this.queue = readQueueFile(this.file);
				settleInterrupted(this.queue);
				this.recoveryUnreadable = false;
			} catch (err) {
				this.failure = String(err);
				this.host.notice("error", `Queue paused: ${String(err)}`);
				return false;
			}
		}
		return true;
	}

	private commitEdit(next: TaskQueue): boolean {
		if (!this.save(undefined, next)) return false;
		this.blocked = false;
		this.failure = undefined;
		this.armStart();
		this.schedule();
		return true;
	}

	/** Feeds the next pending task to omp when the queue is armed and the session is idle. */
	schedule(delay = 400): void {
		clearTimeout(this.dispatchTimer);
		this.dispatchTimer = setTimeout(() => this.dispatchNext(), delay);
	}

	/** The queued prompt was rejected before reaching the agent. Returns true when it was ours. */
	onResponse(frame: OmpFrame): boolean {
		const a = this.active;
		if (!a?.prompted || frame.id !== a.promptId || frame.success) return false;
		a.result = "error";
		a.error = typeof frame.error === "string" ? frame.error : undefined;
		this.host.setBusy(false);
		void this.finish();
		return true;
	}

	/** Assistant message_end while a task runs: the final summary text. */
	onAssistantMessage(message: Record<string, unknown>): void {
		const a = this.active;
		if (!a?.prompted) return;
		const text = textOf(message).trim();
		if (text) a.lastText = text.slice(0, 4000);
	}

	onPromptResult(frame: OmpFrame): void {
		const a = this.active;
		if (!a?.prompted || frame.id !== a.promptId) return;
		a.result = frame.status === "completed" ? "completed" : frame.status === "aborted" ? "aborted" : "error";
		const message = rec(frame.error)?.message;
		a.error = typeof message === "string" ? message : undefined;
		if (frame.sessionSettled || a.result !== "completed") void this.finish();
	}

	onSettled(): void {
		void this.finish();
	}

	private save(uncertainTaskId?: string, next = this.queue): boolean {
		try {
			writeQueueFile(this.file, next, this.queue);
		} catch (err) {
			this.blocked = true;
			this.queue.autoRun = false;
			delete this.queue.startAt;
			clearTimeout(this.startTimer);
			clearTimeout(this.dispatchTimer);
			if (this.active) this.active.persistenceFailed = true;
			const task = this.queue.tasks.find(t => t.id === uncertainTaskId);
			if (task) {
				task.status = "pending";
				task.interrupted = Date.now();
				task.summary = "Queue persistence failed. Review this task's effects before explicitly running it again.";
			}
			this.host.log("queue save failed", String(err));
			this.failure = `Could not durably save ${this.file}: ${String(err)}. Repair storage, review any interrupted task's effects, then explicitly requeue it.`;
			this.host.notice("error", `Queue paused: could not durably save ${this.file}: ${String(err)}. Repair storage, review any interrupted task's effects, then explicitly requeue it. No further queued work will start.`);
			this.host.changed(this.queue, this.summary());
			return false;
		}
		this.queue = next;
		this.host.changed(this.queue, this.summary());
		return true;
	}

	private setWaiting(next: { position: number; since: number } | undefined): void {
		if (next?.position === this.waiting?.position && next?.since === this.waiting?.since) return;
		this.waiting = next;
		if (!next) leaveWaiting(this.sessionId);
		this.host.changed(this.queue, this.summary());
	}

	/** Re-evaluate promptly when a slot frees up, the limit changes, or the user reorders sessions. */
	private watchSlots(): void {
		if (this.watchers) return;
		this.watchers = [];
		const poke = () => {
			if (this.waiting) this.schedule(100);
		};
		const targets: Array<[string, (name: string | null) => boolean]> = [
			[slotsDir(), () => true],
			[path.join(slotsDir(), "waiting"), () => true],
			[stateRoot(), name => name === "scheduler.json" || name === "organize.json"],
		];
		for (const [dir, wanted] of targets) {
			try {
				const w = fs.watch(dir, (_event, name) => {
					if (wanted(name === null ? null : String(name))) poke();
				});
				w.on("error", () => w.close());
				this.watchers.push(w);
			} catch {
				/* the 2 s poll still covers it */
			}
		}
	}

	/** Queued-task start order of waiting sessions: the user's board order (Organize), else arrival order. */
	private order(ids: string[]): string[] {
		try {
			return schedulingOrder(readOrgFile(), ids);
		} catch (err) {
			this.host.log("organize order failed", String(err));
			return ids;
		}
	}

	/** (Re)arms the scheduled start; fires right away when the time already passed (host was down). */
	private armStart(): void {
		clearTimeout(this.startTimer);
		if (this.blocked) return;
		const at = this.queue.startAt;
		if (!at) return;
		const wait = at - Date.now();
		if (wait > 0) {
			this.startTimer = setTimeout(() => this.armStart(), Math.min(wait, MAX_TIMER_MS));
			return;
		}
		this.host.log("queue scheduled start", new Date(at).toISOString());
		this.queue.autoRun = true;
		delete this.queue.startAt;
		if (!this.save()) return;
		this.schedule(0);
	}

	private dispatchNext(): void {
		if (this.active || this.blocked) return;
		const task = this.queue.autoRun ? nextPending(this.queue) : undefined;
		if (!task) {
			this.setWaiting(undefined);
			return;
		}
		if (!this.host.idle()) return;
		const wait = this.holdUntil - performance.now();
		if (wait > 0) {
			this.schedule(wait);
			return;
		}
		let slot: AcquireResult;
		try {
			slot = tryAcquireSlot(this.sessionId, task.id, ids => this.order(ids));
		} catch (err) {
			this.blocked = true;
			this.queue.autoRun = false;
			delete this.queue.startAt;
			this.host.log("slot acquire failed", String(err));
			this.failure = `Could not acquire the global concurrency slot: ${String(err)}. Repair scheduler storage, then explicitly restart the queue.`;
			this.host.notice("error", `Queue paused: could not acquire the global concurrency slot: ${String(err)}. Repair scheduler storage, then explicitly restart the queue.`);
			this.save();
			this.setWaiting(undefined);
			return;
		}
		if (!slot.acquired) {
			if ("position" in slot) {
				this.setWaiting({ position: slot.position, since: slot.since });
				this.watchSlots();
			}
			// Another host holds the mutex for a moment, or we wait: poll as a fallback to the watchers.
			this.schedule("busy" in slot ? 150 : 2000);
			return;
		}
		this.setWaiting(undefined);
		void this.run(task);
	}

	private async run(task: QueueTask): Promise<void> {
		const index = this.queue.tasks.indexOf(task) + 1;
		if (!task.attempts) {
			// A fresh run (not an auto-retry): results of earlier runs don't add up.
			delete task.durationMs;
			delete task.cost;
		}
		task.status = "running";
		task.startedAt = Date.now();
		task.finishedAt = undefined;
		task.summary = undefined;
		delete task.interrupted;
		const a: ActiveTask = { id: task.id, promptId: `q:${task.id}:${Date.now().toString(36)}`, started: performance.now(), prompted: false, restore: {} };
		this.active = a;
		this.host.setBusy(true);
		this.host.log("queue dispatch", task.id, task.title, task.options ?? {});
		if (!this.save(task.id)) {
			this.active = null;
			this.host.setBusy(false);
			releaseSlot(this.sessionId);
			return;
		}
		const opts = task.options ?? {};
		const requirePersistence = () => {
			if (a.persistenceFailed) throw new Error("queue persistence failed while preparing this task; review its effects before explicitly requeueing it");
		};
		let input: ReturnType<typeof taskInput>;
		try {
			input = taskInput(this.file, task, this.host.inputLimit, { index, total: this.queue.tasks.length });
			if (opts.freshContext) {
				const res = await this.host.request({ type: "new_session" });
				if (!res.success) throw new Error(`new session: ${String(res.error)}`);
				if (rec(res.data)?.cancelled === true) throw new Error("new session was cancelled");
				await this.host.sessionReset();
				requirePersistence();
				this.host.notice("info", `Queued task "${task.title}" started in a new omp session (fresh context).`);
			}
			if (opts.model || opts.thinking) {
				const st = await this.host.request({ type: "get_state" });
				requirePersistence();
				const state = rec(st.data);
				const model = rec(state?.model);
				const current = typeof model?.provider === "string" && typeof model.id === "string" ? { provider: model.provider, modelId: model.id } : undefined;
				if (opts.model && (!current || `${current.provider}/${current.modelId}` !== opts.model)) {
					const res = await this.host.request({ type: "set_model", ...splitModel(opts.model) });
					if (!res.success) throw new Error(`model ${opts.model}: ${String(res.error)}`);
					a.restore.model = current;
				}
				const thinking = typeof state?.thinkingLevel === "string" ? state.thinkingLevel : undefined;
				requirePersistence();
				if (opts.thinking && thinking !== opts.thinking) {
					const res = await this.host.request({ type: "set_thinking_level", level: opts.thinking });
					if (!res.success) throw new Error(`thinking level ${opts.thinking}: ${String(res.error)}`);
					a.restore.thinking = thinking;
				}
			}
			requirePersistence();
		} catch (err) {
			a.result = "error";
			a.error = `Could not prepare the task (${err instanceof Error ? err.message : String(err)}).`;
			this.host.setBusy(false);
			await this.finish();
			return;
		}
		try {
			a.costBase = await this.host.sessionCost();
			requirePersistence();
			a.prompted = true;
			if (opts.timeoutMinutes) {
				a.timeout = setTimeout(
					() => {
						if (this.active !== a || a.result) return;
						a.timedOut = true;
						this.host.log("queue task timed out", a.id);
						this.host.sendOmp({ type: "abort" });
					},
					Math.min(opts.timeoutMinutes * 60_000, MAX_TIMER_MS),
				);
			}
			this.host.sendOmp({ type: "prompt", id: a.promptId, ...input });
		} catch (err) {
			a.result = "error";
			a.error = `Could not dispatch the task (${String(err)}).`;
			// A transport throw does not prove that the prompt had no effects. Never retry it.
			a.persistenceFailed = true;
			this.host.notice("error", `Queue paused: ${a.error} Review the task's effects before explicitly requeueing it.`);
			this.host.setBusy(false);
			await this.finish();
		}
	}

	private async finish(): Promise<void> {
		const a = this.active;
		if (!a?.result || a.finishing) return;
		a.finishing = true;
		clearTimeout(a.timeout);
		// Put the session back the way the user had it.
		if (a.restore.model) {
			const res = await this.host.request({ type: "set_model", ...a.restore.model });
			if (!res.success) this.host.log("model restore failed", res.error);
		}
		if (a.restore.thinking) {
			const res = await this.host.request({ type: "set_thinking_level", level: a.restore.thinking });
			if (!res.success) this.host.log("thinking restore failed", res.error);
		}
		const spent = a.costBase === undefined ? 0 : (await this.host.sessionCost()) - a.costBase;
		this.active = null;
		const task = this.queue.tasks.find(t => t.id === a.id);
		let delay = 800;
		if (task) {
			task.finishedAt = Date.now();
			task.durationMs = (task.durationMs ?? 0) + Math.round(performance.now() - a.started);
			if (spent > 0) task.cost = (task.cost ?? 0) + spent;
			if (a.result === "completed") {
				task.status = "done";
				for (const s of task.subtasks) s.done = true;
				task.summary = a.lastText;
			} else if (a.result === "aborted" && !a.timedOut) {
				// The user interrupted: keep the task, stop the runner until they resume it.
				task.status = "pending";
				task.startedAt = undefined;
				task.finishedAt = undefined;
				task.summary = "Interrupted.";
				this.queue.autoRun = false;
			} else {
				const minutes = task.options?.timeoutMinutes ?? 0;
				const reason = a.timedOut ? `Timed out after ${minutes} min.` : (a.error ?? "The model request failed.");
				if (a.timedOut) this.host.notice("warning", `Queued task "${task.title}" timed out after ${minutes} min and was stopped.`);
				const attempts = (task.attempts ?? 0) + 1;
				const allowed = task.options?.retries ?? 0;
				task.attempts = attempts;
				if (attempts <= allowed) {
					delay = retryDelay(attempts, this.retryBaseMs);
					this.holdUntil = performance.now() + delay;
					task.status = "pending";
					task.startedAt = undefined;
					task.finishedAt = undefined;
					task.summary = `Attempt ${attempts} of ${allowed + 1} failed: ${reason} Retrying in ${Math.round(delay / 1000)}s.`;
				} else {
					task.status = "failed";
					task.summary = allowed ? `${reason} (gave up after ${attempts} attempts)` : reason;
					this.queue.autoRun = false;
				}
			}
			if (a.persistenceFailed) {
				task.status = "pending";
				task.interrupted = Date.now();
				task.summary = "Queue persistence failed while this task ran. Review its effects before explicitly running it again.";
				this.queue.autoRun = false;
				delete this.queue.startAt;
			}
		}
		const saved = this.save(a.id);
		// Only now that the outcome is on disk and broadcast may another session take the slot: nobody
		// sees two queued tasks running at once under a limit of 1.
		releaseSlot(this.sessionId);
		if (saved) this.schedule(delay);
	}
}
