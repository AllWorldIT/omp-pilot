// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { HOST_PROTOCOL_VERSION, type HostToClient, type OmpFrame } from "../../src/shared/protocol";
import { subagentTranscript } from "../../src/shared/subagent-transcript";
import { alive, Client, isRecord, launch, type Snapshot, tempDir, textOf, until } from "./harness";

const refreshEvents = ["session_info_update", "config_update", "config_warnings_changed", "model_changed", "thinking_level_changed", "goal_updated", "queue_update", "advisor_cost_changed", "advisor_yielded", "todo_reminder", "todo_auto_clear"] as const;
export const hostControlEventCases = Object.fromEntries(refreshEvents.map(type => [type, `host ${type} refreshes observable state without duplicating transcript output`]));

for (const type of refreshEvents) {
	test(hostControlEventCases[type], async t => {
		const h = await launch(t);
		const { client, snapshot: initial } = await h.connect();
		const from = client.mark();
		const phases = [{ name: "Plan", tasks: [{ content: "task", status: "in_progress" }] }];
		const next = type === "model_changed" || type === "config_update" ? { model: { provider: "test", id: "changed-model" } }
			: type === "thinking_level_changed" ? { thinkingLevel: "high" }
			: type === "goal_updated" ? { goal: { objective: "Test goal", status: "paused" } }
			: type === "queue_update" ? { queuedMessages: { steering: ["steer"], followUp: ["follow"], liveSteered: 1 } }
			: type === "todo_reminder" ? { todoPhases: phases }
			: type === "todo_auto_clear" ? { todoPhases: [] }
			: type === "advisor_yielded" ? { isSettled: false, hasPendingAsyncWork: true }
			: type === "session_info_update" ? { sessionName: "Changed title" } : {};
		if (type === "advisor_cost_changed") {
			const transcript = initial.meta.ompSessionFile;
			assert.ok(transcript);
			fs.appendFileSync(transcript, `${JSON.stringify({ type: "model_usage", provider: "test", model: "advisor", timestamp: new Date().toISOString(), usage: { totalTokens: 100, cost: { total: 1.25 } } })}\n`);
		}
		const goalState = type === "goal_updated" ? { enabled: false, mode: "active", goal: next.goal } : undefined;
		await client.rpc({ id: "emit", type: "test_emit", state: goalState ? { goal: goalState } : next,
			frames: [{ type, ...next, ...(goalState && { state: goalState }), sessionId: h.meta().ompSessionId, todos: [{ content: "task", status: "in_progress" }], attempt: 1, maxAttempts: 3 }] });
		await client.waitFor("state", message => isRecord(message.state) && Object.entries(next).every(([key, value]) => JSON.stringify(message.state && isRecord(message.state) ? message.state[key] : undefined) === JSON.stringify(value)), from);
		const { snapshot } = await h.connect();
		assert.equal(snapshot.messages.length, 0, "control events do not invent prose rows");
		assert.ok(isRecord(snapshot.state));
		for (const [key, value] of Object.entries(next)) assert.deepEqual(snapshot.state[key], value);
		if (type === "session_info_update") assert.equal(snapshot.meta.title, "Changed title");
		if (type === "advisor_cost_changed") await client.waitFor("meta", message => message.meta.cost === 1.25, from);
		if (type === "advisor_yielded") {
			assert.equal(snapshot.meta.status, "working", "yielding is not settled while background work remains");
			assert.equal(snapshot.meta.awaitingAsyncWork, undefined, "pending async work alone does not establish a root pause");
		}
		if (type === "todo_reminder") assert.deepEqual(snapshot.meta.plan, phases);
		if (type === "config_warnings_changed") {
			assert.ok(isRecord(snapshot.state));
			assert.match(String(snapshot.state.configWarningsUnavailable), /does not expose/);
		}
		if (type === "todo_auto_clear") assert.deepEqual(snapshot.meta.plan, []);
	});
}

test("host preserves configured auto independently from effective get_state across refresh and reconnect", async t => {
	const h = await launch(t);
	const { client, snapshot: initial } = await h.connect();
	assert.ok(isRecord(initial.state));
	assert.equal(initial.state.thinkingLevel, undefined, "Effective-only startup state cannot establish the configured selector");
	assert.equal(initial.state.effectiveThinkingLevel, "medium");
	assert.ok(isRecord(initial.state.model));
	assert.equal(initial.state.model.thinkingDefaultLevel, "low");
	for (const level of ["high", "auto"]) {
		const from = client.mark();
		assert.equal((await client.rpc({ id: `thinking-${level}`, type: "set_thinking_level", level })).success, true);
		await client.waitFor("state", message => isRecord(message.state) && message.state.thinkingLevel === level && message.state.effectiveThinkingLevel === "high", from);
		const refresh = client.mark();
		await client.rpc({ id: `refresh-${level}`, type: "test_emit", frames: [{ type: "model_changed" }] });
		await client.waitFor("state", message => isRecord(message.state) && message.state.thinkingLevel === level && message.state.effectiveThinkingLevel === "high", refresh);
		const { snapshot } = await h.connect();
		assert.ok(isRecord(snapshot.state));
		assert.equal(snapshot.state.thinkingLevel, level);
		assert.equal(snapshot.state.effectiveThinkingLevel, "high");
		assert.ok(isRecord(snapshot.state.model));
		assert.equal(snapshot.state.model.thinkingDefaultLevel, "low", "Configured/effective effort cannot replace the model default");
	}
	const from = client.mark();
	assert.equal((await client.rpc({ id: "thinking-rejected", type: "set_thinking_level", level: "invalid" })).success, false);
	await client.rpc({ id: "refresh-after-rejection", type: "test_emit", frames: [{ type: "model_changed" }] });
	await client.waitFor("state", message => isRecord(message.state) && message.state.thinkingLevel === "auto", from);
});

test("host exposes selected model levels and acknowledges auto reset without confusing effective off", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	assert.equal((await client.rpc({ id: "concrete", type: "set_thinking_level", level: "high" })).success, true);
	const change = client.mark();
	assert.equal((await client.rpc({ id: "limited-model", type: "set_model", provider: "fake", modelId: "fake-mini" })).success, true);
	await client.waitFor("state", message => isRecord(message.state) && isRecord(message.state.model) && message.state.model.id === "fake-mini", change);
	const discovery = await client.rpc({ id: "limited-levels", type: "get_available_thinking_levels" });
	assert.equal(discovery.success, true);
	assert.deepEqual(discovery.data, { levels: [] });
	const reset = client.mark();
	assert.equal((await client.rpc({ id: "reset-auto", type: "set_thinking_level", level: "auto" })).success, true);
	await client.waitFor("state", message => isRecord(message.state) && message.state.thinkingLevel === "auto" && message.state.effectiveThinkingLevel === "off", reset);
	const { snapshot } = await h.connect();
	assert.ok(isRecord(snapshot.state));
	assert.equal(snapshot.state.thinkingLevel, "auto");
	assert.equal(snapshot.state.effectiveThinkingLevel, "off");
});

test("host model default metadata follows model changes and survives reconnect", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	for (const defaultLevel of ["max", undefined]) {
		const from = client.mark();
		const model = { provider: "test", id: `model-${defaultLevel ?? "unknown"}`, reasoning: true, thinking: { mode: "effort", efforts: ["high", "max"], defaultLevel } };
		await client.rpc({ id: `model-${defaultLevel}`, type: "test_emit", state: { model }, frames: [{ type: "model_changed" }] });
		await client.waitFor("state", message => isRecord(message.state) && isRecord(message.state.model) && message.state.model.id === model.id, from);
		const { snapshot } = await h.connect();
		assert.ok(isRecord(snapshot.state) && isRecord(snapshot.state.model));
		assert.equal(snapshot.state.model.thinkingDefaultLevel, defaultLevel);
		assert.equal(snapshot.state.model.thinking, undefined, "Only the required model default is projected");
	}
});

for (const type of ["auto_compaction_start", "manual_compaction_start"] as const) {
	test(`host ${type} marks compaction busy and retains its reason for reconnect`, async t => {
		const h = await launch(t);
		const { client } = await h.connect();
		const from = client.mark();
		await client.rpc({ id: "emit", type: "test_emit", frames: [{ type, reason: "context pressure" }] });
		await client.waitFor("state", message => isRecord(message.state) && message.state.isCompacting === true, from);
		const busy = client.msgs.slice(from).find(message => message.t === "meta" && message.meta.status === "working");
		assert.ok(busy, "compaction is observable as working");
		const { snapshot } = await h.connect();
		assert.ok(snapshot.runtimeEvents?.some(event => event.type === type && event.reason === "context pressure"));
	});
}

for (const type of ["auto_compaction_end", "manual_compaction_end"] as const) {
	for (const outcome of ["success", "skipped", "aborted", "error"] as const) {
		test(`host ${type} ${outcome} settles compaction without evicting received output`, async t => {
			const h = await launch(t);
			const { client } = await h.connect();
			await client.prompt("echo retained output");
			const { snapshot: before } = await h.connect();
			const frame = { type, ...(outcome === "success" ? { result: { summary: "Summary", tokensBefore: 100 } } : {}), aborted: outcome === "aborted", skipped: outcome === "skipped", ...(outcome === "error" ? { errorMessage: "full compaction error" } : {}) };
			const from = client.mark();
			await client.rpc({ id: "emit", type: "test_emit", frames: [frame] });
			await client.waitFor("state", message => isRecord(message.state) && message.state.isCompacting === false, from);
			if (outcome === "success") await client.waitFor("reset", () => true, from);
			const { snapshot } = await h.connect();
			for (const message of before.messages) assert.ok(snapshot.messages.some(value => JSON.stringify(value) === JSON.stringify(message)));
			assert.ok(snapshot.runtimeEvents?.some(event => JSON.stringify(event) === JSON.stringify(frame)));
		});
	}
}

test("host manual compact command reconciles summary while retaining original complete messages", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	await client.prompt("echo before compact");
	const from = client.mark();
	await client.rpc({ id: "compact", type: "compact" });
	const reset = await client.waitFor("reset", message => message.messages.some(value => isRecord(value) && value.role === "compactionSummary"), from);
	assert.ok(reset.messages.some(value => isRecord(value) && value.role === "assistant" && JSON.stringify(value.content).includes("before compact")));
});

for (const type of ["host_tool_call", "host_tool_cancel", "host_uri_request", "host_uri_cancel"] as const) {
	test(`host ${type} explicitly fails unsupported capability without executing a handler`, async t => {
		const h = await launch(t);
		const { client } = await h.connect();
		const from = client.mark();
		await client.rpc({ id: "emit", type: "test_emit", frames: [{ type, id: "request", targetId: "target", toolName: "missing", toolCallId: "call", arguments: {}, operation: "read", url: "missing://resource" }] });
		await client.event("notice", event => String(event.message).includes(`Unsupported ${type}`), from);
		const command = type.startsWith("host_tool") ? "host_tool_result" : "host_uri_result";
		await until(() => h.fakeCommands(command).find(value => value.id === (type.endsWith("cancel") ? "target" : "request")), command);
		const results = h.fakeCommands(command);
		assert.equal(results.length, 1);
		assert.equal(results[0].isError, true);
		assert.equal(h.fakeCommands("set_host_tools").length, 0);
		assert.equal(h.fakeCommands("set_host_uri_schemes").length, 0);
	});
}

for (const type of ["set_host_tools", "set_host_uri_schemes"] as const) {
	test(`host refuses ${type} because callbacks are not implemented`, async t => {
		const h = await launch(t);
		const { client } = await h.connect();
		const result = await client.rpc({ id: "register", type, tools: [{ name: "nope" }], schemes: [{ scheme: "nope" }] });
		assert.equal(result.success, false);
		assert.match(String(result.error), /cannot advertise/);
		assert.equal(h.fakeCommands(type).length, 0);
	});
}

