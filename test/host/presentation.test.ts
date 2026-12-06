// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import policyExtension from "../../src/host/omp-policy";
import { POLICY_CONTRACT_VERSION, type PolicyState } from "../../src/shared/native-policy";
import { emptyPresentation, reducePresentation, reduceSubagents, subagentSnapshotFrames } from "../../src/shared/presentation";
import { SubagentTranscriptStore, subagentTranscript, type SubagentEntry } from "../../src/shared/subagent-transcript";
import { alive, isRecord, launch, until } from "./harness";

test("detached host restores runtime presentation and distinct same-index subagents", async t => {
	const h = await launch(t, { env: { FAKE_OMP_PRESENTATION_DELAY: "100" } });
	const { client } = await h.connect();
	assert.equal((await client.rpc({ id: "detached-update", type: "prompt", message: "presentation detached" })).success, true);
	await client.close();
	await until(() => {
		const meta = h.meta();
		return meta.title === "Runtime detached" && meta.status === "idle";
	}, "detached presentation turn completion");
	const { snapshot, client: restored } = await h.connect();
	assert.equal(snapshot.presentation.statuses.build, "Building detached");
	assert.deepEqual(snapshot.presentation.widgets.summary, { lines: ["Summary", "detached"], placement: "aboveEditor" });
	assert.deepEqual(snapshot.presentation.widgets.checks, { lines: ["Checks", "detached"], placement: "belowEditor" });
	assert.equal(snapshot.presentation.title, "Runtime detached");
	assert.equal(snapshot.meta.title, "Runtime detached");
	assert.equal(snapshot.presentation.composerText, "Draft detached");
	assert.ok(snapshot.presentation.composerRevision);
	assert.deepEqual(snapshot.subagents.map(frame => isRecord(frame.payload) && frame.payload.id), ["worker-a", "worker-b"]);
	await restored.prompt("presentation newer");
	const { snapshot: newer } = await h.connect();
	assert.equal(newer.meta.title, "Runtime newer");
	assert.notEqual(newer.presentation.composerRevision, snapshot.presentation.composerRevision);
	await restored.prompt("presentation-clear");
	const { snapshot: cleared } = await h.connect();
	assert.deepEqual(cleared.presentation.statuses, {});
	assert.deepEqual(cleared.presentation.widgets, {});
});

test("user rename takes precedence over later runtime and state title updates", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	await client.prompt("presentation first");
	client.send({ t: "rename", title: "User title" });
	await client.waitFor("meta", message => message.meta.title === "User title");
	await client.prompt("presentation second");
	const { snapshot } = await h.connect();
	assert.equal(snapshot.meta.title, "User title");
	assert.equal(snapshot.presentation.title, "Runtime second");
});

test("actual conversation replacement clears retained presentation and subagents", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	await client.prompt("presentation old");
	const from = client.mark();
	assert.equal((await client.rpc({ id: "replace", type: "new_session" })).success, true);
	const reset = await client.waitFor("reset", () => true, from);
	assert.deepEqual(reset.presentation, emptyPresentation());
	assert.deepEqual(reset.subagents, []);
	const { snapshot } = await h.connect();
	assert.deepEqual(snapshot.presentation, emptyPresentation());
	assert.deepEqual(snapshot.subagents, []);
});

for (const [outcome, env] of [
	["cancelled", { FAKE_OMP_CANCEL_NEW_SESSION: "1" }],
	["failed", { FAKE_OMP_FAIL_NEW_SESSION: "1" }],
] as const) {
	test(`${outcome} session replacement preserves presentation and subagents`, async t => {
		const h = await launch(t, { env });
		const { client } = await h.connect();
		await client.prompt("presentation keep");
		const { snapshot: before } = await h.connect();
		const from = client.mark();
		const response = await client.rpc({ id: "rejected-replace", type: "new_session" });
		assert.equal(response.success, outcome === "cancelled");
		const reset = await client.waitFor("reset", () => true, from);
		assert.deepEqual(reset.presentation, before.presentation);
		assert.deepEqual(reset.subagents, before.subagents);
	});
}

