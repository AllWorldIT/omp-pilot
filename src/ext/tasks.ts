// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Tasks view: per-session task queues (tasks → subtasks) that the detached host feeds to omp
// one by one, plus omp's own todo plan. Native TreeView: drag & drop to sort (also across
// sessions), checkboxes to complete, inline run/pause. Being a regular view, it can be moved to
// the panel or the secondary side bar.
import { isDeepStrictEqual } from "node:util";
import * as vscode from "vscode";
import { sendToHost } from "../shared/launch";
import { type QueueMove, type QueueMoveResult, type QueueOp, type QueueSubtask, type QueueTask, type SessionMeta, needsExtendedQueue } from "../shared/protocol";
import { describeOptions, formatDuration, formatStartTime } from "../shared/task-text";
import type { OmpApi } from "./api";
import { ageBucket, relTime } from "./relative-time";
import type { SessionManager } from "./sessions";
import { registerTaskExtras } from "./task-extras";

type PlanPhase = NonNullable<SessionMeta["plan"]>[number];

export type TaskNode =
	| { kind: "session"; meta: SessionMeta }
	| { kind: "queueError"; sessionId: string; message: string }
	| { kind: "task"; sessionId: string; task: QueueTask; index: number }
	| { kind: "subtask"; sessionId: string; taskId: string; sub: QueueSubtask; index: number }
	| { kind: "plan"; sessionId: string; phases: PlanPhase[] }
	| { kind: "planItem"; sessionId: string; phaseIndex: number; itemIndex: number; item: PlanPhase["tasks"][number]; phaseName: string };

type SessionRow = Extract<TaskNode, { kind: "session" }>;

const MIME = "application/vnd.code.tree.omp-pilot.tasks";

const TASK_ICON: Record<QueueTask["status"], vscode.ThemeIcon> = {
	pending: new vscode.ThemeIcon("circle-large-outline"),
	running: new vscode.ThemeIcon("loading~spin", new vscode.ThemeColor("charts.purple")),
	done: new vscode.ThemeIcon("pass-filled", new vscode.ThemeColor("charts.green")),
	failed: new vscode.ThemeIcon("error", new vscode.ThemeColor("charts.red")),
	skipped: new vscode.ThemeIcon("circle-slash"),
};

const PLAN_GLYPH: Record<string, string> = { completed: "✔", in_progress: "◐", pending: "○", abandoned: "✕", blocked: "⛔" };

// Stable TreeView labels are plain text. Strike whole graphemes, never the stored or spoken title.
const graphemes = new Intl.Segmenter();
function showCompleted(item: vscode.TreeItem, title: string): void {
	let label = "";
	for (const { segment } of graphemes.segment(title)) label += `${segment}\u0336`;
	item.label = label;
	item.accessibilityInformation = { label: `${title}, ${item.description || "done"}` };
	item.tooltip ??= title;
}

export function isNode(v: unknown): v is TaskNode {
	return !!v && typeof v === "object" && "kind" in v && typeof v.kind === "string";
}

function queueDone({ queue }: SessionMeta): boolean {
	return !!queue && queue.total > 0 && queue.done === queue.total;
}

function isDone(node: TaskNode): boolean {
	switch (node.kind) {
		case "session": return queueDone(node.meta);
		case "queueError": return false;
		case "task": return node.task.status === "done";
		case "subtask": return node.sub.done;
		case "plan": return node.phases.every(phase => phase.tasks.every(item => item.status === "completed"));
		case "planItem": return node.item.status === "completed";
	}
}

// Stable sort of view rows only. Their indices still address the original queue or plan.
function unfinishedFirst(a: TaskNode, b: TaskNode): number {
	return Number(isDone(a)) - Number(isDone(b));
}

// Adjacent rows in a completion group need not be adjacent in storage.
function moveIndex<T extends { id: string }>(siblings: T[], id: string, delta: -1 | 1, done: (item: T) => boolean): number | undefined {
	const from = siblings.findIndex(item => item.id === id);
	if (from < 0) return;
	const group = done(siblings[from]);
	for (let i = from + delta; i >= 0 && i < siblings.length; i += delta) {
		if (done(siblings[i]) === group) return i;
	}
}