for (const reason of ["cancel", "timeout"] as const) {
	test(`host extension_ui_request ${reason} withdraws only target and ignores late answers`, async t => {
		const h = await launch(t);
		const { client } = await h.connect();
		await client.rpc({ id: "emit", type: "test_emit", frames: [
			{ type: "extension_ui_request", method: "input", id: "target", title: "Target", ...(reason === "timeout" ? { timeout: 1 } : {}) },
			{ type: "extension_ui_request", method: "input", id: "other", title: "Other" },
			{ type: "extension_ui_request", method: "cancel", id: "cancel", targetId: "target" },
		] });
		client.send({ t: "ui_response", res: { id: "target", value: "late secret" } });
		await client.waitFor("ui_resolved", message => message.id === "target");
		const { snapshot } = await h.connect();
		assert.deepEqual(snapshot.pendingUi.map(value => value.id), ["other"]);
		assert.equal(h.fakeCommands("extension_ui_response").length, 0);
		assert.ok(!JSON.stringify(snapshot.messages).includes("late secret"));
	});
}

test("host ignores only routine informational Plexus refresh before broadcast and retention", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	const from = client.mark();
	const quiet: OmpFrame[] = [0, 60, 1234].flatMap(count => [undefined, "info"].map(notifyType => ({ type: "extension_ui_request", method: "notify", id: `refresh-${count}-${notifyType ?? "default"}`, message: `Refreshed ${count} Plexus models`, ...(notifyType === undefined ? {} : { notifyType }) })));
	await client.rpc({ id: "quiet", type: "test_emit", frames: quiet });
	assert.equal(client.msgs.slice(from).filter(message => message.t === "event").length, 0, "routine refresh must not reach live clients");
	const { snapshot: empty } = await h.connect();
	assert.equal(empty.messages.length, 0, "routine refresh must not create reconnect rows");
	const expected = [
		{ id: "refresh-60-info", message: "Refreshed 60 Plexus models", notifyType: "warning", level: "warning" },
		{ id: "error", message: "Refreshed 60 Plexus models", notifyType: "error", level: "error" },
		{ id: "warn", message: "Refreshed 60 Plexus models", notifyType: "warn", level: "warning" },
		{ id: "info", message: "Credentials require renewal", notifyType: "info", level: "info" },
		{ id: "default", message: "Other extension information", notifyType: undefined, level: "info" },
		{ id: "suffix", message: "Refreshed 60 Plexus models; restart required", notifyType: "info", level: "info" },
	];
	const visibleFrom = client.mark();
	await client.rpc({ id: "visible", type: "test_emit", frames: expected.map(({ id, message, notifyType }) => ({ type: "extension_ui_request", method: "notify", id, message, ...(notifyType === undefined ? {} : { notifyType }) })) });
	const notices = client.msgs.slice(visibleFrom).flatMap(message => message.t === "event" ? [message.ev] : []);
	assert.deepEqual(notices.map(({ type, message, level }) => ({ type, message, level })), expected.map(({ message, level }) => ({ type: "notice", message, level })));
	const { snapshot } = await h.connect();
	assert.equal(snapshot.messages.length, expected.length, "all other notifications must remain available on reconnect");
});

test("host notice preserves complete semantics and btw_delta/btw_record retain running output through resync", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	const text = "complete ".repeat(15_000);
	const frames: OmpFrame[] = [
		{ type: "notice", message: text, source: "extension", level: "warning", markdown: true },
		{ type: "btw_record", record: { id: "a", status: "running", question: "A" } },
		{ type: "btw_delta", recordId: "a", delta: text },
		{ type: "btw_record", record: { id: "b", status: "running", question: "B" } },
		{ type: "btw_delta", recordId: "b", delta: "B answer" },
	];
	await client.rpc({ id: "emit", type: "test_emit", frames });
	const { snapshot } = await h.connect();
	const notice = snapshot.messages.find(value => isRecord(value) && value.role === "notice");
	assert.ok(isRecord(notice));
	assert.equal(notice.message, text);
	assert.equal(notice.source, "extension");
	assert.equal(notice.markdown, true);
	const side = snapshot.messages.find(value => isRecord(value) && value.role === "sideQuestion" && isRecord(value.record) && value.record.id === "a");
	assert.ok(isRecord(side) && isRecord(side.record));
	assert.equal(side.record.answer, text);
	assert.equal(side.record.status, "running");
});

test("host logs VS Code tool additions with names without retaining quiet registrations", async t => {
	const startup = { source: "toolCommands", level: "info", message: "Tool commands: added mcp__vscode_definition, mcp__vscode_references" };
	const startupLog = "2 VS Code tools added: Go to definition, Find references";
	const late = { ...startup, message: "Tool commands: added mcp__vscode_hover" };
	const lateLog = "1 VS Code tool added: Show hover information";
	const live = { ...startup, message: "Tool commands: added workspace_report; removed mcp__vscode_definition" };
	const ordinary = [
		{ ...startup, level: "warning", message: "Tool commands: added warning_tool" },
		{ ...startup, level: "error", message: "Tool commands: added error_tool" },
		{ ...startup, message: "Tool commands: registration failed" },
	];
	const h = await launch(t, { env: {
		FAKE_OMP_STARTUP_NOTICES: JSON.stringify([startup, ...ordinary]),
		FAKE_OMP_TRANSITION_NOTICES: JSON.stringify([late, live]),
	} });
	const notices = (messages: unknown[]) => messages.filter(isRecord).filter(row => row.role === "notice" && row.source === startup.source);
	const logs = (messages: HostToClient[]) => messages.flatMap(entry => {
		if (entry.t !== "log") return [];
		const message = entry.message.replace(/^\[[^\]]+\] /u, "");
		return /^(?:Tool commands: |\d+ VS Code tools? added: )/u.test(message) ? [message] : [];
	});
	const { client, snapshot: initial } = await h.connect();
	await client.rpc({ id: "startup-barrier", type: "get_state" });
	assert.deepEqual(logs(client.msgs), [startupLog]);
	assert.deepEqual(notices(initial.messages).map(({ source, level, message }) => ({ source, level, message })), ordinary);
	const from = client.mark();
	assert.equal((await client.rpc({ id: "switch", type: "new_session" })).success, true);
	const reset = await client.waitFor("reset", value => value.conversationId !== initial.conversationId, from);
	const liveNotices = notices(reset.messages);
	assert.deepEqual(liveNotices.map(({ source, level, message }) => ({ source, level, message })), [live]);
	assert.deepEqual(client.msgs.slice(from).flatMap(entry => entry.t === "event" && entry.ev.type === "notice" && entry.ev.source === live.source ? [entry.ev.message] : []), [live.message]);
	assert.deepEqual(logs(client.msgs), [startupLog, lateLog, live.message]);
});

test("host message_start/message_update/message_end reject stale terminal regressions and duplicate output", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	await client.rpc({ id: "emit", type: "test_emit", frames: [
		{ type: "message_start", messageId: "unique", message: { role: "assistant", content: "partial" } },
		{ type: "message_update", messageId: "unique", message: { role: "assistant", content: "growing" } },
		{ type: "message_end", messageId: "unique", message: { role: "assistant", content: "complete" } },
		{ type: "message_end", messageId: "unique", message: { role: "assistant", content: "complete" } },
		{ type: "message_update", messageId: "unique", message: { role: "assistant", content: "stale" } },
	] });
	const { snapshot } = await h.connect();
	assert.equal(snapshot.messages.length, 1);
	assert.equal(snapshot.inflight, null);
	assert.ok(isRecord(snapshot.messages[0]));
	assert.equal(snapshot.messages[0].content, "complete");
	assert.match(String(snapshot.messages[0].messageId), /:unique$/);
});

test("host links an ID-less terminal assistant failure to its exact retry through paged and fresh snapshots", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	const failed = { role: "assistant", timestamp: 170, stopReason: "error", errorMessage: "rate limited", errorId: 9, content: [{ type: "text", text: "partial output" }] };
	const from = client.mark();
	await client.rpc({ id: "linked-retry", type: "test_emit", frames: [
		{ type: "message_start", message: { role: "assistant", timestamp: 170, content: [] } },
		{ type: "message_end", message: failed },
		{ type: "agent_end", messages: [failed], isTerminal: true },
		{ type: "auto_retry_start", attempt: 2, maxAttempts: 4, delayMs: 1500, errorMessage: "rate limited", errorId: 9 },
	] });
	const retry = await client.event("auto_retry_start", () => true, from);
	assert.equal(retry.errorMessage, "rate limited");
	assert.equal(typeof retry.pilotRetryMessageId, "string");
	const id = String(retry.pilotRetryMessageId);
	const { snapshot } = await h.connect("fresh-panel");
	const retained = snapshot.messages.find(message => isRecord(message) && message.messageId === id);
	assert.ok(isRecord(retained));
	assert.equal(retained.pilotRetryStatus, "Retrying (2/4) in 1.5s");
	assert.equal(retained.errorMessage, "rate limited");
	assert.deepEqual(retained.content, failed.content);
	assert.equal(snapshot.inflight, null, "the ID-less message completion closed the original stream");
	const paged = await Client.open(h.socket);
	t.after(() => paged.close());
	paged.send({ t: "hello", client: "paged-retry", protocolVersion: HOST_PROTOCOL_VERSION, pagedTranscript: true });
	const pageSnapshot = await paged.waitFor("snapshot", value => value.meta.status !== "starting");
	const pageMessage = pageSnapshot.transcriptPage?.messages.find(message => isRecord(message) && message.messageId === id);
	assert.ok(isRecord(pageMessage));
	assert.equal(pageMessage.pilotRetryStatus, "Retrying (2/4) in 1.5s");
	assert.ok(pageSnapshot.transcriptPage?.runtimeEvents.some(event => event.type === "auto_retry_start" && event.pilotRetryMessageId === id));
});

test("host never links a prior root error, a child failure, a different diagnostic, or a conflicting error ID", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	const failed = { role: "assistant", stopReason: "error", errorMessage: "same diagnostic", errorId: 9, content: "partial" };
	const from = client.mark();
	await client.rpc({ id: "unlinked-retries", type: "test_emit", frames: [
		{ type: "message_end", message: failed },
		{ type: "agent_start" },
		{ type: "subagent_event", payload: { id: "worker", event: { type: "message_end", messageId: "child-error", message: failed } } },
		{ type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 1000, errorMessage: "same diagnostic", errorId: 9 },
		{ type: "message_end", message: { ...failed, timestamp: 1 } },
		{ type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 1000, errorMessage: "different diagnostic", errorId: 9 },
		{ type: "message_end", message: { ...failed, timestamp: 2 } },
		{ type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 1000, errorMessage: "same diagnostic", errorId: 17 },
		{ type: "message_end", message: { ...failed, timestamp: 3 } },
		{ type: "turn_start" },
		{ type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 1000, errorMessage: "same diagnostic", errorId: 9 },
	] });
	const retries = client.msgs.slice(from).flatMap(message => message.t === "event" && message.ev.type === "auto_retry_start" ? [message.ev] : []);
	assert.equal(retries.length, 4);
	assert.ok(retries.every(event => event.pilotRetryMessageId === undefined));
});

