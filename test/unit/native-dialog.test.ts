// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import type * as Esbuild from "esbuild";
import { createRequire } from "node:module";
import * as path from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import type { UiRequest } from "../../src/shared/protocol";

import type * as NativeDialogModule from "../../src/ext/native-dialog";
class Events<T> {
	private readonly listeners = new Set<(value: T) => void>();
	readonly event = (listener: (value: T) => void) => { this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) }; };
	fire(value: T): void { for (const listener of this.listeners) listener(value); }
}
class Picker {
	title = ""; ignoreFocusOut = false; canSelectMany = false;
	items: Array<{ label: string; value: string; description?: string; detail?: string; other?: boolean }> = [];
	selectedItems: Picker["items"] = []; activeItems: Picker["items"] = [];
	readonly accept = new Events<void>(); readonly hide = new Events<void>(); readonly active = new Events<Picker["items"]>();
	onDidAccept = this.accept.event; onDidHide = this.hide.event; onDidChangeActive = this.active.event;
	disposed = false;
	show(): void {}
	dispose(): void { this.disposed = true; }
}
let moduleId = 0;
async function presenter() {
	const pickers: Picker[] = [];
	const inputs: Array<Record<string, unknown>> = [];
	const panels: Array<{ html: string; messages: Events<unknown>; closed: Events<void>; disposed: boolean }> = [];
	const inputValues: Array<string | undefined> = [];
	const api = {
		ViewColumn: { Active: 1 },
		CancellationTokenSource: class { token = {}; cancel(): void {} dispose(): void {} },
		window: {
			createQuickPick() { const picker = new Picker(); pickers.push(picker); return picker; },
			async showInputBox(options: Record<string, unknown>) { inputs.push(options); return inputValues.shift(); },
			createWebviewPanel() {
				const state = { html: "", messages: new Events<unknown>(), closed: new Events<void>(), disposed: false };
				panels.push(state);
				return { webview: { get html() { return state.html; }, set html(value: string) { state.html = value; }, onDidReceiveMessage: state.messages.event }, onDidDispose: state.closed.event, dispose() { state.disposed = true; } };
			},
		},
	};
	Reflect.set(globalThis, "nativeDialogVscode", api);
	const { build } = createRequire(import.meta.url)("esbuild") as typeof Esbuild;
	const output = await build({ entryPoints: [path.resolve("src/ext/native-dialog.ts")], bundle: true, write: false, platform: "node", format: "esm", plugins: [{ name: "native-vscode", setup(build) {
		build.onResolve({ filter: /^vscode$/ }, () => ({ path: "vscode", namespace: "native" }));
		build.onLoad({ filter: /.*/, namespace: "native" }, () => ({ contents: ["const api=Reflect.get(globalThis,'nativeDialogVscode');", "export const {window,ViewColumn,CancellationTokenSource}=api;"].join("\n"), loader: "js" }));
	} }] });
	// Static imports cannot supply the isolated VS Code API; load this runtime-built test module.
	const loaded: typeof NativeDialogModule = await import(`data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString("base64")}#${moduleId++}`);
	Reflect.deleteProperty(globalThis, "nativeDialogVscode");
	return { show: loaded.presentNativeDialog, pickers, inputs, inputValues, panels };
}
const request = (method: string, fields: Record<string, unknown> = {}): UiRequest => ({ type: "extension_ui_request", id: "question", method, ...fields });
function runPanel(panel: { html: string; messages: Events<unknown> }, document: object, window = new EventTarget()): void {
	const script = panel.html.match(/<script nonce="[^"]+">([\s\S]*)<\/script>/)?.[1];
	assert.ok(script);
	runInNewContext(script, { document, window, queueMicrotask, acquireVsCodeApi: () => ({ postMessage: (message: unknown) => panel.messages.fire(message) }) });
}

