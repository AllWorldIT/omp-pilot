// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { SessionManager } from "../../../src/ext/sessions";
import { TasksProvider } from "../../../src/ext/tasks";
import { launchHost, readHostVersion, sendToHost } from "../../../src/shared/launch";
import { OrganizeStore } from "../../../src/shared/organize";
import { type QueueSubtask, type QueueTask, type SessionMeta, type TaskQueue, sessionDir } from "../../../src/shared/protocol";
import { queueSummary } from "../../../src/shared/queue";
import { ServerClient, stopServer } from "../../../src/shared/server-client";
import { formatStartTime } from "../../../src/shared/task-text";
import { HostClient, env, fixtureChatTabs, hostPids, joinEditorGroups, readMeta, readQueue, waitFor } from "./util";
import { Workbench } from "./workbench";

const workspace = env("OMP_E2E_WORKSPACE");
const sessionTitle = "Native queue fixture";
const tasksTree = '.customview-tree [role="tree"][aria-label="Tasks"]';
const taskRows = `${tasksTree} [role="treeitem"]`;
const taskLabels = `${taskRows} .monaco-icon-name-container`;
const hoveredTaskActions = `${taskRows}:hover .action-label`;
const tasksToolbar = '.pane-header [aria-label="Tasks actions"]';
const doneTaskLabels = `${taskRows}:has(.custom-view-tree-node-item-icon.codicon-pass-filled) .monaco-icon-name-container`;
const failedTaskLabels = `${taskRows}:has(.custom-view-tree-node-item-icon.codicon-error) .monaco-icon-name-container`;
const pendingTaskLabels = `${taskRows}:has(.custom-view-tree-node-item-icon.codicon-circle-large-outline) .monaco-icon-name-container`;
const sessionsTree = '.customview-tree [role="tree"][aria-label="Sessions"]';
const sessionLabels = `${sessionsTree} [role="treeitem"] .monaco-icon-name-container`;
const dialogButtons = ".monaco-dialog-box .monaco-button";
const pauseQueueHint = "Pause Queue in the Tasks toolbar";
const clearFinished = "Clear Finished Tasks";
const clearWarning = [
	"Clears done and skipped tasks from all stopped sessions in scope. Removes only sessions whose queues contain nothing else. Pinned and archived sessions are kept.",
	"Deletes OMP Pilot records, task queues, and file snapshots, not native OMP history or Git worktrees. Removal is blocked if it would affect native transcripts or their storage.",
];

interface QueueFixtureOptions {
	title?: string;
	autoRun?: boolean;
	startAt?: number;
	reply?: string;
	cwd?: string;
	plan?: SessionMeta["plan"];
}

function strikeAscii(title: string): string {
	return title.replace(/./g, "$&\u0336");
}

function pendingTask(title: string): QueueTask {
	return { id: randomUUID(), title, status: "pending", createdAt: Date.now(), subtasks: [] };
}

function recoveryTasks(): [QueueTask, QueueTask, QueueTask] {
	const interrupted = Date.now();
	return [
		{ ...pendingTask("echo native-queue-recovery-a"), interrupted },
		pendingTask("echo native-queue-recovery-b"),
		{ ...pendingTask("echo native-queue-recovery-c"), interrupted },
	];
}

function subtask(title: string, done = false): QueueSubtask {
	return { id: randomUUID(), title, done };
}

