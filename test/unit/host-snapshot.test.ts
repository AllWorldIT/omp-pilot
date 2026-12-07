// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { HostSnapshot } from "../../src/ext/host-snapshot";
import { HOST_PROTOCOL_VERSION, type HostToClient, type OmpFrame } from "../../src/shared/protocol";
import { mergeBtwHistory, mergeRetainedHistory, reduceBtwRecord, revalidateTreeLeafAfterAppend, RuntimeEventStore } from "../../src/shared/host-events";
import { getScaleWork, setScaleWorkEnabled } from "../../src/shared/scale-stats";
import { projectRawVoiceHistory, TranscriptOutput } from "../../src/shared/transcript-output";
import { subagentTranscript } from "../../src/shared/subagent-transcript";
import { matchesAssistantRetry, retryStatus } from "../../src/shared/assistant-retry";

function initial(): Extract<HostToClient, { t: "snapshot" }> {
	return { t: "snapshot", protocolVersion: HOST_PROTOCOL_VERSION, meta: { id: "session", cwd: "/project", title: "Session", status: "starting", pid: 1, socket: "socket", createdAt: 0, updatedAt: 0, changedFiles: 0 }, messages: [], inflight: null, runningTools: [], pendingUi: [], state: null, commands: [], changes: [], queue: null, presentation: { statuses: {}, widgets: {} }, subagents: [] };
}

test("retained tree markers revalidate temporal identity when a later row collides", () => {
	const entryId = "selected-entry";
	const messageId = "assistant:42";
	const mirror = new HostSnapshot();
	const snapshot = initial();
	snapshot.meta.activeTreeEntry = { entryId, messageId };
	snapshot.messages = [{ role: "assistant", timestamp: 42, content: "selected older row", pilotTreeEntryId: entryId }];
	mirror.accept(snapshot);
	mirror.accept({ t: "event", ev: { type: "message_end", messageId: "later-message", message: { role: "assistant", timestamp: 42, content: "different row with a colliding timestamp" } } });
	const messages = mirror.current?.messages;
	assert.ok(messages);
	assert.equal(messages.length, 2);
	const activeTreeEntry = mirror.current?.meta.activeTreeEntry;
	assert.ok(activeTreeEntry);
	const placement = revalidateTreeLeafAfterAppend(messages, activeTreeEntry, messageId, messages[1]);
	assert.ok(placement);
	assert.equal(placement.index, 0, "the already-stamped row remains known despite a later collision");
	assert.deepEqual(placement.activeTreeEntry, { entryId }, "ambiguous temporal fallback is withheld while the journal entry ID stays verified");
	assert.equal((messages[0] as Record<string, unknown>).pilotTreeEntryId, entryId);
	assert.equal((messages[1] as Record<string, unknown>).pilotTreeEntryId, undefined);
	const current = mirror.current;
	assert.ok(current);
	mirror.accept({ t: "meta", meta: { ...current.meta, activeTreeEntry: placement.activeTreeEntry } });
	assert.deepEqual(mirror.current?.meta.activeTreeEntry, { entryId });
});

test("assistant retry helper matches exact visible failed diagnostics and formats status without its diagnostic", () => {
	const failed = { role: "assistant", stopReason: "error", errorMessage: "rate limited", errorId: "provider-class", content: [{ type: "text", text: "partial" }] };
	assert.equal(retryStatus({ attempt: 2, maxAttempts: 4, delayMs: 1500, errorMessage: "rate limited" }), "Retrying (2/4) in 1.5s");
	assert.equal(matchesAssistantRetry(failed, { errorMessage: "rate limited", errorId: "provider-class" }), true);
	assert.equal(matchesAssistantRetry(failed, { errorMessage: "different", errorId: "provider-class" }), false);
	assert.equal(matchesAssistantRetry(failed, { errorMessage: "rate limited", errorId: "different-class" }), false);
	assert.equal(matchesAssistantRetry(failed, { errorMessage: "rate limited" }), true);
	assert.equal(matchesAssistantRetry({ ...failed, errorMessage: "" }, { errorMessage: "" }), false);
	assert.equal(matchesAssistantRetry({ ...failed, display: false }, { errorMessage: "rate limited" }), false);
	assert.equal(matchesAssistantRetry({ ...failed, stopReason: "stop" }, { errorMessage: "rate limited" }), false);
});

test("unpaged host mirror links only the named failed assistant and retains the annotation for a fresh panel", () => {
	const failed = { role: "assistant", stopReason: "error", errorMessage: "rate limited", errorId: "provider-class", content: [{ type: "text", text: "partial" }], messageId: "root:failed" };
	const mirror = new HostSnapshot();
	const snapshot = initial();
	snapshot.messages = [failed];
	mirror.accept(snapshot);
	mirror.accept({ t: "event", ev: { type: "auto_retry_start", attempt: 2, maxAttempts: 4, delayMs: 1500, errorMessage: "rate limited", errorId: "provider-class", pilotRetryMessageId: "root:failed" } });
	assert.deepEqual(mirror.current?.messages[0], { ...failed, pilotRetryStatus: "Retrying (2/4) in 1.5s" });
	const freshPanel = new HostSnapshot();
	freshPanel.accept(mirror.current!);
	assert.equal((freshPanel.current?.messages[0] as Record<string, unknown>).pilotRetryStatus, "Retrying (2/4) in 1.5s");
	const unlinked = new HostSnapshot();
	const other = initial();
	other.messages = [failed];
	unlinked.accept(other);
	unlinked.accept({ t: "event", ev: { type: "auto_retry_start", attempt: 2, maxAttempts: 4, delayMs: 1500, errorMessage: "rate limited", errorId: "different-class", pilotRetryMessageId: "root:failed" } });
	assert.equal((unlinked.current?.messages[0] as Record<string, unknown>).pilotRetryStatus, undefined);
});

