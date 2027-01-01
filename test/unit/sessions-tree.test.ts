// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import type * as Esbuild from "esbuild";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import type { ChangedFiles } from "../../src/ext/changed-files";
import type { SessionManager } from "../../src/ext/sessions";
import type { TaskNode, TasksProvider } from "../../src/ext/tasks";
import type { SessionTree } from "../../src/ext/tree";
import { ReviewJournal } from "../../src/host/review-journal";
import { writeMetaFile } from "../../src/shared/launch";
import { OrganizeStore } from "../../src/shared/organize";
import type { ViewNode } from "../../src/shared/organize-view";
import { type FileChange, type QueueTask, type SessionMeta, type TaskQueue, sessionDir } from "../../src/shared/protocol";
import { applyQueueOps, queueSummary, writeQueueFile } from "../../src/shared/queue";
import { queueFilePath } from "../../src/shared/stopped-queue";
import { EventEmitter, MarkdownString, ThemeIcon } from "./vscode-fixture";

interface SessionsTreeProvider {
	ChangedFiles: typeof ChangedFiles;
	SessionManager: typeof SessionManager;
	SessionTree: typeof SessionTree;
	TasksProvider: typeof TasksProvider;
}

// Bundle the real provider and manager, substituting only the VS Code API unavailable to node:test.
async function loadProvider(t: TestContext): Promise<SessionsTreeProvider> {
	const vscode = {
		EventEmitter, MarkdownString, ThemeIcon,
		DataTransferItem: class { constructor(readonly value: unknown) {} },
		ThemeColor: class { constructor(readonly id: string) {} },
		TreeItem: class { constructor(readonly label: unknown, readonly collapsibleState: number) {} },
		TreeItemCheckboxState: { Unchecked: 0, Checked: 1 },
		TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
		Uri: { file: (fsPath: string) => ({ fsPath }), from: (uri: { scheme: string; path: string }) => uri },
		window: { showErrorMessage: (message: string) => assert.fail(message) },
		workspace: { getConfiguration: () => ({ get: () => undefined }) },
	};
	Reflect.set(globalThis, "sessionsTreeVscode", vscode);
	t.after(() => { Reflect.deleteProperty(globalThis, "sessionsTreeVscode"); });
	const { build } = createRequire(import.meta.url)("esbuild") as typeof Esbuild;
	const result = await build({
		stdin: {
			contents: [
				'export { ChangedFiles } from "./src/ext/changed-files";',
				'export { SessionManager } from "./src/ext/sessions";',
				'export { SessionTree } from "./src/ext/tree";',
				'export { TasksProvider } from "./src/ext/tasks";',
			].join("\n"),
			resolveDir: path.resolve("."),
		},
		bundle: true, write: false, platform: "node", format: "esm",
		plugins: [{ name: "sessions-tree-vscode", setup(build) {
			build.onResolve({ filter: /^\.\/organize$/ }, args => args.importer.endsWith("/ext/tree.ts") ? { path: "organize", namespace: "sessions-tree" } : undefined);
			build.onLoad({ filter: /.*/, namespace: "sessions-tree" }, args => args.path === "organize" ? { contents: "export const orgThemeColor = color => color;" } : undefined);
			build.onResolve({ filter: /^vscode$/ }, () => ({ path: "vscode", namespace: "sessions-tree" }));
			build.onLoad({ filter: /.*/, namespace: "sessions-tree" }, () => ({
				contents: [
					'const api = Reflect.get(globalThis, "sessionsTreeVscode");',
					...Object.keys(vscode).map(name => `export const ${name} = api.${name};`),
				].join("\n"),
			}));
		} }],
	});
	// This generated bundle needs a data URL so its VS Code adapter is isolated from other test bundles.
	return await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`) as SessionsTreeProvider;
}

function fixture(t: TestContext, provider: SessionsTreeProvider) {
	const previous = process.env.OMP_PILOT_HOME;
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "omp-sessions-tree-"));
	process.env.OMP_PILOT_HOME = home;
	t.after(() => {
		if (previous === undefined) delete process.env.OMP_PILOT_HOME;
		else process.env.OMP_PILOT_HOME = previous;
		fs.rmSync(home, { recursive: true, force: true });
	});
	const cwd = path.join(home, "project");
	fs.mkdirSync(cwd);
	const now = Date.now();
	const a: SessionMeta = { id: "a", title: "Alpha", cwd, pid: process.pid, socket: "unused", createdAt: now, updatedAt: now + 2, changedFiles: 0, status: "idle" };
	const b: SessionMeta = { ...a, id: "b", title: "Bravo", updatedAt: now + 1 };
	const write = (meta: SessionMeta) => {
		fs.mkdirSync(sessionDir(meta.id), { recursive: true });
		writeMetaFile(meta.id, meta);
	};
	write(a);
	write(b);
	const sessions = new provider.SessionManager(path.join(home, "host.js"), () => undefined);
	t.after(() => sessions.dispose());
	const tree = new provider.SessionTree(sessions, () => false, new OrganizeStore());
	const targets: (ViewNode | undefined)[] = [];
	const subscription = tree.onDidChangeTreeData(target => targets.push(...(target === undefined || "kind" in target ? [target] : target)));
	t.after(() => subscription.dispose());
	const render = () => {
		const [project] = tree.getChildren();
		assert.equal(project?.kind, "project");
		const rows = tree.getChildren(project);
		assert.deepEqual(rows.map(row => tree.getTreeItem(row).command?.arguments?.[0]), [a.id, b.id]);
		return { project, row: rows[1] };
	};
	const update = (meta: SessionMeta) => { write(meta); sessions.refresh(); };
	const updateQueue = (meta: SessionMeta, queue: TaskQueue) => {
		writeQueueFile(queueFilePath(meta.id), queue);
		const stored = { ...meta, queue: queueSummary(queue) };
		update(stored);
		return stored;
	};
	const queueTask = (id: string, status: QueueTask["status"]): QueueTask => ({ id, title: id, status, createdAt: now, subtasks: [] });
	return { home, a, b, tree, targets, render, update, updateQueue, queueTask, sessions };
}

function appendHistory(meta: SessionMeta, files: readonly string[], timestamp = 1): void {
	const change: FileChange = {
		toolCallId: `edit-${timestamp}`, toolName: "edit", timestamp,
		files: files.map(file => ({ path: file, op: "update", before: "before", after: "after" })),
	};
	fs.appendFileSync(path.join(sessionDir(meta.id), "changes.jsonl"), [JSON.stringify(change), ""].join("\n"));
}

function taskSession(tasks: TasksProvider, id: string) {
	const row = tasks.getChildren().find(node => node.kind === "session" && node.meta.id === id);
	assert.ok(row?.kind === "session");
	return row;
}

function taskRefreshTargets(t: TestContext, tasks: TasksProvider) {
	const targets: (TaskNode | undefined)[] = [];
	const subscription = tasks.onDidChangeTreeData(target => targets.push(...(target === undefined || "kind" in target ? [target] : target)));
	t.after(() => subscription.dispose());
	return targets;
}

// Only the label wording changes; layout, order and project counts stay the same.
const B_RENAMED = "Bravo revised";

test("Sessions tree provider", async t => {
	const provider = await loadProvider(t);

	await t.test("a session pinned during the removal scan keeps its record", async t => {
		const { a, sessions, tree, update } = fixture(t, provider);
		update({ ...a, status: "stopped", pid: 0 });
		const removing = sessions.remove(a.id, meta => !tree.organize.session(meta.id).pinned);
		tree.organize.setPinned([a.id], true);
		await removing;
		assert.ok(fs.existsSync(path.join(sessionDir(a.id), "meta.json")));
		assert.equal(sessions.get(a.id)?.title, a.title);
	});

	await t.test("a queue writer that takes ownership during the removal scan keeps the stopped session", async t => {
		const { a, sessions, updateQueue, queueTask } = fixture(t, provider);
		const queue = { autoRun: false, tasks: [queueTask("completed", "done")] };
		updateQueue({ ...a, status: "stopped", pid: 0 }, queue);
		const before = sessions.queue(a.id);
		const removing = sessions.remove(a.id);
		fs.writeFileSync(path.join(sessionDir(a.id), "host.lock"), JSON.stringify({ pid: process.ppid, queueEdit: true }));
		await assert.rejects(removing, /busy/);
		assert.deepEqual(sessions.queue(a.id), before);
		assert.ok(fs.existsSync(path.join(sessionDir(a.id), "meta.json")));
	});

	await t.test("refreshes the rendered Bravo command row without invalidating its project", t => {
		const { b, tree, targets, render, update } = fixture(t, provider);
		const { project, row } = render();
		const initial = tree.getTreeItem(row);
		assert.equal(typeof initial.label === "object" ? initial.label.label : initial.label, b.title);
		update({ ...b, title: B_RENAMED });

		assert.equal(targets.length, 1);
		assert.strictEqual(targets[0], row);
		const renamed = tree.getTreeItem(row);
		assert.equal(typeof renamed.label === "object" ? renamed.label.label : renamed.label, B_RENAMED);
		assert.equal(renamed.id, initial.id);
		assert.equal(renamed.command?.command, "ompPilot.openSession");
		assert.deepEqual(renamed.command?.arguments, [b.id]);
		assert.strictEqual(tree.getChildren()[0], project);
		assert.strictEqual(tree.getChildren(project)[1], row);
	});
	await t.test("refreshes a cost-only update on the retained row tooltip", t => {
		const { b, tree, targets, render, update } = fixture(t, provider);
		const { row } = render();
		update({ ...b, cost: 12.34 });

		assert.deepEqual(targets, [row]);
		const tooltip = tree.getTreeItem(row).tooltip;
		const text = typeof tooltip === "object" && tooltip !== null && "value" in tooltip && typeof tooltip.value === "string" ? tooltip.value : "";
		assert.match(text, /\$12\.34/);
	});

	await t.test("nests only visible forks and preserves ancestor lookup", t => {
		const { a, tree, update } = fixture(t, provider);
		const child: SessionMeta = { ...a, id: "c", title: "Charlie", updatedAt: a.updatedAt + 3, parentSessionId: a.id };
		const sibling: SessionMeta = { ...child, id: "e", title: "Echo", updatedAt: a.updatedAt + 5 };
		const grandchild: SessionMeta = { ...child, id: "d", title: "Delta", updatedAt: a.updatedAt + 4, parentSessionId: child.id };
		update(child);
		update(sibling);
		update(grandchild);

		const parent = tree.findSession(a.id);
		const fork = tree.findSession(child.id);
		const nested = tree.findSession(grandchild.id);
		assert.ok(parent && fork && nested);
		assert.strictEqual(tree.getParent(fork), parent);
		assert.strictEqual(tree.getParent(nested), fork);
		assert.deepEqual(tree.getChildren(parent).map(node => node.kind === "session" ? node.meta.id : node.kind), [sibling.id, child.id]);
		assert.deepEqual(tree.siblingsOf(fork), [sibling.id, child.id]);
		const forkItem = tree.getTreeItem(fork);
		assert.equal(typeof forkItem.label === "object" ? forkItem.label.label : forkItem.label, "↳ Charlie");
		assert.match(String(tree.getTreeItem(parent).description), /2 forks/);
		assert.equal(tree.getTreeItem(parent).collapsibleState, 2);
		assert.equal(forkItem.collapsibleState, 2);
		assert.ok(typeof forkItem.tooltip === "object");
		assert.match(forkItem.tooltip.value, /Fork of Alpha/);

		tree.filter = "Charlie";
		tree.refresh();
		const detached = tree.findSession(child.id);
		assert.ok(detached);
		assert.equal(tree.getParent(detached)?.kind, "project");
		const detachedItem = tree.getTreeItem(detached);
		assert.equal(detachedItem.collapsibleState, 0);
		assert.doesNotMatch(String(detachedItem.description), /fork/);
		assert.ok(typeof detachedItem.tooltip === "object");
		assert.match(detachedItem.tooltip.value, /Fork of Alpha/);
	});

	await t.test("Changed Files follows one selected session without mixing a parent's and fork's files", t => {
		const { a, b, tree, update, sessions } = fixture(t, provider);
		const changed = new provider.ChangedFiles(sessions);
		t.after(() => changed.dispose());
		const fork: SessionMeta = { ...a, id: "c", title: "Charlie", parentSessionId: a.id, changedFiles: 1 };
		const parentFile = path.join(a.cwd, "parent.txt");
		const forkFile = path.join(fork.cwd, "fork.txt");
		update(fork);
		appendHistory(fork, [forkFile]);
		appendHistory(a, [parentFile]);
		update({ ...a, changedFiles: 1 });

		const [project] = tree.getChildren();
		const parent = tree.findSession(a.id);
		const child = tree.findSession(fork.id);
		const empty = tree.findSession(b.id);
		assert.ok(parent && child && empty);
		assert.deepEqual(tree.getChildren(parent), [child]);
		assert.deepEqual(tree.getChildren(child), []);
		assert.equal(tree.getTreeItem(child).collapsibleState, 0);

		const assertNoSelection = () => {
			assert.equal(changed.description, undefined);
			assert.equal(changed.message, "Select one session in Sessions to see its changed files.");
			assert.deepEqual(changed.getChildren(), []);
		};
		assertNoSelection();
		changed.select([parent]);
		assert.equal(changed.description, "Alpha (1)");
		assert.equal(changed.message, undefined);
		assert.deepEqual(changed.getChildren().map(row => [row.sessionId, row.file]), [[a.id, parentFile]]);
		changed.select([child]);
		assert.equal(changed.description, "Charlie (1)");
		assert.deepEqual(changed.getChildren().map(row => [row.sessionId, row.file]), [[fork.id, forkFile]]);

		for (const selection of [[parent, child], [project], []]) {
			changed.select([child]);
			changed.select(selection);
			assertNoSelection();
		}
		changed.select([child]);
		changed.select([empty]);
		assert.equal(changed.description, "Bravo (0)");
		assert.equal(changed.message, "No changed files for this session.");
		assert.deepEqual(changed.getChildren(), []);

		changed.select([child]);
		fs.rmSync(sessionDir(fork.id), { recursive: true });
		sessions.refresh();
		assertNoSelection();
	});

	await t.test("a crashed host's last persisted edit is available even before its count was flushed", t => {
		const { b, sessions, tree, update } = fixture(t, provider);
		const changed = new provider.ChangedFiles(sessions);
		t.after(() => changed.dispose());
		const file = path.join(b.cwd, "saved.txt");
		appendHistory(b, [file]);
		update({ ...b, status: "working", pid: 0 });
		const row = tree.findSession(b.id);
		assert.ok(row);
		assert.match(String(tree.getTreeItem(row).description), /stopped · 1 file ·/);
		changed.select([row]);
		assert.equal(changed.description, "Bravo (1)");
		assert.deepEqual(changed.getTreeItem(changed.getChildren()[0]).command?.arguments, [b.id, file]);
	});

	await t.test("breaks fork cycles without hiding session rows", t => {
		const { a, tree, update } = fixture(t, provider);
		const child: SessionMeta = { ...a, id: "c", title: "Charlie", updatedAt: a.updatedAt + 3, parentSessionId: a.id };
		update(child);
		update({ ...a, parentSessionId: child.id });

		const parent = tree.findSession(a.id);
		const fork = tree.findSession(child.id);
		assert.ok(parent && fork);
		assert.equal(tree.getParent(parent)?.kind, "project");
		assert.equal(tree.getParent(fork)?.kind, "project");
		assert.deepEqual(tree.getChildren(parent).map(node => node.kind === "session" ? node.meta.id : node.kind), []);
		assert.deepEqual(tree.getChildren(fork).map(node => node.kind === "session" ? node.meta.id : node.kind), []);
	});
	await t.test("observes a short live turn once without replaying it from disk or on reconnect", t => {
		const { b, sessions, update } = fixture(t, provider);
		const transitions: string[] = [];
		const subscription = sessions.onDidTransition(({ meta, from, snapshot }) => {
			if (meta.id === b.id) transitions.push(`${from}->${meta.status}${snapshot ? " (snapshot)" : ""}`);
		});
		t.after(() => subscription.dispose());
		sessions.acceptHostMeta(b, true);
		const working: SessionMeta = { ...b, status: "working", updatedAt: b.updatedAt + 1 };
		const idle = { ...b, updatedAt: b.updatedAt + 2 };
		sessions.acceptHostMeta(working, false);
		sessions.acceptHostMeta(idle, false);
		update({ ...working, cost: 1.25, updatedAt: idle.updatedAt });
		assert.equal(sessions.get(b.id)?.status, "idle");
		assert.equal(sessions.get(b.id)?.cost, 1.25);
		update({ ...idle, cost: 1.25 });
		sessions.hostDisconnected(b.id);
		sessions.acceptHostMeta(working, true);
		sessions.acceptHostMeta(idle, false);
		assert.deepEqual(transitions, ["idle->working", "working->idle"]);

		sessions.acceptHostMeta({ ...working, updatedAt: idle.updatedAt + 1 }, false);
		sessions.hostDisconnected(b.id);
		sessions.acceptHostMeta({ ...idle, updatedAt: idle.updatedAt + 2 }, true);
		assert.equal(sessions.get(b.id)?.status, "idle");
		assert.deepEqual(transitions, ["idle->working", "working->idle", "idle->working", "working->idle (snapshot)"]);
	});

	await t.test("refreshes a rendered row's relative age when another session changes", t => {
		let now = Date.now();
		t.mock.method(Date, "now", () => now);
		const { a, b, tree, targets, render, update } = fixture(t, provider);
		now = b.updatedAt + 59_999;
		const { row } = render();
		assert.match(String(tree.getTreeItem(row).description), / · just now$/);

		now += 1;
		update({ ...a, cost: 1 });

		assert.ok(targets.includes(row));
		assert.match(String(tree.getTreeItem(row).description), / · 1m ago$/);
	});

	await t.test("shows the latest session on first expand after an update", t => {
		const { b, tree, render, update } = fixture(t, provider);
		update({ ...b, title: B_RENAMED });
		const { row } = render();
		const { label } = tree.getTreeItem(row);
		assert.equal(typeof label === "object" ? label.label : label, B_RENAMED);
	});

	await t.test("coalesces updates while hidden after rendering and reveals the latest layout", t => {
		const { a, b, tree, targets, render, update } = fixture(t, provider);
		render();
		let layouts = 0;
		tree.onRender = () => { layouts += 1; };
		tree.setVisible(false);
		update({ ...a, title: "Alpha revised" });
		update({ ...b, updatedAt: a.updatedAt + 1 });
		assert.deepEqual(targets, []);
		assert.equal(layouts, 0);

		tree.setVisible(true);
		assert.equal(targets.length, 1);
		const [project] = tree.getChildren();
		assert.equal(project?.kind, "project");
		const rows = tree.getChildren(project).map(row => tree.getTreeItem(row));
		assert.deepEqual(rows.map(row => row.command?.arguments?.[0]), [b.id, a.id]);
		const { label } = rows[1];
		assert.equal(typeof label === "object" ? label.label : label, "Alpha revised");
		assert.equal(layouts, 1);
	});

	await t.test("refreshes the rendered project when its sessions reorder", t => {
		const { a, b, tree, targets, render, update } = fixture(t, provider);
		const { project } = render();
		update({ ...b, updatedAt: a.updatedAt + 1 });

		assert.ok(targets.includes(project));
		assert.ok(!targets.includes(undefined));
		assert.deepEqual(tree.getChildren(project).map(row => tree.getTreeItem(row).command?.arguments?.[0]), [b.id, a.id]);
	});

	await t.test("refreshes the root when a new project appears", t => {
		const { home, a, tree, targets, render, update } = fixture(t, provider);
		render();
		const cwd = path.join(home, "other-project");
		fs.mkdirSync(cwd);
		update({ ...a, id: "c", cwd, updatedAt: a.updatedAt + 10 });

		assert.ok(targets.includes(undefined));
		assert.deepEqual(tree.getChildren().map(project => tree.getTreeItem(project).label), ["other-project", "project"]);
	});

	await t.test("updates the rendered project summary when a session needs input", t => {
		const { b, tree, targets, render, update } = fixture(t, provider);
		const { project } = render();
		assert.equal(tree.getTreeItem(project).description, "2 sessions");
		update({ ...b, status: "waiting" });

		assert.ok(targets.includes(project));
		assert.ok(!targets.includes(undefined));
		assert.equal(tree.getTreeItem(project).description, "1 needs input · 2 sessions");
	});

	await t.test("an empty recorded review leaves the open Sessions row menu alone", t => {
		const { b, sessions, targets, render } = fixture(t, provider);
		render();
		sessions.refreshSession(b.id);
		assert.deepEqual(targets, [], "the file count and session details did not change");
	});

	await t.test("refreshes the selected title and files while preserving recorded and history actions", t => {
		const now = Date.now();
		t.mock.method(Date, "now", () => now);
		const { home, b, tree, targets, render, sessions, update } = fixture(t, provider);
		const changed = new provider.ChangedFiles(sessions);
		t.after(() => changed.dispose());
		const { row } = render();
		changed.select([row]);
		let refreshed = false;
		const subscription = changed.onDidChangeTreeData(() => { refreshed = true; });
		t.after(() => subscription.dispose());

		const renamed = { ...b, title: B_RENAMED };
		update(renamed);
		assert.ok(refreshed, "renaming the selected session refreshes the header");
		assert.equal(changed.description, `${B_RENAMED} (0)`);

		const artifacts = path.join(home, "native-session");
		const transcript = `${artifacts}.jsonl`;
		const file = path.join(b.cwd, "notes.txt");
		fs.writeFileSync(transcript, [JSON.stringify({ type: "session", version: 3, id: "native-session", timestamp: "2026-01-01T00:00:00.000Z", cwd: b.cwd }), ""].join("\n"));
		const before = { key: "v-1wybgxhyybuig", text: [" anchor ", "  café old  ", "tail", ""].join("\r\n") };
		const after = { key: "v-282kzdrip1n74", text: [" anchor ", "  café new  ", "tail", ""].join("\r\n") };
		fs.mkdirSync(path.join(artifacts, "blobs"), { recursive: true });
		fs.writeFileSync(file, after.text);
		fs.writeFileSync(path.join(artifacts, "blobs", before.key), gzipSync(before.text));
		fs.writeFileSync(path.join(artifacts, "blobs", after.key), gzipSync(after.text));
		const journal = new ReviewJournal(sessionDir(b.id), b.cwd);
		const record = (at: number) => {
			fs.appendFileSync(path.join(artifacts, "changes.jsonl"), [JSON.stringify({ type: "change", agent: "Main", tool: "edit", at, path: file, before: before.key, after: after.key }), ""].join("\n"));
			const entry = journal.update(transcript).entries.find(entry => entry.latest && entry.timestamp === at);
			assert.ok(entry);
			return entry.id;
		};

		const first = record(200);
		refreshed = false;
		targets.length = 0;
		sessions.refresh(true);
		assert.ok(refreshed, "a forced refresh picks up recordings for the selected session");
		assert.ok(targets.includes(row));
		assert.ok(targets.every(target => target?.kind === "session"));
		assert.equal(changed.description, `${B_RENAMED} (1)`);
		assert.deepEqual(changed.getChildren().map(child => [child.file, child.entryId]), [[file, first]]);
		assert.deepEqual(tree.getChildren(row), []);
		assert.equal(tree.getTreeItem(row).collapsibleState, 0);
		assert.match(String(tree.getTreeItem(row).description), /^idle · 1 file · .*just now$/);

		const latest = record(201);
		refreshed = false;
		sessions.refreshSession(b.id);
		assert.ok(refreshed, "a review-only update refreshes recordings even when the path count stays the same");
		assert.equal(changed.description, `${B_RENAMED} (1)`);
		assert.deepEqual(changed.getChildren().map(child => [child.file, child.entryId, child.count]), [[file, latest, 2]]);

		sessions.acceptHostMeta(renamed, true);
		sessions.hostDisconnected(b.id);
		const reconnected = record(202);
		refreshed = false;
		sessions.acceptHostMeta(renamed, true);
		assert.ok(refreshed, "a reconnect picks up recordings made without a metadata change");
		assert.equal(changed.getChildren()[0].entryId, reconnected);

		const secondFile = path.join(b.cwd, "second.txt");
		appendHistory(b, [file]);
		appendHistory(b, [file, secondFile], 2);
		refreshed = false;
		update({ ...renamed, changedFiles: 2 });
		assert.ok(refreshed, "new session history refreshes the selected session's files");
		assert.equal(changed.description, `${B_RENAMED} (2)`);
		assert.equal(changed.message, undefined);
		assert.match(String(tree.getTreeItem(row).description), /^idle · 2 files · .*just now$/);
		const files = changed.getChildren();
		assert.deepEqual(files.map(child => child.file).sort(), [file, file, secondFile]);
		const recorded = files.find(child => child.file === file && child.entryId);
		const history = files.find(child => child.file === file && !child.entryId);
		assert.ok(recorded && history);
		const recordedItem = changed.getTreeItem(recorded);
		const historyItem = changed.getTreeItem(history);
		assert.notEqual(recordedItem.id, historyItem.id);
		assert.deepEqual(recordedItem.label, { fsPath: file });
		assert.match(String(recordedItem.description), / · recorded ×3$/);
		assert.equal(recordedItem.command?.command, "ompPilot.recordedReviewAction");
		assert.deepEqual(recordedItem.command?.arguments, [b.id, reconnected, "open"]);
		assert.match(String(historyItem.description), / · update ×2 · session history$/);
		assert.equal(historyItem.command?.command, "ompPilot.openSessionFileDiff");
		assert.equal(historyItem.command?.title, "Session Start vs. Current");
		assert.deepEqual(historyItem.command?.arguments, [b.id, file]);
		fs.unlinkSync(file);
		assert.deepEqual(changed.getTreeItem(recorded).command, recordedItem.command, "the recording remains the open target when the live file is gone");
	});

	await t.test("only a nonempty, fully completed queue crosses out its session, even with auto-run on", t => {
		const { a, sessions, updateQueue } = fixture(t, provider);
		const tasks = new provider.TasksProvider(sessions);
		const queue: TaskQueue = { tasks: [], autoRun: true };
		const render = () => {
			// A queue summary can change without advancing the session's activity timestamp.
			updateQueue(a, queue);
			return tasks.getTreeItem(taskSession(tasks, a.id));
		};
		assert.equal(render().label, a.title);

		const done: QueueTask = { id: "one", title: "Cafe\u0301", status: "done", createdAt: a.createdAt, subtasks: [] };
		queue.tasks.push(done);
		const complete = render();
		assert.equal(complete.label, "A\u0336l\u0336p\u0336h\u0336a\u0336");
		assert.match(complete.accessibilityInformation?.label ?? "", /^Alpha, 1\/1 done/);
		assert.equal(complete.contextValue, "tasks.session.auto");
		const task = tasks.getTreeItem(tasks.getChildren(taskSession(tasks, a.id))[0]);
		assert.equal(task.label, "C\u0336a\u0336f\u0336e\u0301\u0336");
		assert.equal(task.accessibilityInformation?.label, "Cafe\u0301, done");

		const next: QueueTask = { id: "two", title: "Next", status: "pending", createdAt: a.createdAt, subtasks: [] };
		queue.tasks.push(next);
		for (const status of ["skipped", "pending", "running", "failed"] as const) {
			next.status = status;
			assert.equal(render().label, a.title, status);
		}
		next.status = "done";
		assert.equal(render().label, complete.label);
	});

	await t.test("puts fully completed queues last without changing order within either group", t => {
		const { a, b, sessions, queueTask, update, updateQueue } = fixture(t, provider);
		const c = { ...a, id: "c", title: "Charlie", updatedAt: a.updatedAt + 1 };
		const d = { ...a, id: "d", title: "Delta", updatedAt: b.updatedAt - 2 };
		const queue = { tasks: [queueTask("alpha-task", "pending")], autoRun: true };
		updateQueue(a, queue);
		updateQueue(b, { tasks: [], autoRun: true });
		update(c);
		updateQueue(c, { tasks: [queueTask("charlie-task", "done")], autoRun: false });
		update(d);
		const tasks = new provider.TasksProvider(sessions);
		const targets = taskRefreshTargets(t, tasks);
		const before = tasks.getChildren().map(row => row.kind === "session" ? row.meta.id : row.kind);
		assert.deepEqual(before, [a.id, b.id, d.id, c.id]);

		updateQueue(a, applyQueueOps(queue, [{ op: "update", id: "alpha-task", status: "done" }]));

		assert.deepEqual(targets, [undefined]);
		const after = tasks.getChildren().map(row => row.kind === "session" ? row.meta.id : row.kind);
		assert.deepEqual(after, [b.id, d.id, c.id, a.id]);
	});

	await t.test("keeps queue tasks and subtasks in stable completion groups with their stored indices", t => {
		const { a, sessions, queueTask, updateQueue } = fixture(t, provider);
		const failed = { ...queueTask("failed", "failed"), subtasks: [
			{ id: "review", title: "Review copy", done: true },
			{ id: "publish", title: "Publish draft", done: false },
			{ id: "approve", title: "Approve copy", done: true },
			{ id: "archive", title: "Archive draft", done: false },
		] };
		const queue = { tasks: [
			queueTask("done-z", "done"), queueTask("skipped", "skipped"), failed,
			queueTask("done-a", "done"), queueTask("running", "running"), queueTask("pending", "pending"),
		], autoRun: false };
		updateQueue(a, queue);
		const tasks = new provider.TasksProvider(sessions);
		const targets = taskRefreshTargets(t, tasks);
		const branch = taskSession(tasks, a.id);
		const renderOrder = () => {
			const rows = tasks.getChildren(taskSession(tasks, a.id));
			const failedRow = rows.find(row => row.kind === "task" && row.task.id === failed.id);
			assert.ok(failedRow?.kind === "task");
			return {
				tasks: rows.map(row => row.kind === "task" ? [row.task.id, row.index] : row.kind),
				subtasks: tasks.getChildren(failedRow).map(row => row.kind === "subtask" ? [row.sub.id, row.index] : row.kind),
			};
		};
		assert.deepEqual(renderOrder(), {
			tasks: [["skipped", 1], ["failed", 2], ["running", 4], ["pending", 5], ["done-z", 0], ["done-a", 3]],
			subtasks: [["publish", 1], ["archive", 3], ["review", 0], ["approve", 2]],
		});

		updateQueue(a, applyQueueOps(queue, [
			{ op: "update", id: "pending", status: "done" },
			{ op: "updateSubtask", id: failed.id, subtaskId: "publish", done: true },
		]));

		assert.deepEqual(targets, [branch]);
		assert.deepEqual(renderOrder(), {
			tasks: [["skipped", 1], ["failed", 2], ["running", 4], ["done-z", 0], ["done-a", 3], ["pending", 5]],
			subtasks: [["archive", 3], ["review", 0], ["publish", 1], ["approve", 2]],
		});
	});

	await t.test("sorts flattened plan items across phases and places the plan by completion", t => {
		const { a, sessions, queueTask, update, updateQueue } = fixture(t, provider);
		const plan = [
			{ name: "First phase", tasks: [{ content: "First complete", status: "completed" }, { content: "Abandoned", status: "abandoned" }] },
			{ name: "Second phase", tasks: [{ content: "Blocked", status: "blocked" }, { content: "Second complete", status: "completed" }] },
		];
		const stored = updateQueue({ ...a, plan }, { tasks: [queueTask("done", "done"), queueTask("pending", "pending")], autoRun: false });
		const tasks = new provider.TasksProvider(sessions);
		const targets = taskRefreshTargets(t, tasks);
		const branch = taskSession(tasks, a.id);
		const rows = () => tasks.getChildren(taskSession(tasks, a.id));
		const order = (children: TaskNode[]) => children.map(row => row.kind === "task" ? row.task.id : row.kind);
		const planOrder = (children: TaskNode[]) => {
			const planRow = children.find(row => row.kind === "plan");
			assert.ok(planRow);
			return tasks.getChildren(planRow).map(row => row.kind === "planItem" ? [row.item.content, row.phaseIndex, row.itemIndex] : row.kind);
		};
		const initial = rows();
		assert.deepEqual(order(initial), ["pending", "plan", "done"]);
		assert.deepEqual(planOrder(initial), [["Abandoned", 0, 1], ["Blocked", 1, 0], ["First complete", 0, 0], ["Second complete", 1, 1]]);

		const oneLeft = plan.map(phase => ({ ...phase, tasks: phase.tasks.map(item => item.status === "blocked" ? { ...item, status: "completed" } : item) }));
		update({ ...stored, updatedAt: stored.updatedAt + 1, plan: oneLeft });
		assert.deepEqual(targets, [branch]);
		const partial = rows();
		assert.deepEqual(order(partial), ["pending", "plan", "done"]);
		assert.deepEqual(planOrder(partial), [["Abandoned", 0, 1], ["First complete", 0, 0], ["Blocked", 1, 0], ["Second complete", 1, 1]]);

		targets.length = 0;
		const completed = plan.map(phase => ({ ...phase, tasks: phase.tasks.map(item => ({ ...item, status: "completed" })) }));
		update({ ...stored, updatedAt: stored.updatedAt + 2, plan: completed });
		assert.deepEqual(targets, [branch]);
		const final = rows();
		assert.deepEqual(order(final), ["pending", "done", "plan"]);
		assert.deepEqual(planOrder(final), [["First complete", 0, 0], ["Abandoned", 0, 1], ["Blocked", 1, 0], ["Second complete", 1, 1]]);
	});

	await t.test("keeps an expanded failed task's Rename target through unrelated session updates", t => {
		let now = Date.now();
		t.mock.method(Date, "now", () => now);
		const { a, b, sessions, update, updateQueue } = fixture(t, provider);
		const failed: QueueTask = { id: "failed-task", title: "Fix the build", status: "failed", createdAt: a.createdAt, finishedAt: now, subtasks: [] };
		const done: QueueTask = { id: "done-task", title: "Check the build", status: "done", createdAt: now - 60_000, finishedAt: now - 59_999, subtasks: [] };
		const queue: TaskQueue = { tasks: [done, failed], autoRun: false };
		const paused = updateQueue(a, queue);
		const tasks = new provider.TasksProvider(sessions);
		const targets = taskRefreshTargets(t, tasks);
		const roots = tasks.getChildren();
		assert.deepEqual(roots.map(row => tasks.getTreeItem(row).label), [a.title, b.title]);
		const [branch] = roots;
		const [failedRow, doneRow] = tasks.getChildren(branch);
		assert.equal(tasks.getTreeItem(failedRow).label, failed.title);
		assert.equal(tasks.getTreeItem(failedRow).contextValue, "tasks.task.failed");
		assert.match(String(tasks.getTreeItem(doneRow).description), / · just now$/);

		// A root or parent refresh also drops the task handle backing the open menu.
		const refreshesBranch = (row: TaskNode) => targets.includes(branch) || targets.includes(row);
		const assertMenuRetained = (source: string) => {
			assert.ok(!targets.includes(undefined), `${source} invalidated the root`);
			assert.ok(!refreshesBranch(failedRow), `${source} invalidated the open Rename target`);
		};
		sessions.refreshSession(a.id);
		assertMenuRetained("recorded review");
		now++;
		const withCost = { ...paused, cost: 1.25 };
		update(withCost);
		assertMenuRetained("late session cost");
		assert.equal(targets.length, 1, "only the other task's relative age changed");
		assert.strictEqual(targets[0], doneRow);
		assert.match(String(tasks.getTreeItem(doneRow).description), / · 1m ago$/);
		const later = { ...withCost, updatedAt: withCost.updatedAt + 1 };
		update(later);
		assertMenuRetained("state timestamp");

		const title = "Fix the release build";
		const renamedQueue = applyQueueOps(queue, [{ op: "update", id: failed.id, title }]);
		const renamed = updateQueue({ ...later, updatedAt: later.updatedAt + 1 }, renamedQueue);
		assert.deepEqual(renamed.queue, paused.queue);
		assert.ok(!targets.includes(undefined), "a task rename should not invalidate the root");
		assert.ok(refreshesBranch(failedRow), "a task rename should update the expanded queue");
		const [renamedRow] = tasks.getChildren(branch);
		assert.equal(tasks.getTreeItem(renamedRow).label, title);

		targets.length = 0;
		updateQueue(renamed, applyQueueOps(renamedQueue, [{ op: "update", id: failed.id, status: "pending" }]));
		assert.ok(refreshesBranch(renamedRow), "requeueing a failed task should update the expanded queue");
		const [pendingRow] = tasks.getChildren(branch);
		assert.equal(tasks.getTreeItem(pendingRow).contextValue, "tasks.task.pending");

		targets.length = 0;
		sessions.refresh(true);
		assert.ok(targets.includes(undefined) || refreshesBranch(pendingRow), "a forced refresh should invalidate the rendered queue");
	});
});
