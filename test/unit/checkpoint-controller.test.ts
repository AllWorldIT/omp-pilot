// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import type * as Esbuild from "esbuild";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { CheckpointHost, Checkpoints } from "../../src/ext/checkpoints";
import { blobPath, sessionDir, type SessionMeta } from "../../src/shared/protocol";
import type { ToWebview } from "../../src/shared/webview";

let moduleId = 0;

// The controller needs only these VS Code consumer APIs; real checkpoint planning and disk I/O run.
async function controller() {
	const { build } = createRequire(import.meta.url)("esbuild") as typeof Esbuild;
	const output = await build({
		entryPoints: [path.resolve("src/ext/checkpoints.ts")], bundle: true, write: false, platform: "node", format: "esm",
		plugins: [{ name: "checkpoint-vscode", setup(build) {
			build.onResolve({ filter: /^vscode$/ }, () => ({ path: "vscode", namespace: "checkpoint" }));
			build.onLoad({ filter: /.*/, namespace: "checkpoint" }, () => ({ contents: [
				"const api = Reflect.get(globalThis, 'checkpointVscode');",
				"export const workspace = api.workspace;",
				"export const window = api.window;",
			].join("\n"), loader: "js" }));
		} }],
	});
	// The VS Code module is supplied per fixture, so each generated module must load independently.
	return await import(`data:text/javascript;base64,${Buffer.from(output.outputFiles[0]!.text).toString("base64")}#${++moduleId}`) as { Checkpoints: typeof Checkpoints };
}

function fixture(t: { after(fn: () => void): void }) {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-checkpoint-controller-"));
	const previousHome = process.env.OMP_PILOT_HOME;
	process.env.OMP_PILOT_HOME = home;
	t.after(() => {
		if (previousHome === undefined) delete process.env.OMP_PILOT_HOME;
		else process.env.OMP_PILOT_HOME = previousHome;
		Reflect.deleteProperty(globalThis, "checkpointVscode");
		fs.rmSync(home, { recursive: true, force: true });
	});
	const file = path.join(home, "book.ipynb");
	const before = Buffer.from(["before", ""].join("\n"));
	const after = Buffer.from(["after", ""].join("\n"));
	const newer = Buffer.from(["newer", ""].join("\n"));
	const sessionFile = path.join(home, "session.jsonl");
	fs.writeFileSync(file, after);
	fs.writeFileSync(sessionFile, [""].join("\n"));
	const hashes = [before, after].map(content => {
		const hash = crypto.createHash("sha1").update(content).digest("hex");
		const destination = blobPath("checkpointtest", hash);
		fs.mkdirSync(path.dirname(destination), { recursive: true });
		fs.writeFileSync(destination, content);
		return hash;
	});
	const id = "checkpointtest";
	const metaFile = path.join(sessionDir(id), "meta.json");
	const meta: SessionMeta = {
		id, cwd: home, title: "Checkpoint fixture", socket: "", status: "idle", pid: process.pid,
		createdAt: Date.now(), updatedAt: Date.now(), changedFiles: 1, ompSessionFile: sessionFile,
	};
	function recordConversation(file: string): void {
		fs.writeFileSync(metaFile, JSON.stringify({ ...meta, ompSessionFile: file }));
	}
	recordConversation(sessionFile);
	const api = {
		workspace: { textDocuments: [] as Array<{ isDirty: boolean; uri: { scheme: string; fsPath: string } }>, notebookDocuments: [] as Array<{ isDirty: boolean; uri: { scheme: string; fsPath: string } }> },
		window: { showWarningMessage: async () => "Restore" },
	};
	Reflect.set(globalThis, "checkpointVscode", api);
	const posted: ToWebview[] = [];
	const pending: ToWebview[] = [];
	let generation = 0;
	let calls = 0;
	let onSwitch = (): void => {};
	const host: CheckpointHost = {
		sessionId: id,
		state: null,
		get resetGeneration() { return generation; },
		changes: [{ toolCallId: "edit", toolName: "edit", timestamp: 1, files: [{ path: file, op: "update", before: hashes[0]!, after: hashes[1]! }] }],
		transcript: async () => [{ role: "user", content: "prompt" }, { role: "assistant", content: [{ type: "toolCall", id: "edit" }] }],
		findUserEntry: async () => "entry",
		insertText: () => {},
		post: message => { posted.push(message); },
		postAfterReset: (message, since) => {
			if (since !== undefined && generation > since) posted.push(message);
			else pending.push(message);
		},
		client: { connected: true, rpc: async () => {
			calls++;
			onSwitch();
			// A buffered reset is dispatched before the awaited RPC continuation.
			generation++;
			posted.push(...pending.splice(0));
			return { type: "response", success: true };
		} },
	};
	return { api, host, home, file, before, after, newer, posted, pending, recordConversation, calls: () => calls, onSwitch: (callback: () => void) => { onSwitch = callback; } };
}