const settle = () => setImmediate();
test("native select exposes initial focus and authoritative checked markers but responds with exact labels", async () => {
	const fixture = await presenter();
	const result = fixture.show(request("select", { title: "Choose", options: ["one", "two", "done"], initialIndex: 1, checkedIndices: [1], markableCount: 2, selectionMarker: "checkbox", optionDetails: [{ description: "first", checked: true }, { description: "second" }] }), new AbortController().signal);
	const picker = fixture.pickers[0];
	assert.equal(picker.activeItems[0].value, "two");
	assert.equal(picker.items[1].label, "☑ two");
	assert.equal(picker.items[0].label, "☐ one");
	assert.equal(picker.items[2].label, "done");
	assert.equal(picker.items[1].description, "second · checked");
	assert.equal(picker.items[0].description, "first · not checked");
	picker.selectedItems = [picker.items[1]]; picker.accept.fire();
	assert.deepEqual(await result, { value: "two" });
	assert.equal(picker.disposed, true);
});

test("native input forwards placeholder and secret result without retaining a prefilled answer", async () => {
	const fixture = await presenter();
	fixture.inputValues.push("private-answer");
	assert.deepEqual(await fixture.show(request("input", { secret: true, placeholder: "API key" }), new AbortController().signal), { value: "private-answer" });
	assert.equal(fixture.inputs[0].password, true);
	assert.equal(fixture.inputs[0].placeHolder, "API key");
	assert.equal(Object.hasOwn(fixture.inputs[0], "value"), false);
});

for (const activation of ["control", "workbench"]) {
	test(`native dialogs focus the prompt or editor on ${activation} activation and retain the user's control on return`, async () => {
		const fixture = await presenter();
		for (const [method, initial, choice] of [["confirm", "message", "no"], ["editor", "content", "cancel"]] as const) {
			const controller = new AbortController();
			const pending = fixture.show(request(method), controller.signal);
			const window = new EventTarget();
			const body = { id: "body" };
			let active = body;
			let focused = false;
			const document = {
				body,
				hasFocus: () => focused,
				get activeElement() { return active; },
				getElementById: (id: string) => ({ id, focus() {
					if (!focused && activation === "workbench") return;
					focused = true;
					active = this;
					window.dispatchEvent(new Event("focusin"));
				} }),
			};
			async function activate() {
				focused = true;
				window.dispatchEvent(new Event("focus"));
				await settle();
			}
			runPanel(fixture.panels.at(-1)!, document, window);
			if (activation === "workbench") await activate();
			assert.equal(active.id, initial);
			document.getElementById(choice).focus();
			focused = false;
			active = body;
			window.dispatchEvent(new Event("blur"));
			await activate();
			assert.equal(active.id, choice);
			controller.abort();
			assert.equal(await pending, undefined);
		}
	});
}

test("native confirm exposes the prompt and distinguishes denial, dismissal, closure and host withdrawal", async () => {
	const fixture = await presenter();
	const message = [`Allow write to /${"x".repeat(500)}/<final-path>?`, "Confirm the destination."].join("\n");
	const prompt = request("confirm", { title: "Permission", message });
	const show = (signal = new AbortController().signal) => {
		const result = fixture.show(prompt, signal);
		const panel = fixture.panels.at(-1)!;
		const controls = new Map(["yes", "no", "dismiss"].map(id => [id, { onclick() {} }]));
		const document = { getElementById: (id: string) => id === "message" ? { focus() {} } : controls.get(id), onkeydown: (_event: { key: string; preventDefault(): void }) => {} };
		runPanel(panel, document);
		return { result, panel, controls, document };
	};
	const denied = show();
	assert.ok(denied.panel.html.includes(`${"x".repeat(500)}/&lt;final-path&gt;?\nConfirm the destination.`));
	denied.document.onkeydown({ key: "Enter", preventDefault() {} });
	assert.equal(denied.panel.disposed, false, "Enter without a focused answer leaves the confirmation open");
	denied.controls.get("no")!.onclick();
	assert.deepEqual(await denied.result, { confirmed: false });
	const dismissed = show();
	dismissed.controls.get("dismiss")!.onclick();
	assert.deepEqual(await dismissed.result, { cancelled: true });
	const escaped = show();
	escaped.document.onkeydown({ key: "Escape", preventDefault() {} });
	assert.deepEqual(await escaped.result, { cancelled: true });
	const closed = show();
	closed.panel.closed.fire();
	assert.deepEqual(await closed.result, { cancelled: true });
	const abort = new AbortController();
	const withdrawn = show(abort.signal);
	abort.abort();
	withdrawn.controls.get("yes")!.onclick();
	assert.equal(await withdrawn.result, undefined);
	assert.equal(withdrawn.panel.disposed, true);
});

