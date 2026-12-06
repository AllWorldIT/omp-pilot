// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import "./webview-shim";
import assert from "node:assert/strict";
import { test } from "node:test";
import { slimFrame } from "../../src/ext/slim";
import { reduceSubagents } from "../../src/shared/presentation";
import type { OmpFrame } from "../../src/shared/protocol";
import { effectiveTool, mergeSubagentTranscript, reduceSubagentEvent, subagentTranscript, type SubagentEntry, type SubagentRowChange } from "../../src/shared/subagent-transcript";
import { mergeToolResult, OrderedDiagnostics } from "../../src/shared/tool-result";
import { getScaleWork, setScaleWorkEnabled } from "../../src/shared/scale-stats";
import { SubagentIngestion } from "../../src/webview/subagent-ingestion";
import { subagentStatus } from "../../src/webview/subagent-lifecycle";
import { replayInlineSubagents } from "../../src/webview/subagent-placement";

function raw(id: string, type: string, timestamp: number, text: string): OmpFrame {
	return { type: "subagent_event", payload: { id, event: { type, message: { role: "assistant", timestamp, content: [{ type: "text", text }] } } } };
}

function progress(id: string, durationMs: number, lines: string[], requests = 0): OmpFrame {
	return { type: "subagent_progress", payload: { progress: { id, status: "running", durationMs, requests, recentOutput: lines.slice().reverse() } } };
}

function start(id: string, transcriptIndex = 0): OmpFrame {
	return { type: "subagent_lifecycle", payload: { id, agent: "task", status: "started", transcriptIndex } };
}


test("pure subagent event reduction forwards its observed placement", () => {
	const placement = { transcriptIndex: 12, receipt: 34 };
	const reduced = reduceSubagentEvent({ entries: [] }, {
		type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "placed" }] },
	}, placement);
	assert.deepEqual(reduced.entries[0].placement, placement);
});
test("elapsed-only progress does not read retained child entries, and reconnect retains the terminal duration", () => {
	const id = "Worker";
	let entryReads = 0;
	const retained = reduceSubagentEvent({ entries: [] }, { type: "message_end", messageId: "finding", message: { role: "assistant", content: [{ type: "text", text: "A retained finding" }] } });
	const entries = new Proxy(retained.entries, { get(target, property, receiver) {
		if (typeof property === "string" && /^\d+$/.test(property)) entryReads++;
		return Reflect.get(target, property, receiver);
	} });
	const initial = { type: "subagent_progress", payload: { id, progress: { id, status: "running", durationMs: 1_000 }, transcript: { ...retained, entries } } };
	const update = (status: string, durationMs: number): OmpFrame => ({ type: "subagent_progress", payload: { id, progress: { id, status, durationMs } } });
	const elapsed = update("running", 2_000);
	const ingestion = new SubagentIngestion(() => {});
	ingestion.snapshot(initial);
	entryReads = 0;
	let frames: OmpFrame[] = [initial];
	frames = reduceSubagents(frames, elapsed);
	ingestion.event(elapsed);
	assert.equal(entryReads, 0);
	for (const frame of [update("completed", 3_000), update("running", 4_000)]) frames = reduceSubagents(frames, frame);
	const reconnect = new SubagentIngestion(() => {});
	for (const frame of frames) reconnect.snapshot(frame);
	const task = reconnect.states.get(id)!;
	assert.equal(subagentStatus(task), "completed");
	assert.deepEqual(task.progress, { id, status: "completed", durationMs: 3_000 });
	assert.deepEqual(subagentTranscript(task.transcript).entries[0]?.message?.content, [{ type: "text", text: "A retained finding" }]);
});

test("subagent stream grows only its active message and retains successive messages beyond eight lines", () => {
	const ingestion = new SubagentIngestion(() => {});
	ingestion.event(start("Worker"));
	const full = Array.from({ length: 20 }, (_, index) => `line ${index}`).join("\n");
	for (const frame of [raw("Worker", "message_start", 1, "line"), raw("Worker", "message_update", 1, full), raw("Worker", "message_update", 1, "line"), raw("Worker", "message_end", 1, full), raw("Worker", "message_start", 2, "next message"), raw("Worker", "message_end", 2, "next message")]) {
		ingestion.event(slimFrame(frame)!);
	}
	const entries = subagentTranscript(ingestion.capture("Worker")?.transcript).entries;
	assert.equal(entries.length, 2);
	assert.deepEqual(entries.map(entry => entry.message?.content), [[{ type: "text", text: full }], [{ type: "text", text: "next message" }]]);
	ingestion.event(raw("Worker", "message_end", 1, full));
	ingestion.event(raw("Worker", "message_update", 1, "stale"));
	assert.deepEqual(subagentTranscript(ingestion.states.get("Worker")?.transcript).entries, entries);
});

test("indexed live receipts append and correct only their owned rows after retained history", () => {
	const deltas: Array<{ id: string; changes: SubagentRowChange[] }> = [];
	const ingestion = new SubagentIngestion((id, _task, changes) => { if (changes.length) deltas.push({ id, changes }); });
	const entries = Array.from({ length: 512 }, (_, index): SubagentEntry => ({
		id: `message:assistant:${index}`, kind: "message", done: true, message: { role: "assistant", timestamp: index, content: `history ${index}` },
	}));
	for (const id of ["A", "B"]) ingestion.snapshot({ type: "subagent_progress", payload: { id, transcript: { entries, raw: true } } });
	const retained = ingestion.capture("A")!;
	const live = subagentTranscript(ingestion.states.get("A")?.transcript).entries;
	const old = live[0];
	let visits = 0;
	Object.defineProperty(live, 0, { configurable: true, get() { visits++; return old; } });
	deltas.length = 0;
	ingestion.event(raw("A", "message_start", 600, "first"));
	ingestion.event(raw("B", "message_end", 600, "other owner"));
	ingestion.event(raw("A", "message_update", 600, "first corrected"));
	ingestion.event(progress("A", 2_000, [], 3));
	assert.equal(visits, 0);
	assert.deepEqual(deltas.map(({ id, changes }) => [id, changes.map(({ before, after }) => [before?.id, after?.id])]), [
		["A", [[undefined, "message:assistant:600"]]],
		["B", [[undefined, "message:assistant:600"]]],
		["A", [["message:assistant:600", "message:assistant:600"]]],
	]);
	assert.equal(subagentTranscript(retained.transcript).entries.length, 512);
	assert.deepEqual(subagentTranscript(ingestion.states.get("A")?.transcript).entries.at(-1)?.message?.content, [{ type: "text", text: "first corrected" }]);
	assert.deepEqual(subagentTranscript(ingestion.states.get("B")?.transcript).entries.at(-1)?.message?.content, [{ type: "text", text: "other owner" }]);
});

test("scoped thinking retains all supplied values and one disclosure per distinct change", () => {
	const event = { type: "thinking_level_changed", configured: "auto", thinkingLevel: "high", resolved: "medium" };
	const current = reduceSubagentEvent({ entries: [] }, event);
	assert.deepEqual(current.thinking, { configured: "auto", effective: "high", resolved: "medium" });
	assert.equal(reduceSubagentEvent(current, { ...event }), current);
	assert.equal(reduceSubagentEvent(current, { ...event, timestamp: 2 }), current);
	assert.equal(current.entries[0].message?.customType, "thinking_level_changed");
	assert.equal(current.entries[0].message?.content, "configured: auto\neffective: high\nresolved: medium");
	const next = reduceSubagentEvent(current, { type: "thinking_level_changed", thinkingLevel: "low" });
	assert.deepEqual(next.thinking, { effective: "low" });
	assert.equal(next.entries.length, 2);
	assert.equal(next.entries[0], current.entries[0]);
	const restored = mergeSubagentTranscript({ entries: [] }, next);
	assert.deepEqual(restored.thinking, next.thinking);
	assert.deepEqual(restored.entries, next.entries);
	const reconnected = mergeSubagentTranscript(current, next);
	assert.deepEqual(reconnected.thinking, { effective: "low" });
	assert.deepEqual(reconnected.activity?.thinking_level_changed, next.activity?.thinking_level_changed);
	assert.equal(reconnected.entries.length, 2);
	assert.equal(reconnected.entries[0], current.entries[0]);
	assert.equal(reconnected.entries[1], next.entries[1]);
	assert.equal(mergeSubagentTranscript(reconnected, current), reconnected);
});

