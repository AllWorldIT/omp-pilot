// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import type * as Esbuild from "esbuild";
import * as fs from "node:fs";
import * as os from "node:os";
import { createRequire } from "node:module";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import type { BoardData, ToBoard } from "../../src/kanban/board";
import { gitOk } from "../../src/ext/worktree-git";
import { OrganizeStore, readOrgFile } from "../../src/shared/organize";
import { listLeases, readScheduler, tryAcquireSlot, writeScheduler } from "../../src/shared/scheduler";

test("board actions at the extension boundary", async t => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "omp-board-"));
	const previous = process.env.OMP_PILOT_HOME;
	process.env.OMP_PILOT_HOME = home;
	t.after(() => {
		if (previous === undefined) delete process.env.OMP_PILOT_HOME;
		else process.env.OMP_PILOT_HOME = previous;
		fs.rmSync(home, { recursive: true, force: true });
	});
	let receive: (raw: unknown) => void = () => { throw new Error("Board not opened"); };
	let openBoard: () => void = () => { throw new Error("Board command not registered"); };
	let dispose = () => {};
	const store = new OrganizeStore(path.join(home, "organize.json"));
	const group = store.createGroup({ name: "Team", color: "blue" });
	const commands: string[][] = [];
	const input = Promise.withResolvers<string>();
	const confirm = Promise.withResolvers<string | undefined>();
	const prompts: string[] = [];
	let data: BoardData;
	const errors: string[] = [];
	const warnings: string[] = [];
	const app = path.join(home, "one", "app"), other = path.join(home, "two", "app");
	for (const repo of [app, other]) { fs.mkdirSync(path.join(repo, "src"), { recursive: true }); await gitOk(repo, ["init", "--quiet"]); }
	const sessions = [
		{ id: "known", cwd: app, status: "stopped" }, { id: "nested", cwd: path.join(app, "src"), status: "idle" },
		{ id: "another", cwd: other, status: "working" }, { id: "outside", cwd: home, status: "stopped" },
	];
	const vscode = {
		Uri: { joinPath: () => ({}) }, ViewColumn: { Beside: 2, One: 1 },
		commands: { registerCommand: (_id: string, cb: () => void) => { openBoard = cb; }, executeCommand: async (...args: string[]) => { commands.push(args); throw new Error("Could not resume session; retry from Sessions."); } },
		workspace: { onDidChangeConfiguration: () => {}, onDidChangeWorkspaceFolders: () => {} },
		window: {
			showWarningMessage: (text: string, options?: { detail?: string }) => {
				warnings.push(text);
				if (options?.detail) { prompts.push(options.detail); return confirm.promise; }
			},
			showInputBox: () => input.promise,
			showErrorMessage: (text: string) => { errors.push(text); },
			createWebviewPanel: () => ({ webview: { html: "", cspSource: "test", asWebviewUri: () => "test", postMessage: (msg: ToBoard) => { if (msg.type === "data") data = msg.data; }, onDidReceiveMessage: (cb: typeof receive) => { receive = cb; } }, onDidDispose: (cb: () => void) => { dispose = cb; } }),
		},
	};
	Reflect.set(globalThis, "boardBoundaryVscode", vscode);
	t.after(() => { dispose(); Reflect.deleteProperty(globalThis, "boardBoundaryVscode"); });
	const { build } = createRequire(import.meta.url)("esbuild") as typeof Esbuild;
	const output = await build({
		entryPoints: [path.resolve("src/ext/board.ts")], bundle: true, write: false, platform: "node", format: "esm",
		plugins: [{ name: "board-boundary", setup(build) {
			build.onResolve({ filter: /^vscode$/ }, () => ({ path: "vscode", namespace: "board" }));
			build.onResolve({ filter: /^\.\/scheduler$/ }, args => args.importer.endsWith("/ext/board.ts") ? { path: "scheduler", namespace: "board" } : undefined);
			build.onLoad({ filter: /.*/, namespace: "board" }, args => ({ contents: args.path === "scheduler" ? ["export const schedulerSnapshot = () => ({error: true});", "export const watchScheduler = () => undefined;"].join("\n") : ["const api = Reflect.get(globalThis, 'boardBoundaryVscode');", "export const Uri = api.Uri;", "export const ViewColumn = api.ViewColumn;", "export const commands = api.commands;", "export const workspace = api.workspace;", "export const window = api.window;"].join("\n"), loader: "js" }));
		} }],
	});
	// The generated fixture supplies VS Code and scheduler event dependencies, not message behavior.
	const board = await import(`data:text/javascript;base64,${Buffer.from(output.outputFiles[0]!.text).toString("base64")}`) as { registerBoard(api: unknown): void };
	board.registerBoard({
		context: { subscriptions: [], extensionUri: {} },
		sessions: { all: () => sessions, get: (id: string) => sessions.find(s => s.id === id), inScope: (s: { id: string }) => s.id !== "outside", onDidChange: () => {} },
		organize: store,
		isUnread: () => false,
	});
	openBoard();
	await t.test("same-named projects stay distinct while sessions in a repository share its identity", () => {
		const [root, nested, another] = data.cards;
		assert.deepEqual([root.projectRoot, nested.projectRoot, another.projectRoot], [app, app, other]);
		assert.equal(root.project, nested.project);
		assert.notEqual(root.project, another.project);
	});
	await t.test("invalid IDs do not mutate organization, and only stopped members receive Resume", async () => {
		for (const raw of [{ type: "apply", updates: [{ id: "unknown", patch: { lane: "todo" } }] }, { type: "apply", updates: [{ id: "known", patch: { lane: "missing" } }] }, { type: "apply", updates: [{ id: "known", patch: { group: "missing" } }] }, { type: "renameLane", id: "missing", name: "new" }]) receive(raw);
		receive({ type: "concurrency", max: Infinity });
		await setImmediate();
		assert.deepEqual(readOrgFile(store.file).sessions, {});
		assert.equal(errors.length, 4);
		assert.equal(warnings.length, 1);
		receive({ type: "apply", updates: [{ id: "known", patch: { lane: "todo", group: group.id } }] });
		await setImmediate();
		assert.deepEqual(readOrgFile(store.file).sessions.known, { lane: "todo", groupId: group.id });
		const card = data.cards.find(c => c.id === "known")!;
		assert.equal(card.color, "blue");
		assert.equal(card.ownColor, undefined);
		receive({ type: "resume", ids: ["nested", "known", "another"] });
		await setImmediate();
		assert.deepEqual(commands, [["ompPilot.resumeSession", "known"]]);
		assert.match(errors.at(-1)!, /Could not resume session; retry from Sessions/);
	});
	await t.test("stepping from 2 twice reaches 4, from 63 twice stops at 64, and leaving unlimited keeps all 65 leases", () => {
		for (const [start, expected] of [[2, 4], [63, 64]]) {
			writeScheduler({ maxConcurrent: start });
			receive({ type: "concurrency", delta: 1 });
			receive({ type: "concurrency", delta: 1 });
			assert.equal(readScheduler().maxConcurrent, expected);
		}
		writeScheduler({ maxConcurrent: 0 });
		for (let i = 0; i < 65; i++) assert.ok(tryAcquireSlot(`runner-${i}`, "task").acquired);
		receive({ type: "concurrency", delta: -1 });
		assert.equal(readScheduler().maxConcurrent, 64);
		assert.equal(listLeases().length, 65);
	});
	await t.test("accepting the board limit preserves a concurrent pause and does not release a waiter", async () => {
		receive({ type: "concurrency" });
		writeScheduler({ maxConcurrent: 5, paused: true });
		input.resolve("0");
		await setImmediate();
		assert.deepEqual(readScheduler(), { maxConcurrent: 0, paused: true });
		assert.equal(tryAcquireSlot("waiter", "task").acquired, false);
	});
	await t.test("cancelling deletion of a lane with only out-of-scope assignments preserves the lane and session", async () => {
		store.update(d => { d.sessions.outside = { lane: "doing" }; });
		assert.ok(data.cards.every(c => c.lane !== "doing"));
		receive({ type: "deleteLane", id: "doing" });
		assert.match(prompts.at(-1)!, /1 session will lose this lane assignment.*sessions themselves will be kept/);
		confirm.resolve(undefined);
		await setImmediate();
		assert.ok(store.lanes().some(l => l.id === "doing"));
		assert.equal(readOrgFile(store.file).sessions.outside.lane, "doing");
	});
	await t.test("archive refuses 257 IDs as a unit and persists 256", async () => {
		const batch = Array.from({ length: 257 }, (_, i) => ({ id: `card-${i}`, cwd: app, status: "idle" }));
		sessions.push(...batch);
		const ids = batch.map(s => s.id);
		receive({ type: "setArchived", ids, archived: true });
		await setImmediate();
		assert.ok(Object.values(readOrgFile(store.file).sessions).every(s => !s.archived));
		receive({ type: "setArchived", ids: ids.slice(0, 256), archived: true });
		await setImmediate();
		const saved = readOrgFile(store.file);
		assert.ok(ids.slice(0, 256).every(id => saved.sessions[id]?.archived));
		assert.equal(saved.sessions[ids[256]]?.archived, undefined);
	});
});
