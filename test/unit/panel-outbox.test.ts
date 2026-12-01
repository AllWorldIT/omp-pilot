// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import "./webview-shim";
import assert from "node:assert/strict";
import { test } from "node:test";
import { canReplacePanelMessage } from "../../src/ext/panel-outbox";
import { slimFrame } from "../../src/ext/slim";
import type { OmpFrame } from "../../src/shared/protocol";
import { subagentTranscript } from "../../src/shared/subagent-transcript";
import type { ToWebview } from "../../src/shared/webview";
import { SubagentIngestion } from "../../src/webview/subagent-ingestion";

type Data = Record<string, unknown>;
type PanelEvent = Extract<ToWebview, { type: "event" }>;

function event(ev: OmpFrame): PanelEvent {
	return { type: "event", ev };
}

function child(ev: OmpFrame): PanelEvent {
	return event({ type: "subagent_event", payload: { id: "worker", transcriptIndex: 3, event: ev } });
}

function update(content: unknown, messageFields: Data = {}, eventFields: Data = {}): PanelEvent {
	return child({ type: "message_update", message: { role: "assistant", timestamp: 42, content, ...messageFields }, ...eventFields });
}

function batch(frames: readonly ToWebview[]): ToWebview[] {
	const outbox: ToWebview[] = [];
	for (const frame of frames) {
		const index = outbox.length - 1;
		if (canReplacePanelMessage(outbox[index], frame)) outbox[index] = frame;
		else outbox.push(frame);
	}
	return outbox;
}

function workerTranscript(frames: readonly ToWebview[]) {
	const ingestion = new SubagentIngestion(() => {});
	for (const frame of frames) if (frame.type === "event") ingestion.event(slimFrame(frame.ev)!);
	return subagentTranscript(ingestion.states.get("worker")?.transcript);
}

test("only adjacent root updates for the same message or tool are coalesced", () => {
	const message = (messageId: string, content: string) => event({ type: "message_update", messageId, message: { role: "assistant", content } });
	const tool = (toolCallId: string, content: string) => event({ type: "tool_execution_update", toolCallId, partialResult: { content } });
	const first = message("one", "a");
	const last = message("one", "abc");
	const earlierTool = tool("call", "full answer");
	const laterTool = tool("call", "full");
	assert.deepEqual(batch([first, last, earlierTool, laterTool]), [last, laterTool]);
	for (const barrier of [message("other", "ab"), update("ab"), earlierTool, { type: "connection", connected: false } as const]) {
		assert.deepEqual(batch([first, barrier, last]), [first, barrier, last]);
	}
	for (const barrier of [tool("other", "evidence"), update("ab")]) {
		assert.deepEqual(batch([earlierTool, barrier, laterTool]), [earlierTool, barrier, laterTool]);
	}
});

test("child corrections followed by growth preserve evidence from a previous flush", () => {
	const delivered = batch([update("old text")]);
	for (const pending of [["new", "new corrected text"], ["old", "old v2", "old v2 corrected text"]]) {
		const frames = pending.map(content => update(content));
		const transcript = workerTranscript([...delivered, ...batch(frames)]);
		assert.deepEqual(transcript.entries.map(entry => [entry.message?.content, entry.priorOutputs]), [[pending.at(-1), ["old text"]]]);
	}
});

test("child restart boundaries and stale attempts survive delivery in order", () => {
	const first = update("abandoned output", { id: "message" });
	const preview = child({ type: "tool_stream_update", toolCallId: "abandoned", toolName: "edit", update: { diff: "preview" }, pilotPreviewStream: { messageId: "message", attempt: 0 } });
	const attempt = { id: "message", pilotStreamAttempt: 1 };
	const restart = update("", attempt, { assistantMessageEvent: { type: "start" } });
	const one = update("a", attempt);
	const two = update("ab", attempt);
	const late = update("abandoned output continues", { id: "message" });
	const frames = [first, preview, restart, one, two, late];
	const sent = batch(frames);
	assert.deepEqual(sent, frames);
	assert.deepEqual(workerTranscript(sent).entries.map(entry => [entry.id, entry.message?.content]), [["message:assistant:message", "ab"]]);
});
