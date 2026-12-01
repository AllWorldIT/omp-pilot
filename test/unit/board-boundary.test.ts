// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import type * as Esbuild from "esbuild";
import { createRequire } from "node:module";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

test("board receive boundary rejects unknown IDs before mutation and catches actionable async failures", async t => {
	let receive: (raw: unknown) => void = () => { throw new Error("Board not opened"); };
	let openBoard: () => void = () => { throw new Error("Board command not registered"); };
	let dispose = () => {};
	let writes = 0;
	const errors: string[] = [];
	const warnings: string[] = [];
	const patches: Record<string, { lane?: string; groupId?: string }> = {};
	const vscode = {
		Uri: { joinPath: () => ({}) }, ViewColumn: { Beside: 2, One: 1 },
		commands: { registerCommand: (_id: string, cb: () => void) => { openBoard = cb; }, executeCommand: async () => { throw new Error("Could not resume session; retry from Sessions."); } },
		workspace: { onDidChangeConfiguration: () => {}, onDidChangeWorkspaceFolders: () => {} },
		window: {
			showWarningMessage: (text: string) => { warnings.push(text); }, showErrorMessage: (text: string) => { errors.push(text); },
			createWebviewPanel: () => ({ webview: { html: "", cspSource: "test", asWebviewUri: () => "test", postMessage: () => {}, onDidReceiveMessage: (cb: typeof receive) => { receive = cb; } }, onDidDispose: (cb: () => void) => { dispose = cb; } }),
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
		sessions: { all: () => [{ id: "known", cwd: "/work", createdAt: 1, updatedAt: 1 }], inScope: () => true, onDidChange: () => {} },
		organize: { data: { groups: [{ id: "group" }], sessions: patches }, session: () => ({}), lanes: () => [{ id: "todo" }], onDidChange: () => {}, update: (mutate: (data: { sessions: typeof patches }) => void) => { writes++; mutate({ sessions: patches }); } },
		isUnread: () => false,
	});
	openBoard();
	for (const raw of [{ type: "apply", updates: [{ id: "unknown", patch: { lane: "todo" } }] }, { type: "apply", updates: [{ id: "known", patch: { lane: "missing" } }] }, { type: "apply", updates: [{ id: "known", patch: { group: "missing" } }] }, { type: "renameLane", id: "missing", name: "new" }]) receive(raw);
	receive({ type: "concurrency", max: Infinity });
	await setImmediate();
	assert.equal(writes, 0);
	assert.equal(errors.length, 4);
	assert.equal(warnings.length, 1);
	receive({ type: "apply", updates: [{ id: "known", patch: { lane: "todo", group: "group" } }] });
	await setImmediate();
	assert.equal(writes, 1);
	assert.deepEqual(patches.known, { lane: "todo", groupId: "group" });
	receive({ type: "resume", ids: ["known"] });
	await setImmediate();
	assert.match(errors.at(-1)!, /Could not resume session; retry from Sessions/);
});