function taskAge(task: QueueTask, now: number): number | undefined {
	const ts = task.status === "running" ? task.startedAt : task.status === "done" || task.status === "failed" ? task.finishedAt : undefined;
	return ts ? ageBucket(ts, now) : undefined;
}

/** "Title :: sub one; sub two" quick syntax for adding a task with subtasks. */
export function parseTaskInput(text: string): { title: string; subtasks: string[] } {
	const separator = text.indexOf("::");
	if (separator < 0) return { title: text.trim(), subtasks: [] };
	return { title: text.slice(0, separator).trim(), subtasks: text.slice(separator + 2).split(";").map(s => s.trim()).filter(Boolean) };
}

export class TasksProvider implements vscode.TreeDataProvider<TaskNode>, vscode.TreeDragAndDropController<TaskNode> {
	private readonly emitter = new vscode.EventEmitter<TaskNode | TaskNode[] | undefined>();
	readonly onDidChangeTreeData = this.emitter.event;
	readonly dragMimeTypes = [MIME];
	readonly dropMimeTypes = [MIME];
	private sessionRows?: SessionRow[];
	private readonly renderedTasks = new WeakMap<SessionRow, { tasks: QueueTask[]; children: TaskNode[]; at: number }>();

	constructor(private readonly sessions: SessionManager) {
		sessions.onDidChange(change => {
			const rows = this.sessionRows;
			if (!rows || "recordedReviewId" in change) return;
			const metas = this.roots();
			if (rows.length !== metas.length || metas.some((meta, i) => meta.id !== rows[i].meta.id)) {
				this.refresh();
				return;
			}
			// An open row menu still targets the rendered node. Don't invalidate its handle
			// with a root refresh when only the session's metadata or children changed.
			const changed: TaskNode[] = [];
			for (const [i, meta] of metas.entries()) {
				const row = rows[i];
				if (change.force) changed.push(row);
				else if (change.ids.has(meta.id)) this.collectChanges(row, meta, changed);
				row.meta = meta;
			}
			if (changed.length) this.emitter.fire(changed);
		});
	}

	// Refreshing a session drops its children's command handles before the editor replaces
	// the visible rows. A late cost or state update must not break an open task menu.
	private collectChanges(row: SessionRow, next: SessionMeta, changed: TaskNode[]): void {
		const previous = row.meta;
		const rendered = this.renderedTasks.get(row);
		const start = next.queue?.startAt;
		if (!rendered || previous.title !== next.title || previous.cwd !== next.cwd || previous.status !== next.status ||
			previous.queueError !== next.queueError || !isDeepStrictEqual(previous.queue, next.queue) || !isDeepStrictEqual(previous.plan, next.plan) ||
			(start && formatStartTime(start, new Date(rendered.at)) !== formatStartTime(start)) ||
			(previous.updatedAt !== next.updatedAt && this.tasksChanged(next.id, rendered.tasks))) {
			changed.push(row);
			return;
		}

		// A relative age rolling over only changes that task, not its siblings or parent.
		const now = Date.now();
		for (const child of rendered.children) {
			if (child.kind === "task" && taskAge(child.task, rendered.at) !== taskAge(child.task, now)) changed.push(child);
		}
		rendered.at = now;
	}

	// Renames, edits and reordering can leave every queue count unchanged.
	private tasksChanged(id: string, rendered: QueueTask[]): boolean {
		try { return !isDeepStrictEqual(rendered, this.sessions.queue(id).tasks); }
		catch { return true; } // Let getChildren display the queue storage error.
	}

	refresh(): void {
		this.sessionRows = undefined;
		this.emitter.fire(undefined);
	}

	/** Sessions in `ompPilot.sessionScope` that are running or have tasks, plus the workspace's own. */
	private roots(): SessionMeta[] {
		return this.sessions.all()
			.filter(m => this.sessions.inScope(m) && (m.status !== "stopped" || (m.queue?.total ?? 0) > 0 || this.sessions.inWorkspace(m)))
			.sort((a, b) => Number(queueDone(a)) - Number(queueDone(b)));
	}