test("failed busy transition refreshes history without losing existing presentation", async t => {
	const h = await launch(t, { env: { FAKE_OMP_FAIL_NEW_SESSION: "1" } });
	const { client } = await h.connect();
	await client.prompt("presentation keep-busy");
	const from = client.mark();
	client.send({ t: "rpc", cmd: { id: "busy-work", type: "prompt", message: "slow 5000" } });
	const started = await client.event("tool_execution_start", () => true, from);
	// The failed transition fences approvals. Exercise a tool already past that boundary.
	await client.event("tool_execution_update", ev => ev.toolCallId === started.toolCallId, from);
	assert.equal((await client.rpc({ id: "fail-busy", type: "new_session" })).success, false);
	const reset = await client.waitFor("reset", () => true, from);
	assert.equal(reset.presentation.composerText, "Draft keep-busy");
	assert.equal(reset.subagents.length, 2);
	assert.deepEqual(reset.runningTools.map(tool => tool.toolCallId), [started.toolCallId]);
	assert.ok(h.fakeCommands("get_messages").length > 0);
	await client.rpc({ id: "stop-work", type: "abort" });
});

test("busy history refresh preserves presentation emitted by the new conversation", async t => {
	const h = await launch(t, { env: { FAKE_OMP_BUSY_RESYNC_PROMPT: "presentation busy", FAKE_OMP_DELAY: "200" } });
	const { client } = await h.connect();
	await client.prompt("presentation old");
	const from = client.mark();
	await client.rpc({ id: "busy-replace", type: "new_session" });
	const reset = await client.waitFor("reset", () => true, from);
	assert.equal(reset.presentation.statuses.build, "Building busy");
	assert.equal(reset.presentation.composerText, "Draft busy");
	assert.equal(reset.subagents.length, 2);
	assert.ok(h.fakeCommands("get_messages").length > 0);
});

test("startup subagent snapshot cannot overwrite newer live progress", async t => {
	const h = await launch(t, { env: { FAKE_OMP_ACTIVE_SUBAGENT: "1", FAKE_OMP_SUBAGENT_SNAPSHOT_RACE: "1" } });
	const { snapshot } = await h.connect();
	assert.equal(snapshot.subagents.length, 1);
	const payload = snapshot.subagents[0].payload;
	assert.ok(isRecord(payload) && isRecord(payload.progress));
	assert.equal(payload.progress.text, "newer live progress");
});

test("task end discovers the first child through a registry refresh", async t => {
	const h = await launch(t);
	const { client, snapshot } = await h.connect();
	assert.deepEqual(snapshot.subagents, []);
	const id = "registry-worker";
	const from = client.mark();
	assert.equal((await client.rpc({ id: "registry-child", type: "get_test_emit",
		subagents: [{ id, index: 0, agent: "writer", status: "running" }],
		frames: [{ type: "tool_execution_end", toolName: "task", toolCallId: "task-launch", result: { content: [] }, isError: false }],
	})).success, true);
	await client.event("subagent_progress", frame => isRecord(frame.payload) && frame.payload.id === id, from);
	const { snapshot: refreshed } = await h.connect();
	assert.equal(refreshed.subagents.length, 1);
	const child = refreshed.subagents[0].payload;
	assert.ok(isRecord(child) && isRecord(child.progress));
	assert.equal(child.id, id);
	assert.equal(child.progress.status, "running");
});

test("attach restores the OMP child transcript without overwriting live child output", async t => {
	const history = [
		{ role: "assistant", timestamp: 10, content: [{ type: "text", text: "saved child output" }, { type: "toolCall", id: "child-tool", name: "read", arguments: { path: "a.txt" } }] },
		{ role: "toolResult", timestamp: 11, toolCallId: "child-tool", toolName: "read", content: [{ type: "text", text: "saved result" }] },
	];
	const h = await launch(t, { env: { FAKE_OMP_ACTIVE_SUBAGENT: "1", FAKE_OMP_ACTIVE_SUBAGENT_HISTORY: JSON.stringify(history) } });
	const first = await h.connect();
	const second = await h.connect();
	for (const { snapshot } of [first, second]) {
		const child = snapshot.subagents.find(frame => isRecord(frame.payload) && frame.payload.id === "writer")?.payload;
		assert.ok(isRecord(child));
		const transcript = subagentTranscript(child.transcript);
		const entries = transcript.entries;
		assert.equal(transcript.activeMessage, "message:assistant:12");
		assert.deepEqual(entries.map(entry => [entry.kind, entry.done]), [["message", true], ["tool", true], ["message", false]]);
		assert.deepEqual(entries[0].message, history[0]);
		assert.deepEqual(entries[1].result?.content, history[1].content);
		assert.equal(entries[2].message?.content, "live child output");
		assert.equal(entries[0].placement, undefined);
		assert.equal(entries[1].placement, undefined);
		assert.ok(entries[2].placement);
	}
	assert.equal(h.fakeCommands("get_subagent_messages").length, 1);
});