test("late-ready panels receive completed transcript, inflight and tool progress without resurrecting ended work", () => {
	const mirror = new HostSnapshot();
	mirror.accept(initial());
	mirror.accept({ t: "event", ev: { type: "message_start", messageId: "first", message: { role: "assistant", content: "partial" } } });
	mirror.accept({ t: "event", ev: { type: "message_end", messageId: "first", message: { role: "assistant", content: "complete" } } });
	mirror.accept({ t: "event", ev: { type: "tool_execution_start", toolCallId: "old", toolName: "read", args: {} } });
	mirror.accept({ t: "event", ev: { type: "tool_execution_end", toolCallId: "old" } });
	mirror.accept({ t: "event", ev: { type: "message_update", messageId: "second", message: { role: "assistant", content: "current" } } });
	mirror.accept({ t: "event", ev: { type: "tool_execution_start", toolCallId: "live", toolName: "bash", args: { command: "work" } } });
	mirror.accept({ t: "event", ev: { type: "tool_execution_update", toolCallId: "live", partialResult: "progress" } });
	assert.deepEqual(mirror.current?.messages, [{ role: "assistant", content: "complete", messageId: "first" }]);
	assert.equal(mirror.current?.inflight?.messageId, "second");
	assert.deepEqual(mirror.current?.runningTools, [{ toolCallId: "live", toolName: "bash", args: { command: "work" }, partialResult: "progress" }]);
});

test("resolved and cancelled startup dialogs are absent from the latest snapshot", () => {
	const mirror = new HostSnapshot();
	const snapshot = initial();
	snapshot.pendingUi = [{ type: "extension_ui_request", id: "resolved", method: "confirm" }];
	mirror.accept(snapshot);
	mirror.accept({ t: "ui_resolved", id: "resolved" });
	mirror.accept({ t: "event", ev: { type: "extension_ui_request", id: "cancelled", method: "input" } });
	mirror.accept({ t: "event", ev: { type: "extension_ui_request", id: "cancel", method: "cancel", targetId: "cancelled" } });
	assert.deepEqual(mirror.current?.pendingUi, []);
	assert.equal(snapshot.pendingUi.length, 1, "mirror does not mutate the transport snapshot");
});

test("paged mirror keeps a bounded attach seed and updates dialog and live controls independently", () => {
	const mirror = new HostSnapshot();
	const page = { generation: 5, watermark: 12, rootCount: 10, offset: 9, before: "older", after: null, anchor: "current", messages: [{ role: "user", content: "tail" }], subagents: [], runtimeEvents: [] };
	mirror.accept({ ...initial(), transcriptPage: page, pendingUi: [{ type: "extension_ui_request", id: "startup", method: "confirm" }] });
	mirror.accept({ t: "event", ev: { type: "message_end", messageId: "receipt", message: { role: "assistant", content: "later" } } });
	mirror.accept({ t: "event", ev: { type: "subagent_lifecycle", payload: { id: "child", status: "started" } } });
	mirror.accept({ t: "event", ev: { type: "message_start", messageId: "live", message: { role: "assistant", content: "live" } } });
	mirror.accept({ t: "event", ev: { type: "extension_ui_request", method: "setStatus", statusKey: "plugin", statusText: "working" } });
	mirror.accept({ t: "ui_resolved", id: "startup" });
	assert.deepEqual(mirror.current?.transcriptPage, page);
	assert.deepEqual(mirror.current?.messages, []);
	assert.deepEqual(mirror.current?.subagents, []);
	assert.deepEqual(mirror.current?.runtimeEvents, []);
	assert.equal(mirror.pendingUi.length, 0);
	assert.equal(mirror.current?.inflight?.messageId, "live");
	assert.equal(mirror.current?.presentation.statuses.plugin, "working");
	mirror.accept({ t: "reset", messages: [], inflight: null, runningTools: [], state: null, presentation: { statuses: {}, widgets: {} }, subagents: [], transcriptPage: { ...page, generation: 6 }, pendingUi: [{ type: "extension_ui_request", id: "replacement", method: "form" }] });
	assert.equal(mirror.transcriptGeneration, 6);
	assert.deepEqual(mirror.pendingUi.map(request => request.id), ["replacement"]);
});

