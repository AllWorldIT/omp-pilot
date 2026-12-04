// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { CONTEXT_MARKER } from "../../src/shared/mentions";

// The webview's module initializes its VS Code API on import; supply it before loading under Node.
Reflect.set(globalThis, "acquireVsCodeApi", () => ({}));
const { findRanges, messageSearchText } = await import("../../src/webview/components/transcript/find");
Reflect.deleteProperty(globalThis, "acquireVsCodeApi");

test("Find matches lowercase queries case-insensitively and keeps uppercase queries exact", () => {
	assert.deepEqual(findRanges("Needle NEEDLE needle", "needle"), [[0, 6], [7, 13], [14, 20]]);
	assert.deepEqual(findRanges("Needle NEEDLE needle", "Needle"), [[0, 6]]);
	assert.deepEqual(findRanges("ababa", "aba"), [[0, 3]]);
	assert.deepEqual(findRanges("Needle", ""), []);
});

test("Offscreen message search projects assistant text, thinking summaries and visible errors only", () => {
	assert.equal(messageSearchText({
		role: "assistant",
		stopReason: "error",
		errorMessage: "Visible failure",
		details: { raw: "message transport" },
		content: [
			{ type: "text", text: "Visible answer", extra: "raw text metadata" },
			{ type: "thinking", thinking: "**Visible summary**", summary: true, signature: "raw signature" },
			{ type: "toolCall", arguments: { command: "raw tool argument" } },
			{ type: "redactedThinking", thinking: "hidden thought" },
			{ type: "fallback", text: "hidden fallback" },
			{ type: "anthropicServerTool", block: { output: "raw provider output" } },
			{ type: "future", payload: "raw unknown evidence" },
		],
	}), ["Visible answer", "Visible summary...", "Visible failure"].join("\n"));
});

test("Offscreen task Find counts the full displayed headline and remainder once and excludes provider metadata", () => {
	const headline = "Inspecting <retry> wrappers before requesting another attempt from the provider.";
	const remainder = "Read the backoff policy again.";
	const rawThought = "Ordinary unmarked thinking.";
	const message = {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: ["", ` **${headline}** `, "\t", remainder, ""].join("\n"), summary: true, duration: 25, providerNote: { trace: "raw metadata" }, signature: "opaque signature" },
			{ type: "thinking", thinking: rawThought },
		],
	};
	const taskText = messageSearchText(message, true);
	assert.equal(taskText, [headline, remainder, rawThought].join("\n"));
	assert.equal(findRanges(taskText, headline).length, 1);
	assert.equal(findRanges(taskText, remainder).length, 1);
	assert.equal(messageSearchText(message), [`${headline.slice(0, -1)}...`, `${remainder.slice(0, -1)}...`, rawThought].join("\n"));
});

test("An offscreen retried failure has one searchable reason alongside the retry timing", () => {
	const message = { role: "assistant", content: "Partial answer", stopReason: "error", errorMessage: "Rate limit exceeded", pilotRetryStatus: "Retrying (1/10) in 30s" };
	assert.equal(messageSearchText(message), "Partial answer\nRetrying (1/10) in 30s: Rate limit exceeded");
});

test("Offscreen search uses the visible body of each supported record rather than its raw backing data", () => {
	const prompt = ["Typed prompt", "", "---", CONTEXT_MARKER, "", "Hidden editor context"].join("\n");
	assert.equal(messageSearchText({ role: "user", content: prompt }), "Typed prompt");
	assert.equal(messageSearchText({ role: "bashExecution", command: "ls", output: "files", details: { output: "raw" } }), "ls\nfiles");
	assert.equal(messageSearchText({ role: "commandOutput", text: "Visible command output", output: "raw" }), "Visible command output");
	assert.equal(messageSearchText({ role: "branchSummary", summary: "Visible branch summary", record: { title: "raw" } }), "Branch summary\nVisible branch summary");
	assert.equal(messageSearchText({ role: "custom", customType: "async-notify", content: "raw notice", details: { reports: [{ type: "bash", id: "job", pattern: "ready", lines: ["Visible job output"] }] } }), "job\nready\nVisible job output");
	assert.equal(messageSearchText({ role: "custom", customType: "irc:incoming", content: "raw notice", details: { from: "peer", message: "Visible message", extra: "raw" } }), "peer\nVisible message");
});

test("Offscreen search excludes messages that do not have their own visible row", () => {
	for (const record of [
		{ role: "user", display: false },
		{ role: "custom", customType: "async-result" },
		{ role: "toolResult" },
		{ role: "sideQuestion" },
	]) {
		assert.equal(messageSearchText({ ...record, content: "hidden content" }), "");
	}
});