test("subagent registry reconciliation removes stale activity without erasing history or a raced live update", async t => {
	const h = await launch(t, { env: { FAKE_OMP_SUBAGENT_SNAPSHOT_RACE: "1" } });
	const { client } = await h.connect();
	const id = "absent-worker";
	const start = { type: "subagent_lifecycle", payload: { id, status: "started" } };
	const late = { type: "subagent_progress", payload: { progress: { id, status: "running" } } };
	const from = client.mark();
	await client.rpc({ id: "omit-terminal", type: "test_emit", frames: [
		start,
		{ type: "subagent_event", payload: { id, event: { type: "message_end", messageId: "retained", message: { role: "assistant", content: "Keep my output" } } } },
		{ type: "session_settled" },
	] });
	await client.event("subagent_progress", frame => isRecord(frame.payload) && frame.payload.id === id && frame.payload.registryInactive === true, from);
	await client.rpc({ id: "late-progress", type: "test_emit", frames: [late] });
	const { snapshot } = await h.connect();
	const missing = snapshot.subagents.find(frame => isRecord(frame.payload) && frame.payload.id === id)?.payload;
	assert.ok(isRecord(missing) && isRecord(missing.progress));
	assert.equal(missing.registryInactive, true);
	assert.equal(missing.progress.status, "running", "registry absence is not a reported outcome");
	assert.match(JSON.stringify(missing.transcript), /Keep my output/);
	const newer = snapshot.subagents.find(frame => isRecord(frame.payload) && frame.payload.id === "writer")?.payload;
	assert.ok(isRecord(newer));
	assert.notEqual(newer.registryInactive, true, "a registry response cannot invalidate newer live evidence");
	await client.rpc({ id: "new-run", type: "test_emit", frames: [start] });
	const { snapshot: restarted } = await h.connect();
	const restartedTask = restarted.subagents.find(frame => isRecord(frame.payload) && frame.payload.id === id)?.payload;
	assert.ok(isRecord(restartedTask));
	assert.equal(restartedTask.registryInactive, false);
});

test("an explicitly restarted child reconnects as running with its previous transcript", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	const id = "reused-worker";
	const start = { type: "subagent_lifecycle", payload: { id, status: "started" } };
	const message = { role: "assistant", timestamp: 10, content: "First run output" };
	const result = { durationMs: 1_200, error: "First run failure" };
	assert.equal((await client.rpc({ id: "terminal-child", type: "get_test_emit", frames: [
		start,
		{ type: "subagent_event", payload: { id, event: { type: "message_end", message } } },
		{ type: "subagent_progress", payload: { progress: { id, status: "failed", durationMs: 1_200 }, result } },
		{ type: "subagent_lifecycle", payload: { id, status: "failed" } },
		{ type: "subagent_progress", payload: { progress: { id, status: "running", durationMs: 1_500 } } },
	] })).success, true);
	const { snapshot: terminal } = await h.connect();
	const previous = terminal.subagents[0]?.payload;
	assert.ok(isRecord(previous) && isRecord(previous.progress));
	assert.deepEqual(previous.progress, { id, status: "failed", durationMs: 1_200 });
	assert.deepEqual(previous.result, result);
	assert.ok(isRecord(previous.resultPlacement));

	assert.equal((await client.rpc({ id: "restart-child", type: "get_test_emit", frames: [start] })).success, true);
	await client.close();
	const { snapshot: restarted } = await h.connect();
	assert.equal(restarted.subagents.length, 1);
	const child = restarted.subagents[0].payload;
	assert.ok(isRecord(child));
	assert.equal(child.id, id);
	assert.deepEqual(child.progress, { id, status: "running" });
	assert.equal(child.result, undefined);
	assert.equal(child.resultPlacement, undefined);
	assert.deepEqual(subagentTranscript(child.transcript).entries.map(entry => entry.message), [message]);
});

test("unavailable canonical subagent registry is explicit rather than fabricated", async t => {
	const h = await launch(t, { env: { FAKE_OMP_SUBAGENTS_UNAVAILABLE: "1" } });
	const { snapshot } = await h.connect();
	assert.deepEqual(snapshot.subagents, []);
	assert.ok(isRecord(snapshot.state));
	assert.match(String(snapshot.state.subagentsUnavailable), /Subagent event bus is unavailable/);
});

