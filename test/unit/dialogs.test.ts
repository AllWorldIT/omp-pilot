// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { DialogRouter, NativeDialogQueue, type DialogSurface } from "../../src/ext/dialogs";
import type { UiRequest } from "../../src/shared/protocol";

const request = (id: string): UiRequest => ({ type: "extension_ui_request", id, method: "select", options: ["allow", "deny"] });
const settle = () => setImmediate();

function fixture() {
	const shown: Array<{ request: UiRequest; signal: AbortSignal; resolve(value: Record<string, unknown> | undefined): void }> = [];
	const sent: Array<{ id: string; [key: string]: unknown }> = [];
	const forms: string[] = [];
	const router = new DialogRouter((request, signal) => {
		const { promise, resolve } = Promise.withResolvers<Record<string, unknown> | undefined>();
		shown.push({ request, signal, resolve });
		return promise;
	}, response => { sent.push(response); return true; }, error => { throw error; }, id => forms.push(id));
	return { router, shown, sent, forms };
}

function surface() {
	let visible = false;
	const assignments: UiRequest[][] = [];
	const view: DialogSurface = { available: () => visible, assign: requests => assignments.push(requests) };
	return { view, assignments, show() { visible = true; }, hide() { visible = false; } };
}

test("startup request falls back without a ready surface, then transfers without answering", async () => {
	const { router, shown, sent } = fixture();
	const panel = surface();
	router.register(panel.view);
	router.update([request("startup")], true);
	assert.equal(shown.length, 1);
	panel.show();
	router.refresh();
	assert.equal(shown[0].signal.aborted, true);
	assert.deepEqual(router.assigned(panel.view).map(request => request.id), ["startup"]);
	shown[0].resolve({ value: "allow" });
	await settle();
	assert.deepEqual(sent, []);
	router.answer(panel.view, { id: "startup", value: "deny" });
	assert.deepEqual(sent, [{ id: "startup", value: "deny" }]);
	router.dispose();
});

test("exactly one ready-visible surface answers and invalid answers do not consume requests", () => {
	const { router, shown, sent } = fixture();
	const editor = surface();
	const sidebar = surface();
	editor.show(); sidebar.show();
	const closeEditor = router.register(editor.view);
	router.register(sidebar.view);
	router.update([request("question")], true);
	assert.equal(router.assigned(editor.view).length, 1);
	assert.equal(router.assigned(sidebar.view).length, 0);
	router.answer(sidebar.view, { id: "question", value: "allow" });
	router.answer(editor.view, { id: "question", value: "forged" });
	assert.equal(sent.length, 0);
	closeEditor();
	assert.equal(router.assigned(sidebar.view).length, 1);
	assert.equal(shown.length, 0);
	router.answer(sidebar.view, { id: "question", value: "allow" });
	router.answer(sidebar.view, { id: "question", value: "deny" });
	assert.equal(sent.length, 1);
	router.dispose();
});

test("closing an owner never queries its disposed surface and transfers pending work to native UI", async () => {
	const { router, shown, sent } = fixture();
	let disposed = false;
	const editor: DialogSurface = {
		available() {
			if (disposed) throw new Error("Webview is disposed");
			return true;
		},
		assign() { assert.equal(disposed, false, "detached surface received a UI assignment"); },
	};
	const closeEditor = router.register(editor);
	router.update([request("question")], true);
	disposed = true;
	assert.doesNotThrow(closeEditor);
	assert.equal(shown.length, 1);
	assert.equal(shown[0].request.id, "question");
	shown[0].resolve({ value: "allow" });
	await settle();
	assert.deepEqual(sent, [{ id: "question", value: "allow" }]);
	router.dispose();
});

test("cancel, disconnect and dispose withdraw stale native callbacks without replying", async () => {
	for (const transition of ["cancel", "disconnect", "dispose"] as const) {
		const { router, shown, sent } = fixture();
		router.update([request("question")], true);
		if (transition === "dispose") router.dispose();
		else router.update(transition === "cancel" ? [] : [request("question")], transition !== "disconnect");
		assert.equal(shown[0].signal.aborted, true);
		shown[0].resolve({ cancelled: true });
		await settle();
		assert.equal(sent.length, 0, transition);
		router.dispose();
	}
});