test("native ask preserves question and option order and Other excludes selected single choices", async () => {
	const fixture = await presenter();
	fixture.inputValues.push("custom", "multi custom");
	const result = fixture.show(request("ask", { questions: [{ id: "first", header: "Choice", question: "First", recommended: 1, options: [{ label: "a" }, { label: "b", description: "Details", preview: "full preview\nlast line" }] }, { id: "second", question: "Second", multi: true, options: [{ label: "x" }, { label: "y" }] }] }), new AbortController().signal);
	assert.equal(fixture.pickers[0].title, "Choice — First");
	assert.equal(fixture.pickers[0].items[1].description, "Details · recommended");
	assert.equal(fixture.pickers[0].items[1].detail, "full preview\nlast line");
	fixture.pickers[0].selectedItems = [fixture.pickers[0].items[0], fixture.pickers[0].items[2]];
	fixture.pickers[0].accept.fire();
	await settle();
	fixture.pickers[1].selectedItems = [fixture.pickers[1].items[1], fixture.pickers[1].items[2], fixture.pickers[1].items[0]];
	fixture.pickers[1].accept.fire();
	assert.deepEqual(await result, { answers: [{ id: "first", selectedOptions: [], customInput: "custom" }, { id: "second", selectedOptions: ["x", "y"], customInput: "multi custom" }] });
});

test("native single-select ignores acceptance with no matches and still accepts a choice or cancels", async () => {
	const fixture = await presenter();
	const cases = [
		{ prompt: request("select", { options: ["one"] }), answer: { value: "one" } },
		{ prompt: request("ask", { questions: [{ id: "choice", options: [{ label: "one" }] }] }), answer: { answers: [{ id: "choice", selectedOptions: ["one"] }] } },
	];
	for (const { prompt, answer } of cases) {
		const pending = fixture.show(prompt, new AbortController().signal);
		const picker = fixture.pickers.at(-1)!;
		picker.accept.fire();
		assert.equal(picker.disposed, false);
		picker.selectedItems = [picker.items[0]];
		picker.accept.fire();
		assert.deepEqual(await pending, answer);
		const cancelled = fixture.show(prompt, new AbortController().signal);
		const emptyPicker = fixture.pickers.at(-1)!;
		emptyPicker.accept.fire();
		assert.equal(emptyPicker.disposed, false);
		emptyPicker.hide.fire();
		assert.deepEqual(await cancelled, { cancelled: true });
	}
});

test("native multi-choice ask can submit an empty selection", async () => {
	const fixture = await presenter();
	const pending = fixture.show(request("ask", { questions: [{ id: "choice", multi: true, options: [{ label: "one" }] }] }), new AbortController().signal);
	fixture.pickers[0].accept.fire();
	assert.deepEqual(await pending, { answers: [{ id: "choice", selectedOptions: [] }] });
});

test("native editor is isolated and explicit Submit returns newlines without retaining content", async () => {
	const fixture = await presenter();
	const result = fixture.show(request("editor", { title: "Edit", prefill: "</textarea><script>unsafe()</script>" }), new AbortController().signal);
	const panel = fixture.panels[0];
	assert.match(panel.html, /&lt;\/textarea&gt;/);
	panel.messages.fire({ type: "submit", value: ["first", "second", ""].join("\n") });
	assert.deepEqual(await result, { value: "first\nsecond\n" });
	assert.equal(panel.disposed, true);
	assert.equal(panel.html, "");
	const abort = new AbortController();
	const withdrawn = fixture.show(request("editor"), abort.signal);
	abort.abort();
	fixture.panels[1].messages.fire({ type: "submit", value: "late" });
	assert.equal(await withdrawn, undefined);
});