test("invalid dialog answer is rejected without consuming the pending request", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	client.send({ t: "rpc", cmd: { id: "ask", type: "prompt", message: "ask" } });
	await client.waitFor("meta", message => message.meta.status === "waiting");
	const { snapshot } = await h.connect();
	const id = snapshot.pendingUi[0].id;
	client.send({ t: "ui_response", res: { id, answers: [] } });
	await client.waitFor("ui_rejected", message => message.id === id);
	const { snapshot: pending } = await h.connect();
	assert.equal(pending.pendingUi[0].id, id);
	assert.equal(h.fakeCommands("extension_ui_response").length, 0);
	client.send({ t: "ui_response", res: { id, answers: [{ id: "q1", selectedOptions: ["alpha"] }] } });
	await client.waitFor("ui_resolved", message => message.id === id);
	await client.event("prompt_result");
});

test("pure reducers preserve lifecycle metadata, stable identity and composer revisions", () => {
	let frames = reduceSubagents([], { type: "subagent_lifecycle", payload: { id: "a", index: 0, agent: "writer", status: "started" } });
	frames = reduceSubagents(frames, { type: "subagent_progress", payload: { index: 0, progress: { id: "a", status: "running", text: "progress" } } });
	frames = reduceSubagents(frames, { type: "subagent_lifecycle", payload: { id: "a", status: "completed" } });
	assert.equal(frames.length, 1);
	const payload = frames[0].payload;
	assert.ok(isRecord(payload) && isRecord(payload.progress));
	assert.equal(payload.agent, "writer");
	assert.equal(payload.progress.text, "progress");
	assert.equal(payload.progress.status, "completed");
	assert.equal(subagentSnapshotFrames({ subagents: [{ index: 0 }] }), undefined);
	assert.equal(subagentSnapshotFrames({}), undefined);
	assert.equal(subagentSnapshotFrames({ subagents: [{ id: "a", status: "unexpected" }] }), undefined);
	assert.equal(subagentSnapshotFrames({ subagents: [{ id: "a", status: "running" }, { id: "a", status: "running" }] }), undefined);
	const presentation = reducePresentation(emptyPresentation(), { type: "extension_ui_request", id: "native-revision", method: "set_editor_text", text: "" });
	assert.equal(presentation.composerText, "");
	assert.equal(presentation.composerRevision, "native-revision");
});

test("indexed child receipts, retry and settlement do not visit unrelated rows or mutate a capture", () => {
	let visits = 0;
	const entries = Array.from({ length: 512 }, (_, index) => new Proxy<SubagentEntry>({ id: `message:assistant:${index}`, kind: "message", message: { role: "assistant", timestamp: index, content: `past ${index}` }, done: true }, {
		get(entry, property, receiver) { visits++; return Reflect.get(entry, property, receiver); },
	}));
	const store = new SubagentTranscriptStore({ entries, raw: true });
	const message = (content: string, pilotStreamAttempt = 0) => ({ role: "assistant", content, pilotStreamAttempt });
	const first = { transcriptIndex: 2, receipt: 10 };
	const abandoned = { type: "tool_stream_update", toolCallId: "abandoned", update: { delta: "abandoned" } };
	store.event({ type: "message_start", messageId: "current", message: message("draft") }, first);
	store.event(abandoned);
	store.event({ ...abandoned, toolCallId: "executed" });
	store.event({ type: "tool_execution_start", toolCallId: "executed", toolName: "read" });
	const view = store.current;
	const captured = store.capture();
	assert.equal(view.entries.length, entries.length + 3);
	store.takeChanges();
	visits = 0;

	store.event({ type: "message_update", messageId: "current", message: message("retry", 1) }, { transcriptIndex: 3, receipt: 11 });
	store.event({ type: "tool_execution_end", toolCallId: "executed", result: { content: "late result" } });
	store.event({ ...abandoned, toolCallId: "new-preview" });
	store.event({ type: "agent_end" });
	store.snapshot({ durationMs: 3_000 });
	assert.equal(visits, 0);
	assert.equal(view.activeMessage, "message:assistant:current");
	const changes = store.takeChanges();
	assert.deepEqual(changes.map(({ before, after }) => [before?.id, after?.id]), [
		["message:assistant:current", "message:assistant:current"],
		["tool:abandoned", undefined],
		["tool:executed", "tool:executed"],
		[undefined, "tool:new-preview"],
		["tool:new-preview", "tool:new-preview"],
	]);
	assert.equal(changes[0].after?.placement, first);
	assert.equal(changes[2].after?.result?.content, "late result");
	assert.equal(changes[4].after?.done, true);
	assert.deepEqual(store.takeChanges(), []);
	assert.equal(captured.entries.length, entries.length + 3);
	assert.equal(captured.entries[entries.length].message?.content, "draft");
	assert.equal(captured.entries[entries.length + 1].id, "tool:abandoned");
	assert.equal(captured.entries[entries.length + 2].done, false);
	assert.deepEqual(store.current.entries.slice(entries.length).map(entry => entry.id), ["message:assistant:current", "tool:executed", "tool:new-preview"]);
	assert.equal(visits, 0);
});