test("mirror retains state, metadata, queue, changes, commands, native presentation and stable subagents", () => {
	const mirror = new HostSnapshot();
	const snapshot = initial();
	mirror.accept(snapshot);
	mirror.accept({ t: "state", state: { isStreaming: true } });
	mirror.accept({ t: "meta", meta: { ...snapshot.meta, title: "Renamed" } });
	mirror.accept({ t: "queue", queue: { tasks: [], autoRun: false } });
	mirror.accept({ t: "change", change: { toolCallId: "edit", toolName: "edit", timestamp: 1, files: [{ path: "/project/a", op: "create", before: null, after: "empty" }] } });
	mirror.accept({ t: "event", ev: { type: "available_commands_update", commands: [{ name: "native", aliases: ["n"] }] } });
	for (const ev of [
		{ type: "extension_ui_request", method: "setStatus", statusKey: "plugin", statusText: "working" },
		{ type: "extension_ui_request", method: "setWidget", widgetKey: "plugin", widgetLines: ["line"], widgetPlacement: "belowEditor" },
		{ type: "extension_ui_request", method: "setTitle", title: "Native title" },
		{ type: "extension_ui_request", id: "revision", method: "set_editor_text", text: "composer" },
		{ type: "subagent_lifecycle", payload: { id: "child", name: "Worker", status: "started" } },
		{ type: "subagent_progress", payload: { progress: { id: "child", status: "completed", output: "done" } } },
	]) mirror.accept({ t: "event", ev });
	assert.equal(mirror.current?.meta.title, "Renamed");
	assert.deepEqual(mirror.current?.state, { isStreaming: true });
	assert.deepEqual(mirror.current?.queue, { tasks: [], autoRun: false });
	assert.equal(mirror.current?.changes[0].toolCallId, "edit");
	assert.deepEqual(mirror.current?.commands, [{ name: "native", aliases: ["n"] }]);
	assert.deepEqual(mirror.current?.presentation, { statuses: { plugin: "working" }, widgets: { plugin: { lines: ["line"], placement: "belowEditor" } }, title: "Native title", composerText: "composer", composerRevision: "revision" });
	assert.equal(mirror.current?.subagents.length, 1);
	const retained = mirror.current?.subagents[0].payload;
	assert.ok(retained && typeof retained === "object" && "progress" in retained && "id" in retained);
	assert.equal(retained.id, "child");
	assert.deepEqual(retained.progress, { id: "child", status: "completed", output: "done" });
});

test("mirror captures independent child stores before later receipts and replaces them on reset", () => {
	const mirror = new HostSnapshot();
	const empty = initial();
	mirror.accept(empty);
	const emit = (id: string, text: string, receipt: number) => mirror.accept({ t: "event", ev: { type: "subagent_event", payload: {
		id, placement: { transcriptIndex: 0, receipt }, event: { type: "message_end", message: { role: "assistant", timestamp: 1, content: text } },
	} } });
	emit("a", "first a", 1);
	emit("b", "first b", 2);
	const captured = mirror.current;
	assert.ok(captured);
	const transcript = (frame: OmpFrame) => subagentTranscript((frame.payload as Record<string, unknown>).transcript);
	emit("a", "corrected a", 3);
	const current = mirror.current;
	assert.ok(current);
	assert.deepEqual(captured.subagents.map(frame => transcript(frame).entries[0].message?.content), ["first a", "first b"]);
	assert.deepEqual(current.subagents.map(frame => [transcript(frame).entries[0].message?.content, transcript(frame).entries[0].placement?.receipt]), [["corrected a", 1], ["first b", 2]]);
	mirror.accept({ t: "reset", messages: [], state: null, inflight: null, runningTools: [], presentation: empty.presentation, subagents: [], conversationId: "next" });
	emit("a", "new conversation", 1);
	assert.deepEqual(mirror.current?.subagents.map(frame => transcript(frame).entries[0].message?.content), ["new conversation"]);
	assert.equal(captured.subagents.length, 2);
	assert.deepEqual(empty.subagents, []);
	mirror.clear();
	assert.equal(mirror.current, undefined);
});

test("late surfaces restore retained command output, notices and running side-question updates", () => {
	const mirror = new HostSnapshot();
	mirror.accept(initial());
	mirror.accept({ t: "event", ev: { type: "command_output", text: "native command result" } });
	mirror.accept({ t: "event", ev: { type: "notice", level: "warning", message: "persistent notice", markdown: true, source: "extension" } });
	mirror.accept({ t: "event", ev: { type: "btw_record", record: { id: "side", status: "running", question: "Question" } } });
	assert.equal(mirror.current?.messages.length, 3, "running side questions are retained for reconnect");
	mirror.accept({ t: "event", ev: { type: "btw_record", record: { id: "side", status: "completed", answer: "first answer" } } });
	mirror.accept({ t: "event", ev: { type: "btw_record", record: { id: "side", status: "completed", answer: "updated answer" } } });
	mirror.accept({ t: "event", ev: { type: "message_end", message: { role: "assistant", content: "normal response" } } });
	assert.deepEqual(mirror.current?.messages.map(message => {
		const { timestamp, ...entry } = message as Record<string, unknown>;
		if (entry.role !== "assistant") assert.equal(typeof timestamp, "number");
		return entry;
	}), [
		{ role: "commandOutput", text: "native command result" },
		{ role: "notice", level: "warning", message: "persistent notice", markdown: true, source: "extension" },
		{ role: "sideQuestion", record: { id: "side", status: "completed", question: "Question", answer: "updated answer" } },
		{ role: "assistant", content: "normal response" },
	]);
});

test("reset replaces mirrored branch and increments checkpoint generation before subsequent live events", () => {
	const mirror = new HostSnapshot();
	mirror.accept(initial());
	mirror.accept({ t: "event", ev: { type: "extension_ui_request", id: "old", method: "confirm" } });
	mirror.accept({ t: "event", ev: { type: "message_end", message: { role: "assistant", content: "old" } } });
	mirror.accept({ t: "reset", messages: [{ role: "user", content: "new" }], state: {}, inflight: null, runningTools: [], presentation: { statuses: {}, widgets: {} }, subagents: [] });
	assert.equal(mirror.current?.pendingUi[0].id, "old", "reset alone does not resolve host dialogs");
	mirror.accept({ t: "ui_resolved", id: "old" });
	mirror.accept({ t: "event", ev: { type: "message_end", message: { role: "assistant", content: "new response" } } });
	assert.equal(mirror.resetGeneration, 1);
	assert.equal(mirror.current?.messages.length, 2);
	assert.deepEqual(mirror.current?.pendingUi, []);
});