test("nested thinking without supplied values updates activity without inventing a change", () => {
	const event = { type: "thinking_level_changed", value: "native control" };
	const current = reduceSubagentEvent({ entries: [] }, event);
	assert.equal(current.entries.length, 0);
	assert.deepEqual(current.activity?.thinking_level_changed, event);
	assert.equal(current.thinking, undefined);
});

test("nested completed synthetic snapshots may shorten content without weakening ordinary stale guards", () => {
	const message = { role: "custom", customType: "pilot-question", record: { id: "request", status: "pending" }, content: "pending long preview", messageId: "request" };
	let current = reduceSubagentEvent({ entries: [] }, { type: "message_end", messageId: "request", message });
	current = reduceSubagentEvent(current, { type: "message_end", messageId: "request", message: { ...message, record: { id: "request", status: "resolved" }, content: "pending" } });
	assert.equal(current.entries[0].message?.content, "pending");
	assert.equal(reduceSubagentEvent(current, { type: "message_end", messageId: "request", message }), current);
	let ordinary = reduceSubagentEvent({ entries: [] }, { type: "message_end", messageId: "ordinary", message: { role: "assistant", content: "complete text" } });
	const retained = ordinary;
	ordinary = reduceSubagentEvent(ordinary, { type: "message_update", messageId: "ordinary", message: { role: "assistant", content: "complete" } });
	assert.equal(ordinary, retained);
	ordinary = reduceSubagentEvent(ordinary, { type: "message_end", messageId: "ordinary", message: { role: "assistant", content: "complete" } });
	assert.equal(ordinary.entries[0].message?.content, "complete text");
});

for (const [kind, previous, changed] of [
	["tool arguments", { type: "toolCall", id: "call", name: "read", arguments: { path: "draft" } }, { type: "toolCall", id: "call", name: "read", arguments: { path: "draft.txt" } }],
	["media", { type: "image", data: "b2xk", mimeType: "image/png" }, { type: "image", data: "bmV3", mimeType: "image/png" }],
] as const) {
	test(`same-attempt child shortening preserves changed ${kind} live and on reconnect`, () => {
		const before = [{ type: "text", text: "draft text" }, previous];
		const after = [{ type: "text", text: "draft" }, changed];
		const event = (content: unknown, type = "message_update", pilotStreamAttempt = 1) => ({ type, messageId: "m", message: { role: "assistant", pilotStreamAttempt, content } });
		const initial = reduceSubagentEvent({ entries: [] }, event(before));
		assert.equal(reduceSubagentEvent(initial, event([after[0]])), initial);
		const corrected = reduceSubagentEvent(initial, event(after));
		assert.equal(corrected.entries.length, 1);
		assert.deepEqual(corrected.entries[0].message?.content, after);
		assert.deepEqual(corrected.entries[0].priorOutputs, [before]);
		const directlyCompleted = reduceSubagentEvent(initial, event(after, "message_end"));
		assert.deepEqual(directlyCompleted.entries[0].message?.content, after);
		assert.deepEqual(directlyCompleted.entries[0].priorOutputs, [before]);
		const final = [{ type: "text", text: "draft complete" }, changed];
		const completed = reduceSubagentEvent(corrected, event(final, "message_end"));
		assert.deepEqual(completed.entries[0].message?.content, final);
		assert.deepEqual(completed.entries[0].priorOutputs, [before]);
		const independentlyObserved = reduceSubagentEvent({ entries: [] }, event(after));
		const reconnected = mergeSubagentTranscript(initial, independentlyObserved);
		assert.deepEqual(reconnected.entries[0].message?.content, after);
		assert.deepEqual(reconnected.entries[0].priorOutputs, [before]);
		const restarted = reduceSubagentEvent(corrected, event("", "message_update", 2));
		assert.equal(restarted.entries[0].message?.content, "");
		assert.equal(restarted.entries[0].priorOutputs, undefined);
	});
}

test("an earlier shortened child block is a correction when a later block is still present", () => {
	const tail = { type: "text", text: "unchanged tail" };
	const before = [{ type: "text", text: "draft answer" }, tail];
	const corrected = [{ type: "text", text: "draft" }, { ...tail }];
	const event = (content: unknown, type = "message_update") => ({ type, messageId: "m", message: { role: "assistant", content } });
	const initial = reduceSubagentEvent({ entries: [] }, event(before));
	assert.equal(reduceSubagentEvent(initial, event(corrected.slice(0, 1))), initial);
	const independentlyObserved = reduceSubagentEvent({ entries: [] }, event(corrected));
	const completed = reduceSubagentEvent(initial, event(before, "message_end"));
	const completedCorrection = reduceSubagentEvent({ entries: [] }, event(corrected, "message_end"));
	for (const transcript of [
		reduceSubagentEvent(initial, event(corrected)),
		mergeSubagentTranscript(initial, independentlyObserved),
		reduceSubagentEvent(initial, event(corrected, "message_end")),
		reduceSubagentEvent(completed, event(corrected, "message_end")),
		mergeSubagentTranscript(completed, completedCorrection),
	]) {
		assert.equal(transcript.entries.length, 1);
		assert.deepEqual(transcript.entries[0].message?.content, corrected);
		assert.deepEqual(transcript.entries[0].priorOutputs, [before]);
	}
});

test("nested assistant restarts replace shorter open snapshots without accepting stale attempts or reopening completion", () => {
	const event = (type: string, pilotStreamAttempt: number, content: string) => ({ type, message: { role: "assistant", timestamp: 1, pilotStreamAttempt, content } });
	const initial = reduceSubagentEvent(subagentTranscript(undefined), event("message_update", 1, "starting but abandoned"));
	const restarted = reduceSubagentEvent(initial, event("message_update", 2, "starting"));
	assert.equal(restarted.entries.length, 1);
	assert.equal(restarted.entries[0].id, initial.entries[0].id);
	assert.equal(restarted.entries[0].message?.content, "starting");
	assert.equal(reduceSubagentEvent(restarted, event("message_update", 2, "start")), restarted);
	assert.equal(reduceSubagentEvent(restarted, event("message_update", 1, "starting but abandoned")), restarted);
	assert.equal(reduceSubagentEvent(restarted, event("message_end", 1, "stale completion")), restarted);
	const completed = reduceSubagentEvent(restarted, event("message_end", 2, "starting over"));
	assert.equal(completed.entries[0].done, true);
	assert.equal(completed.entries[0].message?.content, "starting over");
	assert.equal(reduceSubagentEvent(completed, event("message_update", 3, "unexpected restart")), completed);
	assert.equal(reduceSubagentEvent(completed, event("message_end", 3, "unexpected completion")), completed);
});

test("nested restarts retract only the abandoned attempt's non-executed previews, live and on reconnect", () => {
	const first = { type: "message_update", messageId: "m", message: { role: "assistant", content: "long first attempt" } };
	const preview = (toolCallId: string, messageId = "m") => ({ type: "tool_stream_update", toolCallId, toolName: "edit", update: { diff: "preview" }, pilotPreviewStream: { messageId, attempt: 0 } });
	const initial = [first, preview("abandoned"), preview("executing"), { type: "tool_execution_start", toolCallId: "executing", toolName: "edit" },
		preview("finished"), { type: "tool_execution_end", toolCallId: "finished", toolName: "edit", result: { content: "executed" } }, preview("unrelated", "other"),
	].reduce((current, event) => reduceSubagentEvent(current, event), subagentTranscript(undefined));
	const restart = { ...first, message: { ...first.message, content: "", pilotStreamAttempt: 1 } };
	const resumed = reduceSubagentEvent(initial, restart);
	assert.deepEqual(resumed.entries.map(entry => entry.id), ["message:assistant:m", "tool:executing", "tool:finished", "tool:unrelated"]);
	assert.equal(resumed.entries[1].previewOnly, false);
	assert.equal(resumed.entries[2].result?.content, "executed");
	const snapshot = reduceSubagentEvent(subagentTranscript(undefined), restart);
	assert.deepEqual(mergeSubagentTranscript(initial, snapshot).entries, resumed.entries);
	assert.deepEqual(mergeSubagentTranscript(resumed, initial).entries, resumed.entries);
});