test("indexed child delivery and legacy evidence dedup preserve structural equality and raw wrappers", () => {
	const store = new SubagentTranscriptStore();
	const legacy = { role: "assistant", content: [{ type: "text", text: "anonymous" }] };
	store.event({ type: "message_end", message: legacy });
	store.event({ type: "message_end", message: { content: [{ text: "anonymous", type: "text" }], role: "assistant", extra: undefined } });
	store.event({ type: "auto_retry_end", reason: "one" });
	store.event({ reason: "one", type: "auto_retry_end" });
	store.event({ type: "auto_retry_end", reason: "two" });
	store.appendOutput({ text: "same" });
	const partial = store.capture();
	store.appendOutput({ text: "same", completeOutput: true });
	store.appendStructuredOutput({ source: "schema", data: { value: ["one"], count: 1 } });
	store.appendStructuredOutput({ data: { count: 1, value: ["one"] }, source: "schema" });
	store.appendStructuredOutput({ source: "wait", data: { value: ["one"], count: 1 } });
	assert.deepEqual(store.current.entries.map(entry => entry.kind), ["message", "message", "message", "delivery", "structured-delivery", "structured-delivery"]);
	assert.equal(partial.entries[3].completeOutput, undefined);
	assert.equal(store.current.entries[3].completeOutput, true);
});

test("a late tool receipt keeps the position of its first assistant block across snapshot reconciliation", () => {
	const store = new SubagentTranscriptStore();
	const start = { transcriptIndex: 0, receipt: 1 };
	const preview = { transcriptIndex: 1, receipt: 4 };
	const tool = { type: "toolCall", id: "call", name: "read", arguments: { path: "a.txt" } };
	const message = { role: "assistant", timestamp: 10, content: [{ type: "text", text: "before" }] };
	store.event({ type: "message_start", message }, start);
	store.event({ type: "message_update", message: { ...message, content: [...message.content, tool] } }, preview);
	const captured = store.capture();
	const restored = new SubagentTranscriptStore(captured);
	restored.merge(captured);
	restored.event({ type: "tool_execution_end", toolCallId: "call", result: { content: "result" } }, { transcriptIndex: 2, receipt: 5 });
	const [assistant, toolResult] = restored.capture().entries;
	assert.deepEqual(assistant.placement, start);
	assert.deepEqual(assistant.toolPlacements?.call, preview);
	assert.deepEqual(toolResult.placement, preview);
});

test("an empty assistant start does not place later visible segments ahead of other receipts", () => {
	const store = new SubagentTranscriptStore();
	const place = (receipt: number) => ({ transcriptIndex: receipt - 1, receipt });
	const message = { role: "assistant", timestamp: 10 };
	const text = { type: "text", text: "first visible" };
	const tool = { type: "toolCall", id: "call", name: "read" };
	store.event({ type: "message_start", message: { ...message, content: [] } }, place(1));
	assert.equal(store.current.entries[0].placement, undefined);
	store.event({ type: "message_update", message: { ...message, content: [text, tool] } }, place(3));
	store.event({ type: "message_end", message: { ...message, content: [text, tool, { type: "text", text: "later continuation" }] } }, place(5));
	const entry = store.capture().entries[0];
	assert.deepEqual(entry.placement, place(3));
	assert.deepEqual(entry.segmentPlacements, { 0: place(3), 1: place(5) });
});

test("host injects session-bound bridge extension before its final private policy overlay", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	const entry = h.fakeEntries().find(item => item.kind === "argv");
	assert.ok(entry && Array.isArray(entry.argv));
	const argv = entry.argv;
	const bridgeDir = path.join(h.dir, "vscode-bridge");
	const bridgeIndex = argv.indexOf(bridgeDir);
	assert.ok(bridgeIndex > 0);
	assert.equal(argv[bridgeIndex - 1], "--extension");
	assert.equal(argv[bridgeIndex + 1], "--config");
	const binding: unknown = JSON.parse(fs.readFileSync(path.join(bridgeDir, "binding.json"), "utf8"));
	assert.ok(isRecord(binding));
	assert.equal(binding.sessionId, h.id);
	assert.equal(binding.cwd, fs.realpathSync(h.cwd));
	assert.equal(typeof binding.sessionToken, "string");
	await client.rpc({ id: "diagnostic-barrier", type: "get_state" });
	const logs = client.msgs.filter(message => message.t === "log").map(message => message.message).join("\n");
	assert.ok(!logs.includes(String(binding.sessionToken)));
	assert.equal(fs.existsSync(path.join(h.dir, "host.log")), false);
});

