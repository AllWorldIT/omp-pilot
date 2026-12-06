// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { createFindMatcher } from "../../src/webview/components/transcript/find-text";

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

test("Find returns original UTF-16 offsets when lowercase expands a character", () => {
	assert.deepEqual(findRanges("😀İstanbul and İstanbul", "stanbul"), [[3, 10], [16, 23]]);
	assert.deepEqual(findRanges("İ!İ", "\u0307"), [[0, 1], [2, 3]]);
	assert.deepEqual(findRanges("İΟΣ", "ος"), [[1, 3]]);
	assert.deepEqual(findRanges("İstanbul", "İst"), [[0, 3]]);
});

test("Folded hits that share an original character do not overlap or inflate the count", () => {
	assert.deepEqual(findRanges("İİİ", "\u0307i"), [[0, 2]]);
	assert.equal(createFindMatcher("\u0307i").count("İİİ"), 1);
});

test("Offscreen search uses the visible body of each supported literal record rather than its raw backing data", () => {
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