test("subagent stream accumulates partial snapshots with overlap and ignores duplicate or out-of-order snapshots", () => {
	const ingestion = new SubagentIngestion(() => {});
	for (const frame of [progress("Worker", 1, ["one", "two"]), progress("Worker", 2, ["two", "three"]), progress("Worker", 3, ["two", "three"]), progress("Worker", 2, ["stale"]), progress("Worker", 4, ["three grow"]), progress("Worker", 5, ["new message"], 1)]) ingestion.event(frame);
	assert.deepEqual(subagentTranscript(ingestion.states.get("Worker")?.transcript).entries.map(entry => entry.text), ["one\ntwo\nthree grow", "new message"]);
	ingestion.event(raw("Worker", "message_start", 20, "native output"));
	ingestion.event(progress("Worker", 5, ["native output"], 1));
	assert.equal(subagentTranscript(ingestion.states.get("Worker")?.transcript).entries.length, 3);
});

test("subagent stream keeps native tool results by call ID without touching ordinary parent tools", () => {
	const ingestion = new SubagentIngestion(() => {});
	const tool = (type: string, result?: unknown): OmpFrame => ({ type: "subagent_event", payload: { id: "Worker", event: { type, toolCallId: "read-1", toolName: "read", args: { path: "file.ts" }, ...(type === "tool_execution_update" ? { partialResult: result } : { result }) } } });
	ingestion.event(tool("tool_execution_start"));
	ingestion.event(tool("tool_execution_update", { content: [{ type: "text", text: "partial" }] }));
	ingestion.event(tool("tool_execution_end", { content: [{ type: "text", text: "final" }] }));
	ingestion.event(tool("tool_execution_update", { content: [{ type: "text", text: "stale" }] }));
	const entries = subagentTranscript(ingestion.states.get("Worker")?.transcript).entries;
	assert.equal(entries.length, 1);
	assert.equal(entries[0].done, true);
	assert.deepEqual(entries[0].result?.content, [{ type: "text", text: "final" }]);
	assert.equal(ingestion.states.size, 1);
});

test("subagent stream retains accumulated raw events through host reconnect snapshots and replay deduplication", () => {
	let frames: OmpFrame[] = [];
	for (const frame of [start("Worker", 1), raw("Worker", "message_start", 1, "first"), raw("Worker", "message_end", 1, "first"), progress("Worker", 1, ["first"]), raw("Worker", "message_start", 2, "second"), raw("Worker", "message_end", 2, "second")]) frames = reduceSubagents(frames, frame);
	const ingestion = new SubagentIngestion(() => {});
	for (const frame of frames) ingestion.snapshot(frame);
	for (const frame of frames) ingestion.snapshot(frame);
	ingestion.event(raw("Worker", "message_end", 1, "first"));
	const state = ingestion.states.get("Worker")!;
	assert.equal(subagentTranscript(state.transcript).entries.length, 2);
	assert.equal(state.transcriptIndex, 1);
	assert.equal(subagentStatus(state), "running");
});

test("subagent stream appends deferred final delivery once to the same ID without regressing failure", () => {
	const ingestion = new SubagentIngestion(() => {});
	for (const id of ["A", "B"]) {
		ingestion.event(start(id));
		ingestion.event(raw(id, "message_end", 1, `${id} earlier`));
	}
	ingestion.event({ type: "subagent_lifecycle", payload: { id: "A", status: "failed" } });
	const delivery = { type: "tool_execution_end", toolName: "wait", toolCallId: "wait", result: { details: { op: "wait", jobs: [{ type: "task", id: "job-A", agentUrlId: "A", status: "failed", errorText: "final diagnostic" }] } } };
	ingestion.event(delivery);
	ingestion.event(delivery);
	ingestion.event(progress("A", 20, ["old progress"]));
	assert.deepEqual(subagentTranscript(ingestion.states.get("A")?.transcript).entries.map(entry => entry.text ?? entry.message?.content), [[{ type: "text", text: "A earlier" }], "final diagnostic"]);
	assert.equal(subagentTranscript(ingestion.states.get("B")?.transcript).entries.length, 1);
	assert.equal(subagentStatus(ingestion.states.get("A")!), "failed");
});

test("subagent replay places retained frames at their recorded root transcript positions", () => {
	const replayed: string[] = [];
	replayInlineSubagents(["ordinary before", "ordinary middle", "ordinary after"], [start("A", 1), start("B", 2)], 0, value => replayed.push(String(value)), frame => replayed.push(String((frame.payload as Record<string, unknown>).id)));
	assert.deepEqual(replayed, ["ordinary before", "A", "ordinary middle", "B", "ordinary after"]);
});

test("tool previews survive execution start and final results supersede only provisional display", () => {
	let transcript = subagentTranscript(undefined);
	const preview = { type: "tool_stream_update", toolCallId: "edit", toolName: "edit", update: { diff: "uncommitted diff" } };
	transcript = reduceSubagentEvent(transcript, preview);
	assert.equal(transcript.entries[0].previewOnly, true);
	assert.equal(reduceSubagentEvent(transcript, preview), transcript);
	transcript = reduceSubagentEvent(transcript, { type: "tool_execution_start", toolCallId: "edit", toolName: "edit", args: { path: "file" } });
	assert.deepEqual(transcript.entries[0].preview, preview.update);
	assert.equal(transcript.entries[0].previewOnly, false);
	transcript = reduceSubagentEvent(transcript, { type: "tool_execution_end", toolCallId: "edit", toolName: "edit", result: { content: "failed edit", details: { error: "not committed" } }, isError: true });
	assert.equal(transcript.entries.length, 1);
	assert.equal(transcript.entries[0].isError, true);
	assert.equal(transcript.entries[0].result?.content, "failed edit");
	assert.deepEqual(transcript.entries[0].preview, preview.update);
});

test("nested edit reconnect reconciles the preview generation independently of tool execution", () => {
	const tool = { toolCallId: "native-edit", toolName: "edit" };
	const start = { type: "tool_execution_start", ...tool, args: { path: "file.ts" } };
	const update = (generation: number, diff: string, streaming = true) => ({ type: "tool_stream_update", ...tool, update: { generation, streaming, files: [{ path: "file.ts", diff }] } });
	const first = update(1, "+1|earlier preview");
	const latest = update(2, "+1|latest preview");
	const initial = reduceSubagentEvent({ entries: [] }, start);
	const running = reduceSubagentEvent(initial, first);
	const incoming = reduceSubagentEvent({ entries: [] }, latest);
	const merged = mergeSubagentTranscript(running, incoming);
	assert.deepEqual(merged.entries[0].preview, latest.update);
	assert.deepEqual(merged.entries[0].args, start.args);
	assert.equal(merged.entries[0].done, false);
	assert.equal(merged.entries[0].previewOnly, false);
	assert.equal(mergeSubagentTranscript(merged, running), merged);
	const final = reduceSubagentEvent(running, { type: "tool_execution_end", ...tool, result: { content: "final failure" }, isError: true });
	const reconnect = mergeSubagentTranscript(final, incoming);
	assert.deepEqual(reconnect.entries[0], { ...final.entries[0], preview: latest.update });
	assert.equal(reduceSubagentEvent(reconnect, first), reconnect);
	const finish = update(2, "+1|untrimmed preview", false);
	const untrimmed = reduceSubagentEvent(reconnect, finish);
	assert.deepEqual(untrimmed.entries[0], { ...final.entries[0], preview: finish.update });
	assert.equal(reduceSubagentEvent(untrimmed, latest), untrimmed);
});