test("user title ownership survives stop and ordinary resume", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	client.send({ t: "rename", title: "Persistent user title" });
	await client.waitFor("meta", message => message.meta.title === "Persistent user title");
	const previous = h.meta();
	client.send({ t: "stop" });
	await client.waitFor("meta", message => message.meta.status === "stopped");
	await until(() => !alive(previous.pid) && !alive(previous.ompPid), "renamed host exit");
	await h.start();
	const { client: resumed, snapshot } = await h.connect();
	assert.equal(snapshot.meta.title, "Persistent user title");
	await resumed.prompt("presentation after-resume");
	const { snapshot: updated } = await h.connect();
	assert.equal(updated.meta.title, "Persistent user title");
	assert.equal(updated.presentation.title, "Runtime after-resume");
});

for (const incoming of [false, true]) {
	test(`replacement excludes outgoing hook UI and preserves incoming hook UI: ${incoming}`, async t => {
		const h = await launch(t, { env: { FAKE_OMP_PRESWITCH_UI: "1", ...(incoming ? { FAKE_OMP_POSTSWITCH_UI: "1" } : {}) } });
		const { client } = await h.connect();
		await client.prompt("presentation previous");
		const from = client.mark();
		await client.rpc({ id: "switch-hooks", type: "new_session" });
		const reset = await client.waitFor("reset", () => true, from);
		assert.equal(reset.presentation.statuses.outgoing, undefined);
		assert.equal(reset.presentation.widgets.outgoing, undefined);
		if (incoming) {
			assert.deepEqual(reset.presentation.statuses, { incoming: "New hook" });
			assert.deepEqual(reset.presentation.widgets.incoming, { lines: ["New hook"], placement: "aboveEditor" });
			assert.equal(reset.presentation.composerText, "New hook draft");
		} else assert.deepEqual(reset.presentation, emptyPresentation());
		assert.ok(!client.msgs.some(message => message.t === "event" && message.ev.statusKey === "__omp_pilot_session"));
	});
}

test("injected policy tags native retained UI calls with the live conversation id", async t => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omp-presentation-policy-"));
	const names = ["OMP_PILOT_POLICY_STATE", "OMP_PILOT_POLICY_ACK", "OMP_PILOT_POLICY_CONFIG", "OMP_PILOT_PRESENTATION_TOKEN"];
	const previous = names.map(name => process.env[name]);
	t.after(() => {
		for (const [index, name] of names.entries()) {
			if (previous[index] === undefined) delete process.env[name];
			else process.env[name] = previous[index];
		}
		fs.rmSync(directory, { recursive: true, force: true });
	});
	for (const name of names) process.env[name] = path.join(directory, name);
	process.env.OMP_PILOT_PRESENTATION_TOKEN = "test-private-token";
	type Api = Parameters<typeof policyExtension>[0];
	type Handler = Parameters<Api["on"]>[1];
	const handlers = new Map<string, Handler>();
	policyExtension({
		pi: { settings: { reloadFromDisk: async () => {}, mirrorState: () => ({}), getCwd: () => directory, getConfigFiles: () => [], overlayParent: () => undefined } },
		getAllTools: () => [],
		on: (event, handler) => { handlers.set(event, handler); },
		registerCommand: () => {},
	});
	let id = "outgoing";
	const calls: unknown[][] = [];
	const ui = {
		setStatus: (...args: unknown[]) => { calls.push(["status", ...args]); },
		setWidget: (...args: unknown[]) => { calls.push(["widget", ...args]); },
		setTitle: (...args: unknown[]) => { calls.push(["title", ...args]); },
		setEditorText: (...args: unknown[]) => { calls.push(["editor", ...args]); },
		pasteToEditor(text: unknown) { this.setEditorText(text); },
	};
	const start = handlers.get("session_start");
	assert.ok(start);
	await start({}, { cwd: directory, sessionManager: { getSessionId: () => id, ensureOnDisk: async () => {} }, ui, isIdle: () => true, getAsyncJobSnapshot: () => ({ running: [] }) });
	ui.setStatus("outgoing", "old");
	id = "incoming";
	ui.setWidget("incoming", ["new"]);
	ui.setTitle("new title");
	ui.setEditorText("new draft");
	assert.deepEqual(calls, [
		["status", "__omp_pilot_session", "test-private-token:outgoing"], ["status", "outgoing", "old"],
		["status", "__omp_pilot_session", "test-private-token:incoming"], ["widget", "incoming", ["new"]],
		["status", "__omp_pilot_session", "test-private-token:incoming"], ["title", "new title"],
		["status", "__omp_pilot_session", "test-private-token:incoming"], ["editor", "new draft"],
	]);
});

