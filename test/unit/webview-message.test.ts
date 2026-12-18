// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseFromBoard } from "../../src/shared/board-message";
import { parseFromWebview, WEBVIEW_LIMITS } from "../../src/shared/webview-message";

test("webview boundary accepts supported commands, positions and native mode values", () => {
	for (const message of [{ type: "ready" }, { type: "prompt", text: "hello" }, { type: "openFile", path: "/work/a.ts", line: 2, column: 3 }, { type: "command", name: "undoTurn" }, { type: "setMode", mode: "plan" }, { type: "uiResponse", res: { id: "dialog", confirmed: false } }, { type: "uiResponse", res: { id: "ask", answers: [{ id: "question", selectedOptions: ["First"], customInput: "" }] } }]) assert.deepEqual(parseFromWebview(message), message);
});

test("Context commands require the generation of their displayed conversation", () => {
	for (const name of ["compact", "toggleAutoCompact"]) {
		const message = { type: "command", name, contextGeneration: 3 };
		assert.deepEqual(parseFromWebview(message), message);
		assert.equal(parseFromWebview({ type: "command", name }), undefined);
		assert.equal(parseFromWebview({ ...message, contextGeneration: -1 }), undefined);
	}
});

test("chat focus reports cannot supply a session, visibility flag or other payload", () => {
	assert.deepEqual(parseFromWebview({ type: "chatFocused" }), { type: "chatFocused" });
	assert.equal(parseFromWebview({ type: "chatFocused", sessionId: "another-chat" }), undefined);
	assert.equal(parseFromWebview({ type: "chatFocused", visible: true }), undefined);
});

test("Prewalk menu messages accept only explicit arm and disarm actions", () => {
	for (const action of ["arm", "disarm"]) {
		const message = { type: "prewalk", action };
		assert.deepEqual(parseFromWebview(message), message);
	}
	assert.equal(parseFromWebview({ type: "prewalk", action: "toggle" }), undefined);
	assert.equal(parseFromWebview({ type: "prewalk", action: "arm", message: "/other-command" }), undefined);
});

test("webview rejects removed conversation export commands and retains copy and resume", () => {
	for (const name of ["export", "exportMarkdownCopy", "exportMarkdownSave", "exportDiagnostic"]) {
		assert.equal(parseFromWebview({ type: "command", name }), undefined, name);
	}
	for (const message of [{ type: "command", name: "copyLast" }, { type: "copy", text: "card evidence" }, { type: "command", name: "resumeTranscript" }]) {
		assert.deepEqual(parseFromWebview(message), message);
	}
});

test("event diagnostics accept only bounded counters and fixed reasons", () => {
	const applied = { type: "eventBatchApplied", receipt: 1, handled: 2, drops: { "unsupported-event": 1 } };
	assert.deepEqual(parseFromWebview(applied), applied);
	assert.equal(parseFromWebview({ ...applied, receipt: -1 }), undefined);
	assert.equal(parseFromWebview({ ...applied, drops: { "some untrusted text": 1 } }), undefined);
	assert.equal(parseFromWebview({ ...applied, drops: { "unsupported-event": Infinity } }), undefined);
	assert.equal(parseFromWebview({ type: "eventDrop", reason: "some untrusted text" }), undefined);
});

test("batch-stage diagnostics accept only fixed stages, positive receipts and integer timestamps", () => {
	const received = { type: "eventBatchStage", receipt: 7, stage: "received", at: 100 };
	assert.deepEqual(parseFromWebview(received), received);
	const applied = { ...received, stage: "applied", at: 120 };
	assert.deepEqual(parseFromWebview(applied), applied);
	for (const invalid of [{ receipt: 0 }, { stage: "finished" }, { at: Infinity }, { at: 1.5 }, { payload: "raw event" }]) {
		assert.equal(parseFromWebview({ ...received, ...invalid }), undefined);
	}
});

test("scale samples accept numeric counters but cannot carry arbitrary evidence", () => {
	const sample = { type: "scaleSample", id: 4, generation: 3, stats: { loadedRows: 12, toolMergeCount: 2, toolMergeMs: 1.5 } };
	assert.deepEqual(parseFromWebview(sample), sample);
	for (const stats of [{ loadedRows: 1.5 }, { toolMergeMs: Infinity }, { queuedEvents: -1 }, { payload: 123 }, { priorDiagnostics: "raw result" }]) {
		assert.equal(parseFromWebview({ ...sample, stats }), undefined);
	}
	assert.equal(parseFromWebview({ ...sample, id: 0 }), undefined);
});