test("btw_delta accumulates complete interleaved answers and terminal records preserve missing answers", () => {
	const mirror = new HostSnapshot();
	mirror.accept(initial());
	for (const ev of [
		{ type: "btw_record", record: { id: "a", status: "running", question: "A" } },
		{ type: "btw_delta", recordId: "a", delta: "first" },
		{ type: "btw_delta", recordId: "b", delta: "other" },
		{ type: "btw_delta", recordId: "a", delta: " last" },
		{ type: "btw_record", record: { id: "a", status: "cancelled" } },
	]) mirror.accept({ t: "event", ev });
	assert.deepEqual(mirror.current?.messages.map(value => value && typeof value === "object" && "record" in value ? value.record : undefined), [
		{ id: "a", status: "cancelled", question: "A", answer: "first last" },
		{ id: "b", orphanDeltas: ["other"] },
	]);
});

test("message_end is idempotent and stale message_start/message_update cannot reopen completed work", () => {
	const mirror = new HostSnapshot();
	mirror.accept(initial());
	for (const type of ["message_end", "message_end", "message_start", "message_update"]) mirror.accept({ t: "event", ev: { type, messageId: "m", message: { role: "assistant", content: type === "message_end" ? "complete" : "stale" } } });
	assert.equal(mirror.current?.messages.length, 1);
	assert.equal(mirror.current?.inflight, null);
});

test("tool_stream_update and update-before-start retain previews and complete structured results on reconnect", () => {
	const mirror = new HostSnapshot();
	mirror.accept(initial());
	for (const ev of [
		{ type: "tool_stream_update", toolCallId: "tool", toolName: "write", update: { preview: "preview" } },
		{ type: "tool_execution_update", toolCallId: "tool", toolName: "write", args: { path: "xd://eval" }, partialResult: { details: { long: "x".repeat(100_000) } } },
		{ type: "tool_execution_start", toolCallId: "tool", toolName: "write", args: { path: "xd://eval" } },
	]) mirror.accept({ t: "event", ev });
	assert.equal(mirror.current?.runningTools.length, 1);
	const partial = mirror.current?.runningTools[0].partialResult;
	assert.ok(partial && typeof partial === "object" && "details" in partial);
	const details = partial.details;
	assert.ok(details && typeof details === "object" && "long" in details && typeof details.long === "string");
	assert.equal(details.long.length, 100_000);
	assert.deepEqual(mirror.current?.runningTools[0].preview?.update, { preview: "preview" });
	mirror.accept({ t: "event", ev: { type: "tool_execution_end", toolCallId: "tool", result: { content: [{ type: "text", text: "complete" }] } } });
	mirror.accept({ t: "event", ev: { type: "tool_execution_start", toolCallId: "tool", toolName: "write" } });
	assert.deepEqual(mirror.current?.runningTools, []);
	assert.ok(mirror.current?.runtimeEvents?.some(event => event.type === "tool_execution_end"));
});

test("mirror retracts abandoned attempt previews without hiding execution or a reused preview ID", () => {
	const mirror = new HostSnapshot();
	mirror.accept(initial());
	const update = { type: "message_update", messageId: "assistant", message: { role: "assistant", content: "retry", pilotStreamAttempt: 1, pilotAbandonedToolPreviews: ["reuse", "executing"] } };
	const preview = (toolCallId: string, attempt: number) => ({ type: "tool_stream_update", toolCallId, toolName: "edit", pilotPreviewStream: { messageId: "assistant", attempt } });
	for (const ev of [preview("reuse", 0), preview("executing", 0), { type: "tool_execution_start", toolCallId: "executing", toolName: "edit" }, update]) mirror.accept({ t: "event", ev });
	assert.deepEqual(mirror.current?.runningTools.map(tool => tool.toolCallId), ["executing"]);
	assert.ok(!mirror.current?.runtimeEvents?.some(event => event.type === "tool_stream_update" && event.toolCallId === "reuse"));
	mirror.accept({ t: "event", ev: preview("reuse", 1) });
	mirror.accept({ t: "event", ev: update });
	assert.deepEqual(mirror.current?.runningTools.find(tool => tool.toolCallId === "reuse")?.preview, preview("reuse", 1));
});

test("mirror coalesces native tool updates without mutating its snapshot seed", () => {
	const mirror = new HostSnapshot();
	const first = { type: "tool_execution_update", toolCallId: "call", partialResult: "a" };
	const next = { ...first, partialResult: "ab" };
	const snapshot = { ...initial(), runtimeEvents: [first] };
	const original = structuredClone(snapshot);
	mirror.accept(snapshot);
	mirror.accept({ t: "event", ev: next });
	mirror.accept({ t: "event", ev: next });
	assert.deepEqual(mirror.current?.runtimeEvents, [next]);
	assert.deepEqual(snapshot, original);
	const refresh = structuredClone(mirror.current);
	assert.ok(refresh);
	mirror.accept(refresh);
	assert.deepEqual(mirror.current?.runtimeEvents, [next]);
});