	getChildren(node?: TaskNode): TaskNode[] {
		if (!node) return this.sessionRows ??= this.roots().map(meta => ({ kind: "session", meta }));
		if (node.kind === "session") {
			try {
				const q = this.sessions.queue(node.meta.id);
				const out: TaskNode[] = q.tasks.map((task, index) => ({ kind: "task", sessionId: node.meta.id, task, index }));
				if (node.meta.plan?.some(p => p.tasks.length)) out.push({ kind: "plan", sessionId: node.meta.id, phases: node.meta.plan });
				out.sort(unfinishedFirst);
				this.renderedTasks.set(node, { tasks: q.tasks, children: out, at: Date.now() });
				return out;
			} catch (err) {
				this.renderedTasks.delete(node);
				return [{ kind: "queueError", sessionId: node.meta.id, message: String(err) }];
			}
		}
		if (node.kind === "task") {
			return node.task.subtasks.map<TaskNode>((sub, index) => ({ kind: "subtask", sessionId: node.sessionId, taskId: node.task.id, sub, index }))
				.sort(unfinishedFirst);
		}
		if (node.kind === "plan") {
			return node.phases.flatMap((phase, phaseIndex) =>
				phase.tasks.map((item, itemIndex) => ({ kind: "planItem" as const, sessionId: node.sessionId, phaseIndex, itemIndex, item, phaseName: phase.name })),
			).sort(unfinishedFirst);
		}
		return [];
	}