test("tool update before start and duplicate final paths keep one complete original entry", () => {
	let transcript = subagentTranscript(undefined);
	transcript = reduceSubagentEvent(transcript, { type: "tool_execution_update", toolCallId: "call", toolName: "read", partialResult: { content: "partial output" } });
	transcript = reduceSubagentEvent(transcript, { type: "tool_execution_start", toolCallId: "call", toolName: "read", args: { path: "file" } });
	assert.equal(transcript.entries[0].result?.content, "partial output");
	const end = { type: "tool_execution_end", toolCallId: "call", toolName: "read", result: { content: "complete output", details: { diagnostic: "first" } } };
	transcript = reduceSubagentEvent(transcript, end);
	assert.equal(reduceSubagentEvent(transcript, end), transcript);
	transcript = reduceSubagentEvent(transcript, { type: "message_end", message: { role: "toolResult", toolCallId: "call", toolName: "read", content: "complete output", details: { warning: "late" } } });
	transcript = reduceSubagentEvent(transcript, { type: "tool_execution_end", toolCallId: "call", toolName: "read", result: { content: "complete" } });
	assert.equal(transcript.entries.length, 1);
	assert.equal(transcript.entries[0].result?.content, "complete output");
	assert.deepEqual(transcript.entries[0].result?.details, { diagnostic: "first", warning: "late" });
	assert.equal(reduceSubagentEvent(transcript, { type: "tool_execution_start", toolCallId: "call", toolName: "read" }), transcript);
});

test("device identity preserves effective arguments and structured inner results", () => {
	const args = { query: "lookup" };
	const inner = { matches: [{ path: "full/path", diagnostics: ["complete"] }], custom: { value: true } };
	assert.deepEqual(effectiveTool("write", { path: "xd://grep", content: JSON.stringify(args) }, undefined), { toolName: "grep", args, details: undefined, dispatch: { tool: "grep", mode: "pending", path: "xd://grep" }, transportToolName: "write", transportArgs: { path: "xd://grep", content: JSON.stringify(args) } });
	const dispatch = { tool: "grep", mode: "execute", args, inner };
	let transcript = subagentTranscript(undefined);
	transcript = reduceSubagentEvent(transcript, { type: "tool_execution_end", toolCallId: "device", toolName: "write", result: { content: "matches", details: { xdev: dispatch } } });
	assert.equal(transcript.entries[0].toolName, "grep");
	assert.deepEqual(transcript.entries[0].args, args);
	assert.deepEqual(transcript.entries[0].result, { content: "matches", details: inner, dispatchEvidence: { xdev: dispatch }, dispatch });
});

test("reconnect snapshots cannot erase newer messages or revive a terminal task", () => {
	let frames = reduceSubagents([], start("Worker"));
	frames = reduceSubagents(frames, raw("Worker", "message_end", 1, "retained"));
	const stale = frames[0];
	frames = reduceSubagents(frames, raw("Worker", "message_end", 2, "newer"));
	frames = reduceSubagents(frames, { type: "subagent_lifecycle", payload: { id: "Worker", status: "failed" } });
	frames = reduceSubagents(frames, stale);
	const ingestion = new SubagentIngestion(() => {});
	for (const frame of frames) ingestion.snapshot(frame);
	ingestion.snapshot(start("Worker"));
	assert.equal(subagentStatus(ingestion.states.get("Worker")!), "failed");
	assert.equal(subagentTranscript(ingestion.states.get("Worker")?.transcript).entries.length, 2);
});

test("a live child restart clears prior run state but preserves its output history", () => {
	const id = "Worker";
	const ingestion = new SubagentIngestion(() => {});
	ingestion.event(start(id));
	ingestion.event(progress(id, 1_200, ["old output"]));
	ingestion.event({ type: "subagent_lifecycle", payload: { id, status: "failed", result: { error: "old failure", durationMs: 1_200 } } });
	ingestion.event(start(id));
	const restarted = ingestion.states.get(id)!;
	assert.equal(subagentStatus(restarted), "running");
	assert.deepEqual(restarted.progress, { id, status: "running" });
	assert.equal(restarted.result, undefined);
	ingestion.event(progress(id, 100, ["new output"]));
	const updated = ingestion.states.get(id)!;
	assert.deepEqual(subagentTranscript(updated.transcript).entries.map(entry => entry.text), ["old output", "old failure", "new output"]);
});

for (const role of ["user", "custom", "bashExecution", "pythonExecution", "branchSummary", "compactionSummary", "fileMention", "notice"]) {
	test(`nested ${role} messages preserve native role and display metadata`, () => {
		const message = { role, timestamp: 1, display: false, content: "complete native text", output: "complete execution output", summary: "complete summary" };
		const transcript = reduceSubagentEvent(subagentTranscript(undefined), { type: "message_end", message });
		assert.deepEqual(transcript.entries[0].message, message);
	});
}

test("device help and malformed payloads never become filesystem writes", () => {
	for (const content of ["help", "not JSON", "[]"]) {
		const resolved = effectiveTool("write", { path: "xd://edit", content }, undefined);
		assert.equal(resolved.toolName, "edit");
		assert.equal(resolved.dispatch?.mode, "pending");
		assert.deepEqual(resolved.args, {});
		assert.deepEqual(resolved.transportArgs, { path: "xd://edit", content });
	}
	const details = { xdev: { tool: "edit", mode: "help" } };
	assert.deepEqual(effectiveTool("write", { path: "xd://edit", content: "help" }, details), { toolName: "edit", args: {}, details, dispatch: details.xdev, transportToolName: "write", transportArgs: { path: "xd://edit", content: "help" } });
});

test("preview snapshots replace growing prefixes and explicit deltas accumulate once", () => {
	let transcript = subagentTranscript(undefined);
	for (const diff of ["a", "ab", "abc"]) transcript = reduceSubagentEvent(transcript, { type: "tool_stream_update", toolCallId: "edit", toolName: "edit", update: { diff } });
	assert.deepEqual(transcript.entries[0].preview, { diff: "abc" });
	assert.equal(transcript.entries.length, 1);
	for (const delta of ["one", "two"]) transcript = reduceSubagentEvent(transcript, { type: "tool_stream_update", toolCallId: "other", toolName: "custom", update: { delta } });
	assert.deepEqual(transcript.entries[1].preview, { delta: "onetwo" });
	transcript = reduceSubagentEvent(transcript, { type: "agent_end", messages: [] });
	assert.equal(transcript.entries[0].done, true);
	assert.equal(transcript.entries[0].previewOnly, true);
});

for (const type of ["notice", "ttsr_triggered", "todo_reminder", "config_warnings_changed", "auto_compaction_start", "auto_compaction_end", "manual_compaction_start", "manual_compaction_end", "auto_retry_start", "auto_retry_end", "retry_fallback_attempt", "retry_fallback_exhausted", "cache_warming_end"]) {
	test(`nested ${type} retains complete owned diagnostics`, () => {
		const event = { type, message: "diagnostic", error: "failed", details: { complete: "x".repeat(50_000) } };
		const transcript = reduceSubagentEvent(subagentTranscript(undefined), event);
		assert.equal(transcript.entries.length, 1);
		assert.deepEqual(transcript.activity?.[type], event);
		assert.equal(reduceSubagentEvent(transcript, event), transcript);
	});
}

for (const type of ["agent_start", "turn_start", "turn_end", "model_changed", "goal_updated", "queue_update", "advisor_cost_changed", "advisor_yielded", "cache_warming_start", "retry_fallback_succeeded"]) {
	test(`nested ${type} updates activity without an unwanted transcript row`, () => {
		const event = { type, value: "native control" };
		const transcript = reduceSubagentEvent(subagentTranscript(undefined), event);
		assert.equal(transcript.entries.length, 0);
		assert.deepEqual(transcript.activity?.[type], event);
	});
}