test("mirror reset replaces native tool evidence from the previous branch", () => {
	const mirror = new HostSnapshot();
	mirror.accept(initial());
	const old = { type: "tool_execution_start", toolCallId: "call", toolName: "read", args: { path: "old" } };
	mirror.accept({ t: "event", ev: old });
	const restored = { ...old, args: { path: "restored" } };
	const reset: Extract<HostToClient, { t: "reset" }> = {
		t: "reset", messages: [], state: null, inflight: null, runningTools: [], presentation: { statuses: {}, widgets: {} }, subagents: [], conversationId: "branch",
		runtimeEvents: [restored],
	};
	const original = structuredClone(reset);
	mirror.accept(reset);
	const preview = { type: "tool_stream_update", toolCallId: "call", update: { preview: "new branch" } };
	mirror.accept({ t: "event", ev: preview });
	assert.deepEqual(mirror.current?.runtimeEvents, [restored, preview]);
	assert.deepEqual(reset, original);
});

test("history refresh cannot replace complete received output with a partial snapshot or move untimestamped rows", () => {
	const full = { role: "assistant", timestamp: 2, messageId: "full", content: "complete answer and diagnostics" };
	const notice = { role: "notice", message: "original placement" };
	const later = { role: "assistant", timestamp: 3, messageId: "later", content: "later" };
	const { messages: merged } = mergeRetainedHistory([{ role: "assistant", timestamp: 2, content: "complete answer" }, { role: "assistant", timestamp: 3, content: "later" }], [full, notice, later]);
	assert.deepEqual(merged, [full, notice, later]);
});

test("history refresh keeps distinct historical output as an identified alternate without erasing received output", () => {
	const full = { role: "assistant", timestamp: 2, messageId: "full", content: "received" };
	const { messages: merged } = mergeRetainedHistory([{ role: "assistant", timestamp: 2, content: "historical alternate" }], [full]);
	assert.equal(merged.length, 2);
	assert.deepEqual(merged[0], full);
	const alternate = merged[1];
	assert.ok(alternate && typeof alternate === "object" && "historyRevision" in alternate && "messageId" in alternate);
	assert.equal(alternate.historyRevision, true);
	assert.match(String(alternate.messageId), /^history:full:/);
	assert.deepEqual(mergeRetainedHistory([{ role: "assistant", timestamp: 2, content: "historical alternate" }], merged).messages, merged);
});

test("runtime operational snapshots coalesce stable identity while retaining distinct final diagnostics", () => {
	const store = new RuntimeEventStore();
	store.retain({ type: "auto_retry_start", attempt: 1, errorMessage: "first" });
	store.retain({ type: "auto_retry_start", attempt: 2, errorMessage: "second" });
	store.retain({ type: "tool_execution_end", toolCallId: "a", result: "one" });
	store.retain({ type: "tool_execution_end", toolCallId: "a", result: "late diagnostic" });
	const events = store.capture();
	assert.equal(events.length, 4, "distinct diagnostic attempts and late final results survive");
	store.retain({ result: "one", toolCallId: "a", type: "tool_execution_end" });
	assert.deepEqual(store.capture(), events, "the same final evidence is not a new diagnostic when field order changes");
	const other = { type: "tool_execution_end", toolCallId: "b", result: "one" };
	store.retain(other);
	store.retain({ type: "extension_ui_request", method: "open_url", url: "https://example.test" });
	assert.deepEqual(store.capture(), [...events, other]);
});

test("interleaved tool updates replace only their replay slot without visiting unrelated runtime evidence", () => {
	const start: OmpFrame = { type: "tool_execution_start", toolName: "bash", toolCallId: "a" };
	const end: OmpFrame = { type: "tool_execution_end", toolCallId: "a", result: { content: "accepted", details: { async: { jobId: "job", state: "running" }, launch: "retained" } } };
	const unrelated: OmpFrame[] = Array.from({ length: 256 }, (_, n) => ({ type: "tool_execution_start", toolCallId: `other-${n}` }));
	const store = new RuntimeEventStore([start, end, ...unrelated]);
	const progress: OmpFrame = { type: "tool_execution_update", toolCallId: "a", partialResult: { content: "working", details: { async: { jobId: "job", state: "running" } } } };
	const other: OmpFrame = { type: "tool_execution_update", toolCallId: "other-0", partialResult: { content: "independent" } };
	store.retain(progress);
	const before = store.capture().at(-1);
	store.retain(other);
	const settled: OmpFrame = { ...progress, partialResult: { content: "complete", details: { async: { jobId: "job", state: "completed" } } } };
	const expected: OmpFrame = { ...settled, partialResult: { content: "complete", details: { async: { jobId: "job", state: "completed" }, launch: "retained" } } };
	const replacements: Array<[OmpFrame, OmpFrame | undefined]> = [];
	setScaleWorkEnabled(true);
	try {
		store.retain(settled, (after, replaced) => replacements.push([after, replaced]));
		store.retain(progress);
		assert.equal(getScaleWork()?.runtimeVisited, 0);
	} finally {
		setScaleWorkEnabled(false);
	}
	assert.deepEqual(replacements, [[expected, before]]);
	const replay = [start, end, ...unrelated, other, expected];
	assert.deepEqual(store.capture(), replay);
	const restored = new RuntimeEventStore(replay);
	restored.retain(progress);
	assert.deepEqual(restored.capture(), replay, "reconnect does not revive settled progress");
});

test("btw_delta appends to latest follow-up without corrupting original side-question answer", () => {
	const mirror = new HostSnapshot();
	mirror.accept(initial());
	mirror.accept({ t: "event", ev: { type: "btw_record", record: { id: "topic", question: "Original", answer: "Original answer", status: "complete", followUps: [{ question: "Follow-up", answer: "", status: "running" }] } } });
	mirror.accept({ t: "event", ev: { type: "btw_delta", recordId: "topic", delta: "follow-up answer" } });
	const entry = mirror.current?.messages[0];
	assert.ok(entry && typeof entry === "object" && "record" in entry);
	const topic = entry.record;
	assert.ok(topic && typeof topic === "object" && "answer" in topic && "followUps" in topic);
	assert.equal(topic.answer, "Original answer");
	assert.deepEqual(topic.followUps, [{ question: "Follow-up", answer: "follow-up answer", status: "running" }]);
});