test("host logs subtask status changes and the whole active-conversation roster at Info", async t => {
	const h = await launch(t);
	const { client } = await h.connect("info");
	const from = client.mark();
	const lifecycle = (id: string, status: string, details = {}) => ({
		type: "subagent_lifecycle", payload: { id, agent: "scout", status, ...details },
	});
	const readLog = (message: string): unknown => JSON.parse(message.slice(message.indexOf("{")));
	await client.rpc({ id: "start-workers", type: "test_emit", frames: [
		lifecycle("worker", "started", { parentToolCallId: "parent" }),
		lifecycle("quick", "started"), lifecycle("quick", "completed"),
		{ type: "subagent_progress", payload: { task: "private prompt", progress: {
			id: "worker", status: "running", durationMs: 123, streaming: { kind: "call", tool: "yield" }, currentToolArgs: "private arguments",
		} } },
	] });
	const periodic = await client.waitFor("log", m => m.message.includes('[subtask] roster {"reason":"periodic"'), from);
	assert.deepEqual(readLog(periodic.message), { reason: "periodic", tasks: [
		{ id: "worker", agent: "scout", status: "running", durationMs: 123, currentTool: "yield", parentToolCallId: "parent", parentAgentId: null, detached: null },
		{ id: "quick", agent: "scout", status: "completed", durationMs: null, currentTool: null, parentToolCallId: null, parentAgentId: null, detached: null },
	] });
	await client.rpc({ id: "finish-worker", type: "test_emit", frames: [lifecycle("worker", "failed", { result: { text: "private result" } })] });
	const final = await client.waitFor("log", m => m.message.includes('[subtask] roster {"reason":"inactive"'), from);
	assert.match(final.message, /"id":"worker","agent":"scout","status":"failed"/);
	const logs = client.msgs.slice(from).filter(m => m.t === "log" && m.message.includes("[subtask]"));
	assert.doesNotMatch(JSON.stringify(logs), /private/);
	assert.deepEqual(logs.flatMap(m => {
		if (m.t !== "log" || !m.message.includes("[subtask] status ")) return [];
		const entry = readLog(m.message);
		assert.ok(isRecord(entry));
		return [[entry.id, entry.previousStatus, entry.status]];
	}), [["worker", null, "running"], ["quick", null, "running"], ["quick", "running", "completed"], ["worker", "running", "failed"]]);
});

test("host logs each coalesced child snapshot only to Debug subscribers without exposing the frame", async t => {
	const h = await launch(t);
	const { client: info } = await h.connect("info");
	const debug = await Client.open(h.socket);
	t.after(() => debug.close());
	debug.send({ t: "hello", client: "debug", protocolVersion: HOST_PROTOCOL_VERSION, trace: true, debug: true });
	await debug.waitFor("snapshot", s => s.meta.status !== "starting");
	const source = {
		type: "subagent_event", payload: { id: "private-child-id", event: {
			type: "message_update", messageId: "private-message-id", message: { role: "assistant", content: "private assistant text" },
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "private assistant delta" },
		} },
	};
	const infoFrom = info.mark();
	let from = debug.mark();
	const burst = [source, source, source];
	assert.equal((await debug.rpc({ id: "debug-burst", type: "get_test_emit", frames: burst })).success, true);
	const drops = debug.msgs.slice(from).filter((msg): msg is Extract<HostToClient, { t: "log" }> => msg.t === "log" && msg.level === "debug");
	assert.equal(drops.length, 2);
	assert.match(drops[0].message, /^\[event-drop\] host coalesced a duplicate child assistant snapshot subagent_event\/message_update owner=task:[a-f0-9]{12} message=msg:[a-f0-9]{12}$/u);
	assert.equal(drops[1].message, drops[0].message, "the same child message has a stable diagnostic label");
	assert.doesNotMatch(JSON.stringify(drops), /private/);
	assert.deepEqual(debug.msgs.slice(from).flatMap(msg => msg.t === "trace" && msg.frame.type === source.type ? [msg.frame] : []), burst);
	await info.rpc({ id: "info-barrier", type: "get_state" });
	assert.ok(!info.msgs.slice(infoFrom).some(msg => msg.t === "log" && /coalesced a duplicate/.test(msg.message)));

	// An older raw toggle must not disable the separate Debug subscription.
	debug.send({ t: "trace", enabled: false });
	from = debug.mark();
	await debug.rpc({ id: "debug-only", type: "get_test_emit", frames: [source] });
	assert.ok(debug.msgs.slice(from).some(msg => msg.t === "log" && msg.level === "debug" && /coalesced a duplicate/.test(msg.message)));
	assert.ok(!debug.msgs.slice(from).some(msg => msg.t === "trace"));

	debug.send({ t: "trace", enabled: true, debug: false });
	from = debug.mark();
	await debug.rpc({ id: "trace-only", type: "get_test_emit", frames: [source] });
	assert.ok(debug.msgs.slice(from).some(msg => msg.t === "trace" && msg.frame.type === source.type));
	assert.ok(!debug.msgs.slice(from).some(msg => msg.t === "log" && msg.level === "debug"));

	const late = await Client.open(h.socket);
	t.after(() => late.close());
	late.send({ t: "hello", client: "late-debug", protocolVersion: HOST_PROTOCOL_VERSION, debug: true });
	await late.waitFor("snapshot");
	await late.rpc({ id: "late-barrier", type: "get_state" });
	assert.ok(!late.msgs.some(msg => msg.t === "log" && msg.level === "debug"), "Debug reasons are not replayed");
});

function withoutChildPlacement(frame: OmpFrame): OmpFrame {
	if (frame.type !== "subagent_event" || !isRecord(frame.payload)) return frame;
	const { placement: _placement, ...payload } = frame.payload;
	return { ...frame, payload };
}

test("host suppresses only repeated nested assistant snapshots, not raw frames or tool receipts", async t => {
	const h = await launch(t);
	const { client, snapshot: initial } = await h.connect();
	const session = initial.conversationId!;
	const message = { role: "assistant", timestamp: 101, content: [{ type: "text", text: "nested output ".repeat(64) }], usage: { output: 1 } };
	const nested = (id: string, event: OmpFrame) => ({ type: "subagent_event", payload: { id, event } });
	const burst = [0, 1, 2, 3].map(delta => nested("worker", { type: "message_update", message, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: String(delta) } }));
	const a = burst[0];
	const other = nested("other", a.payload.event);
	const live = (from: number) => client.msgs.slice(from).flatMap(value => value.t === "event" && value.ev.type === "subagent_event" ? [value.ev] : []);
	client.send({ t: "trace", enabled: true });
	let from = client.mark();
	assert.equal((await client.rpc({ id: "burst", type: "get_test_emit", frames: burst })).success, true);
	const traced = client.msgs.slice(from).flatMap(value => value.t === "trace" && value.frame.type === "subagent_event" ? [value.frame] : []);
	const forwarded = live(from);
	assert.deepEqual(traced, burst);
	assert.equal(forwarded.length, 1);
	const projected = (frame: { payload: { id: string; event: OmpFrame } }, headerReceipt: number) => {
		const { assistantMessageEvent: _delta, ...event } = frame.payload.event;
		return { ...frame.payload, event, transcriptIndex: 0, headerPlacement: { transcriptIndex: 0, receipt: headerReceipt } };
	};
	assert.deepEqual(withoutChildPlacement(forwarded[0]).payload, projected(a, 1));

	const b = nested("worker", { ...a.payload.event, message: { ...message, usage: { output: 2 } } });
	const lifecycle = { type: "subagent_lifecycle", payload: { id: "worker", status: "started" } };
	const metadata = { ...a, payload: { ...a.payload, parentToolCallId: "parent" } };
	const end = nested("worker", { type: "message_end", message });
	const receipt = { type: "tool_execution_update", toolCallId: "nested-call", toolName: "read", partialResult: { details: { diagnostic: "repeated tool receipt" } } };
	const tool = nested("worker", receipt);
	from = client.mark();
	assert.equal((await client.rpc({ id: "boundaries", type: "get_test_emit", frames: [b, a, other, a, lifecycle, a, metadata, end, tool, tool] })).success, true);
	assert.deepEqual(live(from).map(frame => withoutChildPlacement(frame).payload),
		[b, a, other, a, metadata, end, tool, tool].map(frame => projected(frame, frame.payload.id === "other" ? 4 : 1)));

	const { snapshot } = await h.connect();
	assert.equal(snapshot.conversationId, session);
	const worker = snapshot.subagents.find(frame => isRecord(frame.payload) && frame.payload.id === "worker");
	assert.ok(isRecord(worker?.payload));
	assert.deepEqual(worker.payload.headerPlacement, { transcriptIndex: 0, receipt: 1 });
	const entries = subagentTranscript(worker.payload.transcript).entries.filter(entry => entry.kind === "message");
	assert.deepEqual(entries.map(entry => ({ message: entry.message, done: entry.done })), [{ message, done: true }]);

	from = client.mark();
	assert.equal((await client.rpc({ id: "registry-replacement", type: "get_test_emit", subagents: [{ id: "other", status: "running", progress: { text: "from registry" } }], frames: [{ type: "auto_compaction_end", result: { summary: "refresh" } }] })).success, true);
	await client.waitFor("reset", value => value.conversationId === session && value.subagents?.some(frame => {
		const payload = frame.payload;
		return isRecord(payload) && payload.id === "other" && isRecord(payload.progress) && payload.progress.text === "from registry";
	}) === true, from);
	from = client.mark();
	assert.equal((await client.rpc({ id: "after-registry", type: "get_test_emit", frames: [other, other] })).success, true);
	assert.deepEqual(live(from).map(frame => withoutChildPlacement(frame).payload), [projected(other, 4)]);

	from = client.mark();
	assert.equal((await client.rpc({ id: "bind-other", type: "new_session" })).success, true);
	await client.waitFor("reset", value => !!value.conversationId && value.conversationId !== session, from);
	from = client.mark();
	assert.equal((await client.rpc({ id: "after-rebind", type: "get_test_emit", frames: [other, other] })).success, true);
	assert.deepEqual(live(from).map(frame => withoutChildPlacement(frame).payload), [projected(other, 1)]);
});

test("host keeps the child frame separating root tool updates for panel batching", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	const nested = { type: "subagent_event", payload: { id: "worker", event: { type: "message_update", message: { role: "assistant", timestamp: 101, content: "working" } } } };
	const rootUpdate = (content: string) => ({ type: "tool_execution_update", toolCallId: "root-tool", toolName: "read", partialResult: { content } });
	const longer = rootUpdate("complete tool output");
	const shorter = rootUpdate("complete tool");
	const from = client.mark();
	assert.equal((await client.rpc({ id: "interleave", type: "get_test_emit", frames: [nested, longer, nested, shorter] })).success, true);
	const events = client.msgs.slice(from).flatMap(value => value.t === "event" && (value.ev.type === "subagent_event" || value.ev.toolCallId === "root-tool") ? [value.ev] : []);
	const forwarded = { ...nested, payload: { ...nested.payload, transcriptIndex: 0, headerPlacement: { transcriptIndex: 0, receipt: 1 } } };
	const placement = events[1]?.pilotPlacement;
	assert.ok(isRecord(placement) && typeof placement.receipt === "number");
	assert.deepEqual(events.map(withoutChildPlacement), [forwarded, { ...longer, pilotPlacement: placement }, forwarded, { ...shorter, pilotPlacement: placement }]);
});