test("transcript paging accepts only correlated, bounded continuation or anchor requests", () => {
	const request = { type: "requestTranscriptPage", generation: 4, requestId: 2, before: "opaque/cursor" };
	for (const message of [request, { ...request, direction: "newer" }, { ...request, before: null, anchor: "opaque/anchor" }, { type: "ready", anchor: "opaque/anchor", followOutputId: "open-id" }]) {
		assert.deepEqual(parseFromWebview(message), message);
	}
	for (const message of [{ ...request, generation: -1 }, { ...request, requestId: "2" }, { ...request, before: "" }, { ...request, before: null, direction: "newer" }, { ...request, anchor: "opaque/anchor" }, { type: "ready", anchor: "a".repeat(513) }, { type: "ready", followOutputId: "" }]) {
		assert.equal(parseFromWebview(message), undefined);
	}
});

test("explicit oldest-page requests cannot include a cursor or anchor", () => {
	const oldest = { type: "requestTranscriptPage", generation: 4, requestId: 3, before: null, direction: "oldest" };
	assert.deepEqual(parseFromWebview(oldest), oldest);
	assert.equal(parseFromWebview({ ...oldest, before: "opaque/cursor" }), undefined);
	assert.equal(parseFromWebview({ ...oldest, anchor: "opaque/anchor" }), undefined);
});

test("form responses carry bounded named values or cancellation, never both", () => {
	const response = { type: "uiResponse", res: { id: "ask", data: { backend: "sqlite", count: 3, checks: ["lint", "types"], notes: "" } } };
	assert.deepEqual(parseFromWebview(response), response);
	assert.equal(parseFromWebview({ ...response, res: { ...response.res, cancelled: true } }), undefined);
	for (const value of [NaN, Infinity, false, null, [2], ["name".repeat(WEBVIEW_LIMITS.text)], { nested: "answer" }]) {
		assert.equal(parseFromWebview({ ...response, res: { id: "ask", data: { value } } }), undefined);
	}
});

test("webview thinking selector accepts every configured level including auto and max", () => {
	for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"]) {
		const message = { type: "setThinking", level };
		assert.deepEqual(parseFromWebview(message), message);
	}
	for (const level of [undefined, null, true, "", "AUTO", "default", "Default (medium)", "auto (medium)", "unknown", "invented"]) assert.equal(parseFromWebview({ type: "setThinking", level }), undefined);
	assert.equal(parseFromWebview({ type: "setThinking", level: "auto", extra: true }), undefined);
});

test("text-only draft edits cannot carry attachments, oversized text or an uncorrelated send", () => {
	const draft = { id: "edit", text: "unsent", revision: "native" };
	const save = { type: "saveDraft", sessionId: "chat", draft };
	for (const invalid of [{ files: [] }, { id: "" }, { text: "x".repeat(WEBVIEW_LIMITS.text + 1) }, { revision: 1 }]) {
		assert.equal(parseFromWebview({ ...save, draft: { ...draft, ...invalid } }), undefined);
	}
	assert.equal(parseFromWebview({ ...save, previousId: draft.id }), undefined);
	assert.equal(parseFromWebview({ type: "prompt", text: draft.text, draftId: draft.id }), undefined);
});

test("busy-send boundary accepts only supported working deliveries with a correlated conversation context", () => {
	const context = { sessionId: "session", generation: 2 };
	for (const delivery of ["steer", "followUp", "interrupt"]) {
		const message = { type: "prompt", text: "draft", requestId: 5, context, delivery };
		assert.deepEqual(parseFromWebview(message), message);
		assert.equal(parseFromWebview({ ...message, requestId: undefined }), undefined);
		assert.equal(parseFromWebview({ ...message, context: undefined }), undefined);
	}
	assert.deepEqual(parseFromWebview({ type: "deliverySettings", context }), { type: "deliverySettings", context });
	assert.deepEqual(parseFromWebview({ type: "abort", requestId: 6, context }), { type: "abort", requestId: 6, context });
	for (const message of [
		{ type: "prompt", text: "draft", requestId: 1, context, delivery: "task" },
		{ type: "prompt", text: "draft", requestId: 1, context, delivery: "abort_then_prompt" },
		{ type: "prompt", text: "draft", requestId: -1, context },
		{ type: "deliverySettings", context: { ...context, generation: Infinity } },
		{ type: "deliverySettings", context: { ...context, generation: -1 } },
		{ type: "deliverySettings", context: { ...context, sessionId: "" } },
		{ type: "deliverySettings", context, mode: "all" },
	]) assert.equal(parseFromWebview(message), undefined);
});

