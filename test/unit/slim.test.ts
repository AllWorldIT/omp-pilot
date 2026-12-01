// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { slimFrame, slimMessage, slimRunningTool } from "../../src/ext/slim";

const progress = {
	id: "worker-1",
	index: 0,
	agent: "task",
	parentToolCallId: "task-call",
	status: "running",
	task: "Inspect transport",
	assignment: "Preserve task output",
	description: "Transport regression coverage",
	lastIntent: "Reading frames",
	stage: "executing",
	currentTool: "read",
	currentToolArgs: "src/ext/slim.ts",
	currentToolIntent: "Inspecting task details",
	toolCount: 3,
	exitCode: 0,
	aborted: false,
	abortReason: "",
	output: "Partial task output",
	stderr: "Partial diagnostic",
	error: "Recoverable worker error",
	recentOutput: ["Opening transport", "Inspecting task details"],
	retryFailure: { errorMessage: "First attempt failed" },
	retryState: { errorMessage: "Retrying after interruption" },
	extractedToolData: { yield: [{ type: "section", data: '{"summary":"Intermediate finding"}', error: "Yield diagnostic" }] },
};

const result = {
	id: "worker-2",
	index: 1,
	agent: "task",
	parentToolCallId: "task-call",
	status: "failed",
	output: "Final task output",
	stderr: "Compiler diagnostic",
	error: "Task failed",
	exitCode: 1,
	aborted: true,
	abortReason: "Cancelled by user",
	structuredOutput: { data: '{"summary":"Completed finding"}' },
};

function taskDetails() {
	return {
		progress: [{
			...progress,
			retryFailure: { ...progress.retryFailure, session: { messages: ["internal retry history"] } },
			retryState: { ...progress.retryState, stack: ["internal retry stack"] },
			extractedToolData: {
				yield: [{ type: "section", data: { summary: "Intermediate finding" }, error: "Yield diagnostic", session: { id: "nested" } }],
				read: [{ content: "internal tool snapshot" }],
			},
			structuredOutput: { data: "not a final result" },
			session: { messages: ["internal child history"] },
			tools: [{ arguments: { nested: "internal tool arguments" } }],
		}],
		results: [{
			...result,
			structuredOutput: { data: { summary: "Completed finding" }, schema: { internal: true } },
			session: { messages: ["internal completed history"] },
			nested: { output: "not task output" },
		}],
		session: { messages: ["internal parent history"] },
	};
}

const content = [{ type: "text", text: "Delegated work" }];

// Exercise each public route: live updates, completed events, stored history and reconnect snapshots.
const routes = [
	{
		name: "slimFrame live task update",
		transport: (details: unknown, text = content): unknown => slimFrame({
			type: "tool_execution_update", toolCallId: "task-call", toolName: "task",
			partialResult: { content: text, details, session: { messages: ["internal"] } },
		}),
		expected: (details: unknown, text = content) => ({
			type: "tool_execution_update", toolCallId: "task-call", toolName: "task",
			partialResult: { content: text, details, session: { messages: ["internal"] } },
		}),
	},
	{
		name: "slimFrame completed task result",
		transport: (details: unknown, text = content): unknown => slimFrame({
			type: "tool_execution_end", toolCallId: "task-call", toolName: "task", isError: true,
			result: { content: text, details, session: { messages: ["internal"] } },
		}),
		expected: (details: unknown, text = content) => ({
			type: "tool_execution_end", toolCallId: "task-call", toolName: "task", isError: true,
			result: { content: text, details, session: { messages: ["internal"] } },
		}),
	},
	{
		name: "slimMessage task history",
		transport: (details: unknown, text = content): unknown => slimMessage({
			role: "toolResult", timestamp: 123, toolCallId: "task-call", toolName: "task", isError: true,
			content: text, details, session: { messages: ["internal"] },
		}),
		expected: (details: unknown, text = content) => ({
			role: "toolResult", timestamp: 123, toolCallId: "task-call", toolName: "task", isError: true,
			content: text, details, session: { messages: ["internal"] },
		}),
	},
	{
		name: "slimRunningTool task snapshot",
		transport: (details: unknown, text = content): unknown => slimRunningTool({
			toolCallId: "task-call", toolName: "task", args: { task: "Inspect transport" }, intent: "Delegating transport work",
			partialResult: { content: text, details, session: { messages: ["internal"] } },
		}),
		expected: (details: unknown, text = content) => ({
			toolCallId: "task-call", toolName: "task", args: { task: "Inspect transport" }, intent: "Delegating transport work",
			partialResult: { content: text, details, session: { messages: ["internal"] } },
		}),
	},
];

