// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { loadRecordedSubagents } from "../../src/shared/recorded-subagents";
import { subagentTranscript } from "../../src/shared/subagent-transcript";
import { isRecord } from "../../src/shared/transcript-files";

function workspace(t: TestContext): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-recorded-children-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function writeSession(file: string, id: string, parentSession?: string, entries: readonly Record<string, unknown>[] = []): void {
	const text = [
		JSON.stringify({ type: "title", title: "Native session" }),
		JSON.stringify({ type: "session", id, parentSession }),
		...entries.map(entry => JSON.stringify(entry)),
		"",
	].join("\n");
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, file.endsWith(".gz") ? gzipSync(text) : text);
}

test("recorded children use filename ownership and replay only the selected native branch", async t => {
	const dir = workspace(t);
	const root = path.join(dir, "root.jsonl");
	const worker = path.join(dir, "root", "Worker.jsonl");
	const helper = path.join(dir, "root", "Worker", "Worker.Helper.jsonl");
	writeSession(root, "root-session");
	writeSession(worker, "worker-session", root, [
		{ type: "message", id: "prompt", parentId: null, message: { role: "user", content: "original prompt" } },
		{ type: "message", id: "discarded", parentId: "prompt", message: { role: "assistant", content: "discarded answer" } },
		{ type: "custom_message", id: "custom", parentId: "prompt", customType: "note", display: true, content: "recorded note" },
		{ type: "message", id: "tool", parentId: "custom", message: { role: "toolResult", toolCallId: "exec", toolName: "bash", content: [{ type: "text", text: "recorded tool output" }] } },
		{ type: "message", id: "answer", parentId: "tool", message: { role: "assistant", content: "selected answer" } },
		{ type: "model_usage", id: "late-usage", parentId: "discarded", activeLeafId: "answer" },
	]);
	writeSession(helper, "helper-session", worker, [{ type: "message", message: { role: "assistant", content: "legacy child answer" } }]);

	const frames = await loadRecordedSubagents(root, "root-session");
	assert.deepEqual(frames.map(frame => frame.type), ["subagent_progress", "subagent_progress"]);
	const [workerFrame, helperFrame] = frames.map(frame => frame.payload);
	assert.ok(isRecord(workerFrame) && isRecord(helperFrame));
	const { transcript, ...workerMetadata } = workerFrame;
	assert.deepEqual(workerMetadata, { id: "Worker", sessionFile: worker, historyAvailability: "partial" });
	assert.equal(helperFrame.id, "Worker.Helper");
	assert.equal(helperFrame.parentAgentId, "Worker");
	assert.deepEqual(subagentTranscript(transcript).entries.map(entry => [entry.kind, entry.message?.content ?? entry.result?.content]), [
		["message", "original prompt"],
		["message", "recorded note"],
		["tool", [{ type: "text", text: "recorded tool output" }]],
		["message", "selected answer"],
	]);
	assert.deepEqual(subagentTranscript(helperFrame.transcript).entries.map(entry => entry.message?.content), ["legacy child answer"]);
});

test("an archived tree verifies old live parent links and excludes RPC-owned files without losing descendants", async t => {
	const dir = workspace(t);
	const root = path.join(dir, "archive", "sessions", "project", "root.jsonl.gz");
	const oldRoot = path.join(dir, "sessions", "project", "root.jsonl");
	const artifacts = root.slice(0, -".jsonl.gz".length);
	const oldWorker = path.join(path.dirname(oldRoot), "root", "Worker.jsonl");
	const helper = path.join(artifacts, "Worker", "Worker.Helper.jsonl.gz");
	const message = { type: "message", message: { role: "assistant", content: "live child variant" } };
	writeSession(root, "root-session");
	writeSession(path.join(artifacts, "Worker.jsonl.gz"), "worker-session", oldRoot);
	writeSession(helper, "helper-session", oldWorker);
	writeSession(path.join(artifacts, "Peer.jsonl"), "peer-session", oldRoot, [message]);
	writeSession(path.join(artifacts, "Peer.jsonl.gz"), "peer-session", oldRoot);

	const frames = await loadRecordedSubagents(root, "root-session", new Set([oldWorker]));
	const [peer, nested] = frames.map(frame => frame.payload);
	assert.equal(frames.length, 2);
	assert.ok(isRecord(peer) && isRecord(nested));
	assert.equal(peer.id, "Peer");
	assert.deepEqual(subagentTranscript(peer.transcript).entries.map(entry => entry.message?.content), ["live child variant"]);
	assert.equal(nested.sessionFile, helper);
	assert.equal(nested.parentAgentId, "Worker");
});

test("unverified, ambiguous and advisor files cannot claim a recorded child owner", async t => {
	const dir = workspace(t);
	const root = path.join(dir, "root.jsonl");
	const artifacts = path.join(dir, "root");
	const worker = path.join(artifacts, "Worker.jsonl");
	const peer = path.join(artifacts, "Peer.jsonl");
	writeSession(root, "root-session");
	writeSession(worker, "worker-session", root);
	writeSession(peer, "peer-session", root);
	writeSession(path.join(artifacts, "WrongParent.jsonl"), "wrong-parent", path.join(dir, "other.jsonl"));
	writeSession(path.join(artifacts, "Worker", "WrongLayout.jsonl"), "wrong-layout", root);
	writeSession(path.join(artifacts, "not-an-owner", "Orphan.jsonl"), "orphan", root);
	writeSession(path.join(artifacts, "__advisor.jsonl"), "advisor", root);
	writeSession(path.join(artifacts, "__advisor.reviewer.jsonl"), "named-advisor", root);
	writeSession(path.join(artifacts, "Old.bak.jsonl"), "backup", root);
	writeSession(path.join(artifacts, "CopyA.jsonl"), "copied-session", root);
	writeSession(path.join(artifacts, "CopyB.jsonl"), "copied-session", root);
	writeSession(path.join(artifacts, "Worker", "Duplicate.jsonl"), "dup-a", worker);
	writeSession(path.join(artifacts, "Peer", "Duplicate.jsonl"), "dup-b", peer);
	if (process.platform !== "win32") fs.symlinkSync(worker, path.join(artifacts, "Linked.jsonl"));

	assert.deepEqual(await loadRecordedSubagents(root, "different-root"), []);
	const frames = await loadRecordedSubagents(root, "root-session");
	assert.deepEqual(frames.map(frame => isRecord(frame.payload) ? frame.payload.id : undefined), ["Peer", "Worker"]);
});

test("a cleared OMP leaf does not restore messages from the abandoned branch", async t => {
	const dir = workspace(t);
	const root = path.join(dir, "root.jsonl");
	const child = path.join(dir, "root", "Worker.jsonl");
	writeSession(root, "root-session");
	writeSession(child, "worker-session", root, [
		{ type: "message", id: "answer", parentId: null, message: { role: "assistant", content: "old answer" } },
		{ type: "model_usage", id: "late-usage", parentId: "answer", activeLeafId: null },
	]);

	const [frame] = await loadRecordedSubagents(root, "root-session");
	assert.ok(isRecord(frame.payload));
	assert.deepEqual(subagentTranscript(frame.payload.transcript).entries, []);
});