test("owned voice and question terminal snapshots replace their pending rows without reopening inflight", () => {
	const mirror = new HostSnapshot();
	mirror.accept(initial());
	const output = new TranscriptOutput("host");
	const pending = output.question({ type: "extension_ui_request", id: "question", method: "editor", title: "Review", prefill: "original" });
	const running = output.voice({ type: "live_transcript", role: "user", turn: 1, text: "partial", final: false });
	const answer = output.resolveQuestion("question", "resolved", { value: "complete answer" });
	const ended = output.voice({ type: "live_end", error: "Microphone disconnected" });
	assert.ok(pending && running && answer && ended);
	for (const ev of [pending, running, answer, ended]) mirror.accept({ t: "event", ev });
	assert.deepEqual(mirror.current?.messages, [answer.message, ended.message]);
	assert.equal(mirror.current?.inflight, null);
	assert.deepEqual(mergeRetainedHistory([], mirror.current?.messages ?? []).messages, [answer.message, ended.message]);
});

test("settled voice identity rejects stale frames and finalized turns reject stale provisional text", () => {
	const output = new TranscriptOutput("host");
	const first = output.voice({ type: "live_transcript", sessionId: "voice", role: "user", turn: 1, text: "final", final: true });
	assert.ok(first);
	assert.equal(output.voice({ type: "live_transcript", sessionId: "voice", role: "user", turn: 1, text: "stale preview", final: false }), undefined);
	const corrected = output.voice({ type: "live_transcript", sessionId: "voice", role: "user", turn: 1, text: "corrected final", final: true });
	assert.ok(corrected && corrected.messageId === first.messageId);
	assert.ok(corrected.message.content.includes("corrected final"));
	const ended = output.voice({ type: "live_end", sessionId: "voice", role: "user", turn: 1, text: "corrected final", error: "Microphone disconnected" });
	assert.ok(ended && "turns" in ended.message.record);
	assert.equal(ended.message.record.status, "error");
	assert.deepEqual(ended.message.record.turns, [{ role: "user", turn: 1, text: "corrected final", final: true }]);
	for (const frame of [{ type: "live_phase", sessionId: "voice", phase: "listening" }, { type: "live_transcript", sessionId: "voice", role: "user", turn: 1, text: "late", final: true }, { type: "live_transcript", role: "user", turn: 1, text: "late idless", final: false }]) assert.equal(output.voice(frame), undefined);
	output.beginVoice("voice");
	const next = output.voice({ type: "live_phase", sessionId: "voice", phase: "connecting" });
	assert.ok(next && next.messageId !== first.messageId);
	output.voice({ type: "live_end", sessionId: "voice" });
	output.beginVoice();
	const idless = output.voice({ type: "live_phase", phase: "connecting" });
	assert.ok(idless && idless.messageId !== next.messageId);
});

test("select history displays full safe option previews and supplied initial-state attribution", () => {
	const output = new TranscriptOutput("host");
	const frame = output.question({ type: "extension_ui_request", id: "select", method: "select", title: "Choose configuration", options: ["A", "B"], optionDetails: [{ description: "Full option description", preview: "Complete configuration preview\nwith its second line" }], initialIndex: 0, checkedIndices: [1] });
	assert.ok(frame);
	assert.ok(frame.message.content.includes("Full option description"));
	assert.ok(frame.message.content.includes("Complete configuration preview\nwith its second line"));
	assert.ok(frame.message.content.includes("A (initial focus)"));
	assert.ok(frame.message.content.includes("B (initially checked)"));
	const secret = output.question({ type: "extension_ui_request", id: "secret-select", method: "select", title: "Secret choice", secret: true, options: ["secret-option"], optionDetails: [{ preview: "secret-preview" }] });
	assert.ok(secret);
	assert.ok(!JSON.stringify(secret).includes("secret-option"));
	assert.ok(!JSON.stringify(secret).includes("secret-preview"));
});

test("question history exposes only allowlisted source timeout and supplied outcome metadata", () => {
	const output = new TranscriptOutput("host");
	const pending = output.question({ type: "extension_ui_request", id: "metadata", method: "input", title: "Question", source: "extension-source", owner: "extension-owner", extensionName: "Example", extensionId: "example.id", timeout: 1500, arbitrary: "not retained" });
	assert.ok(pending);
	for (const text of ["extension-source", "extension-owner", "Example", "example.id", "1500"]) assert.ok(pending.message.content.includes(text));
	assert.ok(!JSON.stringify(pending).includes("not retained"));
	assert.ok(!pending.message.content.includes("Automatic selection"));
	const resolved = output.resolveQuestion("metadata", "withdrawn", undefined, { reason: "Extension replaced this question", error: "Request no longer available" });
	assert.ok(resolved);
	assert.ok(resolved.message.content.includes("Extension replaced this question"));
	assert.ok(resolved.message.content.includes("Request no longer available"));
	const secret = output.question({ type: "extension_ui_request", id: "secret-metadata", method: "input", title: "Secret", secret: true, source: "secret-source", timeout: 321 });
	assert.ok(secret);
	const secretResolved = output.resolveQuestion("secret-metadata", "failed", undefined, { reason: "secret-reason", error: "secret-error" });
	assert.ok(secretResolved);
	const { content, record } = secretResolved.message;
	assert.ok(!("timeout" in record));
	assert.ok(!content.includes("Requested timeout:"));
	for (const text of ["secret-source", "secret-reason", "secret-error"]) assert.ok(!JSON.stringify(secretResolved).includes(text));
	output.question({ type: "extension_ui_request", id: "automatic", method: "select", title: "Default selection", options: ["Default"] });
	const automatic = output.resolveQuestion("automatic", "resolved", { value: "Default", automatic: true });
	assert.ok(automatic?.message.content.includes("Automatic selection; not a human answer"));
	output.question({ type: "extension_ui_request", id: "automatic-secret", method: "input", title: "Secret default", secret: true });
	const automaticSecret = output.resolveQuestion("automatic-secret", "resolved", { value: "secret-value", automatic: true });
	assert.ok(automaticSecret?.message.content.includes("Automatic selection; not a human answer"));
	assert.ok(!JSON.stringify(automaticSecret).includes("secret-value"));
});