test("controller refuses a dirty notebook backing file before branch", async t => {
	const f = fixture(t);
	f.api.workspace.notebookDocuments.push({ isDirty: true, uri: { scheme: "file", fsPath: f.file } });
	const { Checkpoints } = await controller();
	await new Checkpoints(f.host).restore();
	assert.equal(f.calls(), 0);
	assert.deepEqual(fs.readFileSync(f.file), f.after);
	assert.ok(f.posted.some(message => message.type === "notice" && /Unsaved editor changes/.test(message.text)));
});

test("controller delivers partial restore warning when reset precedes RPC continuation", async t => {
	const f = fixture(t);
	f.onSwitch(() => fs.writeFileSync(f.file, f.newer));
	const { Checkpoints } = await controller();
	await new Checkpoints(f.host).restore();
	assert.equal(f.calls(), 1);
	assert.deepEqual(fs.readFileSync(f.file), f.newer);
	assert.deepEqual(f.pending, []);
	assert.ok(f.posted.some(message => message.type === "notice" && message.level === "warning" && /Partial restore/.test(message.text)));
});

test("controller refuses dirty notebook redo and delivers late partial redo warning", async t => {
	const f = fixture(t);
	const { Checkpoints } = await controller();
	const checkpoints = new Checkpoints(f.host);
	await checkpoints.restore();
	assert.deepEqual(fs.readFileSync(f.file), f.before);
	f.api.workspace.notebookDocuments.push({ isDirty: true, uri: { scheme: "file", fsPath: f.file } });
	await checkpoints.redo();
	assert.equal(f.calls(), 1);
	assert.deepEqual(fs.readFileSync(f.file), f.before);
	assert.equal(checkpoints.redoCount, 1);
	f.api.workspace.notebookDocuments.length = 0;
	f.onSwitch(() => fs.writeFileSync(f.file, f.newer));
	await checkpoints.redo();
	assert.equal(f.calls(), 2);
	assert.deepEqual(fs.readFileSync(f.file), f.newer);
	assert.deepEqual(f.pending, []);
	assert.ok(f.posted.some(message => message.type === "notice" && message.level === "warning" && /Partial redo/.test(message.text)));
});

test("restore uses the fork published before confirmation and rejects a later branch change", async t => {
	const f = fixture(t);
	const { Checkpoints } = await controller();
	const fork = path.join(f.home, "fork.jsonl");
	f.recordConversation(fork);
	const checkpoints = new Checkpoints(f.host);
	f.api.window.showWarningMessage = async () => {
		f.recordConversation(path.join(f.home, "different-fork.jsonl"));
		return "Restore";
	};
	await checkpoints.restore("prompt");
	assert.equal(f.calls(), 0);
	assert.deepEqual(fs.readFileSync(f.file), f.after);
	assert.ok(f.posted.some(message => message.type === "notice" && /The conversation changed/.test(message.text)));

	f.api.window.showWarningMessage = async () => "Restore";
	await checkpoints.restore("prompt");
	assert.equal(f.calls(), 1);
	assert.deepEqual(fs.readFileSync(f.file), f.before);
});