	getTreeItem(node: TaskNode): vscode.TreeItem {
		switch (node.kind) {
			case "queueError": {
				const item = new vscode.TreeItem("Queue unavailable: repair recovery state");
				item.iconPath = new vscode.ThemeIcon("error");
				item.tooltip = node.message;
				return item;
			}
			case "session": {
				const m = node.meta;
				const q = m.queue;
				let hasKids = (q?.total ?? 0) > 0 || !!m.plan?.some(p => p.tasks.length);
				if (!hasKids) {
					try {
						hasKids = this.sessions.queue(m.id).tasks.length > 0;
					} catch {
						hasKids = true; // Expand to the actionable queue-unavailable node.
					}
				}
				const item = new vscode.TreeItem(m.title, hasKids ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
				item.id = `tasks:session:${m.id}`;
				item.iconPath = m.status === "stopped" ? new vscode.ThemeIcon("circle-outline") : m.status === "working" ? new vscode.ThemeIcon("loading~spin") : new vscode.ThemeIcon("comment-discussion");
				const parts = [
					q?.running ? "running" : "",
					q?.waiting ? `⏳ waiting for a slot (#${q.waiting.position})` : "",
					q?.pending ? `${q.pending} pending` : "",
					q?.total ? `${q.done}/${q.total} done` : "no tasks",
					q?.autoRun ? "▶ auto-run" : q?.startAt ? `⏰ starts ${formatStartTime(q.startAt)}` : q?.pending ? "⏸ paused" : "",
					m.status === "stopped" ? "stopped" : "",
				];
				item.description = parts.filter(Boolean).join(" · ");
				const when = q?.autoRun ? " (auto-run on)" : q?.startAt ? ` starting ${new Date(q.startAt).toLocaleString()}` : " when you start the queue";
				const waiting = q?.waiting ? `\n\nWaiting for a free slot (position ${q.waiting.position}): the global limit of concurrently running queued tasks is reached.` : "";
				item.tooltip = `${m.title}\n${m.cwd}\n\nTasks run one after another in the background${when}.${waiting}`;
				item.contextValue = q?.autoRun ? "tasks.session.auto" : "tasks.session.paused";
				if (isDone(node)) showCompleted(item, m.title);
				return item;
			}
			case "task": {
				const t = node.task;
				const subsDone = t.subtasks.filter(s => s.done).length;
				const item = new vscode.TreeItem(t.title, t.subtasks.length ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
				item.id = `tasks:task:${node.sessionId}:${t.id}`;
				item.iconPath = TASK_ICON[t.status];
				const done = isDone(node);
				item.checkboxState = done ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked;
				const results = t.status === "done" || t.status === "failed" ? [t.durationMs ? formatDuration(t.durationMs) : "", t.cost ? `$${t.cost.toFixed(t.cost < 0.01 ? 4 : 2)}` : ""] : [];
				const retrying = t.status === "pending" && t.attempts ? `↻ retry ${t.attempts}/${t.options?.retries ?? t.attempts}` : "";
				const age = taskAge(t, Date.now());
				item.description = [
					t.status === "pending" ? "" : t.status,
					t.interrupted !== undefined ? "held" : "",
					retrying,
					t.subtasks.length ? `${subsDone}/${t.subtasks.length}` : "",
					t.images?.length ? `${t.images.length} image${t.images.length === 1 ? "" : "s"}` : "",
					t.files?.length ? `${t.files.length} file${t.files.length === 1 ? "" : "s"}` : "",
					age === undefined ? "" : relTime(age),
					...results,
					...describeOptions(t.options),
				]
					.filter(Boolean)
					.join(" · ");
				const tip = new vscode.MarkdownString(undefined, true);
				tip.appendMarkdown(`**${t.title.replace(/[*_`[\]]/g, "\\$&")}**  \n$(pulse) ${t.status}`);
				if (results.some(Boolean)) tip.appendMarkdown(`  \n$(watch) ${results.filter(Boolean).join(" · ")}${t.attempts ? ` · ${t.attempts} attempt(s)` : ""}`);
				const opts = t.options;
				if (opts) {
					const lines = [
						opts.model ? `model \`${opts.model}\` (restored afterwards)` : "",
						opts.thinking ? `thinking \`${opts.thinking}\` (restored afterwards)` : "",
						opts.freshContext ? "fresh context: starts a new omp session (earlier conversation is not visible to it)" : "",
						opts.retries ? `up to ${opts.retries} automatic retr${opts.retries === 1 ? "y" : "ies"} on failure` : "",
						opts.timeoutMinutes ? `stopped after ${opts.timeoutMinutes} min` : "",
					].filter(Boolean);
					tip.appendMarkdown(`\n\n$(settings-gear) ${lines.join("  \n")}`);
				}
				if (t.notes) tip.appendMarkdown(`\n\n${t.notes}`);
				if (t.summary) {
					tip.appendMarkdown("\n\n---\n");
					tip.appendCodeblock(t.summary.slice(0, 1500), "markdown");
				}
				item.tooltip = tip;
				item.contextValue = `tasks.task.${t.status}`;
				if (done) showCompleted(item, t.title);
				return item;
			}
			case "subtask": {
				const item = new vscode.TreeItem(node.sub.title, vscode.TreeItemCollapsibleState.None);
				item.id = `tasks:sub:${node.sessionId}:${node.taskId}:${node.sub.id}`;
				const done = isDone(node);
				item.checkboxState = done ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked;
				item.contextValue = "tasks.subtask";
				if (done) showCompleted(item, node.sub.title);
				return item;
			}
			case "plan": {
				const all = node.phases.flatMap(p => p.tasks);
				const done = all.filter(t => t.status === "completed" || t.status === "abandoned").length;
				const item = new vscode.TreeItem("omp's plan", vscode.TreeItemCollapsibleState.Collapsed);
				item.id = `tasks:plan:${node.sessionId}`;
				item.iconPath = new vscode.ThemeIcon("checklist");
				item.description = `${done}/${all.length}`;
				item.tooltip = "omp's own todo list for the current work (edit to steer it).";
				item.contextValue = "tasks.plan";
				return item;
			}
			case "planItem": {
				const item = new vscode.TreeItem(node.item.content, vscode.TreeItemCollapsibleState.None);
				item.id = `tasks:planItem:${node.sessionId}:${node.phaseIndex}:${node.itemIndex}`;
				const done = isDone(node);
				item.checkboxState = done ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked;
				item.description = `${PLAN_GLYPH[node.item.status] ?? ""} ${node.phaseName}${node.item.blocker ? ` · blocked: ${node.item.blocker}` : ""}`.trim();
				item.contextValue = "tasks.planItem";
				if (done) showCompleted(item, node.item.content);
				return item;
			}
		}
	}

	getParent(node: TaskNode): TaskNode | undefined {
		if (node.kind === "session") return undefined;
		const meta = this.sessions.get(node.sessionId);
		if (!meta) return undefined;
		if (node.kind === "subtask") {
			try {
				const q = this.sessions.queue(node.sessionId);
				const index = q.tasks.findIndex(t => t.id === node.taskId);
				return index >= 0 ? { kind: "task", sessionId: node.sessionId, task: q.tasks[index], index } : undefined;
			} catch (err) {
				void vscode.window.showErrorMessage(String(err));
				return { kind: "session", meta };
			}
		}
		if (node.kind === "planItem") return { kind: "plan", sessionId: node.sessionId, phases: meta.plan ?? [] };
		return { kind: "session", meta };
	}

	// ---------- drag & drop ----------
	handleDrag(source: readonly TaskNode[], data: vscode.DataTransfer): void {
		const movable = source.filter(n => n.kind === "task" || n.kind === "subtask");
		if (movable.length) data.set(MIME, new vscode.DataTransferItem(movable));
	}

	async handleDrop(target: TaskNode | undefined, data: vscode.DataTransfer): Promise<void> {
		const raw = data.get(MIME)?.value;
		const dragged = Array.isArray(raw) ? raw.filter(isNode) : [];
		if (!target || target.kind === "queueError" || !dragged.length) return;
		const tasks = dragged.filter((n): n is Extract<TaskNode, { kind: "task" }> => n.kind === "task");
		const subs = dragged.filter((n): n is Extract<TaskNode, { kind: "subtask" }> => n.kind === "subtask");
		let movedAcrossQueues = false;
		if (tasks.length) {
			const targetSession = target.kind === "session" ? target.meta.id : target.sessionId;
			if (tasks.every(task => task.sessionId === targetSession)) {
				let index = target.kind === "task" ? target.index : target.kind === "subtask" ? Number.POSITIVE_INFINITY : this.sessions.queue(targetSession).tasks.length;
				for (const task of tasks) {
					await this.sessions.editQueue(targetSession, [{ op: "move", id: task.task.id, index }]);
					if (Number.isFinite(index)) index++;
				}
			} else {
				const before = target.kind === "task" ? target.task.id : undefined;
				if (!await this.moveTasks(tasks, targetSession, before)) return;
				movedAcrossQueues = true;
			}
		}
		for (const s of subs) {
			if (target.kind === "subtask" && target.taskId === s.taskId && target.sessionId === s.sessionId) {
				await this.sessions.editQueue(s.sessionId, [{ op: "moveSubtask", id: s.taskId, subtaskId: s.sub.id, index: target.index }]);
			} else if (target.kind === "task") {
				const ops: QueueOp[] = [{ op: "addSubtask", id: target.task.id, title: s.sub.title }];
				if (target.task.id !== s.taskId || target.sessionId !== s.sessionId) {
					await this.sessions.editQueue(target.sessionId, ops);
					await this.sessions.editQueue(s.sessionId, [{ op: "removeSubtask", id: s.taskId, subtaskId: s.sub.id }]);
				} else {
					await this.sessions.editQueue(s.sessionId, [{ op: "moveSubtask", id: s.taskId, subtaskId: s.sub.id, index: Number.MAX_SAFE_INTEGER }]);
				}
			}
		}
		// Consume both owners' published metadata before refreshing the tree. A later
		// watcher notification for the same move could invalidate the next drag's handles.
		if (movedAcrossQueues) this.sessions.refresh(true);
		else this.refresh();
	}

	private async moveTasks(tasks: Array<Extract<TaskNode, { kind: "task" }>>, destination: string, before?: string): Promise<boolean> {
		const idsBySession = new Map<string, string[]>();
		for (const { sessionId, task } of tasks) {
			if (sessionId === destination) {
				void vscode.window.showWarningMessage("Select tasks outside the destination queue to move them together. Reorder tasks already there separately.");
				return false;
			}
			const ids = idsBySession.get(sessionId);
			if (ids) ids.push(task.id);
			else idsBySession.set(sessionId, [task.id]);
		}
		const name = (id: string) => {
			const title = this.sessions.get(id)?.title;
			return title ? `“${title}” (${id})` : id;
		};
		const sources = [...idsBySession.keys()].map(name).join(", ");
		const dest = name(destination);
		const request = async (id: string, move: QueueMove): Promise<QueueMoveResult> => {
			try { return await this.sessions.moveQueue(id, move); }
			catch (error) { return { kind: "unknown", message: String(error) }; }
		};
		const recover = (message: string) => {
			const sourceQueues = idsBySession.size === 1 ? "source queue" : "source queues";
			this.sessions.refresh(true);
			void vscode.window.showWarningMessage(`${message} Do not repeat the drag. Check the ${sourceQueues} ${sources} and the destination queue ${dest}. Wait for any running copy to settle and review its effects. If you want to keep the source, confirm its copy still exists before deleting the held destination copy. If you want to keep the destination, delete any remaining source copy and confirm it is gone before using Run Now on a held destination copy. If the destination task is no longer held, it may already have run; review its status before taking action.`);
			return false;
		};
		const inspected = new Map<string, Map<string, QueueTask>>();
		for (const [id, ids] of idsBySession) {
			const result = await request(id, { op: "inspect", ids });
			if (result.kind !== "inspected") {
				const reason = "message" in result ? result.message : "The queue owner did not confirm the source tasks.";
				void vscode.window.showWarningMessage(`Could not move tasks from ${name(id)} to ${dest}: ${reason}`);
				return false;
			}
			inspected.set(id, new Map(result.tasks.map(task => [task.id, task])));
		}
		const snapshots = tasks.map(({ sessionId, task }) => {
			const snapshot = inspected.get(sessionId)!.get(task.id)!;
			return needsExtendedQueue(snapshot) ? { ...snapshot, attachmentSource: sessionId } : snapshot;
		});
		const admitted = await request(destination, { op: "admitHeld", tasks: snapshots, before });
		if (admitted.kind === "rejected") {
			void vscode.window.showWarningMessage(`Destination ${dest} rejected the move from ${sources}: ${admitted.message}`);
			return false;
		}
		if (admitted.kind !== "admitted") {
			return recover(`Destination admission is unconfirmed; source removal was not attempted. ${"message" in admitted ? admitted.message : "Unexpected queue receipt."}`);
		}
		for (const [id, ids] of idsBySession) {
			const sourceTasks = inspected.get(id)!;
			const result = await request(id, { op: "remove", tasks: ids.map(taskId => sourceTasks.get(taskId)!) });
			if (result.kind !== "removed" || result.count !== ids.length) {
				return recover(`Source removal in ${name(id)} could not be confirmed for all tasks; the destination copies were not released. ${"message" in result ? result.message : "Some source tasks may have changed."}`);
			}
		}
		const released = await request(destination, { op: "release", ids: admitted.ids });
		if (released.kind !== "released") {
			return recover(`Source removal was confirmed, but the destination release was not confirmed. ${"message" in released ? released.message : "Unexpected queue receipt."}`);
		}
		return true;
	}
}