test("native child pause is scoped retained activity, never a duplicate message", () => {
	const message = { role: "assistant", timestamp: 1, content: [{ type: "text", text: "owned response" }] };
	const empty = subagentTranscript(undefined);
	const initial = reduceSubagentEvent(reduceSubagentEvent(empty, { type: "agent_start" }), { type: "message_end", message });
	const pause = { type: "agent_pause", messages: [message], yielded: true, awaiting: true };
	const paused = reduceSubagentEvent(initial, pause);
	assert.equal(paused.loopPaused, true);
	assert.deepEqual(paused.activity?.agent_pause, pause);
	assert.equal(paused.entries, initial.entries);
	assert.equal(reduceSubagentEvent(paused, pause), paused);
	assert.equal(reduceSubagentEvent(initial, { ...pause, awaiting: "true" }), initial);
	const resumed = reduceSubagentEvent(paused, { type: "agent_start" });
	assert.equal(mergeSubagentTranscript(resumed, paused).loopPaused, false, "A stale snapshot must not reinstate the wait");
	assert.equal(reduceSubagentEvent(resumed, pause).loopPaused, true, "A later loop can emit an identical pause payload");
});

for (const type of ["live_phase", "dictation_transcript", "host_tool_request", "response", "extension_ui_request"]) {
	test(`nested ${type} cannot mutate root-only controls`, () => {
		const transcript = subagentTranscript(undefined);
		assert.equal(reduceSubagentEvent(transcript, { type, text: "not a nested agent event" }), transcript);
	});
}

test("nested IRC reconciles a native delivery without merging another same-time message", () => {
	const message = { role: "custom", customType: "irc:incoming", timestamp: 15, display: true, content: "envelope", details: { id: "delivery-1", from: "Peer", message: "owned message" } };
	const event = { type: "irc_message", message };
	const transcript = reduceSubagentEvent(subagentTranscript(undefined), event);
	assert.deepEqual(transcript.entries[0].message, message);
	assert.equal(reduceSubagentEvent(transcript, event), transcript);
	const other = { ...message, details: { ...message.details, id: "delivery-2" } };
	const sameTime = reduceSubagentEvent(transcript, { type: "irc_message", message: other });
	const native = reduceSubagentEvent(sameTime, { type: "message_end", messageId: "native", message: { ...message, timestamp: 16 } });
	assert.deepEqual(native.entries.map(entry => entry.message?.details), [message.details, other.details]);
	assert.equal(reduceSubagentEvent(native, { type: "irc_message", message: { role: "user", content: "invalid" } }).entries.length, 2);
});

test("nested async notices deliver late diagnostics only to their stable child ID", () => {
	const ingestion = new SubagentIngestion(() => {});
	ingestion.event(start("Parent"));
	ingestion.event(start("Parent.Child"));
	ingestion.event({ type: "subagent_lifecycle", payload: { id: "Parent.Child", status: "failed" } });
	ingestion.event({ type: "subagent_event", payload: { id: "Parent", event: { type: "message_end", message: { role: "custom", customType: "async-result", timestamp: 1, display: false, content: ["<system-notice>", "Resume your work using the result below.", "child diagnostic", "</system-notice>"].join("\n"), details: { jobs: [{ type: "task", jobId: "child-job", agentId: "Parent.Child", status: "failed" }] } } } } });
	assert.equal((ingestion.states.get("Parent.Child")?.result as Record<string, unknown>).output, "child diagnostic");
	assert.equal(ingestion.states.get("Parent")?.result, undefined);
	assert.equal(subagentStatus(ingestion.states.get("Parent.Child")!), "failed");
});

test("nested goals queues and todo clearing retain scoped current state and historical reminders", () => {
	let transcript = subagentTranscript(undefined);
	const goal = { objective: "owned goal", status: "active" };
	transcript = reduceSubagentEvent(transcript, { type: "goal_updated", goal, state: { enabled: true } });
	assert.deepEqual(transcript.goal, goal);
	assert.deepEqual(transcript.goalState, { enabled: true });
	transcript = reduceSubagentEvent(transcript, { type: "queue_update", steering: ["steer"], followUp: ["follow"], liveSteered: ["live"] });
	assert.deepEqual(transcript.queue, { steering: ["steer"], followUp: ["follow"], liveSteered: ["live"] });
	const todos = [{ id: "todo", content: "owned task", status: "pending" }];
	transcript = reduceSubagentEvent(transcript, { type: "todo_reminder", todos, attempt: 1, maxAttempts: 2 });
	assert.deepEqual(transcript.todos, todos);
	const reminder = transcript.entries[0];
	transcript = reduceSubagentEvent(transcript, { type: "todo_auto_clear" });
	assert.deepEqual(transcript.todos, []);
	assert.equal(transcript.entries[0], reminder);
	assert.deepEqual(transcript.activity?.todo_reminder?.todos, todos);
	transcript = reduceSubagentEvent(transcript, { type: "goal_updated", goal: null });
	assert.equal(transcript.goal, null);
});

test("reconnect merges newer active snapshots and final diagnostics without accepting stale prefixes", () => {
	const initial = reduceSubagentEvent(subagentTranscript(undefined), { type: "message_update", messageId: "message", message: { role: "assistant", content: "active" } });
	const newer = reduceSubagentEvent(subagentTranscript(undefined), { type: "message_update", messageId: "message", message: { role: "assistant", content: "active grows", diagnostics: ["complete"] } });
	const merged = mergeSubagentTranscript(initial, newer);
	assert.equal(merged.entries.length, 1);
	assert.equal(merged.entries[0].message?.content, "active grows");
	assert.deepEqual(merged.entries[0].message?.diagnostics, ["complete"]);
	assert.equal(mergeSubagentTranscript(merged, initial), merged);
	let terminal = reduceSubagentEvent(merged, { type: "message_end", messageId: "message", message: { role: "assistant", content: "final output" } });
	assert.equal(mergeSubagentTranscript(terminal, newer), terminal);
	const late = reduceSubagentEvent(subagentTranscript(undefined), { type: "message_end", messageId: "message", message: { role: "assistant", content: "final corrected output", errorMessage: "late diagnostic" } });
	terminal = mergeSubagentTranscript(terminal, late);
	assert.equal(terminal.entries[0].message?.content, "final corrected output");
	assert.equal(terminal.entries[0].message?.errorMessage, "late diagnostic");
	assert.equal(mergeSubagentTranscript(terminal, late), terminal);
	let tool = reduceSubagentEvent(subagentTranscript(undefined), { type: "tool_execution_end", toolCallId: "same", toolName: "read", result: { content: "complete tool output", details: { first: "retained" } } });
	const toolLate = reduceSubagentEvent(subagentTranscript(undefined), { type: "tool_execution_end", toolCallId: "same", toolName: "read", result: { content: "complete", details: { warning: "late" } } });
	tool = mergeSubagentTranscript(tool, toolLate);
	assert.equal(tool.entries.length, 1);
	assert.equal(tool.entries[0].result?.content, "complete tool output");
	assert.deepEqual(tool.entries[0].result?.details, { first: "retained", warning: "late" });
	assert.equal(mergeSubagentTranscript(tool, toolLate), tool);
});

test("nested reconnect replaces an abandoned attempt even when the newer snapshot is empty", () => {
	const initial = reduceSubagentEvent(subagentTranscript(undefined), { type: "message_update", messageId: "m", message: { role: "assistant", pilotStreamAttempt: 1, content: "abandoned", diagnostics: ["old attempt"] } });
	const restarted = reduceSubagentEvent(subagentTranscript(undefined), { type: "message_update", messageId: "m", message: { role: "assistant", pilotStreamAttempt: 2, content: "" } });
	const merged = mergeSubagentTranscript(initial, restarted);
	assert.deepEqual(merged.entries, restarted.entries);
	const staleEnd = reduceSubagentEvent(initial, { type: "message_end", messageId: "m", message: { role: "assistant", pilotStreamAttempt: 1, content: "abandoned completion" } });
	assert.equal(mergeSubagentTranscript(merged, staleEnd), merged);
	const completed = reduceSubagentEvent(merged, { type: "message_end", messageId: "m", message: { role: "assistant", pilotStreamAttempt: 2, content: "final output" } });
	const recoveredCompletion = mergeSubagentTranscript(initial, completed);
	assert.deepEqual(recoveredCompletion.entries, completed.entries);
	assert.equal(recoveredCompletion.activeMessage, undefined);
	const laterAttempt = reduceSubagentEvent(subagentTranscript(undefined), { type: "message_end", messageId: "m", message: { role: "assistant", pilotStreamAttempt: 3, content: "unexpected completion" } });
	assert.equal(mergeSubagentTranscript(completed, laterAttempt), completed);
});