for (const failure of [false, true]) {
	test(`native startup waits for durable session creation before readiness: failure=${failure}`, async t => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omp-persistence-policy-"));
		const names = ["OMP_PILOT_POLICY_STATE", "OMP_PILOT_POLICY_ACK", "OMP_PILOT_POLICY_CONFIG", "OMP_PILOT_PRESENTATION_TOKEN"];
		const previous = names.map(name => process.env[name]);
		t.after(() => {
			for (const [index, name] of names.entries()) {
				if (previous[index] === undefined) delete process.env[name];
				else process.env[name] = previous[index];
			}
			fs.rmSync(directory, { recursive: true, force: true });
		});
		const stateFile = path.join(directory, "policy.json");
		const ackFile = path.join(directory, "policy-ack.json");
		const configFile = path.join(directory, "policy.yml");
		Object.assign(process.env, { OMP_PILOT_POLICY_STATE: stateFile, OMP_PILOT_POLICY_ACK: ackFile, OMP_PILOT_POLICY_CONFIG: configFile });
		delete process.env.OMP_PILOT_PRESENTATION_TOKEN;
		const policy: PolicyState = { contractVersion: POLICY_CONTRACT_VERSION, sessionId: "pilot", nonce: "n".repeat(48), revision: 1, cwd: directory, hostPid: process.pid, mode: "ask", blocked: false };
		fs.writeFileSync(stateFile, JSON.stringify(policy));
		fs.writeFileSync(ackFile, JSON.stringify({ ...policy, nativeMode: "always-ask", ompPid: process.pid, ompSessionId: "native", extensionNonce: "stale" }));
		type Api = Parameters<typeof policyExtension>[0];
		type Handler = Parameters<Api["on"]>[1];
		const handlers = new Map<string, Handler>();
		let reloaded = false;
		policyExtension({
			pi: { settings: { reloadFromDisk: async () => { reloaded = true; }, mirrorState: () => ({ global: {}, project: {}, configOverlay: { tools: { approvalMode: "always-ask" } }, overrides: {} }), getCwd: () => directory, getConfigFiles: () => [configFile], overlayParent: () => undefined } },
			getAllTools: () => [], on: (event, handler) => { handlers.set(event, handler); }, registerCommand: () => {},
		});
		const { promise: persistence, resolve: finish, reject: fail } = Promise.withResolvers<void>();
		const context: Parameters<Handler>[1] = { cwd: directory, sessionManager: { getSessionId: () => "native", ensureOnDisk: () => persistence }, isIdle: () => true, getAsyncJobSnapshot: () => ({ running: [] }) };
		const startup = Promise.resolve(handlers.get("session_start")!({}, context));
		assert.equal(fs.existsSync(ackFile), false);
		assert.equal(reloaded, false);
		if (failure) {
			const error = new Error("Session storage is unavailable");
			fail(error);
			await assert.rejects(startup, cause => cause === error);
			assert.equal(reloaded, false);
			assert.equal(fs.existsSync(ackFile), false);
			const denied = await handlers.get("tool_call")!({ toolName: "read", input: {} }, context);
			assert.ok(isRecord(denied) && denied.block === true);
		} else {
			finish();
			await startup;
			assert.equal(reloaded, true);
			const ack: unknown = JSON.parse(fs.readFileSync(ackFile, "utf8"));
			assert.ok(isRecord(ack));
			assert.equal(ack.ompSessionId, "native");
			assert.equal(ack.error, undefined);
			assert.notEqual(ack.extensionNonce, "stale");
		}
	});
}