test("host snapshots retain root and child first receipt positions through settlement", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	const root = (type: string, content: string) => ({ type, messageId: "root-stream", message: { role: "assistant", timestamp: 70, content } });
	const child = { type: "subagent_event", payload: { id: "worker", event: { type: "message_end", messageId: "child-answer", message: { role: "assistant", timestamp: 60, content: "Child answer" } } } };
	assert.equal((await client.rpc({ id: "first-receipts", type: "get_test_emit", frames: [root("message_start", "Root"), child, root("message_update", "Root before the child")] })).success, true);
	const { snapshot: running } = await h.connect();
	const rootMessage = running.inflight?.message;
	const worker = running.subagents[0]?.payload;
	assert.ok(isRecord(rootMessage) && isRecord(rootMessage.pilotPlacement) && isRecord(worker));
	const placed = subagentTranscript(worker.transcript).entries[0]?.placement;
	assert.ok(placed && typeof rootMessage.pilotPlacement.receipt === "number");
	assert.equal(rootMessage.pilotPlacement.transcriptIndex, placed.transcriptIndex);
	assert.ok(rootMessage.pilotPlacement.receipt < placed.receipt, "root was admitted first despite the child's earlier timestamp");
	assert.equal((await client.rpc({ id: "first-receipts-finished", type: "get_test_emit", frames: [root("message_end", "Root final")] })).success, true);
	const { snapshot: settled } = await h.connect();
	const final = settled.messages.find(message => isRecord(message) && message.content === "Root final");
	assert.ok(isRecord(final));
	assert.deepEqual(final.pilotPlacement, rootMessage.pilotPlacement, "finishing the root message does not move it after the child");

	const delayed = (type: string, content: string) => ({ ...root(type, content), messageId: "delayed-root" });
	const earlierChild = { ...child, payload: { ...child.payload, id: "earlier-child" } };
	assert.equal((await client.rpc({ id: "empty-start", type: "get_test_emit", frames: [delayed("message_start", ""), earlierChild, delayed("message_end", "Root first visible at completion")] })).success, true);
	const { snapshot: delayedSnapshot } = await h.connect();
	const earlier = delayedSnapshot.subagents.map(frame => frame.payload).find(payload => isRecord(payload) && payload.id === "earlier-child");
	const delayedRoot = delayedSnapshot.messages.find(message => isRecord(message) && message.content === "Root first visible at completion");
	assert.ok(isRecord(earlier) && isRecord(delayedRoot) && isRecord(delayedRoot.pilotPlacement));
	const earlierPlacement = subagentTranscript(earlier.transcript).entries[0]?.placement;
	assert.ok(earlierPlacement && typeof delayedRoot.pilotPlacement.receipt === "number" && earlierPlacement.receipt < delayedRoot.pilotPlacement.receipt);
});

test("host rebases observed rows across recovered prefixes without moving them past a new tail", async t => {
	const h = await launch(t);
	const { client, snapshot: initial } = await h.connect();
	assert.deepEqual(initial.messages, []);
	const pagedClient = await Client.open(h.socket);
	t.after(() => pagedClient.close());
	pagedClient.send({ t: "hello", client: "paged-rebase", protocolVersion: HOST_PROTOCOL_VERSION, pagedTranscript: true });
	const initialPage = (await pagedClient.waitFor("snapshot")).transcriptPage;
	assert.ok(initialPage);
	const root = { role: "assistant", timestamp: 20, content: "Observed root" };
	const older = { role: "user", timestamp: 10, content: "Recovered prompt" };
	const start = { type: "tool_execution_start", toolCallId: "detached-rebase", toolName: "custom", args: {} };
	const child = { role: "assistant", timestamp: 15, content: [
		{ type: "text", text: "Worker before" },
		{ type: "toolCall", id: "child-tool", name: "custom", arguments: {} },
		{ type: "text", text: "Worker after" },
	] };
	const from = client.mark();
	assert.equal((await client.rpc({ id: "zero-root-receipts", type: "get_test_emit", frames: [
		start,
		{ ...start, type: "tool_stream_update", update: { streaming: true } },
		{ type: "subagent_lifecycle", payload: { id: "worker", status: "started" } },
		{ type: "subagent_event", payload: { id: "worker", event: { type: "message_end", messageId: "worker-output", message: child } } },
		{ type: "subagent_lifecycle", payload: { id: "worker", status: "completed", result: { output: "Worker result" } } },
		{ type: "message_start", messageId: "root", message: root },
		{ type: "agent_end", messages: [older] },
	] })).success, true);
	const liveTool = await client.event("tool_execution_start", event => event.toolCallId === start.toolCallId, from);
	const first = await client.waitFor("reset", value => textOf(value.messages[0]) === older.content, from);
	assert.ok(isRecord(liveTool.pilotPlacement) && typeof liveTool.pilotPlacement.receipt === "number");
	assert.equal(liveTool.pilotPlacement.transcriptIndex, 0);
	assert.deepEqual(first.messages, [older]);
	const firstRoot = first.inflight?.message;
	assert.ok(isRecord(firstRoot) && isRecord(firstRoot.pilotPlacement));
	assert.equal(firstRoot.pilotPlacement.transcriptIndex, 1, "zero-root live boundary follows the recovered prefix");

	const earlier = { ...older, timestamp: 5, content: "Earlier history" };
	const pending = { ...root, timestamp: 30, content: "Still streaming" };
	const tail = { ...older, timestamp: 40, content: "New historical tail" };
	const more = client.mark();
	assert.equal((await client.rpc({ id: "history-with-overlap", type: "get_test_emit", frames: [
		{ type: "message_end", messageId: "root", message: root },
		{ type: "message_start", messageId: "pending", message: pending },
		{ type: "agent_end", messages: [earlier, older, root, tail] },
	] })).success, true);
	const reset = await client.waitFor("reset", value => textOf(value.messages[0]) === earlier.content, more);
	const { snapshot } = await h.connect();
	assert.deepEqual(snapshot.messages, reset.messages, "reconnect and the attached reset use the same merged roots");
	assert.deepEqual(snapshot.subagents, reset.subagents);
	assert.deepEqual(snapshot.inflight, reset.inflight);
	assert.deepEqual(snapshot.runtimeEvents, reset.runtimeEvents);
	assert.deepEqual(reset.messages.map(textOf), [earlier.content, older.content, root.content, tail.content]);
	const placedRoot = reset.messages[2];
	assert.ok(isRecord(placedRoot));
	assert.deepEqual(placedRoot.pilotPlacement, { ...firstRoot.pilotPlacement, transcriptIndex: 2 });
	const pendingRoot = reset.inflight?.message;
	assert.ok(isRecord(pendingRoot) && isRecord(pendingRoot.pilotPlacement));
	assert.equal(pendingRoot.pilotPlacement.transcriptIndex, 3, "the new tail does not push the inflight receipt after it");
	const rebasedTool = { ...liveTool.pilotPlacement, transcriptIndex: 2 };
	assert.deepEqual(reset.runtimeEvents?.find(event => event.toolCallId === start.toolCallId)?.pilotPlacement, rebasedTool);
	assert.deepEqual(reset.runningTools.find(tool => tool.toolCallId === start.toolCallId)?.preview?.pilotPlacement, rebasedTool);
	const owner = reset.subagents.find(frame => isRecord(frame.payload) && frame.payload.id === "worker")?.payload;
	assert.ok(isRecord(owner) && isRecord(owner.resultPlacement) && typeof owner.resultPlacement.receipt === "number");
	assert.equal(owner.transcriptIndex, 2);
	assert.equal(owner.resultPlacement.transcriptIndex, 2);
	const entry = subagentTranscript(owner.transcript).entries.find(record => record.message?.role === "assistant");
	assert.ok(entry?.placement && typeof firstRoot.pilotPlacement.receipt === "number");
	assert.equal(entry.placement.transcriptIndex, 2);
	assert.deepEqual(entry.segmentPlacements, { 0: entry.placement, 1: entry.placement });
	assert.deepEqual(entry.toolPlacements, { "child-tool": entry.placement });
	assert.ok(liveTool.pilotPlacement.receipt < entry.placement.receipt && entry.placement.receipt < owner.resultPlacement.receipt && owner.resultPlacement.receipt < firstRoot.pilotPlacement.receipt, "observed order remains detached tool, worker output, worker result, and root");
	const pagedReset = await pagedClient.waitFor("reset", message => textOf(message.transcriptPage?.messages[0]) === earlier.content);
	const rebased = pagedReset.transcriptPage;
	assert.ok(rebased && rebased.generation !== initialPage.generation);
	assert.deepEqual(rebased.messages, reset.messages);
	assert.deepEqual(rebased.runtimeEvents.find(event => event.toolCallId === start.toolCallId)?.pilotPlacement, rebasedTool);
	const pagedOwner = rebased.subagents.find(frame => isRecord(frame.payload) && frame.payload.id === "worker")?.payload;
	assert.ok(isRecord(pagedOwner));
	assert.deepEqual(pagedOwner.resultPlacement, owner.resultPlacement);
	assert.deepEqual(subagentTranscript(pagedOwner.transcript).entries[0]?.segmentPlacements, entry.segmentPlacements);
	const finish = client.mark();
	assert.equal((await client.rpc({ id: "finish-rebased-tool", type: "get_test_emit", frames: [{ ...start, type: "tool_execution_end", result: { content: "done" } }] })).success, true);
	const completion = await client.event("tool_execution_end", event => event.toolCallId === start.toolCallId, finish);
	assert.deepEqual(completion.pilotPlacement, rebasedTool, "subsequent receipts reuse the rebased tool placement");
});

test("host reconciles registry absence despite repeated updates to a completed child message", async t => {
	const h = await launch(t);
	const { client, snapshot } = await h.connect();
	const id = "worker";
	const message = { role: "assistant", timestamp: 101, content: "complete" };
	const started = { type: "subagent_lifecycle", payload: { id, status: "started" } };
	const end = { type: "subagent_event", payload: { id, event: { type: "message_end", message } } };
	// The first late update adds envelope metadata without advancing the transcript.
	const late = { type: "subagent_event", payload: { id, parentToolCallId: "parent", event: { type: "message_update", message: { ...message, content: "comp" } } } };
	const refresh = { type: "auto_compaction_end", result: { summary: "refresh registry" } };
	const from = client.mark();
	assert.equal((await client.rpc({ id: "registry-race", type: "get_test_emit", subagents: [], frames: [started, end, late, refresh, late] })).success, true);
	const reset = await client.waitFor("reset", value => value.conversationId === snapshot.conversationId, from);
	const worker = reset.subagents?.map(frame => frame.payload).find(payload => isRecord(payload) && payload.id === id);
	assert.ok(isRecord(worker));
	assert.equal(worker.registryInactive, true);
	assert.equal(worker.parentToolCallId, "parent");
	assert.deepEqual(subagentTranscript(worker.transcript).entries.map(row => [row.message?.content, row.done]), [["complete", true]]);
});