test("projected device results preserve complete request bodies through start update final and replay", () => {
	const request = { op: "pr_create", repo: "owner/repo", title: "complete title", body: "complete body".repeat(10_000) };
	const transportArgs = { path: "xd://github", content: JSON.stringify(request) };
	let transcript = reduceSubagentEvent(subagentTranscript(undefined), { type: "tool_execution_start", toolCallId: "pr", toolName: "write", args: transportArgs });
	const dispatch = { tool: "github", mode: "execute", args: { op: "pr_create", repo: "owner/repo" }, inner: { url: "https://example.test/pr/1" } };
	transcript = reduceSubagentEvent(transcript, { type: "tool_execution_update", toolCallId: "pr", toolName: "write", partialResult: { content: "creating", details: { xdev: dispatch } } });
	transcript = reduceSubagentEvent(transcript, { type: "tool_execution_end", toolCallId: "pr", toolName: "write", result: { content: "created", details: { xdev: dispatch } } });
	assert.deepEqual(transcript.entries[0].args, request);
	assert.deepEqual(transcript.entries[0].transportArgs, transportArgs);
	const replay = mergeSubagentTranscript(subagentTranscript(undefined), transcript);
	assert.deepEqual(replay.entries[0].args, request);
	assert.deepEqual(replay.entries[0].transportArgs, transportArgs);
});

test("cumulative subagent updates and reconnect comparisons do not serialize retained payloads", t => {
	t.mock.method(JSON, "stringify", () => { throw new Error("Cumulative output must not be serialized for comparison"); });
	let transcript = subagentTranscript(undefined);
	transcript = reduceSubagentEvent(transcript, { type: "tool_execution_start", toolCallId: "large", toolName: "custom", args: { path: "output" } });
	let output = "";
	for (let index = 0; index < 24; index++) {
		output += "large cumulative output ".repeat(1000);
		transcript = reduceSubagentEvent(transcript, { type: "tool_execution_update", toolCallId: "large", toolName: "custom", partialResult: { content: [{ type: "text", text: output }], details: { progress: index } } });
		assert.equal((transcript.entries[0].result?.content as Array<{ text: string }>)[0].text, output);
	}
	transcript = reduceSubagentEvent(transcript, { type: "tool_execution_end", toolCallId: "large", toolName: "custom", result: { content: [{ type: "text", text: output }], details: { progress: 23 } } });
	const completed = transcript;
	transcript = reduceSubagentEvent(transcript, { type: "tool_execution_end", toolCallId: "large", toolName: "custom", result: { details: { progress: 23 }, content: [{ text: output, type: "text" }] } });
	assert.equal(transcript, completed);
	transcript = reduceSubagentEvent(transcript, { type: "tool_execution_end", toolCallId: "large", toolName: "custom", result: { details: { lateDiagnostic: "failure", progress: 23 } }, isError: true });
	assert.equal((transcript.entries[0].result?.content as Array<{ text: string }>)[0].text, output);
	assert.equal(transcript.entries[0].result?.details && (transcript.entries[0].result.details as Record<string, unknown>).lateDiagnostic, "failure");
	assert.equal(transcript.entries[0].isError, true);
	const received = transcript;
	assert.equal(mergeSubagentTranscript(transcript, { entries: transcript.entries.map(entry => ({ ...entry, result: { ...entry.result } })) }), received);
	transcript = reduceSubagentEvent(transcript, { type: "message_end", messageId: "answer", message: { role: "assistant", content: [{ type: "text", text: output }] } });
	const answered = transcript;
	assert.equal(reduceSubagentEvent(transcript, { type: "message_end", messageId: "answer", message: { content: [{ text: output, type: "text" }], role: "assistant" } }), answered);
	transcript = reduceSubagentEvent(transcript, { type: "tool_stream_update", toolCallId: "preview", toolName: "custom", update: { output } });
	assert.equal(reduceSubagentEvent(transcript, { type: "tool_stream_update", toolCallId: "preview", toolName: "custom", update: { output } }), transcript);
});

test("post-return async updates settle the background job without reopening the invocation", () => {
	const args = { command: "long command" };
	const dispatch = { tool: "bash", mode: "execute", args, inner: { async: { jobId: "job", state: "running" } } };
	let transcript = reduceSubagentEvent(subagentTranscript(undefined), { type: "tool_execution_end", toolCallId: "async", toolName: "write", args: { path: "xd://bash", content: JSON.stringify(args) }, result: { content: "started", details: { xdev: dispatch } } });
	const settledInvocation = transcript;
	transcript = reduceSubagentEvent(transcript, { type: "tool_execution_update", toolCallId: "async", toolName: "write", partialResult: { content: "complete output", details: { async: { jobId: "job", state: "failed" }, exitCode: 7, diagnostic: "complete diagnostic" } }, isError: true });
	assert.equal(transcript.entries.length, 1);
	assert.equal(transcript.entries[0].done, true);
	assert.equal(transcript.entries[0].isError, true);
	assert.equal(transcript.entries[0].result?.content, "complete output");
	assert.deepEqual(transcript.entries[0].background, { jobId: "job", state: "failed" });
	assert.equal(transcript.entries[0].toolName, "bash");
	assert.equal(transcript.entries[0].transportToolName, "write");
	assert.deepEqual(transcript.entries[0].args, args);
	assert.deepEqual(transcript.entries[0].dispatch, dispatch);
	for (const details of [undefined, { async: { jobId: "other", state: "failed" } }, { async: { jobId: "job", state: "running" } }]) {
		assert.equal(reduceSubagentEvent(transcript, { type: "tool_execution_update", toolCallId: "async", toolName: "write", partialResult: { content: "stale", details } }), transcript);
	}
	assert.equal(mergeSubagentTranscript(transcript, settledInvocation), transcript);
	const replay = reduceSubagentEvent(transcript, { type: "message_end", message: { role: "toolResult", toolCallId: "async", toolName: "write", content: "old invocation return", details: { earlierDiagnostic: "received" } } });
	assert.equal(replay.entries[0].result?.content, "complete output");
	assert.equal((replay.entries[0].result?.details as Record<string, unknown>).exitCode, 7);
	assert.equal((replay.entries[0].result?.details as Record<string, unknown>).earlierDiagnostic, "received");
	assert.deepEqual(replay.entries[0].background, { jobId: "job", state: "failed" });
});

test("coalesced async output before the old invocation end remains authoritative in replay", () => {
	let transcript = reduceSubagentEvent(subagentTranscript(undefined), { type: "tool_execution_update", toolCallId: "job", toolName: "bash", partialResult: { content: "new async output", details: { async: { jobId: "job", state: "completed" }, exitCode: 0 } } });
	transcript = reduceSubagentEvent(transcript, { type: "tool_execution_end", toolCallId: "job", toolName: "bash", result: { content: "background started", details: { async: { jobId: "job", state: "running" } } } });
	assert.equal(transcript.entries[0].done, true);
	assert.equal(transcript.entries[0].result?.content, "new async output");
	assert.deepEqual(transcript.entries[0].background, { jobId: "job", state: "completed" });
});

