// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { SubagentPresentationStore } from "../../src/shared/presentation";
import { subagentTranscript } from "../../src/shared/subagent-transcript";
import { TRANSCRIPT_PAGE_SIZE, TranscriptPageIndex, compareTranscriptCursors } from "../../src/shared/transcript-page";

function childIds(payloads: unknown[]): string[] {
	return payloads.flatMap(payload => subagentTranscript((payload as Record<string, unknown>).transcript).entries.map(entry => entry.id));
}

test("paging a shared boundary preserves child receipt order and omits nested loop history", () => {
	const index = new TranscriptPageIndex("recorded:session/path");
	const store = new SubagentPresentationStore([], (frame, changes) => {
		if (changes) index.updateSubagent(frame, changes);
		else index.replaceSubagent(frame);
	});
	for (let i = 0; i <= TRANSCRIPT_PAGE_SIZE; i++) {
		store.apply({ type: "subagent_event", payload: { id: "worker", placement: { transcriptIndex: 0, receipt: i + 1 },
			event: { type: "message_end", messageId: String(i), message: { role: "assistant", content: `child ${i}` } } } });
	}
	store.apply({ type: "subagent_event", payload: { id: "worker", event: { type: "agent_pause", yielded: true, awaiting: true, messages: ["opaque raw loop history"] } } });
	const tail = index.page(7, null);
	assert.ok(tail?.before);
	assert.deepEqual(tail.messages, []);
	assert.deepEqual(childIds(tail.subagents.map(frame => frame.payload)), Array.from({ length: TRANSCRIPT_PAGE_SIZE }, (_, i) => `message:assistant:${i + 1}`));
	assert.ok(!JSON.stringify(tail).includes("opaque raw loop history"));
	const first = index.page(9, tail.before);
	assert.ok(first);
	assert.equal(first.before, null);
	assert.deepEqual(childIds(first.subagents.map(frame => frame.payload)), ["message:assistant:0"]);
	const oldest = index.page(9, null, undefined, "oldest");
	assert.ok(oldest.after);
	assert.equal(oldest.before, null);
	assert.deepEqual(childIds(oldest.subagents.map(frame => frame.payload)), Array.from({ length: TRANSCRIPT_PAGE_SIZE }, (_, i) => `message:assistant:${i}`));
	const remainder = index.page(9, oldest.after, undefined, "newer");
	assert.ok(remainder);
	assert.equal(remainder.after, null);
	assert.deepEqual(childIds(remainder.subagents.map(frame => frame.payload)), [`message:assistant:${TRANSCRIPT_PAGE_SIZE}`]);
	index.invalidate();
	assert.equal(index.page(9, tail.before), null);
});

test("explicit oldest pages have no next cursor when all retained evidence fits", () => {
	const index = new TranscriptPageIndex("recorded");
	const empty = index.page(0, null, undefined, "oldest");
	assert.equal(empty.anchor, null);
	assert.equal(empty.before, null);
	assert.equal(empty.after, null);

	const messages = Array.from({ length: TRANSCRIPT_PAGE_SIZE }, (_, i) => `root ${i}`);
	index.rebuildRoot(messages);
	const page = index.page(0, null, undefined, "oldest");
	assert.ok(page.anchor);
	assert.equal(page.before, null);
	assert.equal(page.after, null);
	assert.deepEqual(page.messages, messages);
});

test("opaque cursors compare exact evidence positions within one generation", () => {
	const index = new TranscriptPageIndex("session/path");
	index.updateRuntime({ type: "extension_error", error: "first" }, 0, 2);
	index.updateRuntime({ type: "extension_error", error: "second" }, 0, 10);
	const first = index.page(10, null);
	assert.ok(first.anchor);
	const second = index.page(10, first.anchor, undefined, "newer");
	assert.ok(second?.anchor);
	assert.equal(first.offset, second.offset);
	assert.ok((compareTranscriptCursors(first.anchor, second.anchor) ?? 0) < 0);
	assert.ok((compareTranscriptCursors(second.anchor, first.anchor) ?? 0) > 0);
	assert.equal(compareTranscriptCursors(first.anchor, first.anchor), 0);

	const other = new TranscriptPageIndex("other");
	other.rebuildRoot(["unrelated"]);
	const unrelated = other.page(0, null).anchor;
	assert.ok(unrelated);
	assert.equal(compareTranscriptCursors(first.anchor, unrelated), undefined);
	assert.equal(compareTranscriptCursors(first.anchor, "not a cursor"), undefined);
	index.invalidate();
	const subsequent = index.page(10, null).anchor;
	assert.ok(subsequent);
	assert.equal(compareTranscriptCursors(first.anchor, subsequent), undefined);
});

test("page offsets preserve absolute indices when a root message first appeared before its final slot", () => {
	const index = new TranscriptPageIndex("root");
	const messages = Array.from({ length: TRANSCRIPT_PAGE_SIZE + 1 }, (_, i) => ({ content: `root ${i}` }));
	const earlyAssistant = { content: "Assistant", pilotPlacement: { transcriptIndex: 0, receipt: 1 } };
	index.rebuildRoot([...messages, earlyAssistant]);
	const tail = index.page(0, null);
	assert.ok(tail?.before);
	assert.equal(tail.offset, 1);
	assert.equal(tail.rootCount, messages.length + 1);
	const earlier = index.page(0, tail.before);
	assert.ok(earlier);
	assert.equal(earlier.offset, 0);
	assert.deepEqual(earlier.messages, [messages[0], earlyAssistant]);
	assert.deepEqual(earlier.messageIndices, [0, messages.length]);
});

test("retained runtime positions follow their frames and survive coalescing", () => {
	const index = new TranscriptPageIndex("runtime");
	index.rebuildRoot(["root"]);
	const first = { type: "thinking_level_changed", effective: "low" };
	const diagnostic = { type: "extension_error", error: "diagnostic" };
	const latest = { ...first, effective: "high" };
	index.updateRuntime(first, 0, 1);
	index.updateRuntime(diagnostic, 1, 2);
	index.updateRuntime(latest, 1, 3, first);
	const page = index.page(3, null);
	assert.deepEqual(page.runtimeEvents, [diagnostic, latest]);
	assert.deepEqual(page.runtimePlacements, [{ transcriptIndex: 1, receipt: 2 }, { transcriptIndex: 0, receipt: 1 }]);
});