test("one-shot task prompts can queue drafts up to the ordinary text limit", () => {
	const prompt = { type: "prompt", requestId: 5, context: { sessionId: "session", generation: 2 } };
	for (let length = WEBVIEW_LIMITS.text - 6; length <= WEBVIEW_LIMITS.text; length++) {
		const message = { ...prompt, text: `/queue ${"x".repeat(length)}` };
		assert.deepEqual(parseFromWebview(message), message, `queue draft of length ${length}`);
	}
	const alias = { ...prompt, text: `/task ${"x".repeat(WEBVIEW_LIMITS.text)}` };
	assert.deepEqual(parseFromWebview(alias), alias);
});

test("task prompts reject oversized or NUL-containing bodies and do not exempt extra whitespace", () => {
	const body = "x".repeat(WEBVIEW_LIMITS.text);
	for (const envelope of ["/queue ", "/task "]) {
		assert.equal(parseFromWebview({ type: "prompt", text: `${envelope}${body}x` }), undefined);
		assert.equal(parseFromWebview({ type: "prompt", text: `${envelope}${body.slice(1)}\0` }), undefined);
	}
	assert.equal(parseFromWebview({ type: "prompt", text: `/queue  ${body}` }), undefined);
});

test("only canonical task envelopes get extra wire space on prompts without a delivery", () => {
	const body = "x".repeat(WEBVIEW_LIMITS.text);
	const ordinary = { type: "prompt", text: body };
	assert.deepEqual(parseFromWebview(ordinary), ordinary);
	assert.equal(parseFromWebview({ ...ordinary, text: `${body}x` }), undefined);
	assert.equal(parseFromWebview({ ...ordinary, text: `/queue\t${body}` }), undefined);
	assert.equal(parseFromWebview({ type: "copy", text: `/queue ${body}` }), undefined);
	assert.equal(parseFromWebview({ ...ordinary, text: `/queue ${body}`, requestId: 5, context: { sessionId: "session", generation: 2 }, delivery: "steer" }), undefined);
});

test("webview boundary rejects malformed discriminators, enums, nonfinite positions and oversized input", () => {
	for (const message of [null, [], "ready", {}, { type: "execute" }, { type: "ready", command: "run" }, { type: "command", name: "workbench.action.files.saveAll" }, { type: "setMode", mode: "yolo" }, { type: "setThinking", level: "invented" }, { type: "openFile", path: "/a", line: NaN }, { type: "openFile", path: "/a", column: Infinity }, { type: "openFile", path: "/a", line: 1.5 }, { type: "openFile", path: "/a", line: 0 }, { type: "prompt", text: "x".repeat(WEBVIEW_LIMITS.text + 1) }, { type: "resolvePaths", reqId: -1, candidates: [] }, { type: "resolvePaths", reqId: 1, candidates: Array(257).fill("/a") }, { type: "uiResponse", res: { id: "x", confirmed: true, cancelled: true } }]) assert.equal(parseFromWebview(message), undefined);
});

test("webview Skillful actions accept only explicit On, Off and Status requests", () => {
	for (const action of ["on", "off", "status"]) {
		const message = { type: "skillful", action };
		assert.deepEqual(parseFromWebview(message), message);
	}
	for (const action of [undefined, null, true, "", "toggle", "ON", "on\n/exit"]) assert.equal(parseFromWebview({ type: "skillful", action }), undefined);
	assert.equal(parseFromWebview({ type: "skillful", action: "on", enabled: true }), undefined);
});

test("draft attachments and prompt acknowledgements require one unique identity per item", () => {
	const files = [{ name: "file.txt", data: "YQ==" }, { name: "file.txt", data: "YQ==" }];
	const attachments = { images: [], files, ids: ["first", "second"] };
	const save = { type: "saveDraftAttachments", sessionId: "chat", attachments, previousIds: [] };
	const prompt = { type: "prompt", text: "", files, context: { sessionId: "chat", generation: 1 }, requestId: 1, attachmentIds: attachments.ids };
	assert.ok(parseFromWebview(save));
	assert.ok(parseFromWebview(prompt));
	for (const ids of [["first"], ["same", "same"], ["first", ""]]) {
		assert.equal(parseFromWebview({ ...save, attachments: { ...attachments, ids } }), undefined);
		assert.equal(parseFromWebview({ ...prompt, attachmentIds: ids }), undefined);
	}
	assert.equal(parseFromWebview({ ...prompt, context: undefined }), undefined);
	assert.equal(parseFromWebview({ ...save, attachments: { ...attachments, files: [files[0], { name: "b", path: "../private" }] } }), undefined);
});