test("host projects a provider restart as one root and one child attempt through reconnect", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	const rootId = "root-retry";
	const childId = "child-retry";
	const assistant = (timestamp: number, content: string) => ({ role: "assistant", timestamp, content });
	const root = (type: string, timestamp: number, content: string) => ({ type, messageId: rootId, message: assistant(timestamp, content) });
	const child = (event: OmpFrame) => ({ type: "subagent_event", payload: { id: childId, event } });
	const preview = { type: "tool_stream_update", toolCallId: "abandoned-preview", toolName: "edit", update: { generation: 1, streaming: true, files: [] } };
	const executed = { type: "tool_execution_start", toolCallId: "executed", toolName: "read", args: { path: "keep.txt" } };
	const restart = { type: "start" };
	const rootRestart = { ...root("message_update", 202, "root"), assistantMessageEvent: restart };
	const childRestart = child({ type: "message_update", message: assistant(302, "child"), assistantMessageEvent: restart });
	client.send({ t: "trace", enabled: true });
	const from = client.mark();
	assert.equal((await client.rpc({ id: "restart", type: "get_test_emit", frames: [
		root("message_start", 201, "root abandoned draft"), preview, executed, rootRestart,
		child({ type: "message_update", message: assistant(301, "child abandoned draft") }), childRestart,
		child({ type: "message_update", message: assistant(302, "child new") }), root("message_update", 202, "root new"),
	] })).success, true);
	const raw = client.msgs.slice(from).flatMap(value => value.t === "trace" ? [value.frame] : []);
	assert.ok(raw.some(frame => JSON.stringify(frame) === JSON.stringify(rootRestart)));
	assert.ok(raw.some(frame => JSON.stringify(frame) === JSON.stringify(childRestart)));
	const childRows = (snapshot: Snapshot) => {
		const owner = snapshot.subagents.map(frame => frame.payload).find(payload => isRecord(payload) && payload.id === childId);
		assert.ok(isRecord(owner));
		return subagentTranscript(owner.transcript).entries.filter(entry => entry.kind === "message");
	};
	const live = (await h.connect()).snapshot;
	assert.ok(isRecord(live.inflight?.message));
	assert.equal(live.inflight.message.content, "root new");
	assert.equal(live.inflight.message.pilotStreamAttempt, 1);
	assert.deepEqual(live.runningTools.map(tool => tool.toolCallId), ["executed"]);
	assert.deepEqual(childRows(live).map(entry => entry.message?.content), ["child new"]);
	const completion = child({ type: "message_end", message: assistant(302, "child new") });
	const correction = child({ type: "message_end", message: assistant(302, "child new and corrected") });
	const latePreview = { ...preview, toolCallId: "late-preview" };
	const afterCompletion = client.mark();
	assert.equal((await client.rpc({ id: "finish-attempt", type: "get_test_emit", frames: [
		root("message_end", 202, "root new"), completion,
		{ type: "subagent_lifecycle", payload: { id: childId, status: "completed" } },
		completion, correction, correction,
		child({ type: "message_update", message: assistant(302, "child stale retry"), assistantMessageEvent: restart }), child(latePreview),
	] })).success, true);
	assert.ok(client.msgs.slice(afterCompletion).some(value => value.t === "event" && value.ev.type === "subagent_event" &&
		isRecord(value.ev.payload) && isRecord(value.ev.payload.event) && value.ev.payload.event.toolCallId === latePreview.toolCallId &&
		!Object.hasOwn(value.ev.payload.event, "pilotPreviewStream")), "settled retry cannot own a late preview");
	const completedRows = (snapshot: Snapshot) => childRows(snapshot).map(entry => [entry.id, entry.message?.content, entry.done]);
	const expectedRows = [["message:assistant:301", "child new and corrected", true]];
	const completed = (await h.connect()).snapshot;
	assert.deepEqual(completed.messages.filter(isRecord).filter(value => value.role === "assistant").map(value => value.content), ["root new"]);
	assert.deepEqual(completedRows(completed), expectedRows);
	assert.ok(!completed.runtimeEvents?.some(frame => frame.type === "tool_stream_update" && frame.toolCallId === preview.toolCallId));
	assert.ok(completed.runtimeEvents?.some(frame => frame.type === "tool_execution_start" && frame.toolCallId === executed.toolCallId));
});

test("host restart recovers OMP messages and BTW history without creating an output journal", async t => {
	const side = { id: "durable-side", status: "complete", question: "Saved question", answer: "Saved answer" };
	const h = await launch(t, { env: { FAKE_OMP_BTW_HISTORY: JSON.stringify([side]) } });
	const { client } = await h.connect();
	const prompt = "write recovered.txt restored";
	assert.equal((await client.prompt(prompt)).status, "completed");
	const sessionFile = await until(() => h.meta().ompSessionFile, "OMP session file");
	const previewId = "live-preview";
	const notice = "Unpersisted warning";
	const partial = "Unpersisted assistant prefix";
	await client.rpc({ id: "live-only", type: "test_emit", frames: [
		{ type: "notice", level: "warning", message: notice },
		{ type: "message_update", messageId: "live-partial", message: { role: "assistant", content: partial } },
		{ type: "tool_stream_update", toolCallId: previewId, toolName: "edit", update: { preview: "Unpersisted preview" } },
		{ type: "btw_record", record: { id: "live-side", status: "running", question: "Unpersisted question" } },
	] });
	const { snapshot: live } = await h.connect();
	assert.ok(isRecord(live.inflight?.message));
	assert.equal(live.inflight.message.content, partial);
	assert.ok(live.runningTools.some(tool => tool.toolCallId === previewId));
	assert.ok(live.messages.filter(isRecord).some(row => row.message === notice));
	const journal = path.join(h.dir, "output-journal.jsonl");
	assert.equal(fs.existsSync(journal), false, "live output created a Pilot journal");
	const before = h.meta();
	client.send({ t: "stop" });
	await client.waitFor("meta", message => message.meta.status === "stopped");
	await until(() => !alive(before.pid) && !alive(before.ompPid), "host and child exit");
	await h.start();
	const { snapshot } = await h.connect();
	assert.equal(snapshot.meta.ompSessionFile, sessionFile);
	assert.equal(snapshot.conversationId, live.conversationId);
	const messages = snapshot.messages.filter(isRecord);
	assert.deepEqual(messages.filter(row => row.role === "user").map(textOf), [prompt]);
	assert.deepEqual(messages.filter(row => row.role === "assistant").map(textOf), ["", "Wrote recovered.txt"]);
	assert.deepEqual(messages.filter(row => row.role === "toolResult").map(textOf), ["Wrote 9 bytes to recovered.txt"]);
	assert.deepEqual(messages.filter(row => row.role === "sideQuestion").map(row => row.record), [side]);
	assert.ok(!messages.some(row => row.role === "notice" && row.message === notice));
	assert.equal(snapshot.inflight, null);
	assert.deepEqual(snapshot.runningTools, []);
	assert.ok(!snapshot.runtimeEvents?.some(event => event.toolCallId === previewId));
	assert.equal(fs.existsSync(journal), false, "recovering OMP history created a Pilot journal");
});

test("host traces late tool starts without reopening completed tools and retains distinct results", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	const toolCallId = "edit-preview-call";
	const firstPreview = { type: "tool_stream_update", toolCallId, toolName: "edit", update: { generation: 1, streaming: true, files: [{ path: "hello.txt", diff: "-initial\n+draft" }] } };
	const latestPreview = { ...firstPreview, update: { ...firstPreview.update, files: [{ path: "hello.txt", diff: "-initial\n+final" }] } };
	const end = { type: "tool_execution_end", toolCallId, toolName: "edit", result: { content: [{ type: "text", text: "Edit complete" }] } };
	const lateStart = { type: "tool_execution_start", toolCallId, toolName: "edit", args: { path: "late.txt" } };
	const lateResult = { ...end, result: { content: [{ type: "text", text: "Late diagnostic" }] } };
	client.send({ t: "trace", enabled: true });
	const from = client.mark();
	await client.rpc({ id: "emit", type: "test_emit", frames: [firstPreview, latestPreview, end, end, lateStart, lateResult] });
	const live = client.msgs.slice(from).flatMap(message => message.t === "event" && message.ev.toolCallId === toolCallId ? [message.ev] : []);
	const pilotPlacement = live[0]?.pilotPlacement;
	assert.ok(isRecord(pilotPlacement) && typeof pilotPlacement.receipt === "number");
	const projected = [{ ...latestPreview, pilotPlacement }, { ...end, pilotPlacement }, { ...lateResult, pilotPlacement }];
	assert.deepEqual(live, [{ ...firstPreview, pilotPlacement }, projected[0], projected[1], projected[1], projected[2]]);
	const lateStartTrace = await client.waitFor("trace", message => message.frame.type === lateStart.type && message.frame.toolCallId === toolCallId, from);
	assert.deepEqual(lateStartTrace.frame, lateStart);
	const { snapshot } = await h.connect();
	assert.deepEqual(snapshot.runningTools, []);
	assert.deepEqual(snapshot.runtimeEvents?.filter(event => event.toolCallId === toolCallId), projected);
	const resetFrom = client.mark();
	await client.rpc({ id: "refresh", type: "test_emit", frames: [{ type: "auto_compaction_end", result: { summary: "refresh" } }] });
	const reset = await client.waitFor("reset", () => true, resetFrom);
	assert.deepEqual(reset.runtimeEvents?.filter(event => event.toolCallId === toolCallId), projected);
});

test("host agent_start restores resumed calls and agent_end preserves yielded background activity without duplicate rows", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	const message = { role: "assistant", timestamp: 1, content: [{ type: "toolCall", id: "resumed", name: "bash", arguments: { command: "work" } }] };
	await client.rpc({ id: "emit", type: "test_emit", state: { isSettled: false, hasPendingAsyncWork: true }, frames: [
		{ type: "message_end", messageId: "assistant", message },
		{ type: "agent_start", resumedToolCallIds: ["resumed"] },
		{ type: "turn_start" },
		{ type: "turn_end", message, toolResults: [] },
	] });
	const active = await client.waitFor("meta", value => value.meta.status === "working");
	assert.equal(active.meta.awaitingAsyncWork, undefined);
	const from = client.mark();
	await client.rpc({ id: "yield", type: "test_emit", frames: [
		{ type: "agent_end", messages: [message], isTerminal: false, yielded: true, awaitingAsyncWork: true },
	] });
	const paused = await client.waitFor("meta", value => value.meta.awaitingAsyncWork === true, from);
	assert.equal(paused.meta.status, "working", "a phase-only update must keep logical work active");
	await client.waitFor("state", value => isRecord(value.state) && value.state.hasPendingAsyncWork === true, from);
	const { snapshot } = await h.connect();
	assert.equal(snapshot.messages.length, 1);
	assert.equal(snapshot.runningTools[0]?.toolCallId, "resumed");
	assert.equal(snapshot.meta.status, "working");
	assert.equal(snapshot.meta.awaitingAsyncWork, true);
});

test("host session_settled releases pending background work into idle control state", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	await client.rpc({ id: "start", type: "test_emit", state: { isSettled: false, hasPendingAsyncWork: true }, frames: [
		{ type: "agent_start" },
		{ type: "agent_end", isTerminal: false, yielded: true, awaitingAsyncWork: true },
	] });
	await client.waitFor("meta", value => value.meta.awaitingAsyncWork === true);
	const from = client.mark();
	await client.rpc({ id: "settle", type: "test_emit", state: { isSettled: true, hasPendingAsyncWork: false }, frames: [{ type: "session_settled" }] });
	const idle = await client.waitFor("meta", value => value.meta.status === "idle", from);
	assert.equal(idle.meta.awaitingAsyncWork, undefined);
	const { snapshot } = await h.connect();
	assert.equal(snapshot.messages.length, 0);
	assert.equal(snapshot.meta.status, "idle");
	assert.equal(snapshot.meta.awaitingAsyncWork, undefined);
});

test("host stays idle after a settled prompt without a prompt result", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	const from = client.mark();
	const ack = await client.rpc({ id: "missing-result", type: "prompt", message: "Completed reply", testOmitPromptResult: true });
	assert.equal(ack.success, true);
	const ended = await client.waitFor("event", value => value.ev.type === "agent_end", from);
	const state = await client.waitFor("state", value => isRecord(value.state) && value.state.isSettled === true && value.state.isStreaming === false, client.msgs.indexOf(ended) + 1);
	const settled = await client.waitFor("event", value => value.ev.type === "session_settled", client.msgs.indexOf(state) + 1);
	assert.deepEqual(client.msgs.slice(from, client.msgs.indexOf(settled) + 1).flatMap(message => message.t === "event" && ["prompt_result", "session_settled"].includes(message.ev.type) ? [message.ev.type] : []), ["session_settled"]);
	assert.equal(client.status(), "idle", "a settled state refresh must not put the session back into Working");
	const { snapshot } = await h.connect();
	assert.equal(snapshot.meta.status, "idle", "a reconnect must also see the session as idle");
	assert.ok(snapshot.messages.some(message => isRecord(message) && message.role === "assistant" && textOf(message) === "Completed reply"));
});