test("host resolution before readiness never resurrects the request", async () => {
	const { router, shown, sent } = fixture();
	const panel = surface();
	router.register(panel.view);
	router.update([request("question")], true);
	router.update([], true);
	panel.show(); router.refresh();
	shown[0].resolve({ value: "allow" });
	await settle();
	assert.deepEqual(router.assigned(panel.view), []);
	assert.deepEqual(sent, []);
	router.dispose();
});

test("fresh reconnect snapshot re-enables still-pending requests without replaying the old answer", () => {
	const { router, sent } = fixture();
	const panel = surface(); panel.show();
	router.register(panel.view);
	const pending = [request("question")];
	router.update(pending, true);
	router.answer(panel.view, { id: "question", value: "allow" });
	router.update(pending, false);
	router.update(pending, true, true);
	assert.equal(router.assigned(panel.view).length, 1);
	assert.equal(sent.length, 1, "fresh snapshot never resends the stored answer");
	router.answer(panel.view, { id: "question", value: "deny" });
	assert.equal(sent.length, 2);
	router.update(pending, true);
	assert.deepEqual(router.assigned(panel.view), pending, "the assigned controls remain visible until host settlement");
	assert.equal(router.answer(panel.view, { id: "question", value: "allow" }), "An answer has already been sent.");
	router.rejected("question");
	assert.equal(router.assigned(panel.view).length, 1);
	assert.equal(sent.length, 2, "rejection requires a deliberate new answer");
	router.update([], true);
	assert.deepEqual(router.assigned(panel.view), []);
	router.dispose();
});

test("successive requests are published even when the host extends its pending list in place", () => {
	const { router } = fixture();
	const seen: string[][] = [];
	router.register({ available: () => true, assign: requests => seen.push(requests.map(entry => entry.id)) });
	const pending: UiRequest[] = [];
	router.update(pending, true);
	pending.push(request("first"));
	router.update(pending, true);
	router.update([], true);
	assert.deepEqual(seen, [[], ["first"], []]);
	router.dispose();
});

test("routine host updates preserve assigned input instead of remounting a dialog", () => {
	const { router } = fixture();
	const panel = surface(); panel.show();
	router.register(panel.view);
	const pending = [request("question")];
	router.update(pending, true);
	const count = panel.assignments.length;
	router.update(pending, true);
	router.refresh();
	assert.equal(panel.assignments.length, count);
	router.dispose();
});

test("native questions across sessions share one lane and withdrawn queued work never opens", async () => {
	const opened: string[] = [];
	const first = Promise.withResolvers<Record<string, unknown> | undefined>();
	const queue = new NativeDialogQueue(async request => { opened.push(request.id); return request.id === "first" ? first.promise : { cancelled: true }; });
	const active = new AbortController();
	const queued = new AbortController();
	const one = queue.show(request("first"), active.signal);
	const two = queue.show(request("second"), queued.signal);
	await settle();
	assert.deepEqual(opened, ["first"]);
	queued.abort();
	first.resolve({ value: "allow" });
	await Promise.all([one, two]);
	assert.deepEqual(opened, ["first"]);
});