test("webview attachments require canonical base64, bounded decoded size, safe names and explicit absolute paths", () => {
	const image = { data: Buffer.from("hello").toString("base64"), mimeType: "image/png", name: "image.png" };
	assert.ok(parseFromWebview({ type: "prompt", text: "", images: [image] }));
	assert.ok(parseFromWebview({ type: "prompt", text: "", files: [{ name: "file.txt", mimeType: "text/plain", size: 5, data: image.data }] }));
	assert.ok(parseFromWebview({ type: "prompt", text: "", files: [{ name: "file.txt", path: "/work/file.txt" }] }));
	for (const images of [null, [{ ...image, data: "a===" }], [{ ...image, data: "aGVsbG8" }], [{ ...image, data: "Zh==" }], [{ ...image, data: "" }], [{ ...image, data: " ".repeat(4) }], [{ ...image, mimeType: "image/svg+xml" }], [{ ...image, name: "../image.png" }], Array(21).fill(image)]) assert.equal(parseFromWebview({ type: "prompt", text: "", images }), undefined);
	assert.ok(parseFromWebview({ type: "prompt", text: "", files: [{ name: "empty.txt", size: 0, data: "" }] }));
	for (const file of [{ name: "../file.txt", data: image.data }, { name: "bad:name.txt", data: image.data }, { name: "file.txt", data: image.data, size: 4 }, { name: "file.txt", data: image.data, mimeType: "text/plain\ncommand" }, { name: "file.txt", data: image.data, path: "/work/file.txt" }, { name: "file.txt", path: "../file.txt" }, { name: "file.txt", path: "command:run" }, { name: "file.txt" }]) assert.equal(parseFromWebview({ type: "prompt", text: "", files: [file] }), undefined);
	const large = Buffer.alloc(WEBVIEW_LIMITS.attachmentBytes + 1).toString("base64");
	assert.equal(parseFromWebview({ type: "prompt", text: "", files: [{ name: "large.bin", data: large }] }), undefined);
	const medium = Buffer.alloc(15 * 1024 * 1024).toString("base64");
	assert.equal(parseFromWebview({ type: "prompt", text: "", images: Array(3).fill({ ...image, data: medium }) }), undefined);
});

test("board boundary rejects unsafe batch patches and validates all actions", () => {
	for (const message of [{ type: "concurrency", max: 64 }, { type: "concurrency" }, { type: "apply", updates: [{ id: "session", patch: { lane: "todo", group: null, priority: "high", rank: -1.5 } }] }, { type: "moveLane", id: "todo", delta: -1 }, { type: "setColor", ids: ["session"], color: null }]) assert.deepEqual(parseFromBoard(message), message);
	for (const message of [{ type: "concurrency", max: 65 }, { type: "concurrency", max: Infinity }, { type: "concurrency", max: -1 }, { type: "concurrency", max: 1.5 }, { type: "stop", ids: [] }, { type: "stop", ids: ["same", "same"] }, { type: "stop", ids: ["__proto__"] }, { type: "setPriority", ids: ["session"], priority: "highest" }, { type: "addLane", name: " " }, { type: "moveLane", id: "todo", delta: 2 }, { type: "apply", updates: [{ id: "session", patch: { rank: NaN } }] }, { type: "apply", updates: [{ id: "session", patch: { archived: true } }] }, { type: "apply", updates: [{ id: "session", patch: {} }] }, { type: "apply", updates: [{ id: "session", patch: { rank: 1 } }, { id: "session", patch: { rank: 2 } }] }]) assert.equal(parseFromBoard(message), undefined);
});

test("queue moves have one nonmoving anchor and capacity steps cannot also set an absolute limit", () => {
	const move = { type: "reorderQueued", ids: ["a", "b"] };
	for (const message of [{ ...move, beforeId: "c" }, { ...move, afterId: "c" }, { type: "concurrency", delta: -1 }, { type: "concurrency", delta: 1 }]) assert.deepEqual(parseFromBoard(message), message);
	for (const message of [move, { ...move, beforeId: "a" }, { ...move, beforeId: null }, { ...move, afterId: "__proto__" }, { ...move, beforeId: "c", afterId: "d" }, { type: "concurrency", delta: 1, max: 4 }, { type: "concurrency", delta: 0 }]) assert.equal(parseFromBoard(message), undefined);
});