for (const testEarlyAcknowledgement of [false, true]) test(`older settlement cannot settle a newer ${testEarlyAcknowledgement ? "scheduled builtin" : "unacknowledged prompt"}`, async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	const initial = client.mark();
	await client.prompt("First reply");
	await client.waitFor("state", value => isRecord(value.state) && value.state.isSettled === true, initial);
	const older = h.fakeCommands("prompt").find(cmd => cmd.message === "First reply");
	assert.equal(typeof older?.id, "string");
	const from = client.mark();
	client.send({ t: "rpc", cmd: { id: "newer", type: "prompt", message: "Second reply", testHoldAdmission: true, testEarlyAcknowledgement } });
	await client.waitFor("meta", value => value.meta.status === "working", from);
	if (testEarlyAcknowledgement) {
		const ack = await client.waitFor("response", value => value.res.id === "newer", from);
		assert.equal(ack.res.success, true);
	}
	const working = client.mark();
	await client.rpc({ id: "older-settlement", type: "get_test_emit", frames: [
		{ type: "prompt_result", id: older?.id, status: "completed", sessionSettled: true },
		{ type: "session_settled" },
	] });
	await client.waitFor("state", value => isRecord(value.state) && value.state.isSettled === true, working);
	for (const message of client.msgs.slice(working)) {
		if (message.t === "meta") assert.equal(message.meta.status, "working");
		if (message.t === "event") {
			assert.notEqual(message.ev.type, "session_settled");
			if (message.ev.type === "prompt_result") assert.equal(message.ev.sessionSettled, false);
		}
	}
	const release = client.mark();
	assert.equal((await client.rpc({ id: "release", type: "get_test_release_prompt" })).success, true);
	await client.event("agent_start", () => true, release);
	await client.waitFor("meta", value => value.meta.status === "idle", release);
});

test("an idle state reply sampled before a newer admitted prompt cannot settle it", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	assert.equal((await client.rpc({ id: "hold-state", type: "get_test_hold_state" })).success, true);
	const reads = h.fakeCommands("get_state").length;
	await client.rpc({ id: "refresh", type: "get_test_emit", frames: [{ type: "session_info_update" }] });
	await until(() => h.fakeCommands("get_state").length > reads, "idle state request held by OMP");

	const from = client.mark();
	const ack = await client.rpc({ id: "newer", type: "prompt", message: "slow 4000" });
	assert.equal(ack.success, true);
	await client.event("agent_start", () => true, from);
	assert.equal((await client.rpc({ id: "release-state", type: "get_test_release_state" })).success, true);
	await client.waitFor("state", value => isRecord(value.state) && value.state.isStreaming === true, from);
	assert.ok(client.msgs.slice(from).every(message => message.t !== "state" || !isRecord(message.state) || message.state.isSettled !== true));
	assert.equal(client.status(), "working");
});

test("host clears the yielded phase on lifecycle transitions without reviving it on pending-work refreshes", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	const pending = { isSettled: false, hasPendingAsyncWork: true };
	const yieldFrame = { type: "agent_end", isTerminal: false, yielded: true, awaitingAsyncWork: true };
	for (const frame of [
		{ type: "agent_start" },
		{ type: "agent_end", isTerminal: true, yielded: true },
		{ type: "prompt_result", sessionSettled: true },
	]) {
		const start = client.mark();
		await client.rpc({ id: "yield", type: "test_emit", state: pending, frames: [{ type: "agent_start" }, yieldFrame] });
		await client.waitFor("meta", value => value.meta.awaitingAsyncWork === true, start);
		const from = client.mark();
		await client.rpc({ id: "transition", type: "test_emit", state: { sessionName: `After ${frame.type}` }, frames: [frame] });
		const cleared = client.msgs.slice(from).find(value => value.t === "meta" && value.meta.awaitingAsyncWork === undefined);
		assert.ok(cleared?.t === "meta", `${frame.type} publishes the phase change immediately`);
		assert.equal(cleared.meta.status, frame.type === "prompt_result" ? "idle" : "working");
		await client.waitFor("state", value => isRecord(value.state) && value.state.sessionName === `After ${frame.type}`, from);
		const { snapshot } = await h.connect();
		assert.equal(snapshot.meta.status, "working", "the pending-work snapshot still controls logical status");
		assert.equal(snapshot.meta.awaitingAsyncWork, undefined, `${frame.type} phase must not revive`);
	}
});

test("host clears the yielded phase on state settlement, conversation change, and stop", async t => {
	const h = await launch(t);
	const { client, snapshot: initial } = await h.connect();
	async function pause() {
		const from = client.mark();
		await client.rpc({ id: "yield", type: "test_emit", state: { isSettled: false, hasPendingAsyncWork: true }, frames: [
			{ type: "agent_start" },
			{ type: "agent_end", isTerminal: false, yielded: true, awaitingAsyncWork: true },
		] });
		await client.waitFor("meta", value => value.meta.awaitingAsyncWork === true, from);
	}
	await pause();
	const settleFrom = client.mark();
	await client.rpc({ id: "settled-state", type: "test_emit", state: { isSettled: true, hasPendingAsyncWork: false } });
	const settled = await client.waitFor("meta", value => value.meta.status === "idle", settleFrom);
	assert.equal(settled.meta.awaitingAsyncWork, undefined);

	await pause();
	const switchFrom = client.mark();
	assert.equal((await client.rpc({ id: "new-session", type: "new_session" })).success, true);
	await client.waitFor("reset", reset => reset.conversationId !== initial.conversationId, switchFrom);
	const { snapshot } = await h.connect();
	assert.notEqual(snapshot.conversationId, initial.conversationId);
	assert.equal(snapshot.meta.awaitingAsyncWork, undefined);

	await pause();
	const stopFrom = client.mark();
	client.send({ t: "stop" });
	const stopped = await client.waitFor("meta", value => value.meta.status === "stopped", stopFrom);
	assert.equal(stopped.meta.awaitingAsyncWork, undefined);
});

test("host ready negotiates protocol v2 and reassembles complete multi-frame messages", async t => {
	const h = await launch(t);
	const { client, snapshot: initial } = await h.connect();
	assert.equal(initial.meta.status, "idle");
	assert.deepEqual(h.fakeCommands("negotiate_protocol").map(value => value.protocolVersion), [2]);
	assert.deepEqual(h.fakeCommands("set_subagent_subscription").map(value => value.level), ["events"]);
	assert.ok(isRecord(initial.state));
	assert.equal(initial.state.supportsBashExcludeFromContext, true);
	const content = "完整 output ".repeat(150_000);
	await client.rpc({ id: "large", type: "test_emit", largeContent: 150_000 });
	const { snapshot } = await h.connect();
	assert.ok(snapshot.messages.some(value => isRecord(value) && value.content === content));
});

test("host rpc_frame_error fails transport visibly and stops the child instead of claiming complete delivery", async t => {
	const h = await launch(t);
	const { client, snapshot } = await h.connect();
	const from = client.mark();
	client.send({ t: "rpc", cmd: { id: "lost", type: "test_emit", frames: [{ type: "rpc_frame_error", originalType: "message_update", error: "upstream output exceeded negotiated limits" }] } });
	await client.event("notice", event => String(event.message).includes("lost event"), from);
	await client.waitFor("meta", value => value.meta.status === "stopped", from);
	await until(() => !alive(snapshot.meta.ompPid), "child stopped after explicit data loss");
	assert.match(h.meta().exitReason ?? "", /transport failed.*lost event/);
});

test("host btw_delta targets latest follow-up and preserves opening answer across reconnect", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	await client.rpc({ id: "follow-up", type: "test_emit", frames: [
		{ type: "btw_record", record: { id: "topic", question: "Original", answer: "Original answer", status: "complete", followUps: [{ question: "Follow-up", answer: "", status: "running" }] } },
		{ type: "btw_delta", recordId: "topic", delta: "complete follow-up answer" },
	] });
	const { snapshot } = await h.connect();
	const message = snapshot.messages.find(value => isRecord(value) && value.role === "sideQuestion");
	assert.ok(isRecord(message) && isRecord(message.record));
	assert.equal(message.record.answer, "Original answer");
	assert.deepEqual(message.record.followUps, [{ question: "Follow-up", answer: "complete follow-up answer", status: "running" }]);
});

for (const type of ["host_tool_call", "host_tool_cancel", "host_uri_request", "host_uri_cancel"] as const) {
	test(`host Plan mode ${type} sends explicit error control reply without dispatching a tool`, async t => {
		const h = await launch(t);
		const { client } = await h.connect();
		client.send({ t: "mode", mode: "plan" });
		await client.waitFor("meta", value => value.meta.permissionMode === "plan" && value.meta.permissionState?.status === "ready");
		await client.rpc({ id: "emit", type: "get_test_emit", frames: [{ type, id: "request", targetId: "target", toolName: "missing", toolCallId: "call", arguments: {}, operation: "read", url: "missing://resource" }] });
		const command = type.startsWith("host_tool") ? "host_tool_result" : "host_uri_result";
		const result = await until(() => h.fakeCommands(command).find(value => value.id === (type.endsWith("cancel") ? "target" : "request")), "explicit unsupported response in Plan mode");
		assert.equal(result.isError, true);
		assert.equal(h.fakeCommands("set_host_tools").length, 0);
		assert.equal(h.fakeCommands("set_host_uri_schemes").length, 0);
	});
}

for (const type of ["host_tool_call", "host_tool_cancel", "host_uri_request", "host_uri_cancel"] as const) {
	test(`host preack Plan mode ${type} replies explicitly before policy initialization`, async t => {
		const home = tempDir(t, "omp-host-request-plan-");
		fs.writeFileSync(path.join(home, "launcher.json"), JSON.stringify({ mode: "plan" }));
		const h = await launch(t, { home, env: { FAKE_OMP_STARTUP_HOST_REQUEST: type } });
		const { snapshot } = await h.connect();
		assert.equal(snapshot.meta.permissionMode, "plan");
		const command = type.startsWith("host_tool") ? "host_tool_result" : "host_uri_result";
		const result = await until(() => h.fakeCommands(command).find(value => value.id === (type.endsWith("cancel") ? "startup-target" : "startup-request")), "startup unsupported error response");
		assert.equal(result.isError, true);
		assert.equal(h.fakeCommands("set_host_tools").length, 0);
		assert.equal(h.fakeCommands("set_host_uri_schemes").length, 0);
	});
}

test("host transition callback replies immediately and retains its diagnostic in the new conversation", async t => {
	const h = await launch(t, { env: { FAKE_OMP_TRANSITION_HOST_REQUEST: "host_tool_call" } });
	const { client, snapshot: initial } = await h.connect();
	const from = client.mark();
	await client.rpc({ id: "switch", type: "new_session" });
	const reset = await client.waitFor("reset", value => value.conversationId !== initial.conversationId, from);
	assert.ok(reset.messages.some(value => isRecord(value) && value.role === "notice" && String(value.message).includes("Unsupported host_tool_call")));
	const result = await until(() => h.fakeCommands("host_tool_result").find(value => value.id === "transition-request"), "immediate unsupported control reply");
	assert.equal(result.isError, true);
	const { snapshot } = await h.connect();
	assert.ok(snapshot.messages.some(value => isRecord(value) && value.role === "notice" && String(value.message).includes("Unsupported host_tool_call")));
});