for (const kind of ["tool", "message"]) {
	test(`same-ID terminal ${kind} output retains distinct media and deduplicates A-B-A`, () => {
		const first = [{ type: "text", text: "same text" }, { type: "image", data: "first", mimeType: "image/png" }];
		const second = [{ type: "text", text: "same text" }, { type: "image", data: "second", mimeType: "image/png" }];
		const event = (content: unknown, warning: string) => kind === "tool"
			? { type: "tool_execution_end", toolCallId: "same", toolName: "read", result: { content, details: { warning } } }
			: { type: "message_end", messageId: "same", message: { role: "assistant", content, details: { warning } } };
		let transcript = reduceSubagentEvent(subagentTranscript(undefined), event(first, "first diagnostic"));
		transcript = reduceSubagentEvent(transcript, event(second, "second diagnostic"));
		const secondDelivery = transcript;
		assert.deepEqual(transcript.entries[0].priorOutputs, [first]);
		assert.equal(reduceSubagentEvent(transcript, event(second.map(block => ({ ...block })), "second diagnostic")), transcript);
		transcript = reduceSubagentEvent(transcript, event(first, "first diagnostic"));
		assert.equal(transcript.entries.length, 1);
		assert.deepEqual(transcript.entries[0].priorOutputs, [second]);
		assert.deepEqual((kind === "tool" ? transcript.entries[0].result : transcript.entries[0].message)?.content, first);
		assert.equal(transcript.entries[0].priorDiagnostics?.length, 1);
		transcript = mergeSubagentTranscript(transcript, secondDelivery);
		assert.deepEqual(transcript.entries[0].priorOutputs, [first]);
		assert.equal(mergeSubagentTranscript(transcript, secondDelivery), transcript);
	});
}

test("terminal cumulative content compacts prefixes structurally without losing media", () => {
	const content = (text: string) => [{ type: "text", text }];
	let state = mergeToolResult({}, { content: content("a") }, "end");
	state = mergeToolResult(state, { content: content("ab") }, "end", true);
	assert.equal(state.priorOutputs, undefined);
	const cumulative = state;
	assert.equal(mergeToolResult(state, { content: content("a") }, "end", true), cumulative);
	state = mergeToolResult(state, { content: [{ type: "text", text: "ab" }, { type: "image", data: "received", mimeType: "image/png" }] }, "end", true);
	assert.equal(state.priorOutputs, undefined);
	assert.equal(mergeToolResult(state, { content: content("ab") }, "end", true), state);
});

test("device execution keeps effective identity and transport evidence across inner async updates and reconnect", () => {
	const request = { path: "received/path", content: "received body" };
	const transportArgs = { path: "xd://write", content: JSON.stringify(request) };
	const dispatch = { tool: "write", mode: "execute", args: request, inner: { async: { jobId: "device-job", state: "running" } } };
	let transcript = reduceSubagentEvent(subagentTranscript(undefined), { type: "tool_execution_start", toolCallId: "write-device", toolName: "write", args: transportArgs });
	transcript = reduceSubagentEvent(transcript, { type: "tool_execution_end", toolCallId: "write-device", toolName: "write", result: { content: "started device", details: { xdev: dispatch } } });
	const initial = transcript;
	transcript = reduceSubagentEvent(transcript, { type: "tool_execution_update", toolCallId: "write-device", toolName: "write", partialResult: { content: "exact inner generic output", details: { async: { jobId: "device-job", state: "completed" }, completeDiagnostic: "received diagnostic" } } });
	assert.equal(transcript.entries[0].toolName, "write");
	assert.equal(transcript.entries[0].transportToolName, "write");
	assert.deepEqual(transcript.entries[0].args, request);
	assert.deepEqual(transcript.entries[0].transportArgs, transportArgs);
	assert.deepEqual(transcript.entries[0].dispatch, dispatch);
	assert.equal(transcript.entries[0].result?.content, "exact inner generic output");
	assert.deepEqual(transcript.entries[0].result?.dispatch, dispatch);
	assert.deepEqual(mergeSubagentTranscript(subagentTranscript(undefined), transcript), transcript);
	assert.equal(mergeSubagentTranscript(transcript, initial), transcript);
});

test("reconnect enriches a completed invocation only from its matching background job", () => {
	const initial = reduceSubagentEvent(subagentTranscript(undefined), { type: "tool_execution_end", toolCallId: "job", toolName: "bash", result: { content: "started", details: { async: { jobId: "owned", state: "running" } } } });
	const snapshot = reduceSubagentEvent(subagentTranscript(undefined), { type: "tool_execution_update", toolCallId: "job", toolName: "bash", partialResult: { content: "all late output", details: { async: { jobId: "owned", state: "completed" }, exitCode: 0 } } });
	const merged = mergeSubagentTranscript(initial, snapshot);
	assert.equal(merged.entries[0].done, true);
	assert.equal(merged.entries[0].result?.content, "all late output");
	assert.deepEqual(merged.entries[0].background, { jobId: "owned", state: "completed" });
	assert.equal(mergeSubagentTranscript(merged, snapshot), merged);
	const ordinary = reduceSubagentEvent(subagentTranscript(undefined), { type: "tool_execution_end", toolCallId: "ordinary", toolName: "read", result: { content: "completed read" } });
	assert.equal(reduceSubagentEvent(ordinary, { type: "tool_execution_update", toolCallId: "ordinary", toolName: "read", partialResult: { content: "unowned async update", details: { async: { jobId: "unowned", state: "completed" } } } }), ordinary);
});

test("growing terminal text alongside identical media does not archive cumulative prefixes", () => {
	const result = (text: string) => ({ content: [{ type: "text", text }, { type: "image", data: "same media", mimeType: "image/png" }] });
	let state = mergeToolResult({}, result("prefix"), "end");
	state = mergeToolResult(state, result("prefix grows"), "end", true);
	assert.equal(state.priorOutputs, undefined);
	assert.equal(mergeToolResult(state, result("prefix"), "end", true), state);
});

test("coalesced running async evidence survives the original running invocation return", () => {
	const update = { type: "tool_execution_update", toolCallId: "running-job", toolName: "bash", partialResult: { content: "complete running output received after start", details: { async: { jobId: "running-job", state: "running", elapsed: 90 }, diagnostic: "new diagnostic" } } };
	const originalEnd = { type: "tool_execution_end", toolCallId: "running-job", toolName: "bash", result: { content: "background job started", details: { async: { jobId: "running-job", state: "running", elapsed: 1 }, diagnostic: "old start diagnostic", initialField: "retain" } } };
	let transcript = reduceSubagentEvent(subagentTranscript(undefined), update);
	transcript = reduceSubagentEvent(transcript, originalEnd);
	assert.equal(transcript.entries[0].done, true);
	assert.equal(transcript.entries[0].result?.content, update.partialResult.content);
	assert.deepEqual(transcript.entries[0].background, update.partialResult.details.async);
	assert.equal((transcript.entries[0].result?.details as Record<string, unknown>).diagnostic, "new diagnostic");
	assert.equal((transcript.entries[0].result?.details as Record<string, unknown>).initialField, "retain");
	assert.equal(transcript.entries[0].asyncUpdated, true);
	assert.equal(reduceSubagentEvent(transcript, originalEnd), transcript);
	const staleSnapshot = reduceSubagentEvent(subagentTranscript(undefined), originalEnd);
	assert.equal(mergeSubagentTranscript(transcript, staleSnapshot), transcript);
	const freshUpdate = { ...update, partialResult: { content: "fresh live running output", details: { ...update.partialResult.details, diagnostic: "fresh live diagnostic" } } };
	transcript = reduceSubagentEvent(transcript, freshUpdate);
	assert.equal(transcript.entries[0].result?.content, freshUpdate.partialResult.content);
	assert.equal((transcript.entries[0].result?.details as Record<string, unknown>).diagnostic, "fresh live diagnostic");
});