/** Registers the Tasks view and its commands. */
export function registerTasks(api: OmpApi): TasksProvider {
	const { context, sessions, pickSession } = api;
	const provider = new TasksProvider(sessions);
	const view = vscode.window.createTreeView("ompPilot.tasks", { treeDataProvider: provider, dragAndDropController: provider, canSelectMany: true, showCollapseAll: true });
	context.subscriptions.push(view);
	registerTaskExtras(api, view);

	// Only show a queue's state in the toolbar when its commands target that session without a picker.
	let toolbarTarget: SessionMeta | undefined;
	let toolbarAutoRun: boolean | undefined;
	const updateToolbar = () => {
		let pending = 0;
		let running = 0;
		let target: SessionMeta | undefined;
		for (const meta of sessions.all()) {
			if (!sessions.inScope(meta)) continue;
			pending += (meta.queue?.pending ?? 0) + (meta.queue?.running ?? 0);
			if (meta.status !== "stopped") {
				running++;
				target = meta;
			}
		}
		view.badge = pending ? { value: pending, tooltip: `${pending} queued task(s)` } : undefined;
		toolbarTarget = running === 1 ? target : undefined;
		const autoRun = toolbarTarget?.queue?.autoRun ?? false;
		if (toolbarAutoRun !== autoRun) {
			toolbarAutoRun = autoRun;
			void vscode.commands.executeCommand("setContext", "ompPilot.tasks.toolbarAutoRun", autoRun);
		}
	};
	context.subscriptions.push(sessions.onDidChange(updateToolbar));
	updateToolbar();
	context.subscriptions.push(
		vscode.workspace.onDidChangeConfiguration(e => {
			if (!e.affectsConfiguration("ompPilot.sessionScope")) return;
			provider.refresh();
			updateToolbar();
		}),
		vscode.workspace.onDidChangeWorkspaceFolders(() => {
			provider.refresh();
			updateToolbar();
		}),
	);

	const ensureRunning = async (id: string) => {
		if (sessions.get(id)?.status === "stopped") await vscode.commands.executeCommand("ompPilot.resumeSession", id);
	};

	const sessionFor = async (arg: unknown): Promise<string | undefined> => {
		if (typeof arg === "string") return arg;
		if (isNode(arg)) return arg.kind === "session" ? arg.meta.id : arg.sessionId;
		return toolbarTarget?.id ?? pickSession("Add the task to which session?", m => sessions.inScope(m));
	};

	const selected = (arg: unknown, args: unknown): TaskNode[] => {
		const many = Array.isArray(args) ? args.filter(isNode) : [];
		if (many.length) return many;
		return isNode(arg) ? [arg] : [...view.selection];
	};

	const reg = (name: string, fn: (...args: unknown[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(name, fn));

	reg("ompPilot.tasks.add", async (arg?: unknown) => {
		const id = await sessionFor(arg);
		if (!id) {
			void vscode.window.showInformationMessage("Start an omp session first, then add tasks to its queue.");
			return;
		}
		const text = await vscode.window.showInputBox({
			title: "New task",
			prompt: "What should omp do? Add subtasks after '::', separated by ';' (e.g. Add login page :: form; validation; tests)",
			ignoreFocusOut: true,
		});
		if (!text?.trim()) return;
		const { title, subtasks } = parseTaskInput(text);
		await sessions.editQueue(id, [{ op: "add", title, subtasks }]);
	});

	reg("ompPilot.tasks.addSubtask", async (arg?: unknown) => {
		if (!isNode(arg) || arg.kind !== "task") return;
		const title = await vscode.window.showInputBox({ title: `Subtask of "${arg.task.title}"`, ignoreFocusOut: true });
		if (title?.trim()) await sessions.editQueue(arg.sessionId, [{ op: "addSubtask", id: arg.task.id, title }]);
	});

	reg("ompPilot.tasks.edit", async (arg?: unknown) => {
		if (!isNode(arg)) return;
		if (arg.kind === "task") {
			const title = await vscode.window.showInputBox({ title: "Task", value: arg.task.title, ignoreFocusOut: true });
			if (title?.trim()) await sessions.editQueue(arg.sessionId, [{ op: "update", id: arg.task.id, title }]);
		} else if (arg.kind === "subtask") {
			const title = await vscode.window.showInputBox({ title: "Subtask", value: arg.sub.title, ignoreFocusOut: true });
			if (title?.trim()) await sessions.editQueue(arg.sessionId, [{ op: "updateSubtask", id: arg.taskId, subtaskId: arg.sub.id, title }]);
		}
	});

	reg("ompPilot.tasks.editNotes", async (arg?: unknown) => {
		if (!isNode(arg) || arg.kind !== "task") return;
		const notes = await vscode.window.showInputBox({ title: `Details for "${arg.task.title}"`, prompt: "Extra context omp gets with the task (acceptance criteria, files, constraints)", value: arg.task.notes ?? "", ignoreFocusOut: true });
		if (notes !== undefined) await sessions.editQueue(arg.sessionId, [{ op: "update", id: arg.task.id, notes }]);
	});

	reg("ompPilot.tasks.delete", async (arg?: unknown, args?: unknown) => {
		const nodes = selected(arg, args);
		const taskNodes = nodes.filter(n => n.kind === "task");
		if (taskNodes.length > 1) {
			const ok = await vscode.window.showWarningMessage(`Delete ${taskNodes.length} tasks?`, { modal: true }, "Delete");
			if (ok !== "Delete") return;
		}
		for (const n of nodes) {
			if (n.kind === "task") await sessions.editQueue(n.sessionId, [{ op: "remove", id: n.task.id }]);
			else if (n.kind === "subtask") await sessions.editQueue(n.sessionId, [{ op: "removeSubtask", id: n.taskId, subtaskId: n.sub.id }]);
		}
	});

	reg("ompPilot.tasks.runNow", async (arg?: unknown) => {
		if (!isNode(arg) || arg.kind !== "task") return;
		const { sessionId, task } = arg;
		const expectedInterruption = task.interrupted ?? null;
		if (expectedInterruption !== null) {
			const approved = await vscode.window.showWarningMessage(
				`Run Now will retry “${task.title}” and enable later eligible tasks in this queue.`,
				{ modal: true, detail: "Review the selected task's earlier effects before continuing. Other interrupted tasks stay blocked." },
				"Run Now",
			);
			if (approved !== "Run Now") return;
		}
		await sessions.editQueue(sessionId, [{ op: "run", id: task.id, expectedInterruption }]);
		await ensureRunning(sessionId);
	});

	reg("ompPilot.tasks.start", async (arg?: unknown) => {
		const id = await sessionFor(arg);
		if (!id) return;
		await sessions.editQueue(id, [{ op: "autoRun", value: true }]);
		await ensureRunning(id);
	});

	const pauseQueue = async (arg?: unknown) => {
		const id = await sessionFor(arg);
		if (id) await sessions.editQueue(id, [{ op: "autoRun", value: false }]);
	};
	reg("ompPilot.tasks.pause", pauseQueue);
	reg("ompPilot.tasks.pauseAuto", pauseQueue);

	const setStatus = (status: QueueTask["status"]) => async (arg?: unknown, args?: unknown) => {
		for (const n of selected(arg, args)) if (n.kind === "task" && n.task.status !== "running") await sessions.editQueue(n.sessionId, [{ op: "update", id: n.task.id, status }]);
	};
	reg("ompPilot.tasks.markDone", setStatus("done"));
	reg("ompPilot.tasks.markPending", setStatus("pending"));
	reg("ompPilot.tasks.skip", setStatus("skipped"));

	const move = (delta: -1 | 1) => async (arg?: unknown) => {
		if (!isNode(arg)) return;
		if (arg.kind === "task") {
			const index = moveIndex(sessions.queue(arg.sessionId).tasks, arg.task.id, delta, task => task.status === "done");
			if (index !== undefined) await sessions.editQueue(arg.sessionId, [{ op: "move", id: arg.task.id, index }]);
		} else if (arg.kind === "subtask") {
			const parent = sessions.queue(arg.sessionId).tasks.find(task => task.id === arg.taskId);
			if (!parent) return;
			const index = moveIndex(parent.subtasks, arg.sub.id, delta, sub => sub.done);
			if (index !== undefined) await sessions.editQueue(arg.sessionId, [{ op: "moveSubtask", id: arg.taskId, subtaskId: arg.sub.id, index }]);
		}
	};
	reg("ompPilot.tasks.moveUp", move(-1));
	reg("ompPilot.tasks.moveDown", move(1));

	reg("ompPilot.tasks.clearDone", async (arg?: unknown) => {
		const id = await sessionFor(arg);
		if (id) await sessions.editQueue(id, [{ op: "clearDone" }]);
	});

	reg("ompPilot.tasks.openChat", (arg?: unknown) => {
		if (isNode(arg)) void vscode.commands.executeCommand("ompPilot.openSession", arg.kind === "session" ? arg.meta.id : arg.sessionId);
	});

	context.subscriptions.push(
		view.onDidChangeCheckboxState(async e => {
			const planEdits = new Map<string, PlanPhase[]>();
			for (const [node, state] of e.items) {
				const checked = state === vscode.TreeItemCheckboxState.Checked;
				if (node.kind === "task") {
					if (node.task.status !== "running") await sessions.editQueue(node.sessionId, [{ op: "update", id: node.task.id, status: checked ? "done" : "pending" }]);
				} else if (node.kind === "subtask") {
					await sessions.editQueue(node.sessionId, [{ op: "updateSubtask", id: node.taskId, subtaskId: node.sub.id, done: checked }]);
				} else if (node.kind === "planItem") {
					const meta = sessions.get(node.sessionId);
					if (!meta?.plan) continue;
					const phases = planEdits.get(node.sessionId) ?? meta.plan.map(p => ({ ...p, tasks: p.tasks.map(t => ({ ...t })) }));
					const item = phases[node.phaseIndex]?.tasks[node.itemIndex];
					if (item) item.status = checked ? "completed" : "pending";
					planEdits.set(node.sessionId, phases);
				}
			}
			for (const [id, phases] of planEdits) {
				const meta = sessions.get(id);
				if (meta && meta.status !== "stopped") await sendToHost(meta, { t: "rpc", cmd: { type: "set_todos", phases } });
			}
		}),
	);

	return provider;
}