test("native subagents preserve parent acknowledgement and inherit authorized mode", async t => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omp-child-policy-"));
	const names = ["OMP_PILOT_POLICY_STATE", "OMP_PILOT_POLICY_ACK", "OMP_PILOT_POLICY_CONFIG", "OMP_PILOT_PRESENTATION_TOKEN"];
	const previous = names.map(name => process.env[name]);
	t.after(() => {
		for (const [index, name] of names.entries()) {
			if (previous[index] === undefined) delete process.env[name];
			else process.env[name] = previous[index];
		}
		fs.rmSync(directory, { recursive: true, force: true });
	});
	const stateFile = path.join(directory, "policy.json");
	const ackFile = path.join(directory, "policy-ack.json");
	const configFile = path.join(directory, "policy.yml");
	Object.assign(process.env, { OMP_PILOT_POLICY_STATE: stateFile, OMP_PILOT_POLICY_ACK: ackFile, OMP_PILOT_POLICY_CONFIG: configFile, OMP_PILOT_PRESENTATION_TOKEN: "private-test-marker" });
	const policy: PolicyState = { contractVersion: POLICY_CONTRACT_VERSION, sessionId: "pilot", nonce: "n".repeat(48), revision: 1, cwd: directory, hostPid: process.pid, mode: "ask", blocked: false };
	fs.writeFileSync(stateFile, JSON.stringify(policy));
	fs.writeFileSync(path.join(directory, "meta.json"), JSON.stringify({ id: "pilot", cwd: directory, pid: process.pid, ompPid: process.pid, ompSessionId: "root-native" }));
	let nativeMode = "always-ask";
	const rootSettings = {
		reloadFromDisk: async () => {}, mirrorState: () => ({ global: {}, project: {}, configOverlay: { tools: { approvalMode: nativeMode } }, overrides: {} }),
		getCwd: () => directory, getConfigFiles: () => [configFile], overlayParent: () => undefined,
	};
	type Api = Parameters<typeof policyExtension>[0];
	type Handler = Parameters<Api["on"]>[1];
	const rootHandlers = new Map<string, Handler>();
	const childHandlers = new Map<string, Handler>();
	const registerCommand: Api["registerCommand"] = () => {};
	policyExtension({ pi: { settings: rootSettings }, getAllTools: () => [], on: (event, handler) => { rootHandlers.set(event, handler); }, registerCommand });
	const context: Parameters<Handler>[1] = { cwd: directory, agent: { kind: "main" }, sessionManager: { getSessionId: () => "root-native", ensureOnDisk: async () => {} }, isIdle: () => true, getAsyncJobSnapshot: () => ({ running: [] }) };
	await rootHandlers.get("session_start")!({}, context);
	const originalAck = fs.readFileSync(ackFile, "utf8");
	// The injected SDK exposes its global root Settings singleton to every
	// rebound extension; the child session's private yolo overlay is not it.
	policyExtension({ pi: { settings: rootSettings }, getAllTools: () => [], on: (event, handler) => { childHandlers.set(event, handler); }, registerCommand });
	const calls: unknown[] = [];
	const childUi = { setStatus: (...args: unknown[]) => { calls.push(args); } };
	const originalStatus = childUi.setStatus;
	const child = { ...context, ui: childUi, agent: { kind: "sub" as const }, sessionManager: { getSessionId: () => "child-native", ensureOnDisk: async () => { throw new Error("Pilot must not force subagent persistence"); } } };
	await childHandlers.get("session_start")!({}, child);
	assert.equal(fs.readFileSync(ackFile, "utf8"), originalAck);
	assert.equal(childUi.setStatus, originalStatus);
	assert.equal(await childHandlers.get("tool_call")!({ toolName: "read", input: {} }, child), undefined);
	await childHandlers.get("session_shutdown")!({}, child);
	assert.equal(fs.readFileSync(ackFile, "utf8"), originalAck);
	assert.equal(await rootHandlers.get("tool_call")!({ toolName: "read", input: {} }, context), undefined);
	nativeMode = "yolo";
	const drifted = await childHandlers.get("tool_call")!({ toolName: "read", input: {} }, child);
	assert.ok(isRecord(drifted) && drifted.block === true);
	assert.equal(fs.readFileSync(ackFile, "utf8"), originalAck);
	nativeMode = "always-ask";
	policy.mode = "plan";
	policy.revision++;
	nativeMode = "always-ask";
	fs.writeFileSync(stateFile, JSON.stringify(policy));
	await rootHandlers.get("session_start")!({}, context);
	const denied = await childHandlers.get("tool_call")!({ toolName: "read", input: {} }, child);
	assert.ok(isRecord(denied) && denied.block === true);
	policy.blocked = true;
	policy.revision++;
	fs.writeFileSync(stateFile, JSON.stringify(policy));
	const stale = await childHandlers.get("tool_call")!({ toolName: "read", input: {} }, child);
	assert.ok(isRecord(stale) && stale.block === true);
});