test("sustained async diagnostic updates use keyed history and preserve replay order", () => {
	const diagnostic = (warning: number, state = "running") => ({ details: { async: { jobId: "job", state }, warning } });
	const seeded = 1000;
	const history = Array.from({ length: seeded }, (_, warning) => diagnostic(warning));
	let state = mergeToolResult({}, diagnostic(seeded), "snapshot", false, undefined, [...history, history[0]]);
	assert.deepEqual([...state.priorDiagnostics!], history);
	const original = state;
	setScaleWorkEnabled(true);
	try {
		for (let warning = seeded + 1; warning <= seeded + 32; warning++) {
			const before = state.priorDiagnostics;
			state = mergeToolResult(state, diagnostic(warning), "update", true);
			assert.ok(before instanceof OrderedDiagnostics && state.priorDiagnostics instanceof OrderedDiagnostics);
			assert.deepEqual(state.priorDiagnostics.updatesFrom(before), { removed: [], appended: [[warning - 1, diagnostic(warning - 1)]] });
		}
		assert.ok(getScaleWork()!.diagnosticsCompared < 200, "live updates must not rescan the seeded history");
		assert.ok(getScaleWork()!.diagnosticTreeVisited < 1200, "updates and projections must touch only changed tree paths");
		assert.equal(getScaleWork()!.diagnosticsMaterialized, 0, "no ordered history arrays should be built on the live path");
	} finally { setScaleWorkEnabled(false); }
	assert.deepEqual([...state.priorDiagnostics!], [...history, ...Array.from({ length: 32 }, (_, i) => diagnostic(seeded + i))]);
	const beforeReturn = state.priorDiagnostics;
	state = mergeToolResult(state, diagnostic(0), "update", true);
	assert.ok(beforeReturn instanceof OrderedDiagnostics && state.priorDiagnostics instanceof OrderedDiagnostics);
	assert.deepEqual(state.priorDiagnostics.updatesFrom(beforeReturn), { removed: [0], appended: [[seeded + 32, diagnostic(seeded + 32)]] });
	assert.deepEqual([...state.priorDiagnostics], [...history.slice(1), ...Array.from({ length: 33 }, (_, i) => diagnostic(seeded + i))]);
	state = mergeToolResult(state, diagnostic(0, "failed"), "update", true);
	const replay = JSON.parse(JSON.stringify(state));
	assert.deepEqual(replay.priorDiagnostics.at(-1), diagnostic(0));
	assert.deepEqual(state.result, diagnostic(0, "failed"));
	assert.equal(mergeToolResult(state, replay.result, "snapshot", true, undefined, replay.priorDiagnostics), state);
	assert.deepEqual([...mergeToolResult(original, diagnostic(1), "update", true).priorDiagnostics!], [history[0], ...history.slice(2), diagnostic(seeded)]);
});

test("buffered terminal invocation snapshot settles without replacing coalesced async evidence", () => {
	const update = reduceSubagentEvent(subagentTranscript(undefined), { type: "tool_execution_update", toolCallId: "snapshot-job", toolName: "bash", partialResult: { content: "latest running output", details: { async: { jobId: "snapshot-job", state: "running" } } } });
	const end = reduceSubagentEvent(subagentTranscript(undefined), { type: "tool_execution_end", toolCallId: "snapshot-job", toolName: "bash", result: { content: "job started", details: { async: { jobId: "snapshot-job", state: "running" } } } });
	const merged = mergeSubagentTranscript(update, end);
	assert.equal(merged.entries[0].done, true);
	assert.equal(merged.entries[0].result?.content, "latest running output");
	assert.equal(merged.entries[0].asyncUpdated, true);
	assert.equal(mergeSubagentTranscript(merged, end), merged);
});

test("wrong-job async events before invocation completion cannot change status identity or arguments", () => {
	const args = { command: "owned command" };
	const transportArgs = { path: "xd://bash", content: JSON.stringify(args) };
	const dispatch = { tool: "bash", mode: "execute", args, inner: { async: { jobId: "owned-job", state: "running" } } };
	let transcript = reduceSubagentEvent(subagentTranscript(undefined), { type: "tool_execution_start", toolCallId: "owned-call", toolName: "write", args: transportArgs });
	transcript = reduceSubagentEvent(transcript, { type: "tool_execution_update", toolCallId: "owned-call", toolName: "write", partialResult: { content: "owned running output", details: { xdev: dispatch } } });
	const wrongResult = { content: "foreign failure", details: { xdev: { tool: "edit", mode: "execute", args: { path: "foreign path" }, inner: { async: { jobId: "wrong-job", state: "failed" }, error: "foreign error" } } }, isError: true };
	for (const type of ["tool_execution_update", "tool_execution_end"]) {
		const rejected = reduceSubagentEvent(transcript, { type, toolCallId: "owned-call", toolName: "write", args: { path: "xd://edit", content: "foreign args" }, ...(type === "tool_execution_update" ? { partialResult: wrongResult } : { result: wrongResult }), isError: true });
		assert.equal(rejected, transcript);
	}
	const wrongSnapshot = reduceSubagentEvent(subagentTranscript(undefined), { type: "tool_execution_end", toolCallId: "owned-call", toolName: "write", args: { path: "xd://edit", content: "foreign args" }, result: wrongResult, isError: true });
	assert.equal(mergeSubagentTranscript(transcript, wrongSnapshot), transcript);
	transcript = reduceSubagentEvent(transcript, { type: "tool_execution_end", toolCallId: "owned-call", toolName: "write", result: { content: "started", details: { xdev: dispatch } } });
	assert.equal(transcript.entries[0].done, true);
	assert.notEqual(transcript.entries[0].isError, true);
	assert.equal(transcript.entries[0].toolName, "bash");
	assert.deepEqual(transcript.entries[0].args, args);
	assert.deepEqual(transcript.entries[0].transportArgs, transportArgs);
	assert.deepEqual(transcript.entries[0].dispatch, dispatch);
	assert.equal(transcript.entries[0].result?.content, "owned running output");
});

test("terminal coalesced async output still learns original execute dispatch and diagnostics", () => {
	const args = { command: "original command" };
	const transportArgs = { path: "xd://bash", content: JSON.stringify(args) };
	const dispatch = { tool: "bash", mode: "execute", args, inner: { async: { jobId: "dispatch-job", state: "running" }, originalDiagnostic: "original diagnostic" } };
	const start = { type: "tool_execution_start", toolCallId: "dispatch-call", toolName: "write", args: transportArgs };
	const update = { type: "tool_execution_update", toolCallId: "dispatch-call", toolName: "write", partialResult: { content: "full terminal output", details: { async: { jobId: "dispatch-job", state: "completed" }, exitCode: 0, latestDiagnostic: "latest diagnostic" } } };
	const end = { type: "tool_execution_end", toolCallId: "dispatch-call", toolName: "write", result: { content: "job started", details: { xdev: dispatch, outerDiagnostic: "complete outer diagnostic" } } };
	let transcript = reduceSubagentEvent(subagentTranscript(undefined), start);
	transcript = reduceSubagentEvent(transcript, update);
	const active = transcript;
	transcript = reduceSubagentEvent(transcript, end);
	assert.equal(transcript.entries[0].done, true);
	assert.equal(transcript.entries[0].result?.content, "full terminal output");
	assert.deepEqual(transcript.entries[0].background, { jobId: "dispatch-job", state: "completed" });
	assert.deepEqual(transcript.entries[0].dispatch, dispatch);
	assert.deepEqual(transcript.entries[0].result?.dispatch, dispatch);
	assert.deepEqual(transcript.entries[0].result?.dispatchEvidence, end.result.details);
	assert.deepEqual(transcript.entries[0].args, args);
	assert.deepEqual(transcript.entries[0].transportArgs, transportArgs);
	assert.equal((transcript.entries[0].result?.details as Record<string, unknown>).originalDiagnostic, "original diagnostic");
	assert.equal((transcript.entries[0].result?.details as Record<string, unknown>).latestDiagnostic, "latest diagnostic");
	assert.equal(reduceSubagentEvent(transcript, end), transcript);
	const originalSnapshot = reduceSubagentEvent(reduceSubagentEvent(subagentTranscript(undefined), start), end);
	const merged = mergeSubagentTranscript(active, originalSnapshot);
	assert.equal(merged.entries[0].done, true);
	assert.equal(merged.entries[0].result?.content, "full terminal output");
	assert.deepEqual(merged.entries[0].dispatch, dispatch);
	assert.deepEqual(merged.entries[0].result?.dispatch, dispatch);
	assert.equal((merged.entries[0].result?.details as Record<string, unknown>).originalDiagnostic, "original diagnostic");
	assert.deepEqual(merged.entries[0].result?.dispatchEvidence, end.result.details);
});