test("native select defaults markers to all options and radio initial selection to the first option", async () => {
	const fixture = await presenter();
	const checkbox = fixture.show(request("select", { options: ["one", "two"], selectionMarker: "checkbox", checkedIndices: [1] }), new AbortController().signal);
	assert.deepEqual(fixture.pickers[0].items.map(item => item.label), ["☐ one", "☑ two"]);
	fixture.pickers[0].hide.fire();
	assert.deepEqual(await checkbox, { cancelled: true });
	const radio = fixture.show(request("select", { options: ["one", "two"], selectionMarker: "radio" }), new AbortController().signal);
	assert.equal(fixture.pickers[1].activeItems[0].value, "one");
	assert.deepEqual(fixture.pickers[1].items.map(item => item.label), ["◉ one", "○ two"]);
	fixture.pickers[1].active.fire([fixture.pickers[1].items[1]]);
	assert.deepEqual(fixture.pickers[1].items.map(item => item.label), ["○ one", "◉ two"]);
	fixture.pickers[1].selectedItems = [fixture.pickers[1].items[1]];
	fixture.pickers[1].accept.fire();
	assert.deepEqual(await radio, { value: "two" });
});

test("native cancel withdraws only its active prompt and late accept cannot answer it", async () => {
	const fixture = await presenter();
	const abort = new AbortController();
	const pending = fixture.show(request("select", { options: ["one"] }), abort.signal);
	const stale = fixture.pickers[0];
	abort.abort();
	stale.selectedItems = [stale.items[0]];
	stale.accept.fire();
	assert.equal(await pending, undefined);
	assert.equal(stale.disposed, true);
	const remaining = fixture.show(request("confirm"), new AbortController().signal);
	const panel = fixture.panels[0];
	const yes = { onclick() {} };
	runPanel(panel, { getElementById: (id: string) => id === "yes" ? yes : { onclick() {}, focus() {} } });
	yes.onclick();
	assert.deepEqual(await remaining, { confirmed: true });
});

test("native editor preserves full prefill and promptStyle Enter/Shift+Enter/Escape semantics", async () => {
	const fixture = await presenter();
	const prefill = ["  first\t ", "x".repeat(100_000), "</textarea><script>unsafe()</script>", ""].join("\n");
	for (const promptStyle of [false, true]) {
		const pending = fixture.show(request("editor", { prefill, promptStyle }), new AbortController().signal);
		const panel = fixture.panels.at(-1)!;
		const field = { value: "", onkeydown: (_event: { key: string; shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; isComposing?: boolean; preventDefault(): void }) => {}, focus() {} };
		const submit = { onclick() {} }, cancel = { onclick() {} };
		const document = { getElementById: (id: string) => id === "content" ? field : id === "submit" ? submit : cancel, onkeydown: (_event: { key: string; isComposing?: boolean; preventDefault(): void }) => {} };
		runPanel(panel, document);
		assert.equal(field.value, prefill);
		const draft = `${prefill}composed input`;
		field.value = draft;
		let prevented = false;
		field.onkeydown({ key: "Enter", shiftKey: true, preventDefault() { prevented = true; } });
		assert.equal(prevented, false, "Shift+Enter inserts a newline");
		field.onkeydown({ key: "Enter", isComposing: true, preventDefault() { prevented = true; } });
		assert.equal(prevented, false, "IME composition cannot submit");
		document.onkeydown({ key: "Escape", isComposing: true, preventDefault() { prevented = true; } });
		assert.equal(prevented, false, "IME composition retains Escape");
		assert.equal(field.value, draft);
		assert.equal(panel.disposed, false);
		if (promptStyle) {
			field.onkeydown({ key: "Enter", preventDefault() { prevented = true; } });
			assert.equal(prevented, true);
			assert.deepEqual(await pending, { value: draft });
		} else {
			field.onkeydown({ key: "Enter", preventDefault() { prevented = true; } });
			assert.equal(prevented, false, "plain Enter inserts a newline in the multiline editor");
			document.onkeydown({ key: "Escape", preventDefault() { prevented = true; } });
			assert.deepEqual(await pending, { cancelled: true });
		}
		assert.equal(field.value, "");
		assert.equal(panel.html, "");
	}
});