test("host ignores and leaves an existing Pilot output journal untouched", async t => {
	const h = await launch(t);
	const { client, snapshot: initial } = await h.connect();
	await until(() => h.meta().ompSessionFile, "OMP session file");
	client.send({ t: "stop" });
	await client.waitFor("meta", value => value.meta.status === "stopped");
	await until(() => !alive(initial.meta.pid) && !alive(initial.meta.ompPid), "old host and child stopped");
	assert.ok(initial.conversationId);
	const journal = path.join(h.dir, "output-journal.jsonl");
	const notice = "Legacy journal-only warning";
	const legacy = [JSON.stringify({ sessionId: initial.conversationId, frame: { type: "notice", level: "warning", message: notice } }), ""].join("\n");
	fs.writeFileSync(journal, legacy);
	await h.start();
	const { client: reopened, snapshot } = await h.connect();
	assert.equal(snapshot.conversationId, initial.conversationId);
	assert.ok(!snapshot.messages.filter(isRecord).some(row => row.message === notice));
	await reopened.rpc({ id: "live-output", type: "test_emit", frames: [{ type: "notice", level: "info", message: "New live notice" }] });
	assert.equal(fs.readFileSync(journal, "utf8"), legacy);
});

test("host voice history updates stable running records and keeps separate conversations on reconnect", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	await client.rpc({ id: "voice", type: "test_emit", frames: [
		{ type: "live_phase", sessionId: "first", phase: "listening" },
		{ type: "live_transcript", sessionId: "first", role: "user", turn: 1, text: "preview", final: false },
		{ type: "live_transcript", sessionId: "first", role: "user", turn: 1, text: "complete user transcript", final: true },
		{ type: "live_transcript", sessionId: "first", role: "assistant", turn: 1, text: "complete assistant transcript", final: true },
		{ type: "live_end", sessionId: "first", error: "microphone disconnected" },
		{ type: "live_phase", sessionId: "second", phase: "listening" },
		{ type: "live_transcript", sessionId: "second", role: "user", turn: 1, text: "second conversation partial", final: false },
		{ type: "live_phase", sessionId: "second", phase: "muted" },
		{ type: "dictation_state", captureId: "dictation-one", state: "recording" },
		{ type: "dictation_transcript", captureId: "dictation-one", text: "complete dictated text", final: true },
		{ type: "dictation_end", captureId: "dictation-one", text: "complete dictated text" },
	] });
	const { client: observer, snapshot: running } = await h.connect();
	assert.equal(running.presentation.voicePhase, "muted");
	const records = running.messages.filter(isRecord).filter(message => message.customType === "pilot-voice");
	assert.equal(records.length, 2);
	assert.ok(isRecord(records[0].record));
	assert.deepEqual(records[0].record.turns, [{ role: "user", turn: 1, text: "complete user transcript", final: true }, { role: "assistant", turn: 1, text: "complete assistant transcript", final: true }]);
	assert.equal(records[0].record.status, "error");
	assert.ok(String(records[0].content).includes("microphone disconnected"));
	assert.ok(isRecord(records[1].record) && records[1].record.status === "running");
	assert.ok(!running.runtimeEvents?.some(event => event.type.startsWith("live_") || event.type.startsWith("dictation_")));
	assert.ok(!JSON.stringify(running.messages).includes("complete dictated text"));
	await observer.close();
	await client.rpc({ id: "end-while-detached", type: "test_emit", frames: [{ type: "live_end", sessionId: "second" }] });
	const { snapshot: afterEnd } = await h.connect();
	assert.equal(afterEnd.presentation.voicePhase, null);
	const lastRecord = afterEnd.messages.filter(isRecord).filter(message => message.customType === "pilot-voice").at(-1)?.record;
	assert.ok(isRecord(lastRecord) && lastRecord.status === "completed");
});

for (const mode of ["alsa-with-end", "alsa-without-end"] as const) {
	test(`host normalizes ${mode} voice startup failure once and keeps retry live`, async t => {
		const h = await launch(t);
		const { client } = await h.connect();
		fs.writeFileSync(path.join(h.cwd, ".fake-omp-live-failure"), `${mode}\n`);
		const from = client.mark();
		const failed = await client.rpc({ id: `voice-fail-${mode}`, type: "live_start" });
		assert.equal(failed.success, false);
		assert.equal(failed.voiceFailureReported, true);
		assert.match(String(failed.error), /ALSA: cannot open default audio device/);
		const failureEvents = client.msgs.slice(from).flatMap(message => message.t === "event" ? [message.ev] : []);
		assert.equal(failureEvents.filter(event => event.type === "live_end").length, 1);
		const { snapshot } = await h.connect();
		const failedRecords = snapshot.messages.filter(isRecord).filter(message => message.customType === "pilot-voice");
		assert.equal(failedRecords.length, 1);
		assert.ok(isRecord(failedRecords[0].record) && failedRecords[0].record.status === "error");
		assert.match(String(failedRecords[0].content), /Check that an audio input device is available where OMP is running, then retry\./);

		const retryFrom = client.mark();
		const retry = await client.rpc({ id: `voice-retry-${mode}`, type: "live_start" });
		assert.equal(retry.success, true);
		await client.event("live_phase", event => event.phase === "listening", retryFrom);
		assert.equal(client.msgs.slice(retryFrom).filter(message => message.t === "event" && message.ev.type === "live_end").length, 0);
		const alreadyActive = await client.rpc({ id: `voice-already-active-${mode}`, type: "live_start" });
		assert.equal(alreadyActive.success, false);
		assert.match(String(alreadyActive.error), /already active/i);
		const mute = await client.rpc({ id: `voice-mute-${mode}`, type: "live_mute", muted: true });
		assert.equal(mute.success, true);
		const stopped = await client.rpc({ id: `voice-stop-${mode}`, type: "live_stop" });
		assert.equal(stopped.success, true);
		const { snapshot: ended } = await h.connect();
		const records = ended.messages.filter(isRecord).filter(message => message.customType === "pilot-voice");
		assert.equal(records.length, 2);
		assert.ok(isRecord(records[0].record) && records[0].record.status === "error");
		assert.ok(isRecord(records[1].record) && records[1].record.status === "completed");
	});
}

test("host extension notifications retain severity formatting and distinct request identities without raw duplicates", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	const from = client.mark();
	const notification = { type: "extension_ui_request", method: "notify", id: "warning", notifyType: "warning", message: "**Important complete notification**", markdown: true, source: "review-extension" };
	await client.rpc({ id: "notify", type: "test_emit", frames: [notification, notification, { ...notification, id: "other-warning" }, { ...notification, id: "info", notifyType: "info" }, { ...notification, id: "error", notifyType: "error" }] });
	const delivered = client.msgs.slice(from).flatMap(message => message.t === "event" ? [message.ev] : []);
	assert.equal(delivered.filter(event => event.type === "notice").length, 4);
	assert.equal(delivered.filter(event => event.type === "extension_ui_request" && event.method === "notify").length, 0);
	const { snapshot } = await h.connect();
	const notices = snapshot.messages.filter(isRecord).filter(message => message.role === "notice");
	assert.equal(notices.length, 4);
	assert.deepEqual(notices.map(message => message.level), ["warning", "warning", "info", "error"]);
	assert.ok(notices.every(message => message.source === "review-extension" && message.markdown === true && message.message === notification.message));
	assert.equal(new Set(notices.map(message => message.messageId)).size, 4);
});

test("host question history retains complete pending request and correlated answers but never secret prefill or answers", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	const prefill = "complete prefill ".repeat(200);
	const answer = "complete nonsecret answer ".repeat(200);
	await client.rpc({ id: "questions", type: "test_emit", frames: [
		{ type: "extension_ui_request", id: "editor-history", method: "editor", title: "Edit question", prefill },
		{ type: "extension_ui_request", id: "ask-history", method: "ask", title: "Choose", questions: [{ id: "choice", question: "Complete question", header: "Topic", multi: true, recommended: 0, options: [{ label: "A", description: "Complete option description", preview: "Complete preview" }, { label: "B" }] }] },
		{ type: "extension_ui_request", id: "secret-history", method: "input", title: "Credential", secret: true, prefill: "secret-prefill-unique", options: ["secret-option-unique"] },
	] });
	const { snapshot: pending } = await h.connect();
	const initialQuestions = pending.messages.filter(isRecord).filter(message => message.customType === "pilot-question");
	assert.equal(initialQuestions.length, 3);
	assert.ok(String(initialQuestions[0].content).includes(prefill));
	assert.ok(String(initialQuestions[1].content).includes("Complete preview"));
	client.send({ t: "ui_response", res: { id: "editor-history", value: answer } });
	client.send({ t: "ui_response", res: { id: "ask-history", answers: [{ id: "choice", selectedOptions: ["A", "B"], customInput: "complete custom answer" }] } });
	client.send({ t: "ui_response", res: { id: "secret-history", value: "secret-answer-unique" } });
	await until(() => h.fakeCommands("extension_ui_response").length === 3, "three correlated answers");
	const { snapshot } = await h.connect();
	const questions = snapshot.messages.filter(isRecord).filter(message => message.customType === "pilot-question");
	assert.equal(questions.length, 3);
	assert.deepEqual(questions.map(message => message.messageId), initialQuestions.map(message => message.messageId));
	assert.ok(isRecord(questions[0].record) && questions[0].record.answer === answer && questions[0].record.status === "resolved");
	assert.ok(String(questions[1].content).includes("complete custom answer"));
	assert.ok(isRecord(questions[2].record) && questions[2].record.redacted === true && questions[2].record.status === "resolved");
	assert.deepEqual(snapshot.pendingUi, []);
	for (const secret of ["secret-prefill-unique", "secret-option-unique", "secret-answer-unique"]) {
		assert.ok(!JSON.stringify(snapshot.messages).includes(secret));
	}
	assert.deepEqual(h.fakeCommands("extension_ui_response").map(response => response.id), ["editor-history", "ask-history", "secret-history"]);
});

test("host question outcomes distinguish user cancel explicit timeout and extension withdrawal without inventing timeout reasons", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	await client.rpc({ id: "questions", type: "test_emit", frames: [
		...(["user-cancel", "timed", "withdrawn", "unknown"] as const).map(id => ({ type: "extension_ui_request", id, method: "input", title: id, timeout: 1 })),
		{ type: "extension_ui_request", id: "cancel-timeout", method: "cancel", targetId: "timed", reason: "timeout" },
		{ type: "extension_ui_request", id: "cancel-withdrawn", method: "cancel", targetId: "withdrawn", reason: "extension" },
		{ type: "extension_ui_request", id: "cancel-unknown", method: "cancel", targetId: "unknown" },
	] });
	client.send({ t: "ui_response", res: { id: "user-cancel", cancelled: true } });
	await until(() => h.fakeCommands("extension_ui_response").length === 1, "user cancellation forwarded");
	const { snapshot } = await h.connect();
	const records = snapshot.messages.filter(isRecord).filter(message => message.customType === "pilot-question").map(message => message.record).filter(isRecord);
	assert.deepEqual(records.map(record => [record.id, record.status]), [["user-cancel", "cancelled"], ["timed", "timed-out"], ["withdrawn", "withdrawn"], ["unknown", "withdrawn"]]);
	assert.deepEqual(snapshot.pendingUi, []);
});