for (const [method, fields, answer] of [
	["select", { options: ["exact label"] }, { value: "exact label" }],
	["confirm", {}, { confirmed: false }],
	["input", { secret: true }, { value: "private-answer" }],
	["editor", { prefill: "initial\ntext" }, { value: "edited\ntext\n" }],
	["ask", { questions: [{ id: "one", options: [{ label: "A" }, { label: "B" }], multi: true }] }, { answers: [{ id: "one", selectedOptions: ["A", "B"], customInput: "other" }] }],
] as const) {
	test(`extension_ui_request.${method}: router sends one valid answer and never replays it on reconnect`, () => {
		const { router, sent } = fixture();
		const panel = surface(); panel.show(); router.register(panel.view);
		const pending: UiRequest = { type: "extension_ui_request", id: method, method, ...fields };
		router.update([pending], true);
		router.answer(panel.view, { id: method, ...answer });
		router.answer(panel.view, { id: method, ...answer });
		assert.deepEqual(sent, [{ id: method, ...answer }]);
		router.update([pending], false);
		router.update([pending], true, true);
		assert.deepEqual(router.assigned(panel.view), [pending]);
		assert.equal(sent.length, 1, "reconnection must request a fresh answer, not retain or resend the previous value");
		router.dispose();
	});
}

test("a multi-question ask sends only its complete answer independently of a concurrent form", () => {
	const { router, sent } = fixture();
	const panel = surface(); panel.show(); router.register(panel.view);
	const ask: UiRequest = { type: "extension_ui_request", id: "ask", method: "ask", questions: [
		{ id: "first", options: [{ label: "A" }] }, { id: "second", options: [{ label: "B" }] },
	] };
	const form: UiRequest = { type: "extension_ui_request", id: "form", method: "form", html: '<input name="name">' };
	const first = { id: "first", selectedOptions: ["A"] };
	const second = { id: "second", selectedOptions: ["B"] };
	router.update([ask, form], true);
	assert.ok(router.answer(panel.view, { id: ask.id, answers: [first] }), "the partial ask must be rejected by the router");
	assert.deepEqual(sent, []);
	const formReply = { id: form.id, data: { name: "sample" } };
	assert.equal(router.answer(panel.view, formReply), undefined);
	assert.deepEqual(sent, [formReply]);
	router.update([ask], true);
	assert.deepEqual(router.assigned(panel.view), [ask]);
	const askReply = { id: ask.id, answers: [first, second] };
	assert.equal(router.answer(panel.view, askReply), undefined);
	assert.deepEqual(sent, [formReply, askReply]);
	router.dispose();
});

test("extension_ui_request.cancel: timeout withdrawal rejects stale surface answers without affecting another dialog", () => {
	const { router, sent } = fixture();
	const panel = surface(); panel.show(); router.register(panel.view);
	const timed = { ...request("timed"), timeout: 1 };
	const remaining = request("remaining");
	router.update([timed, remaining], true);
	// RPC owns its deadline and removes the target from the host's pending list.
	router.update([remaining], true);
	router.answer(panel.view, { id: "timed", value: "allow" });
	assert.deepEqual(sent, []);
	assert.deepEqual(router.assigned(panel.view), [remaining]);
	router.answer(panel.view, { id: "remaining", value: "deny" });
	assert.deepEqual(sent, [{ id: "remaining", value: "deny" }]);
	router.dispose();
});

test("a form without visible chat waits for its owner without consuming the native prompt lane", async () => {
	const { router, shown, sent, forms } = fixture();
	const form: UiRequest = { type: "extension_ui_request", id: "form", method: "form", html: '<input name="count" type="number">' };
	const other = request("native");
	const panel = surface();
	router.register(panel.view);
	router.update([form, other], true);
	router.refresh();
	await settle();
	assert.deepEqual(forms, [form.id]);
	assert.deepEqual(shown.map(prompt => prompt.request.id), [other.id]);
	assert.deepEqual(sent, []);
	panel.show();
	router.refresh();
	assert.deepEqual(router.assigned(panel.view), [form, other]);
	router.answer(panel.view, { id: form.id, data: { count: 4 } });
	assert.deepEqual(router.assigned(panel.view), [form, other], "keep the draft live until the host acknowledges");
	router.rejected(form.id);
	router.answer(panel.view, { id: form.id, data: { count: 5 } });
	assert.deepEqual(sent, [{ id: form.id, data: { count: 4 } }, { id: form.id, data: { count: 5 } }]);
	router.update([other], true);
	assert.deepEqual(router.assigned(panel.view), [other]);
	router.dispose();
});