for (const route of routes) {
	test(`${route.name} retains complete nested output and structured task results`, () => {
		assert.deepEqual(route.transport(taskDetails()), route.expected(taskDetails()));
	});

	test(`${route.name} preserves oversized task output and diagnostics`, () => {
		const output = "o".repeat(40_001);
		const diagnostic = "e".repeat(4_001);
		const yielded = "y".repeat(12_001);
		const details = {
			progress: [{
				id: "worker-1", output, stderr: diagnostic, error: diagnostic,
				recentOutput: [diagnostic],
				retryFailure: { errorMessage: diagnostic },
				retryState: { errorMessage: diagnostic },
				extractedToolData: { yield: [{ type: "section", data: yielded, error: diagnostic }] },
			}],
			results: [{ id: "worker-2", output, abortReason: diagnostic, structuredOutput: { data: output } }],
		};
		assert.deepEqual(route.transport(details), route.expected(details));
	});
}

test("live task updates, snapshots, completed results and history preserve complete text", () => {
	const text = [{ type: "text", text: `start${"x".repeat(100_000)}end` }];
	for (const route of routes) assert.deepEqual(route.transport({}, text), route.expected({}, text), route.name);
});

test("task progress preserves all recent output and extracted yields", () => {
	const recentOutput = Array.from({ length: 10 }, (_, index) => `line ${index}`);
	const yields = Array.from({ length: 10 }, (_, index) => ({ type: "section", data: `finding ${index}`, error: `diagnostic ${index}` }));
	const route = routes[0];
	const details = { progress: [{ recentOutput, extractedToolData: { yield: yields } }] };
	assert.deepEqual(route.transport(details), route.expected(details));
});

test("background wait and async notice metadata preserve IDs, structures and full payloads", () => {
	const output = "o".repeat(40_001);
	const jobs = [{
		id: "Worker-2", jobId: "Worker-2", agentUrlId: "Worker", agentId: "Worker", type: "task", status: "failed",
		resultText: output, errorText: output,
		structured: { status: "valid", data: { summary: "Wait payload" } },
		schema: { status: "invalid", error: "Validation failed", data: { summary: "Notice payload" } },
		session: { messages: ["private"] }, widget: { large: "private" },
	}];
	const expected = jobs;
	assert.deepEqual(slimMessage({ role: "custom", customType: "async-result", details: { jobs } }), {
		role: "custom", customType: "async-result", details: { jobs: expected },
	});
	assert.deepEqual(slimFrame({ type: "tool_execution_end", toolCallId: "wait-call", toolName: "wait", isError: false, result: { content: [], details: { op: "wait", jobs } } }), {
		type: "tool_execution_end", toolCallId: "wait-call", toolName: "wait", isError: false, result: { content: [], details: { op: "wait", jobs: expected } },
	});
});

test("transport preserves mixed media, unknown blocks, complete arguments, diffs and nested device results", () => {
	const text = "complete".repeat(20_000);
	const details = { xdev: { tool: "edit", mode: "execute", args: { patch: text }, inner: { oldText: text, newText: text, diff: text, diagnostics: { entries: [{ message: text }] }, custom: [1, { text }] } } };
	const message = { role: "toolResult", toolCallId: "device", toolName: "write", content: [{ type: "text", text }, { type: "image", mimeType: "image/png", data: "a".repeat(2_000_001) }, { type: "future", value: { text } }], details };
	assert.deepEqual(slimMessage(message, true), message);
	const frame = { type: "tool_execution_update", toolCallId: "device", toolName: "write", args: { content: text }, partialResult: { content: message.content, details, isError: true } };
	assert.deepEqual(slimFrame(frame), frame);
});

test("tool_stream_update crosses root and nested transport without losing previews", () => {
	const event = { type: "tool_stream_update", toolCallId: "edit", toolName: "edit", update: { diff: "d".repeat(90_000) } };
	assert.deepEqual(slimFrame(event), event);
	const nested = { type: "subagent_event", payload: { id: "worker", event } };
	assert.deepEqual(slimFrame(nested), nested);
});

for (const type of ["start", "text_start", "text_delta", "text_end", "thinking_start", "thinking_delta", "thinking_end", "toolcall_start", "toolcall_delta", "toolcall_end", "image_end", "done", "error"]) {
	test(`message_update ${type} preserves the complete full-message projection`, () => {
		const message = { role: "assistant", content: [{ type: "text", text: "x".repeat(50_000) }, { type: "thinking", thinking: "thought" }, { type: "image", mimeType: "image/png", data: "image" }], errorMessage: "diagnostic" };
		assert.deepEqual(slimFrame({ type: "message_update", messageId: "same", message, assistantMessageEvent: { type, delta: "redundant" } }), { type: "message_update", messageId: "same", message });
	});
}