test("BTW completed root and empty running follow-up retain independent answers and orphan evidence", () => {
	const mirror = new HostSnapshot();
	mirror.accept(initial());
	mirror.accept({ t: "event", ev: { type: "btw_record", record: { id: "topic", question: "Root", answer: "Root answer", status: "complete", followUps: [{ question: "Next", answer: "", status: "running", createdAt: 2 }] } } });
	mirror.accept({ t: "event", ev: { type: "btw_delta", recordId: "topic", delta: "Partial follow-up" } });
	mirror.accept({ t: "event", ev: { type: "btw_record", record: { id: "topic", status: "complete", followUps: [{ question: "Next", answer: "Partial follow-up", status: "error", error: "provider failed", createdAt: 2 }] } } });
	const row = mirror.current?.messages[0];
	assert.ok(row && typeof row === "object" && "record" in row);
	assert.deepEqual(row.record, { id: "topic", question: "Root", answer: "Root answer", status: "complete", followUps: [{ question: "Next", answer: "Partial follow-up", status: "error", error: "provider failed", createdAt: 2 }] });
	assert.deepEqual(reduceBtwRecord(undefined, { type: "btw_delta", recordId: "orphan", delta: "Unowned answer" }), { id: "orphan", orphanDeltas: ["Unowned answer"] });
});

test("BTW raced recovery adds unseen prior turns without replacing or concatenating live partial output", () => {
	const active = { id: "topic", question: "Root", answer: "Root", status: "complete", followUps: [{ question: "Now", answer: "live prefix", status: "running", createdAt: 3 }] };
	const recovered = { id: "topic", question: "Root", answer: "Root", status: "complete", followUps: [{ question: "Earlier", answer: "Earlier answer", status: "complete", createdAt: 2 }, { question: "Now", answer: "stale prefix", status: "running", createdAt: 3 }] };
	assert.deepEqual(mergeBtwHistory(active, recovered, true).followUps, [recovered.followUps[0], active.followUps[0]]);
});

test("raw voice projection segments ID-less recordings by order and suppresses only canonical segment authority", () => {
	const events = [
		{ type: "live_transcript", role: "user", turn: 1, text: "First partial" },
		{ type: "live_end" },
		{ type: "live_phase", phase: "connecting", voiceSegment: "second" },
		{ type: "live_transcript", role: "user", turn: 1, text: "Second recording", voiceSegment: "second" },
		{ type: "live_end", voiceSegment: "second" },
	];
	const canonical = [{ customType: "pilot-voice", record: { voiceSegment: "second" } }];
	const projected = projectRawVoiceHistory(events, canonical);
	assert.equal(projected.length, 1);
	assert.ok(projected[0].content.includes("First partial"));
	assert.deepEqual(projectRawVoiceHistory(events, canonical), projected);
	assert.equal(projectRawVoiceHistory(events, []).length, 2);
});

test("restored active voice prefix survives an ID-less terminal event", () => {
	const original = new TranscriptOutput("original");
	const partial = original.voice({ type: "live_transcript", role: "assistant", turn: 1, text: "Retained prefix", final: false })!;
	const restored = new TranscriptOutput("restored");
	restored.restoreVoice(partial.message);
	const ended = restored.voice({ type: "live_end" })!;
	assert.equal(ended.messageId, partial.messageId);
	assert.deepEqual(ended.message.record, { ...partial.message.record, status: "completed" });
});

test("async settlement enriches retained invocation without resurrecting mirror running state", () => {
	const mirror = new HostSnapshot();
	mirror.accept(initial());
	mirror.accept({ t: "event", ev: { type: "tool_execution_end", toolCallId: "background", result: { content: [{ type: "text", text: "started" }], details: { async: { jobId: "job", state: "running" } } } } });
	const settled = { content: [{ type: "text", text: "complete output" }], details: { async: { jobId: "job", state: "completed" }, diagnostics: "all done" } };
	mirror.accept({ t: "event", ev: { type: "tool_execution_update", toolCallId: "background", partialResult: settled } });
	mirror.accept({ t: "event", ev: { type: "tool_execution_update", toolCallId: "background", partialResult: { content: "stale ordinary" } } });
	mirror.accept({ t: "event", ev: { type: "tool_execution_update", toolCallId: "background", partialResult: { details: { async: { jobId: "other", state: "completed" } } } } });
	assert.deepEqual(mirror.current?.runningTools, []);
	assert.deepEqual(mirror.current?.runtimeEvents?.find(event => event.type === "tool_execution_update")?.partialResult, settled);
});