test("host restart does not restore Pilot-only voice and question rows or revive dialogs", async t => {
	const h = await launch(t);
	const { client, snapshot: initial } = await h.connect();
	await until(() => h.meta().ompSessionFile, "durable session metadata");
	await client.rpc({ id: "unfinished", type: "test_emit", frames: [
		{ type: "live_transcript", role: "assistant", turn: 2, text: "unfinished full prefix", final: false },
		{ type: "extension_ui_request", id: "unfinished-question", method: "editor", title: "Unfinished", prefill: "full nonsecret prefill" },
	] });
	const { snapshot: live } = await h.connect();
	assert.deepEqual(live.pendingUi.map(request => request.id), ["unfinished-question"]);
	assert.ok(live.messages.filter(isRecord).some(row => row.customType === "pilot-voice"));
	assert.ok(live.messages.filter(isRecord).some(row => row.customType === "pilot-question"));
	process.kill(initial.meta.pid, "SIGKILL");
	if (initial.meta.ompPid && alive(initial.meta.ompPid)) process.kill(initial.meta.ompPid, "SIGKILL");
	await until(() => !alive(initial.meta.pid) && !alive(initial.meta.ompPid), "killed host and child");
	await h.start();
	const { snapshot } = await h.connect();
	assert.ok(!snapshot.messages.filter(isRecord).some(row => row.customType === "pilot-voice" || row.customType === "pilot-question"));
	assert.deepEqual(snapshot.pendingUi, []);
	assert.equal(h.fakeCommands("extension_ui_response").length, 0);
});

test("host question send failure records failed outcome rather than retaining an undelivered answer", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	await client.rpc({ id: "question", type: "test_emit", frames: [{ type: "extension_ui_request", id: "too-large-answer", method: "editor", title: "Large answer" }] });
	const answer = "undelivered-value ".repeat(100_000);
	const from = client.mark();
	client.send({ t: "ui_response", res: { id: "too-large-answer", value: answer } });
	await client.waitFor("meta", value => value.meta.status === "stopped", from);
	const reset = await client.waitFor("reset", () => true, from);
	const question = reset.messages.filter(isRecord).find(message => message.customType === "pilot-question");
	assert.ok(question && isRecord(question.record));
	assert.equal(question.record.status, "failed");
	assert.equal(question.record.answer, undefined);
	assert.ok(!String(question.content).includes("undelivered-value"));
	assert.equal(h.fakeCommands("extension_ui_response").length, 0);
});

test("host dictation failure retains only one actionable notice and never the unsent draft", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	const from = client.mark();
	await client.rpc({ id: "dictation-error", type: "test_emit", frames: [
		{ type: "dictation_state", captureId: "capture", state: "recording" },
		{ type: "dictation_transcript", captureId: "capture", text: "private unsent dictated draft" },
		{ type: "dictation_state", captureId: "capture", state: "error", error: "Complete microphone failure", text: "private unsent dictated draft" },
		{ type: "dictation_end", captureId: "capture", error: "Complete microphone failure", text: "private unsent dictated draft" },
	] });
	const { snapshot } = await h.connect();
	const notices = snapshot.messages.filter(isRecord).filter(message => message.source === "dictation");
	assert.equal(notices.length, 1);
	assert.equal(notices[0].message, "Complete microphone failure");
	assert.equal(notices[0].level, "error");
	assert.ok(!JSON.stringify(snapshot.messages).includes("private unsent dictated draft"));
	const normalized = client.msgs.slice(from).filter(message => message.t === "event" && message.ev.type === "notice" && message.ev.source === "dictation");
	assert.equal(normalized.length, 1);
});

test("host asynchronous input-pipe failure never records an undelivered question answer as resolved", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	await client.rpc({ id: "question", type: "test_emit", frames: [{ type: "extension_ui_request", id: "async-failure", method: "editor", title: "Async delivery" }] });
	await client.rpc({ id: "close-input", type: "test_close_input" });
	await client.event("notice", event => event.message === "Fake input pipe closed");
	const from = client.mark();
	client.send({ t: "ui_response", res: { id: "async-failure", value: "never-delivered-answer" } });
	const stopped = await client.waitFor("meta", value => value.meta.status === "stopped", from);
	assert.match(stopped.meta.exitReason ?? "", /^OMP transport failed: stdin error: /);
	assert.equal(h.meta().exitReason, stopped.meta.exitReason);
	const reset = await client.waitFor("reset", () => true, from);
	const question = reset.messages.filter(isRecord).find(message => message.customType === "pilot-question");
	assert.ok(question && isRecord(question.record));
	assert.equal(question.record.status, "failed");
	assert.equal(question.record.answer, undefined);
	assert.ok(!client.msgs.slice(from).some(message => message.t === "event" && message.ev.type === "message_end" && isRecord(message.ev.message) && isRecord(message.ev.message.record) && message.ev.message.record.status === "resolved"));
	assert.equal(h.fakeCommands("extension_ui_response").length, 0);
});

test("host startup recovers BTW sidecar records oldest first and declares unavailable history nonfatally", async t => {
	const older = { id: "older", question: "Old", answer: "Old answer", status: "complete", createdAt: 1 };
	const newer = { id: "newer", question: "New", answer: "New answer", status: "complete", createdAt: 2 };
	const h = await launch(t, { env: { FAKE_OMP_BTW_HISTORY: JSON.stringify([newer, older]) } });
	const { snapshot } = await h.connect();
	assert.deepEqual(snapshot.messages.filter(isRecord).filter(message => message.role === "sideQuestion").map(message => message.record), [older, newer]);
	const unavailable = await launch(t, { env: { FAKE_OMP_BTW_UNAVAILABLE: "1" } });
	const restored = await unavailable.connect();
	assert.ok(isRecord(restored.snapshot.state));
	assert.match(String(restored.snapshot.state.btwHistoryUnavailable), /unavailable/);
	assert.equal((await restored.client.rpc({ id: "still-ready", type: "get_state" })).success, true);
});

test("host BTW history race restores unseen prior turns without duplicating active live prefix", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	const root = { id: "raced", question: "Root", answer: "Root answer", status: "complete", createdAt: 1 };
	const active = { question: "Active", answer: "live ", status: "running", createdAt: 3 };
	await client.rpc({ id: "active-topic", type: "test_emit", frames: [{ type: "btw_record", record: { ...root, followUps: [active] } }] });
	await client.rpc({ id: "history-race", type: "test_btw_history", records: [{ ...root, followUps: [{ question: "Earlier", answer: "Earlier answer", status: "complete", createdAt: 2 }, { ...active, answer: "stale" }] }], frames: [{ type: "btw_delta", recordId: "raced", delta: "suffix" }] });
	const from = client.mark();
	await client.rpc({ id: "refresh-history", type: "test_emit", frames: [{ type: "auto_compaction_end", result: { summary: "refresh" } }] });
	await client.waitFor("reset", () => true, from);
	const { snapshot } = await h.connect();
	const row = snapshot.messages.filter(isRecord).find(message => message.role === "sideQuestion");
	assert.ok(row && isRecord(row.record));
	assert.deepEqual(row.record.followUps, [{ question: "Earlier", answer: "Earlier answer", status: "complete", createdAt: 2 }, { ...active, answer: "live suffix" }]);
});

test("host delayed BTW recovery cannot cross A-B-A binding generations", async t => {
	const h = await launch(t);
	const { client, snapshot: initial } = await h.connect();
	const sessionA = initial.conversationId!;
	const sessionAFile = await until(() => h.meta().ompSessionFile, "original session file");
	await client.rpc({ id: "hold-old-A", type: "test_btw_history", hold: true, records: [{ id: "obsolete", question: "Obsolete A", answer: "must not return", status: "complete" }] });
	const before = h.fakeCommands("get_btw_history").length;
	await client.rpc({ id: "old-A-refresh", type: "test_emit", frames: [{ type: "auto_compaction_end", result: { summary: "refresh" } }] });
	await until(() => h.fakeCommands("get_btw_history").length > before, "held A history request");
	await client.rpc({ id: "new-history", type: "test_btw_history", records: [] });
	let from = client.mark();
	assert.equal((await client.rpc({ id: "bind-B", type: "new_session" })).success, true);
	const boundB = await client.waitFor("reset", message => message.conversationId !== sessionA, from);
	assert.ok(boundB.conversationId && boundB.conversationId !== sessionA);
	from = client.mark();
	assert.equal((await client.rpc({ id: "bind-A", type: "switch_session", sessionPath: sessionAFile })).success, true);
	await client.waitFor("reset", message => message.conversationId === sessionA, from);
	await client.rpc({ id: "release-old-A", type: "test_release_btw_history" });
	const { snapshot } = await h.connect();
	assert.equal(snapshot.conversationId, sessionA);
	assert.ok(!JSON.stringify(snapshot.messages).includes("must not return"));
});

test("host native ID-less voice reload retains prefix until later end and keeps recordings separate", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	await client.rpc({ id: "native-voice", type: "test_emit", frames: [{ type: "live_phase", phase: "connecting" }, { type: "live_transcript", role: "user", turn: 1, text: "Before panel reload", final: false }] });
	const before = await h.connect();
	await client.rpc({ id: "native-end", type: "test_emit", frames: [{ type: "live_end" }, { type: "live_phase", phase: "connecting" }, { type: "live_transcript", role: "user", turn: 1, text: "Second recording", final: true }, { type: "live_end" }] });
	const after = await h.connect();
	const previous = before.snapshot.messages.filter(isRecord).find(message => message.customType === "pilot-voice");
	const voices = after.snapshot.messages.filter(isRecord).filter(message => message.customType === "pilot-voice");
	assert.equal(voices.length, 2);
	assert.equal(voices[0].messageId, previous?.messageId);
	assert.ok(String(voices[0].content).includes("Before panel reload"));
	assert.ok(String(voices[1].content).includes("Second recording"));
});

test("host post-invocation async output remains retained without restoring a running tool", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	const complete = { content: [{ type: "text", text: "All background output" }], details: { async: { jobId: "job", state: "completed" }, diagnostics: "settled" } };
	await client.rpc({ id: "background-settlement", type: "test_emit", frames: [
		{ type: "tool_execution_end", toolCallId: "job-call", result: { content: "started", details: { async: { jobId: "job", state: "running" } } } },
		{ type: "tool_execution_update", toolCallId: "job-call", partialResult: complete },
		{ type: "tool_execution_update", toolCallId: "job-call", partialResult: { content: "stale ordinary" } },
	] });
	const { snapshot } = await h.connect();
	assert.deepEqual(snapshot.runningTools, []);
	assert.deepEqual(snapshot.runtimeEvents?.find(event => event.type === "tool_execution_update" && event.toolCallId === "job-call")?.partialResult, complete);
});

test("host background settlement retains completed output after ordinary pre-return progress", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	const settled = { content: "complete async output", details: { async: { jobId: "progress-job", state: "completed" }, diagnostics: "complete async diagnostics" } };
	await client.rpc({ id: "progress-before-background", type: "test_emit", frames: [
		{ type: "tool_execution_update", toolCallId: "progress-call", partialResult: { content: "ordinary progress" } },
		{ type: "tool_execution_end", toolCallId: "progress-call", result: { content: "started", details: { async: { jobId: "progress-job", state: "running" } } } },
		{ type: "tool_execution_update", toolCallId: "progress-call", partialResult: settled },
	] });
	const { snapshot } = await h.connect();
	assert.deepEqual(snapshot.runningTools, []);
	assert.deepEqual(snapshot.runtimeEvents?.find(event => event.type === "tool_execution_update" && event.toolCallId === "progress-call")?.partialResult, settled);
});

test("host rejects wrong-job tool result messages before reconnect snapshot", async t => {
	const h = await launch(t);
	const { client } = await h.connect();
	await client.rpc({ id: "wrong-job-message", type: "test_emit", frames: [
		{ type: "tool_execution_end", toolCallId: "owned-call", result: { details: { async: { jobId: "owned-job", state: "running" } } } },
		{ type: "message_end", messageId: "wrong-job", message: { role: "toolResult", toolCallId: "owned-call", content: "Wrong job must not poison invocation", isError: true, details: { async: { jobId: "other-job", state: "completed" } } } },
	] });
	const { snapshot } = await h.connect();
	assert.ok(!JSON.stringify(snapshot.messages).includes("Wrong job must not poison invocation"));
	assert.deepEqual(snapshot.runningTools, []);
});