describe("OMP Pilot — Native queue", () => {
	let workbench: Workbench;
	let connected = false;
	let originalTabs: Set<vscode.Tab>;
	const fixtures = new Map<string, string>();

	function seedQueue(tasks: QueueTask[], { title = sessionTitle, autoRun = false, startAt, reply, cwd = workspace, plan }: QueueFixtureOptions = {}): string {
		const id = randomUUID();
		fixtures.set(id, title);
		const dir = sessionDir(id);
		const now = Date.now();
		const queue: TaskQueue = { tasks, autoRun, startAt };
		const meta: SessionMeta = {
			id, title, cwd, status: "stopped", pid: 0, socket: path.join(dir, "s.sock"),
			createdAt: now, updatedAt: now, changedFiles: 0, queue: queueSummary(queue), plan,
		};
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "queue.json"), JSON.stringify(queue));
		fs.writeFileSync(path.join(dir, "launch.json"), JSON.stringify({ title }));
		if (reply !== undefined) {
			const timestamp = new Date(now).toISOString();
			meta.ompSessionId = id;
			meta.ompSessionFile = path.join(dir, "transcript.jsonl");
			const entries = [
				{ type: "session", version: 3, id, timestamp, cwd },
				{ type: "message", id: "00000001", parentId: null, timestamp, message: {
					role: "assistant", content: [{ type: "text", text: reply }], timestamp: now,
					provider: "fake", api: "fake", model: "fake-model", stopReason: "stop",
				} },
			];
			fs.writeFileSync(meta.ompSessionFile, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
		}
		fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta));
		return id;
	}

	async function showQueue(tasks: QueueTask[], options: QueueFixtureOptions & { visibleRows?: string[] } = {}): Promise<string> {
		const id = seedQueue(tasks, options);
		await vscode.commands.executeCommand("ompPilot.refresh");
		await vscode.commands.executeCommand("ompPilot.tasks.focus");
		const title = options.title ?? sessionTitle;
		const label = tasks.length > 0 && tasks.every(task => task.status === "done") ? strikeAscii(title) : title;
		const rows = options.visibleRows ?? tasks.flatMap(task => [
			task.status === "done" ? strikeAscii(task.title) : task.title,
			...task.subtasks.map(sub => sub.done ? strikeAscii(sub.title) : sub.title),
		]);
		await workbench.waitForNativeOrder(taskLabels, [label, ...rows]);
		return id;
	}

	async function openTaskMenu(row: string): Promise<void> {
		await workbench.waitForNativeListSettled(tasksTree);
		await workbench.useNativeControl(taskLabels, row, "right");
	}

	async function useTaskMenu(row: string, label: string): Promise<void> {
		await openTaskMenu(row);
		await workbench.chooseNativeMenu(label);
	}

	async function useInlineAction(row: string, label: string): Promise<void> {
		await workbench.waitForNativeListSettled(tasksTree);
		await workbench.useNativeControl(taskLabels, row, "hover");
		await workbench.useNativeControl(hoveredTaskActions, label);
	}

	async function stopFromSessions(row: string): Promise<void> {
		await vscode.commands.executeCommand("ompPilot.sessions.focus");
		await workbench.waitForNativeControl(sessionLabels, row);
		await workbench.waitForNativeListSettled(sessionsTree);
		await workbench.useNativeControl(sessionLabels, row, "right");
		await workbench.chooseNativeMenu("Stop Session");
	}

	async function waitForStoppedHost(id: string): Promise<void> {
		await waitFor("Stop Session exits the host", () => readMeta(id)?.status === "stopped" && hostPids(id).length === 0, 10_000);
	}

	async function resumeSelectionFixtures(...ids: string[]): Promise<void> {
		const extension = vscode.extensions.getExtension("allworldit.omp-pilot");
		const omp = vscode.workspace.getConfiguration("ompPilot").get<string>("path");
		assert.ok(extension && omp);
		const hostScript = path.join(extension.extensionPath, "out", "host.js");
		for (const id of ids) {
			launchHost({ hostScript, omp, hostVersion: readHostVersion(hostScript), extraArgs: [] }, { id, cwd: workspace });
			await waitFor(`selection fixture ${id} ready`, () => readMeta(id)?.status === "idle");
		}
		await vscode.commands.executeCommand("ompPilot.refresh");
	}

	beforeEach(async () => {
		connected = false;
		originalTabs = new Set(vscode.window.tabGroups.all.flatMap(group => group.tabs));
		workbench = await Workbench.connect();
		connected = true;
		await workbench.beginNativeCase();
	});

	afterEach(async function () {
		try {
			if (connected) await workbench.finishNativeCase(this.currentTest?.state === "failed");
		} finally {
			try {
				if (fixtures.size) {
					const titles = new Set(fixtures.values());
					for (const id of fixtures.keys()) {
						const title = readMeta(id)?.title;
						if (title) titles.add(title);
					}
					const tabs = fixtureChatTabs(originalTabs, titles);
					try {
						if (tabs.length) await vscode.window.tabGroups.close(tabs);
					} finally {
						const results = await Promise.allSettled([...fixtures.keys()].map(async id => {
							const meta = readMeta(id);
							if (meta && meta.status !== "stopped") await sendToHost(meta, { t: "stop" });
							await waitFor(`native queue fixture host ${id} exited`, () => hostPids(id).length === 0, 15_000);
							fs.rmSync(sessionDir(id), { recursive: true, force: true });
						}));
						fixtures.clear();
						await vscode.commands.executeCommand("ompPilot.refresh");
						const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
						if (failures.length) throw new AggregateError(failures, `Native queue cleanup failed: ${failures.map(String).join("; ")}`);
					}
				}
			} finally {
				if (connected) workbench.close();
			}
		}
	});

	it("persists task and subtask edits and deletes only selected rows from the Tasks context menu", async () => {
		const otherTask = pendingTask("Keep task in the other context-menu queue");
		const otherId = await showQueue([otherTask], { title: "Other context-menu queue" });
		const check = subtask("Inspect draft", true);
		const original = { ...pendingTask("Review draft"), notes: "Old criteria", subtasks: [check] };
		const id = await showQueue([original]);
		const title = "Review revised draft";
		const notes = "Keep the revised acceptance criteria";
		const subtaskTitle = "Inspect revision";

		await useTaskMenu(original.title, "Rename…");
		await workbench.quickInput("Task", { text: title });
		await workbench.waitForNativeControl(taskLabels, title);

		await useTaskMenu(title, "Edit Details…");
		await workbench.quickInput(`Details for "${title}"`, { text: notes });
		await waitFor("edited task details on disk", () => readQueue(id)?.tasks[0]?.notes === notes);

		await useTaskMenu(strikeAscii(check.title), "Rename…");
		await workbench.quickInput("Subtask", { text: subtaskTitle });
		const subtaskLabel = strikeAscii(subtaskTitle);
		await workbench.waitForNativeOrder(taskLabels, [title, subtaskLabel]);
		assert.deepEqual(readQueue(id), { autoRun: false, tasks: [{ ...original, title, notes, subtasks: [{ ...check, title: subtaskTitle }] }] });
		await useTaskMenu(subtaskLabel, "Delete");
		await waitFor("only the chosen subtask deleted", () => readQueue(id)?.tasks[0]?.subtasks.length === 0);
		await workbench.waitForNativeControl(taskLabels, subtaskLabel, false);
		await workbench.waitForNativeControl(taskLabels, title);
		await useTaskMenu(title, "Delete");
		await waitFor("the chosen task removed from the saved queue", () => readQueue(id)?.tasks.length === 0);
		await workbench.waitForNativeControl(taskLabels, title, false);
		await workbench.waitForNativeControl(taskLabels, otherTask.title);
		const remaining = { autoRun: false, tasks: [] };
		assert.deepEqual(readQueue(id), remaining);
		assert.deepEqual(readMeta(id)?.queue, queueSummary(remaining));
		assert.deepEqual(readQueue(otherId), { autoRun: false, tasks: [otherTask] });
		assert.equal(readMeta(id)?.status, "stopped");
	});

	it("deletes only the chosen task and subtask using the inline Delete actions", async () => {
		const otherTask = pendingTask("Keep task in the other inline-delete queue");
		const otherId = await showQueue([otherTask], { title: "Other inline-delete queue" });
		const removed = pendingTask("Remove abandoned draft");
		const removedCheck = subtask("Remove obsolete checklist entry");
		const keepCheck = subtask("Keep acceptance check", true);
		const keep = { ...pendingTask("Keep draft review"), subtasks: [removedCheck, keepCheck] };
		const id = await showQueue([removed, keep]);

		await useInlineAction(removedCheck.title, "Delete");
		await waitFor("only the chosen subtask removed from its parent", () => readQueue(id)?.tasks[1]?.subtasks.length === 1);
		await workbench.waitForNativeControl(taskLabels, removedCheck.title, false);
		assert.deepEqual(readQueue(id)?.tasks, [removed, { ...keep, subtasks: [keepCheck] }]);

		await useInlineAction(removed.title, "Delete");
		await waitFor("the chosen task removed from the saved queue", () => readQueue(id)?.tasks.length === 1);
		await workbench.waitForNativeControl(taskLabels, removed.title, false);
		await workbench.waitForNativeOrder(taskLabels, [sessionTitle, keep.title]);
		await workbench.waitForNativeControl(taskLabels, otherTask.title);
		const remaining = { autoRun: false, tasks: [{ ...keep, subtasks: [keepCheck] }] };
		assert.deepEqual(readQueue(id), remaining);
		assert.deepEqual(readMeta(id)?.queue, queueSummary(remaining));
		assert.deepEqual(readQueue(otherId), { autoRun: false, tasks: [otherTask] });
	});

	it("adds a subtask to an existing Tasks row and toggles it independently", async () => {
		// Leave a sibling unchecked so VS Code doesn't also check the parent task.
		const existing = subtask("Check the draft");
		const reviewed = subtask("Review the outline", true);
		const task = { ...pendingTask("Prepare the checklist"), subtasks: [existing, reviewed] };
		const id = await showQueue([task]);
		const title = "Check checklist formatting";
		const row = `${taskRows}[aria-label^=${JSON.stringify(title)}]`;
		const checkbox = '[role="checkbox"]';

		await useInlineAction(task.title, "Add Subtask…");
		await workbench.quickInput(`Subtask of "${task.title}"`, { text: title });
		const added = await waitFor("new subtask saved under the selected task", () => {
			const added = readQueue(id)?.tasks[0]?.subtasks[2];
			return added?.title === title ? added : undefined;
		});
		assert.ok(added.id && added.id !== existing.id && added.id !== reviewed.id);
		assert.equal(added.done, false);
		await workbench.waitForNativeOrder(taskLabels, [task.title, existing.title, title, strikeAscii(reviewed.title)]);

		await workbench.waitForNativeListSettled(tasksTree);
		await workbench.useNativeControl(`${row} ${checkbox}[aria-checked="false"]`);
		await waitFor("added subtask checked on disk", () => readQueue(id)?.tasks[0]?.subtasks[2]?.done === true);
		await workbench.waitForNativeControl(`${row}:has(${checkbox}[aria-checked="true"]) .monaco-icon-name-container`, strikeAscii(title));
		await workbench.waitForNativeOrder(taskLabels, [task.title, existing.title, strikeAscii(reviewed.title), strikeAscii(title)]);
		assert.deepEqual(readQueue(id), { autoRun: false, tasks: [{ ...task, subtasks: [existing, reviewed, { ...added, done: true }] }] });
	});

	it("duplicates a finished task beside the original as fresh pending work", async () => {
		const check = subtask("Verify archive contents", true);
		const original: QueueTask = {
			...pendingTask("Archive completed draft"), notes: "Archive only the final draft", status: "done",
			subtasks: [check], options: { freshContext: true, retries: 2 }, finishedAt: Date.now(), summary: "Archived",
		};
		const following = pendingTask("Publish archive index");
		const originalLabel = strikeAscii(original.title);
		const id = await showQueue([original, following], { visibleRows: [following.title, originalLabel, strikeAscii(check.title)] });

		await useTaskMenu(originalLabel, "Duplicate Task");
		const queue = await waitFor("duplicated task on disk", () => {
			const queue = readQueue(id);
			return queue?.tasks.length === 3 ? queue : undefined;
		});
		const [saved, copy, next] = queue.tasks;
		assert.deepEqual(saved, original);
		assert.deepEqual(next, following);
		assert.notEqual(copy.id, original.id);
		assert.notEqual(copy.subtasks[0]?.id, check.id);
		assert.deepEqual([copy.title, copy.notes, copy.options, copy.status], [original.title, original.notes, original.options, "pending"]);
		assert.deepEqual(copy.subtasks.map(sub => [sub.title, sub.done]), [[check.title, false]]);
		assert.equal(copy.finishedAt, undefined);
		assert.equal(copy.summary, undefined);
		assert.equal(queue.autoRun, false);
		await workbench.waitForNativeOrder(taskLabels, [copy.title, following.title, originalLabel]);
	});

	it("persists task and subtask reordering across completed rows in the Tasks tree", async () => {
		const draft = subtask("Write release notes");
		const reviewed = subtask("Review the release scope", true);
		const inspect = subtask("Inspect the release diff");
		const verify = subtask("Check release metadata");
		const release = { ...pendingTask("Prepare release"), subtasks: [draft, reviewed, inspect, verify] };
		const archived: QueueTask = { ...pendingTask("Archive previous release"), status: "done" };
		const build = pendingTask("Verify build");
		const publish: QueueTask = { ...pendingTask("Publish release"), status: "failed" };
		const archivedLabel = strikeAscii(archived.title);
		const reviewedLabel = strikeAscii(reviewed.title);
		// The native tree virtualizes rows outside its pane. Keep all nine mounted for every order check.
		await vscode.commands.executeCommand("ompPilot.tasks.focus");
		await workbench.withRoomForSidebarView("Tasks", async () => {
			const id = await showQueue([release, archived, build, publish], {
				visibleRows: [release.title, draft.title, inspect.title, verify.title, reviewedLabel, build.title, publish.title, archivedLabel],
			});

			await useTaskMenu(inspect.title, "Move Up");
			await workbench.waitForNativeOrder(taskLabels, [
				release.title, inspect.title, draft.title, verify.title, reviewedLabel, build.title, publish.title, archivedLabel,
			]);
			assert.deepEqual(readQueue(id)?.tasks, [{ ...release, subtasks: [inspect, draft, reviewed, verify] }, archived, build, publish]);

			await useTaskMenu(draft.title, "Move Down");
			await workbench.waitForNativeOrder(taskLabels, [
				release.title, inspect.title, verify.title, draft.title, reviewedLabel, build.title, publish.title, archivedLabel,
			]);
			const reordered = { ...release, subtasks: [inspect, reviewed, verify, draft] };
			assert.deepEqual(readQueue(id)?.tasks, [reordered, archived, build, publish]);

			await useTaskMenu(build.title, "Move Up");
			await workbench.waitForNativeOrder(taskLabels, [
				build.title, release.title, inspect.title, verify.title, draft.title, reviewedLabel, publish.title, archivedLabel,
			]);
			assert.deepEqual(readQueue(id)?.tasks, [build, reordered, archived, publish]);

			await useTaskMenu(release.title, "Move Down");
			await workbench.waitForNativeOrder(taskLabels, [
				build.title, publish.title, release.title, inspect.title, verify.title, draft.title, reviewedLabel, archivedLabel,
			]);
			assert.deepEqual(readQueue(id), { autoRun: false, tasks: [build, archived, publish, reordered] });
		});
	});

	it("skips and requeues a task without exposing Clear Finished Tasks in the session menu", async () => {
		const first = pendingTask("Check generated files");
		const keep = pendingTask("Leave pending");
		const id = await showQueue([first, keep]);
		async function setStatus(action: string, status: QueueTask["status"]): Promise<void> {
			await useTaskMenu(first.title, action);
			await waitFor(`${action} saved for the selected task`, () => readQueue(id)?.tasks[0]?.status === status);
		}
		await setStatus("Skip", "skipped");
		await setStatus("Mark Pending (re-run)", "pending");
		await setStatus("Mark Done", "done");
		await workbench.waitForNativeControl(doneTaskLabels, strikeAscii(first.title));
		await workbench.waitForNativeOrder(taskLabels, [sessionTitle, keep.title, strikeAscii(first.title)]);
		assert.deepEqual(readQueue(id)?.tasks.map(row => row.id), [first.id, keep.id]);
		await openTaskMenu(sessionTitle);
		await workbench.assertNativeMenu(["Schedule Queue Start…"], [clearFinished]);
		await workbench.dismissNativeOverlay();
	});

	const markDone = "Mark Done";
	const markPending = "Mark Pending (re-run)";
	const skip = "Skip";
	for (const [initial, actions] of [
		["pending", [[markDone, "done"], [skip, "skipped"]]],
		["failed", [[markDone, "done"], [markPending, "pending"]]],
		["skipped", [[markDone, "done"], [markPending, "pending"]]],
		["done", [[markPending, "pending"]]],
	] as const) {
		for (const [action, expected] of actions) {
			it(`offers the correct status actions on a ${initial} task and applies ${action}`, async () => {
				const task: QueueTask = { ...pendingTask("Selected status task"), status: initial };
				const other = pendingTask("Unselected status task");
				const id = await showQueue([task, other], initial === "done" ? { visibleRows: [other.title, strikeAscii(task.title)] } : {});
				await openTaskMenu(initial === "done" ? strikeAscii(task.title) : task.title);
				const available: string[] = actions.map(([label]) => label);
				await workbench.assertNativeMenu(available, [markDone, markPending, skip].filter(label => !available.includes(label)));
				await workbench.chooseNativeMenu(action);
				await waitFor("selected task status saved", () => readQueue(id)?.tasks.find(row => row.id === task.id)?.status === expected);
				assert.deepEqual(readQueue(id)?.tasks.find(row => row.id === other.id), other);
				assert.equal(readMeta(id)?.status, "stopped", "status changes should not start a stopped session");
			});
		}
	}

	async function checkAddTask(activate: (label: string) => Promise<void>): Promise<void> {
		const existing = pendingTask("Keep existing toolbar task");
		const id = await showQueue([existing]);
		const otherTask = pendingTask("Keep task in the unselected toolbar queue");
		const otherId = await showQueue([otherTask], { title: "Unselected add-task queue" });
		const title = "Review toolbar task";
		await resumeSelectionFixtures(id, otherId);

		await activate("Add Task…");
		await workbench.pickByPlaceholder("Add the task to which session?", sessionTitle);
		await workbench.quickInput("New task", { text: title });
		const queue = await waitFor("new task appended to the selected queue on disk", () => {
			const queue = readQueue(id);
			return queue?.tasks.length === 2 && queue.tasks[1].title === title ? queue : undefined;
		});
		await workbench.waitForNativeOrder(taskLabels, [sessionTitle, existing.title, title]);
		assert.deepEqual(queue.tasks[0], existing);
		assert.equal(queue.tasks[1].status, "pending");
		assert.equal(queue.autoRun, false);
		const summary = await waitFor("host published the appended task in session metadata", () => {
			const summary = readMeta(id)?.queue;
			return summary?.total === queue.tasks.length ? summary : undefined;
		});
		assert.deepEqual(summary, queueSummary(queue));
		assert.deepEqual(readQueue(otherId), { autoRun: false, tasks: [otherTask] });
	}

	async function checkQueueControls(activate: (label: string) => Promise<void>): Promise<void> {
		const otherTitle = "Other toolbar queue";
		const otherTask = pendingTask("Leave the other queue untouched");
		const otherId = await showQueue([otherTask], { title: otherTitle });
		const pending = pendingTask("echo queue-toolbar-target");
		const id = await showQueue([pending]);
		await resumeSelectionFixtures(id, otherId);
		await activate("Start Queue");
		await workbench.pickByPlaceholder("Add the task to which session?", sessionTitle);
		await waitFor("starts the selected task and captures its response", () => {
			const queue = readQueue(id);
			return queue?.autoRun && queue.tasks[0]?.status === "done" && queue.tasks[0].summary === "queue-toolbar-target";
		});
		await activate("Pause Queue");
		await workbench.pickByPlaceholder("Add the task to which session?", sessionTitle);
		await waitFor("paused the selected queue", () => readQueue(id)?.autoRun === false);
		await workbench.waitForNativeControl(doneTaskLabels, strikeAscii(pending.title));
		await workbench.waitForNativeControl(taskLabels, otherTask.title);
		assert.deepEqual(readQueue(otherId), { autoRun: false, tasks: [otherTask] });
		assert.equal(readMeta(otherId)?.status, "idle");
	}

	for (const placement of ["Tasks toolbar", "Command Palette", "Command Center"] as const) {
		async function activate(label: string): Promise<void> {
			if (placement !== "Tasks toolbar") {
				await workbench.choosePilotCommand(label, placement === "Command Palette" ? "palette" : "center-shortcut");
			} else {
				await vscode.commands.executeCommand("ompPilot.tasks.focus");
				await workbench.useNativeControl(`${tasksToolbar} .action-label`, label);
			}
		}

		it(`adds a pending task only to the session picked from the ${placement}`, () => checkAddTask(activate));
		it(`starts and pauses only the queue selected through the ${placement}`, () => checkQueueControls(activate));
	}

	it("Clear Finished Tasks cleans mixed stopped queues in scope regardless of selection", async () => {
		const check = subtask("Keep the completed checklist item", true);
		const pending = { ...pendingTask("Keep the pending task"), subtasks: [check] };
		const skipped: QueueTask = { ...pendingTask("Remove the skipped task"), status: "skipped" };
		const done: QueueTask = { ...pendingTask("Remove the done task"), status: "done" };
		const failed: QueueTask = { ...pendingTask("Keep the failed task"), status: "failed" };
		const otherDone: QueueTask = { ...pendingTask("Remove the other done task"), status: "done" };
		const liveDone: QueueTask = { ...pendingTask("Keep the live done task"), status: "done" };
		const outsideDone: QueueTask = { ...pendingTask("Keep the out-of-scope done task"), status: "done" };
		const plan = [{ name: "Separate plan", tasks: [{ content: "Keep the plan item", status: "completed" }] }];
		const config = vscode.workspace.getConfiguration("ompPilot");
		const target = vscode.ConfigurationTarget.Global;
		const previousScope = config.inspect<string>("sessionScope")?.globalValue;
		const cwd = fs.mkdtempSync(path.join(path.dirname(workspace), "native-queue-outside-"));
		try {
			await config.update("sessionScope", "workspace", target);
			const outside = seedQueue([outsideDone], { title: "Outside clear scope", cwd });
			const live = seedQueue([liveDone], { title: "Live clear queue" });
			const empty = seedQueue([], { title: "Already empty clear queue" });
			const second = seedQueue([failed, otherDone], { title: "Unselected mixed clear queue" });
			const first = await showQueue([pending, skipped, done], { title: "Selected mixed clear queue", plan });
			await resumeSelectionFixtures(live);
			const liveQueue = readQueue(live);
			assert.equal(liveQueue?.tasks[0]?.id, liveDone.id);

			const checkLabel = strikeAscii(check.title);
			await workbench.waitForNativeListSettled(tasksTree);
			await workbench.useNativeControl(taskLabels, checkLabel);
			await workbench.waitForNativeControl(`${taskRows}[aria-selected="true"] .monaco-icon-name-container`, checkLabel);
			await workbench.chooseViewAction("Tasks", clearFinished, "pointer");

			await waitFor("both stopped mixed queues retain one task without confirmation", () =>
				readQueue(first)?.tasks.length === 1 && readQueue(second)?.tasks.length === 1);
			for (const label of [skipped.title, strikeAscii(done.title), strikeAscii(otherDone.title)]) {
				await workbench.waitForNativeControl(taskLabels, label, false);
			}
			await workbench.waitForNativeControl(taskLabels, checkLabel);
			await workbench.waitForNativeControl(taskLabels, failed.title);
			assert.deepEqual(readQueue(first), { autoRun: false, tasks: [pending] });
			assert.deepEqual(readMeta(first)?.plan, plan);
			assert.deepEqual(readQueue(second), { autoRun: false, tasks: [failed] });
			assert.deepEqual(readQueue(empty), { autoRun: false, tasks: [] });
			assert.equal(readMeta(empty)?.status, "stopped");
			assert.deepEqual(readQueue(live), liveQueue);
			assert.equal(readMeta(live)?.status, "idle");
			assert.deepEqual(readQueue(outside), { autoRun: false, tasks: [outsideDone] });
			assert.equal(readMeta(outside)?.status, "stopped");
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
			await config.update("sessionScope", previousScope, target);
		}
	});

	it("Clear Finished Tasks removes finished-only sessions despite the Sessions filter and refreshes both trees", async () => {
		const done: QueueTask = { ...pendingTask("Remove the finished-only task"), status: "done" };
		const skipped: QueueTask = { ...pendingTask("Remove the finished-only skipped task"), status: "skipped" };
		const visible = "Clear visible finished queue";
		const hidden = "Clear hidden finished queue";
		const pinnedTitle = "Clear visible pinned queue";
		const id = seedQueue([done], { title: visible });
		const hiddenId = seedQueue([skipped], { title: hidden });
		const pinned = seedQueue([{ ...done, id: randomUUID() }], { title: pinnedTitle });
		const archived = seedQueue([{ ...skipped, id: randomUUID() }], { title: "Archived clear queue" });
		const snapshot = path.join(sessionDir(id), "blobs", "clear-snapshot");
		fs.mkdirSync(path.dirname(snapshot));
		fs.writeFileSync(snapshot, ["Pilot snapshot fixture", ""].join("\n"));
		const organize = new OrganizeStore();
		const config = vscode.workspace.getConfiguration("ompPilot");
		const target = vscode.ConfigurationTarget.Global;
		const previousGrouping = config.inspect<string>("groupBy")?.globalValue;
		try {
			await config.update("groupBy", "none", target);
			organize.setPinned([pinned], true);
			organize.setArchived([archived], true);
			await vscode.commands.executeCommand("ompPilot.refresh");
			await vscode.commands.executeCommand("ompPilot.sessions.focus");
			await workbench.waitForNativeControl(sessionLabels, hidden);
			await vscode.commands.executeCommand("ompPilot.organize.filter");
			await workbench.quickInput("Filter Sessions", { text: "Clear visible" });
			await workbench.waitForNativeControl(sessionLabels, hidden, false);
			await workbench.waitForNativeControl(sessionLabels, visible);
			await vscode.commands.executeCommand("ompPilot.tasks.focus");
			await workbench.waitForNativeControl(taskLabels, strikeAscii(visible));
			await workbench.waitForNativeControl(taskLabels, hidden);

			await workbench.choosePilotCommand(clearFinished, "center-shortcut");
			await workbench.waitForNativeControl(dialogButtons, "Cancel");
			await workbench.confirm("Remove", "Clear finished tasks and remove 2 stopped sessions?", ...clearWarning);
			await waitFor("both finished-only Pilot records and queues removed", () =>
				!fs.existsSync(sessionDir(id)) && !fs.existsSync(sessionDir(hiddenId)));
			assert.equal(fs.existsSync(snapshot), false);
			for (const label of [visible, strikeAscii(visible), hidden, strikeAscii(done.title), skipped.title]) {
				await workbench.waitForNativeControl(taskLabels, label, false);
			}
			await workbench.waitForNativeControl(taskLabels, pinnedTitle);
			await vscode.commands.executeCommand("ompPilot.sessions.focus");
			await workbench.waitForNativeControl(sessionLabels, visible, false);
			await workbench.waitForNativeControl(sessionLabels, pinnedTitle);
			for (const retained of [pinned, archived]) {
				assert.equal(readMeta(retained)?.status, "stopped");
				assert.deepEqual(readQueue(retained), { tasks: [], autoRun: false });
			}
		} finally {
			organize.setPinned([pinned], false);
			organize.setArchived([archived], false);
			await vscode.commands.executeCommand("ompPilot.organize.clearFilter");
			await config.update("groupBy", previousGrouping, target);
		}
	});

	it("Clear Finished Tasks reports when there are no finished tasks in stopped sessions in scope", async () => {
		const liveDone: QueueTask = { ...pendingTask("Keep the live done task without stopped work"), status: "done" };
		const outsideDone: QueueTask = { ...pendingTask("Keep the out-of-scope done task without stopped work"), status: "done" };
		const config = vscode.workspace.getConfiguration("ompPilot");
		const target = vscode.ConfigurationTarget.Global;
		const previousScope = config.inspect<string>("sessionScope")?.globalValue;
		const cwd = fs.mkdtempSync(path.join(path.dirname(workspace), "native-queue-no-finished-outside-"));
		try {
			await config.update("sessionScope", "workspace", target);
			const empty = seedQueue([], { title: "No-finished empty queue" });
			const live = seedQueue([liveDone], { title: "No-finished live queue" });
			const outside = seedQueue([outsideDone], { title: "No-finished out-of-scope queue", cwd });
			await resumeSelectionFixtures(live);
			const queues = [readQueue(empty), readQueue(live), readQueue(outside)];

			await workbench.prepareNotification();
			await workbench.choosePilotCommand(clearFinished, "palette");
			await workbench.waitForNotification("No finished tasks in stopped sessions in scope.");
			assert.deepEqual([readQueue(empty), readQueue(live), readQueue(outside)], queues);
			for (const id of [empty, live, outside]) assert.ok(readMeta(id));
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
			await config.update("sessionScope", previousScope, target);
		}
	});

	it("Clear Finished Tasks preserves every stopped queue when Escape cancels removal", async () => {
		const done: QueueTask = { ...pendingTask("Keep finished work after cancellation"), status: "done" };
		const skipped: QueueTask = { ...pendingTask("Keep skipped work after cancellation"), status: "skipped" };
		const pending = pendingTask("Keep pending work after cancellation");
		const removable = seedQueue([done], { title: "Cancelled finished-only removal" });
		const mixed = await showQueue([pending, skipped], { title: "Cancelled mixed cleanup" });
		const queues = [readQueue(removable), readQueue(mixed)];
		const records = [readMeta(removable), readMeta(mixed)];

		await workbench.choosePilotCommand(clearFinished, "palette");
		await workbench.waitForNativeControl(".monaco-dialog-box .dialog-message-text", "Clear finished tasks and remove 1 stopped session?");
		await workbench.waitForNativeControl(dialogButtons, "Cancel");
		assert.deepEqual([readQueue(removable), readQueue(mixed)], queues);
		await workbench.dismissNativeOverlay(() => workbench.waitForNativeControl(dialogButtons, "Remove", false));
		assert.deepEqual([readQueue(removable), readQueue(mixed)], queues);
		assert.deepEqual([readMeta(removable), readMeta(mixed)], records);
	});

	it("Clear Finished Tasks skips candidates pinned or edited during confirmation", async () => {
		const pinTask: QueueTask = { ...pendingTask("Keep the queue pinned during confirmation"), status: "done" };
		const changedTask: QueueTask = { ...pendingTask("Keep the queue edited during confirmation"), status: "done" };
		const cleanTask: QueueTask = { ...pendingTask("Clean the unchanged mixed queue"), status: "skipped" };
		const pending = pendingTask("Keep pending work in the unchanged queue");
		const pinned = seedQueue([pinTask], { title: "Pinned during clear confirmation" });
		const changed = seedQueue([changedTask], { title: "Edited during clear confirmation" });
		const mixed = await showQueue([pending, cleanTask], { title: "Unchanged during clear confirmation" });
		const installed = vscode.extensions.getExtension("allworldit.omp-pilot")!.extensionPath;
		const otherWindow = new SessionManager(path.join(installed, "out", "host.js"), () => undefined);
		const organize = new OrganizeStore();
		try {
			await workbench.choosePilotCommand(clearFinished, "palette");
			await workbench.waitForNativeControl(dialogButtons, "Remove");
			organize.setPinned([pinned], true);
			const added = "New unfinished work from the other window";
			await otherWindow.editQueue(changed, [{ op: "add", title: added }]);
			const revised = readQueue(changed);
			assert.deepEqual(revised?.tasks.map(task => [task.title, task.status]), [[changedTask.title, "done"], [added, "pending"]]);

			await workbench.confirm("Remove", "Clear finished tasks and remove 2 stopped sessions?");
			await waitFor("unchanged mixed queue cleared", () => readQueue(mixed)?.tasks.length === 1);
			await workbench.waitForNativeControl(taskLabels, cleanTask.title, false);
			assert.deepEqual(readQueue(mixed), { autoRun: false, tasks: [pending] });
			assert.deepEqual(readQueue(pinned), { autoRun: false, tasks: [pinTask] });
			assert.deepEqual(readQueue(changed), revised);
			for (const retained of [pinned, changed]) assert.equal(readMeta(retained)?.status, "stopped");
		} finally {
			otherWindow.dispose();
			organize.setPinned([pinned], false);
		}
	});

	it("keeps auto-run armed after a drain and runs newly added work until paused inline", async () => {
		const title = "Native queue stays armed";
		const first = "native-queue-first-drain";
		const added = "native-queue-second-drain";
		const id = await showQueue([], { title });
		const doneTitle = strikeAscii(title);
		const session = `${taskRows}[aria-level="1"][aria-label^=${JSON.stringify(title)}]`;
		const sessionActions = `${session}:hover .action-label`;
		const doneSession = `${session}[aria-label^=${JSON.stringify(`${title}, `)}]`;
		const doneSessionActions = `${doneSession}:hover .action-label`;
		const greenPause = `${doneSessionActions}[style*="auto-run.svg"]`;

		async function hoverSession(selector: string, label: string): Promise<void> {
			await workbench.waitForNativeListSettled(tasksTree);
			await workbench.useNativeControl(selector, label, "hover");
		}

		async function expectArmedDrain(...summaries: string[]): Promise<void> {
			const queue = await waitFor(`queue drains with auto-run still armed after ${summaries.at(-1)}`, () => {
				const current = readQueue(id);
				return current?.autoRun && current.tasks.length === summaries.length && current.tasks.every(task => task.status === "done")
					? current : undefined;
			});
			assert.deepEqual(queue.tasks.map(task => [task.title, task.summary]), summaries.map(summary => [`echo ${summary}`, summary]));
			await vscode.commands.executeCommand("ompPilot.tasks.focus");
			// A session first rendered as an empty leaf can be collapsed when its first child arrives.
			await workbench.expandNativeTreeRow(`${doneSession} .monaco-icon-name-container`, doneTitle);
			await workbench.waitForNativeOrder(doneTaskLabels, summaries.map(summary => strikeAscii(`echo ${summary}`)));
			await hoverSession(`${doneSession} .monaco-icon-name-container`, doneTitle);
			await workbench.waitForNativeControl(greenPause, "Pause Queue");
		}

		await hoverSession(`${session} .monaco-icon-name-container`, title);
		await workbench.useNativeControl(`${sessionActions}.codicon-run-all`, "Start Queue");
		await waitFor("empty queue starts with auto-run armed", () => readQueue(id)?.autoRun === true && readMeta(id)?.queue?.autoRun === true);
		await hoverSession(`${session} .monaco-icon-name-container`, title);
		await workbench.waitForNativeControl(`${sessionActions}[style*="auto-run.svg"]`, "Pause Queue");
		await workbench.useNativeControl(sessionActions, "Add Task…");
		await workbench.quickInput("New task", { text: `echo ${first}` });
		await expectArmedDrain(first);

		await workbench.useNativeControl(doneSessionActions, "Add Task…");
		await workbench.quickInput("New task", { text: `echo ${added}` });
		await expectArmedDrain(first, added);

		await workbench.useNativeControl(greenPause, "Pause Queue");
		await waitFor("pausing the drained queue clears auto-run on disk and in session metadata", () =>
			readQueue(id)?.autoRun === false && readMeta(id)?.queue?.autoRun === false);
		await hoverSession(`${doneSession} .monaco-icon-name-container`, doneTitle);
		await workbench.waitForNativeControl(`${doneSessionActions}.codicon-run-all`, "Start Queue");
		await workbench.waitForNativeControl(greenPause, "Pause Queue", false);
		await workbench.waitForNativeOrder(doneTaskLabels, [strikeAscii(`echo ${first}`), strikeAscii(`echo ${added}`)]);
	});

	for (const status of ["pending", "failed", "skipped", "done"] as const) {
		it(`runs a selected ${status} task before earlier pending work using the Run Now row action`, async () => {
			const earlier = pendingTask("echo native-queue-earlier");
			const selected: QueueTask = { ...pendingTask("echo native-queue-selected"), status };
			if (status !== "pending") {
				selected.finishedAt = Date.now() - 1_000;
				selected.summary = "Previous outcome";
			}
			if (status === "failed") selected.attempts = 1;
			const id = await showQueue([earlier, selected]);
			await useInlineAction(status === "done" ? strikeAscii(selected.title) : selected.title, "Run Now");

			const queue = await waitFor("both fake OMP turns completed", () => {
				const queue = readQueue(id);
				return queue?.tasks.length === 2 && queue.tasks.every(task => task.status === "done") ? queue : undefined;
			}, 30_000);
			const [first, second] = queue.tasks;
			assert.deepEqual(queue.tasks.map(task => [task.id, task.summary]), [[selected.id, "native-queue-selected"], [earlier.id, "native-queue-earlier"]]);
			assert.ok(first.finishedAt && second.startedAt && first.finishedAt <= second.startedAt, "the selected task must finish before the earlier row starts");
			assert.equal(first.attempts, undefined, "Run Now should reset the previous failure count");
			await vscode.commands.executeCommand("ompPilot.tasks.focus");
			await workbench.waitForNativeOrder(doneTaskLabels, [strikeAscii(selected.title), strikeAscii(earlier.title)]);
		});
	}

	it("requeues failed tasks from the session menu and completes the corrected task after Start Queue", async () => {
		const task = pendingTask("fail native-queue-provider-error");
		const skipped: QueueTask = { ...pendingTask("Keep skipped task"), status: "skipped", finishedAt: Date.now() };
		const id = await showQueue([task, skipped]);
		await useInlineAction(sessionTitle, "Start Queue");
		const failed = await waitFor("fake OMP failure paused the queue", () => {
			const queue = readQueue(id);
			return queue?.autoRun === false && queue.tasks[0]?.status === "failed" ? queue.tasks[0] : undefined;
		});
		assert.equal(failed.summary, "native-queue-provider-error");
		assert.equal(failed.attempts, 1);

		await vscode.commands.executeCommand("ompPilot.tasks.focus");
		await workbench.expandNativeTreeRow(taskLabels, sessionTitle);
		// queue.json can lead both the task icon and the session's auto-run controls.
		// Wait for the failed child under the paused queue, not the old row with the same title.
		const pausedCounts = `${taskRows}:has(.action-label[aria-label="Start Queue"]) .label-description`;
		await workbench.waitForNativeChild(`${pausedCounts}, ${failedTaskLabels}`, "0/2 done", task.title);
		await useTaskMenu(task.title, "Rename…");
		const title = "echo native-queue-recovered";
		await workbench.quickInput("Task", { text: title });
		await workbench.waitForNativeControl(failedTaskLabels, title);
		assert.equal(readQueue(id)?.tasks[0]?.status, "failed", "correcting a task should not requeue it");

		await useTaskMenu(sessionTitle, "Retry Failed Tasks");
		await waitFor("failed task returned to pending", () => readQueue(id)?.tasks[0]?.status === "pending");
		assert.deepEqual(readQueue(id), { autoRun: false, tasks: [{ ...task, title }, skipped] });
		await workbench.waitForNativeControl(pendingTaskLabels, title);

		await useInlineAction(sessionTitle, "Start Queue");
		const done = await waitFor("retried task completed with fake OMP output", () => {
			const current = readQueue(id)?.tasks[0];
			return current?.status === "done" ? current : undefined;
		});
		assert.equal(done.id, task.id);
		assert.equal(done.summary, "native-queue-recovered");
		assert.deepEqual(readQueue(id)?.tasks[1], skipped);
		await workbench.waitForNativeControl(doneTaskLabels, strikeAscii(title));
		await workbench.waitForNativeOrder(taskLabels, [sessionTitle, skipped.title, strikeAscii(title)]);
	});

	it("pauses only the selected queue without interrupting its in-flight task", async () => {
		await joinEditorGroups();
		const otherTitle = "Other armed native queue";
		const otherTasks = [pendingTask("echo native-queue-other-first"), pendingTask("echo native-queue-other-second")];
		const otherId = await showQueue(otherTasks, { title: otherTitle, autoRun: true });
		const release = path.join(workspace, `.native-queue-release-${randomUUID()}`);
		// Fake OMP holds this turn at its file gate until the test releases all 24 rows.
		const running = pendingTask(`benchmark-composer 1 24 ${release}`);
		const pending = pendingTask("echo native-queue-after-pause");
		const id = await showQueue([running, pending]);

		try {
			await useInlineAction(sessionTitle, "Start Queue");
			await waitFor("the first task running before Pause Queue", () => {
				const queue = readQueue(id);
				return queue?.autoRun === true && queue.tasks[0]?.status === "running";
			});
			await vscode.commands.executeCommand("ompPilot.tasks.focus");
			const runningTaskIcon = `${taskRows}[aria-level="2"] .custom-view-tree-node-item-icon.codicon-loading`;
			await workbench.waitForNativeListSettled(tasksTree);
			await workbench.useNativeControl(runningTaskIcon, undefined, "right");
			await workbench.assertNativeMenu(["Open Chat"], [markDone, markPending, skip, "Delete"]);
			await workbench.dismissNativeOverlay();
			await workbench.useNativeControl(runningTaskIcon, undefined, "hover");
			await workbench.waitForNativeControl(hoveredTaskActions, "Add Subtask…");
			await workbench.waitForNativeControl(hoveredTaskActions, "Run Now", false);
			await workbench.waitForNativeControl(hoveredTaskActions, "Delete", false);
			assert.equal(readQueue(id)?.tasks[0]?.status, "running");
			await useInlineAction(sessionTitle, "Pause Queue");
			await waitFor("selected queue paused on disk and in session metadata", () =>
				readQueue(id)?.autoRun === false && readMeta(id)?.queue?.autoRun === false);
			assert.equal(readQueue(id)?.tasks[0]?.status, "running");
			assert.deepEqual(readQueue(otherId), { autoRun: true, tasks: otherTasks });
			assert.equal(readMeta(otherId)?.queue?.autoRun, true);

			fs.writeFileSync(release, "24");
			await waitFor("in-flight task completed after pausing", () => readQueue(id)?.tasks[0]?.status === "done");

			// Let another armed host dispatch twice before checking that this queue is still held.
			await vscode.commands.executeCommand("ompPilot.resumeSession", otherId);
			const otherQueue = await waitFor("the other queue ran while the selected queue was paused", () => {
				const queue = readQueue(otherId);
				return queue?.tasks[1]?.status === "done" ? queue : undefined;
			});
			assert.deepEqual(otherQueue.tasks.map(task => [task.status, task.summary]), [
				["done", "native-queue-other-first"], ["done", "native-queue-other-second"],
			]);
			await vscode.commands.executeCommand("ompPilot.tasks.focus");
			await workbench.waitForNativeOrder(doneTaskLabels, otherTasks.map(task => strikeAscii(task.title)));
			await workbench.waitForNativeControl(doneTaskLabels, strikeAscii(running.title));
			await workbench.waitForNativeOrder(taskLabels, [sessionTitle, pending.title, strikeAscii(running.title), strikeAscii(otherTitle)]);
			await workbench.useNativeControl(taskLabels, sessionTitle, "hover");
			await workbench.waitForNativeControl(hoveredTaskActions, "Start Queue");
			assert.equal(readQueue(id)?.autoRun, false);
			assert.deepEqual(readQueue(id)?.tasks[1], pending);

			await useInlineAction(sessionTitle, "Start Queue");
			const done = await waitFor("held task completed after explicitly restarting its queue", () => {
				const task = readQueue(id)?.tasks[1];
				return task?.status === "done" ? task : undefined;
			});
			assert.equal(done.summary, "native-queue-after-pause");
			await workbench.waitForNativeControl(doneTaskLabels, strikeAscii(pending.title));
			assert.deepEqual(readQueue(otherId), otherQueue);
		} finally {
			fs.rmSync(release, { force: true });
		}
	});

	it("opens the owning chat from both session and task rows without starting either queue", async () => {
		await joinEditorGroups();
		const first = pendingTask("Queued work for the first transcript");
		const firstReply = "Saved answer in the first queue session.";
		const firstId = await showQueue([first], { reply: firstReply });
		const secondTitle = "Second native queue chat";
		const second = pendingTask("Queued work for the second transcript");
		const secondReply = "Saved answer in the second queue session.";
		const secondId = await showQueue([second], { title: secondTitle, reply: secondReply });

		async function expectChat(title: string, reply: string): Promise<void> {
			await waitFor(`active chat tab for ${title}`, () => {
				const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
				return tab?.label === title && tab.input instanceof vscode.TabInputWebview;
			});
			await workbench.waitForWebview(`the saved transcript for ${title}`, `
				return doc.querySelector('.header .title')?.textContent === ${JSON.stringify(title)}
					&& [...doc.querySelectorAll('.transcript .msg.assistant')].some(row =>
						row.checkVisibility() && row.textContent.includes(${JSON.stringify(reply)}));
			`);
		}

		await useInlineAction(sessionTitle, "Open Chat");
		await expectChat(sessionTitle, firstReply);
		await vscode.commands.executeCommand("ompPilot.tasks.focus");
		await useTaskMenu(second.title, "Open Chat");
		await expectChat(secondTitle, secondReply);
		assert.deepEqual(readQueue(firstId), { autoRun: false, tasks: [first] });
		assert.deepEqual(readQueue(secondId), { autoRun: false, tasks: [second] });
		assert.equal(readMeta(firstId)?.status, "stopped");
		assert.equal(readMeta(secondId)?.status, "stopped");
	});

	it("keeps the original selection when a task drop cannot fit or reach the destination", async () => {
		const first = pendingTask("First selected task"), second = pendingTask("Second selected task");
		const source = await showQueue([first, second]);
		const target = await showQueue([], { title: "Capacity-limited destination" });
		const meta = readMeta(target)!;
		const file = path.join(sessionDir(target), "queue.json"), metaFile = path.join(sessionDir(target), "meta.json");
		const installed = vscode.extensions.getExtension("allworldit.omp-pilot")!.extensionPath;
		const sessions = new SessionManager(path.join(installed, "out", "host.js"), () => undefined);
		const provider = new TasksProvider(sessions);
		const drag = (...tasks: QueueTask[]) => {
			const data = new vscode.DataTransfer();
			provider.handleDrag(tasks.map((task, index) => ({ kind: "task", sessionId: source, task, index })), data);
			return provider.handleDrop({ kind: "session", meta }, data);
		};
		try {
			const tasks = Array.from({ length: 499 }, (_, i) => pendingTask(`Existing ${i}`));
			fs.writeFileSync(file, JSON.stringify({ tasks, autoRun: false }));
			await drag(first, second);
			assert.deepEqual(readQueue(source)?.tasks, [first, second]);
			assert.deepEqual(readQueue(target)?.tasks, tasks);
			await drag(first);
			assert.deepEqual(readQueue(source)?.tasks, [second]);
			const full = readQueue(target)!.tasks;
			assert.deepEqual(full.slice(0, -1), tasks);
			assert.equal(full.at(-1)?.title, first.title);
			await drag(second);
			assert.deepEqual(readQueue(source)?.tasks, [second]);
			assert.deepEqual(readQueue(target)?.tasks, full);
			// A live owner whose socket is unavailable must not trigger a disk write.
			fs.writeFileSync(file, JSON.stringify({ tasks: [], autoRun: false }));
			fs.writeFileSync(metaFile, JSON.stringify({ ...meta, status: "idle", pid: process.pid }));
			await drag(second);
			assert.deepEqual(readQueue(source)?.tasks, [second]);
			assert.deepEqual(readQueue(target)?.tasks, []);
		} finally {
			fs.writeFileSync(metaFile, JSON.stringify(meta));
			sessions.dispose();
		}
	});

	it("reorders a task while its session tooltip covers the drag source", async () => {
		const title = "Queue with a tooltip";
		const first = pendingTask("Move this task to the end"), second = pendingTask("Keep this task first");
		const archived: QueueTask = { ...pendingTask("Already archived"), status: "done" };
		const archivedLabel = strikeAscii(archived.title);
		// Start outside the tree so a recycled session row gets a fresh mouseover at the label's leading edge.
		await workbench.movePointerOffTree();
		const id = await showQueue([first, archived, second], { title, visibleRows: [first.title, second.title, archivedLabel] });
		await workbench.waitForNativeListSettled(tasksTree);
		await workbench.waitForNativeControl(`${taskRows}:hover .monaco-icon-name-container`, title, false);
		await workbench.coverNativeChildWithTooltip(taskLabels, title, first.title);
		await workbench.dragNativeRow(taskLabels, first.title, title);
		await workbench.waitForNativeOrder(taskLabels, [title, second.title, first.title, archivedLabel]);
		assert.deepEqual(readQueue(id)?.tasks, [archived, second, first]);

		await workbench.waitForNativeListSettled(tasksTree);
		await workbench.dragNativeRow(taskLabels, first.title, second.title);
		await workbench.waitForNativeOrder(taskLabels, [title, first.title, second.title, archivedLabel]);
		assert.deepEqual(readQueue(id)?.tasks, [archived, first, second]);
	});

	it("moves an eligible task into a live queue but refuses an interrupted task at the same drop target", async () => {
		const dropTask = async (from: string, to: string) => {
			await workbench.waitForNativeListSettled(tasksTree);
			await workbench.dragNativeRow(taskLabels, from, to);
		};
		const targetTitle = "Drop destination";
		const anchor = pendingTask("Keep after moved task");
		const archived: QueueTask = { ...pendingTask("Keep archived work"), status: "done" };
		const archivedLabel = strikeAscii(archived.title);
		const target = await showQueue([archived, anchor], { title: targetTitle, visibleRows: [anchor.title, archivedLabel] });
		const blocked = { ...pendingTask("Inspect uncertain effects"), interrupted: Date.now() };
		const item = { ...pendingTask("Move reviewed work"), notes: "Keep the acceptance criteria", subtasks: [subtask("Reviewed", true)], options: { retries: 2 } };
		const source = await showQueue([blocked, item]);
		await resumeSelectionFixtures(target);
		await workbench.prepareNotification();
		// Monaco accepts the gesture; only the queue owner can reject the interrupted task.
		await dropTask(blocked.title, anchor.title);
		await workbench.waitForNotification(
			`Could not move tasks from “${sessionTitle}” (${source}) to “${targetTitle}” (${target}): Running or interrupted tasks cannot be moved.`,
			"exact", 7_000);
		assert.deepEqual(readQueue(source)?.tasks, [blocked, item]);
		assert.deepEqual(readQueue(target)?.tasks, [archived, anchor]);
		await dropTask(item.title, anchor.title);
		await waitFor("destination released the saved copy after source removal", () => {
			const tasks = readQueue(target)?.tasks;
			return tasks?.length === 3 && tasks[1].title === item.title && !tasks[1].interrupted && readQueue(source)?.tasks.length === 1;
		});
		assert.deepEqual(readQueue(source)?.tasks, [blocked]);
		const [savedArchive, moved, next] = readQueue(target)!.tasks;
		assert.deepEqual(savedArchive, archived);
		assert.equal(next.id, anchor.id);
		assert.equal(moved.title, item.title);
		assert.equal(moved.status, "pending");
		assert.equal(moved.notes, item.notes);
		assert.deepEqual(moved.options, item.options);
		assert.deepEqual(moved.subtasks.map(({ title, done }) => ({ title, done })), [{ title: "Reviewed", done: true }]);
		await workbench.waitForNativeOrder(taskLabels, [targetTitle, item.title, anchor.title, archivedLabel]);
		await dropTask(item.title, blocked.title);
		await waitFor("return move released in the stopped queue", () => {
			const copy = readQueue(source)?.tasks[0];
			return copy?.title === item.title && !copy.interrupted && readQueue(target)?.tasks.length === 2;
		});
		assert.deepEqual(readQueue(target)?.tasks, [archived, anchor]);
		assert.deepEqual(readQueue(source)?.tasks[1], blocked);
		await workbench.waitForNativeOrder(taskLabels, [sessionTitle, item.title, blocked.title]);
		await dropTask(item.title, sessionTitle);
		await waitFor("same-queue drag reorders without clearing interruption", () => readQueue(source)?.tasks[0]?.id === blocked.id);
		assert.deepEqual(readQueue(source)?.tasks[0], blocked);
	});

	it("warns before Stop Session on a scheduled queue, and only Pause Queue disarms its relaunch", async () => {
		const pausedTitle = "Native queue paused before Stop";
		const task = pendingTask("echo native-queue-stop-retained-schedule");
		const pausedTask = pendingTask("echo native-queue-stop-paused-schedule");
		const id = await showQueue([task]);
		const pausedId = await showQueue([pausedTask], { title: pausedTitle });
		await resumeSelectionFixtures(id, pausedId);
		const active = readMeta(id);
		const paused = readMeta(pausedId);
		assert.ok(active?.status === "idle" && paused?.status === "idle");

		// Both queues have the same due time. The unpaused queue will prove the scheduler reached it.
		const startAt = Date.now() + 18_000;
		for (const meta of [active, paused]) {
			assert.ok(await sendToHost(meta, { t: "queue", ops: [{ op: "schedule", at: startAt }] }));
			await waitFor("scheduled start persisted in the queue and session metadata", () =>
				readQueue(meta.id)?.startAt === startAt && readMeta(meta.id)?.queue?.startAt === startAt);
			assert.equal(readQueue(meta.id)?.autoRun, false);
		}
		await vscode.commands.executeCommand("ompPilot.refresh");

		const scheduled = { tasks: [task], autoRun: false, startAt };
		const warning = [sessionTitle, "A queue start is scheduled", "may relaunch this session", pauseQueueHint];
		await stopFromSessions(sessionTitle);
		await workbench.confirm("Cancel", ...warning);
		await workbench.waitForNativeControl(dialogButtons, "Stop", false);
		assert.equal(readMeta(id)?.status, "idle");
		assert.deepEqual(hostPids(id), [active.pid]);
		assert.deepEqual(readQueue(id), scheduled);
		assert.deepEqual(readMeta(id)?.queue, queueSummary(scheduled));

		await vscode.commands.executeCommand("ompPilot.tasks.focus");
		await workbench.useNativeControl(`${tasksToolbar} .action-label`, "Pause Queue");
		await workbench.pickByPlaceholder("Add the task to which session?", pausedTitle);
		const disarmed = { tasks: [pausedTask], autoRun: false };
		await waitFor("Pause Queue clears the schedule from the queue and session metadata", () => {
			const queue = readQueue(pausedId);
			const summary = readMeta(pausedId)?.queue;
			return queue && summary && queue.startAt === undefined && summary.startAt === undefined;
		});
		await stopFromSessions(pausedTitle);
		await waitForStoppedHost(pausedId);
		assert.deepEqual(readQueue(pausedId), disarmed);

		await stopFromSessions(sessionTitle);
		await workbench.confirm("Stop", ...warning);
		await waitForStoppedHost(id);
		assert.deepEqual(readQueue(id), scheduled);
		assert.deepEqual(readMeta(id)?.queue, queueSummary(scheduled));

		// Desktop runs disable server auto-start. Start the isolated scheduler only after
		// the two original hosts have exited, so any later run is a scheduler relaunch.
		const runningServer = await ServerClient.connect();
		runningServer?.close();
		assert.equal(runningServer, undefined, "desktop fixture should not auto-start the scheduler");
		try {
			await workbench.prepareNotification();
			await vscode.commands.executeCommand("ompPilot.server.start");
			const completed = await waitFor("the scheduler relaunches the queue whose schedule Stop Session preserved", () => {
				const current = readQueue(id)?.tasks[0];
				return current?.status === "done" ? current : undefined;
			}, 25_000);
			assert.ok(completed.startedAt && completed.startedAt >= startAt);
			assert.equal(completed.summary, "native-queue-stop-retained-schedule");
			assert.equal(readMeta(pausedId)?.status, "stopped");
			assert.deepEqual(hostPids(pausedId), []);
			assert.deepEqual(readQueue(pausedId), disarmed);
		} finally {
			await stopServer();
			const leftover = await ServerClient.connect();
			leftover?.close();
			assert.equal(leftover, undefined, "disposable scheduler should stop during cleanup");
		}
	});

	it("combines the working-session and auto-run warnings in one Stop Session confirmation", async () => {
		const id = await showQueue([pendingTask("echo native-queue-stop-working")]);
		await resumeSelectionFixtures(id);
		const active = readMeta(id);
		assert.ok(active?.status === "idle");
		const gate = path.join(workspace, `.native-queue-stop-gate-${id}`);
		const { client } = await HostClient.connect(active.socket, "native-queue-stop-working");
		try {
			client.send({ t: "rpc", cmd: { type: "prompt", id: randomUUID(), message: `benchmark-composer 1 24 ${gate}` } });
			await client.next("working turn reaches the fake OMP file gate", frame => frame.t === "event" && frame.ev.type === "subagent_event");
			client.send({ t: "queue", ops: [{ op: "autoRun", value: true }] });
			await waitFor("the working host has pending auto-run work", () => {
				const meta = readMeta(id);
				return meta?.status === "working" && meta.queue?.autoRun === true && meta.queue.pending === 1;
			});
			await vscode.commands.executeCommand("ompPilot.refresh");
			await stopFromSessions(sessionTitle);
			await workbench.confirm("Stop", sessionTitle, "is working", "Queue auto-run is on", "may relaunch this session", pauseQueueHint);
			await waitForStoppedHost(id);
			await workbench.waitForNativeControl(dialogButtons, "Stop", false);
		} finally {
			client.close();
		}
	});

	it("Run Now retries A before B and leaves C interrupted", async () => {
		const [a, b, c] = recoveryTasks();
		const tasks = [a, b, c];
		const id = await showQueue(tasks);

		await useInlineAction(a.title, "Run Now");
		await workbench.confirm("Cancel", a.title, "enable later eligible tasks");
		await workbench.waitForNativeControl(dialogButtons, "Run Now", false);
		assert.deepEqual(readQueue(id), { tasks, autoRun: false });
		assert.equal(readMeta(id)?.status, "stopped");

		await useInlineAction(a.title, "Run Now");
		await workbench.waitForNativeControl(dialogButtons, "Run Now");
		assert.deepEqual(readQueue(id), { tasks, autoRun: false });
		await workbench.confirm("Run Now", a.title, "enable later eligible tasks");

		const queue = await waitFor("the selected retry and subsequent pending task to finish", () => {
			const queue = readQueue(id);
			return queue?.tasks[0]?.status === "done" && queue.tasks[1]?.status === "done" ? queue : undefined;
		});
		assert.deepEqual(queue.tasks.map(task => task.id), [a.id, b.id, c.id]);
		assert.equal(queue.tasks[0].interrupted, undefined);
		assert.deepEqual(queue.tasks[2], c);
		assert.equal(queue.autoRun, true);

		const ompPid = readMeta(id)?.ompPid;
		assert.ok(ompPid);
		const dispatched = fs.readFileSync(env("FAKE_OMP_LOG"), "utf8").split("\n").filter(Boolean).flatMap(line => {
			const { pid, cmd } = JSON.parse(line) as { pid: number; cmd?: { type: string; message?: string } };
			if (pid !== ompPid || cmd?.type !== "prompt") return [];
			const title = /^\[Task \d+\/\d+ from the queue\] ([^\n]+)/.exec(cmd.message ?? "")?.[1];
			return title ? [title] : [];
		});
		assert.deepEqual(dispatched, [a.title, b.title]);
	});

	it("scheduling clears interruption markers only after consent", async () => {
		const tasks = recoveryTasks();
		const initial = Date.now() + 60 * 60_000;
		const id = await showQueue(tasks, { startAt: initial });
		const original = { tasks, autoRun: false, startAt: initial };
		const title = "Scheduled recovery queue";
		const picker = `Start the queue for “${title}” at`;
		const message = "2 interrupted tasks";
		const schedule = "Schedule Queue Start";
		await resumeSelectionFixtures(id);

		await workbench.waitForNativeControl(`${taskRows} .label-description`, `3 pending · 0/3 done · ⏰ starts ${formatStartTime(initial)}`);
		await openTaskMenu(sessionTitle);
		await workbench.assertNativeMenu(["Schedule Queue Start…"]);
		// Keep the menu open across a visible update from the running host.
		const meta = readMeta(id);
		assert.ok(meta && await sendToHost(meta, { t: "rename", title }));
		await workbench.waitForNativeControl(taskLabels, title);
		await workbench.chooseNativeMenu("Schedule Queue Start…");
		await workbench.pick("Change scheduled time…");
		await workbench.quickInput(picker, { text: "+30m" });
		await workbench.confirm("Cancel", message);
		await workbench.waitForNativeControl(dialogButtons, schedule, false);
		assert.deepEqual(readQueue(id), original);
		assert.equal(readMeta(id)?.status, "idle");

		await useTaskMenu(title, "Schedule Queue Start…");
		await workbench.pick("Change scheduled time…");
		const entered = Date.now();
		await workbench.quickInput(picker, { text: "+30m" });
		await workbench.waitForNativeControl(dialogButtons, schedule);
		assert.deepEqual(readQueue(id), original);
		await workbench.confirm(schedule, message);
		const startAt = await waitFor("changed queue start time saved after consent", () => {
			const time = readQueue(id)?.startAt;
			return time !== initial ? time : undefined;
		});
		assert.ok(startAt >= entered + 30 * 60_000 && startAt <= Date.now() + 30 * 60_000);
		assert.deepEqual(readQueue(id), {
			autoRun: false,
			startAt,
			tasks: tasks.map(task => ({ id: task.id, title: task.title, status: "pending", createdAt: task.createdAt, subtasks: [] })),
		});
		assert.equal(readMeta(id)?.status, "idle");
	});

	it("scheduled start actions preserve, replace, cancel, or start the queue", async () => {
		const task = pendingTask("echo native-queue-scheduled");
		const id = await showQueue([task]);
		const picker = `Start the queue for “${sessionTitle}” at`;
		const quickInputTitle = ".quick-input-widget .quick-input-title";

		function expectPaused(startAt?: number): void {
			assert.deepEqual(readQueue(id), { tasks: [task], autoRun: false, ...(startAt === undefined ? {} : { startAt }) });
			assert.equal(readMeta(id)?.status, "stopped");
		}

		const first = Date.now();
		await useTaskMenu(sessionTitle, "Schedule Queue Start…");
		await workbench.quickInput(picker, { text: "+30m" });
		const initial = await waitFor("queue start time saved", () => readQueue(id)?.startAt);
		assert.ok(initial >= first + 30 * 60_000 && initial <= Date.now() + 30 * 60_000);
		expectPaused(initial);

		await useTaskMenu(sessionTitle, "Schedule Queue Start…");
		await workbench.quickInput(sessionTitle, { key: "Escape" });
		await workbench.waitForNativeControl(quickInputTitle, sessionTitle, false);
		expectPaused(initial);

		await useTaskMenu(sessionTitle, "Schedule Queue Start…");
		await workbench.pick("Change scheduled time…");
		await workbench.quickInput(picker, { text: "+4h", accept: false });
		await workbench.quickInput(picker, { key: "Escape" });
		await workbench.waitForNativeControl(quickInputTitle, picker, false);
		expectPaused(initial);

		await useTaskMenu(sessionTitle, "Schedule Queue Start…");
		await workbench.pick("Change scheduled time…");
		const changed = Date.now();
		await workbench.quickInput(picker, { text: "+2h" });
		const revised = await waitFor("changed queue start time saved", () => {
			const time = readQueue(id)?.startAt;
			return time && time !== initial ? time : undefined;
		});
		assert.ok(revised >= changed + 2 * 60 * 60_000 && revised <= Date.now() + 2 * 60 * 60_000);
		expectPaused(revised);

		await useTaskMenu(sessionTitle, "Schedule Queue Start…");
		await workbench.pick("Cancel scheduled start");
		await waitFor("canceling removes the saved start timestamp", () => {
			const queue = readQueue(id);
			return queue && queue.startAt === undefined;
		});
		expectPaused();

		await useTaskMenu(sessionTitle, "Schedule Queue Start…");
		await workbench.quickInput(picker, { text: "+30m" });
		const restored = await waitFor("a new schedule saved before manual dispatch", () => readQueue(id)?.startAt);
		expectPaused(restored);

		await useInlineAction(sessionTitle, "Start Queue");
		const done = await waitFor("manual start completes the scheduled task", () => {
			const current = readQueue(id)?.tasks[0];
			return current?.status === "done" ? current : undefined;
		});
		assert.equal(done.summary, "native-queue-scheduled");
		assert.ok(done.startedAt && done.startedAt < restored, "Start Queue should dispatch before the scheduled time");
		assert.deepEqual(readQueue(id), { tasks: [done], autoRun: true });
		await workbench.waitForNativeControl(doneTaskLabels, strikeAscii(task.title));
	});

	it("starts a delayed queue automatically when its scheduled time arrives", async () => {
		const task = pendingTask("echo native-queue-timer-fired");
		const id = await showQueue([task]);
		await vscode.commands.executeCommand("ompPilot.resumeSession", id);
		await waitFor("the unarmed queue's host is idle", () => readMeta(id)?.status === "idle");
		await vscode.commands.executeCommand("ompPilot.tasks.focus");
		assert.deepEqual(readQueue(id), { autoRun: false, tasks: [task] });

		await useTaskMenu(sessionTitle, "Schedule Queue Start…");
		await workbench.quickInput(`Start the queue for “${sessionTitle}” at`, { text: "+5s" });
		const at = await waitFor("the pending queue and its metadata agree on the scheduled start", () => {
			const queue = readQueue(id);
			return queue?.autoRun === false && queue.tasks[0]?.status === "pending" && queue.startAt === readMeta(id)?.queue?.startAt
				? queue.startAt : undefined;
		});
		await workbench.waitForNativeControl(`${taskRows} .label-description`, `1 pending · 0/1 done · ⏰ starts ${formatStartTime(at)}`);

		const done = await waitFor("scheduled task completes without clicking Start Queue", () => {
			const current = readQueue(id)?.tasks[0];
			return current?.status === "done" ? current : undefined;
		});
		assert.equal(done.id, task.id);
		assert.equal(done.summary, "native-queue-timer-fired");
		assert.ok(done.startedAt && done.startedAt >= at, "the task should not start before its scheduled time");
		assert.deepEqual(readQueue(id), { autoRun: true, tasks: [done] });
		await workbench.waitForNativeControl(doneTaskLabels, strikeAscii(task.title));
	});
});