test("legacy raw voice keeps uncertain unmarked canonical evidence without text-based pairing", () => {
	const events = [{ type: "live_transcript", role: "assistant", turn: 1, text: "Same received words", final: false }];
	const canonical = [{ customType: "pilot-voice", record: { id: "legacy", status: "running", turns: [{ role: "assistant", turn: 1, text: "Same received words" }] } }];
	const projected = projectRawVoiceHistory(events, canonical);
	assert.equal(projected.length, 1);
	assert.ok("turns" in projected[0].record && projected[0].record.rawHistorical);
	const record = projected[0].record;
	const restored = new TranscriptOutput("live-after-reload");
	restored.restoreVoice({ ...projected[0], record: { ...record, status: "running" } });
	const ended = restored.voice({ type: "live_end" });
	assert.ok(ended && ended.message.content.includes("Same received words"));
	assert.equal(ended.messageId, projected[0].messageId);
});

test("ordinary progress before invocation return cannot hide later matching async settlement", () => {
	const mirror = new HostSnapshot();
	mirror.accept(initial());
	mirror.accept({ t: "event", ev: { type: "tool_execution_update", toolCallId: "background-progress", partialResult: { content: "ordinary progress" } } });
	mirror.accept({ t: "event", ev: { type: "tool_execution_end", toolCallId: "background-progress", result: { content: "background started", details: { async: { jobId: "job", state: "running" } } } } });
	const settled = { content: "background completed", details: { async: { jobId: "job", state: "completed" }, diagnostics: "complete diagnostics" } };
	mirror.accept({ t: "event", ev: { type: "tool_execution_update", toolCallId: "background-progress", partialResult: settled } });
	assert.deepEqual(mirror.current?.runningTools, []);
	assert.deepEqual(mirror.current?.runtimeEvents?.find(event => event.type === "tool_execution_update")?.partialResult, settled);
});

test("empty terminal BTW answers preserve received prefix only within the same turn", () => {
	const root = { id: "topic", question: "Root", answer: "Root partial", status: "running", createdAt: 1 };
	const terminal = mergeBtwHistory(root, { id: "topic", answer: "", status: "cancelled" });
	assert.equal(terminal.answer, "Root partial");
	const followUp = mergeBtwHistory(terminal, { id: "topic", followUps: [{ question: "Next", answer: "", status: "running", createdAt: 2 }] });
	assert.deepEqual(followUp.followUps, [{ question: "Next", answer: "", status: "running", createdAt: 2 }]);
	const received = mergeBtwHistory(followUp, { id: "topic", followUps: [{ question: "Next", answer: "Next partial", status: "running", createdAt: 2 }] });
	assert.deepEqual(mergeBtwHistory(received, { id: "topic", followUps: [{ question: "Next", answer: "", status: "error", error: "failed", createdAt: 2 }] }).followUps, [{ question: "Next", answer: "Next partial", status: "error", error: "failed", createdAt: 2 }]);
});

test("raw voice ignores empty phase-only history but retains received failure diagnostics", () => {
	assert.deepEqual(projectRawVoiceHistory([{ type: "live_phase", phase: "connecting" }, { type: "live_end" }], []), []);
	const failed = projectRawVoiceHistory([{ type: "live_end", error: "Connection failed" }], []);
	assert.equal(failed.length, 1);
	assert.ok(failed[0].content.includes("Connection failed"));
});

test("mirror rejects wrong-job tool result messages after invocation identity is established", () => {
	const mirror = new HostSnapshot();
	mirror.accept(initial());
	mirror.accept({ t: "event", ev: { type: "tool_execution_end", toolCallId: "call", result: { details: { async: { jobId: "owned-job", state: "running" } } } } });
	mirror.accept({ t: "event", ev: { type: "message_end", messageId: "wrong", message: { role: "toolResult", toolCallId: "call", content: "Wrong job evidence", isError: true, details: { async: { jobId: "other-job", state: "completed" } } } } });
	assert.deepEqual(mirror.current?.messages, []);
	assert.deepEqual(mirror.current?.runningTools, []);
});

test("write-device background ownership survives outer async settlement in mirror replay", () => {
	const mirror = new HostSnapshot();
	mirror.accept(initial());
	mirror.accept({ t: "event", ev: { type: "tool_execution_start", toolCallId: "device-call", toolName: "write", args: { path: "xd://bash", content: JSON.stringify({ command: "background" }) } } });
	mirror.accept({ t: "event", ev: { type: "tool_execution_end", toolCallId: "device-call", toolName: "write", result: { content: "started", details: { xdev: { mode: "execute", tool: "bash", args: { command: "background" }, inner: { async: { jobId: "device-job", state: "running" }, launchDiagnostic: "launch" } } } } } });
	mirror.accept({ t: "event", ev: { type: "tool_execution_update", toolCallId: "device-call", toolName: "write", partialResult: { content: "settled output", details: { async: { jobId: "device-job", state: "completed" }, finalDiagnostic: "complete" } } } });
	const update = mirror.current?.runtimeEvents?.find(event => event.type === "tool_execution_update");
	assert.ok(update && update.partialResult && typeof update.partialResult === "object" && "details" in update.partialResult);
	assert.deepEqual(update.partialResult.details, { async: { jobId: "device-job", state: "completed" }, launchDiagnostic: "launch", finalDiagnostic: "complete" });
	assert.deepEqual(mirror.current?.runningTools, []);
});
