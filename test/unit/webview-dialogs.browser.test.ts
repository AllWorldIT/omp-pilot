// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Requires Chromium: CHROMIUM_BIN=/path/to/chromium TEST_FILTER=webview-dialogs.browser npm run test:unit
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type * as Esbuild from "esbuild";
import type { VscodeButton, VscodeCheckbox, VscodeRadio, VscodeTextarea, VscodeTextfield } from "@vscode-elements/elements";
import type { UiRequest } from "../../src/shared/protocol";
import { TranscriptOutput, type TranscriptOutputFrame } from "../../src/shared/transcript-output";
import { readBrowserResult } from "../browser-result";

function chromium(): string {
	if (process.env.CHROMIUM_BIN) return process.env.CHROMIUM_BIN;
	const names = process.platform === "win32" ? ["chrome.exe", "chromium.exe"] : ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"];
	const candidates = (process.env.PATH ?? "").split(path.delimiter).flatMap(dir => names.map(name => path.join(dir, name)));
	candidates.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium");
	for (const base of [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA]) if (base) candidates.push(path.join(base, "Google", "Chrome", "Application", "chrome.exe"));
	const executable = candidates.find(candidate => {
		try { fs.accessSync(candidate, fs.constants.X_OK); return true; } catch { return false; }
	});
	assert.ok(executable, "Chromium is required for dialog interaction coverage; set CHROMIUM_BIN (no test skip).");
	return executable;
}

/** Uses the production message listener, Dialogs view, DOM controls and VS Code reply boundary. */
async function browserAssertions(method: string, concurrentForm: { request: UiRequest; pending: TranscriptOutputFrame; resolved: TranscriptOutputFrame }): Promise<void> {
	const result = document.getElementById("test-result")!;
	try {
		function check(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message); }
		function element<T extends HTMLElement = HTMLElement>(selector: string): T {
			const found = document.querySelector<T>(selector);
			check(found, `Missing ${selector}`);
			return found;
		}
		const sent = Reflect.get(window, "testSent") as Array<{ type: string; res?: Record<string, unknown> }>;
		const persisted = Reflect.get(window, "testPersisted") as unknown[];
		const frames = Reflect.get(window, "testFrames") as Map<number, FrameRequestCallback>;
		async function updated(): Promise<void> {
			await Promise.all([...document.querySelectorAll<VscodeButton | VscodeCheckbox | VscodeRadio | VscodeTextarea | VscodeTextfield>("vscode-button, vscode-checkbox, vscode-checkbox-group, vscode-radio, vscode-radio-group, vscode-textarea, vscode-textfield")].map(control => control.updateComplete));
			await Promise.resolve();
		}
		function message(data: Record<string, unknown>): void {
			window.dispatchEvent(new MessageEvent("message", { data }));
			while (frames.size) {
				const callbacks = [...frames.values()]; frames.clear();
				for (const callback of callbacks) callback(0);
			}
		}
		async function assign(requests: Record<string, unknown>[]): Promise<void> {
			message({ type: "dialogs", requests: requests.map(request => ({ type: "extension_ui_request", ...request })) });
			await updated();
		}
		function reply(): Record<string, unknown> {
			const response = sent.filter(value => value.type === "uiResponse").at(-1)?.res;
			check(response, "No actual uiResponse posted");
			return response;
		}
		function button(label: string, root: HTMLElement = document.body): VscodeButton {
			const found = [...root.querySelectorAll<VscodeButton>("vscode-button")].find(value => value.textContent === label);
			check(found, `Missing button ${label}`);
			return found;
		}
		function questionToggle(): VscodeButton { return element("vscode-button.question-toggle"); }
		function questionPosition(): HTMLElement { return element(".questions .question-position"); }
		async function openQuestions(): Promise<void> {
			const toggle = questionToggle();
			if (toggle.getAttribute("aria-expanded") !== "true") toggle.click();
			await updated();
			check(toggle.getAttribute("aria-expanded") === "true", "Questions did not open");
		}
		await updated();
		const composer = element<VscodeTextarea>("vscode-textarea.input");
		composer.focus();
		composer.wrappedElement.value = "Keep selected draft";
		composer.wrappedElement.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true }));
		composer.wrappedElement.setSelectionRange(5, 13, "backward");
		switch (method) {
			case "select": {
				await assign([{ id: "select", method, title: "Choose", options: ["first", "second", "Done"], initialIndex: 1, selectionMarker: "checkbox", checkedIndices: [1], markableCount: 2, optionDetails: [{ description: "first description" }, { description: "complete second description" }] }]);
				const options = [...document.querySelectorAll<VscodeCheckbox | VscodeButton>(".dialog .option")];
				check(document.activeElement === composer && composer.shadowRoot?.activeElement === composer.wrappedElement, "Incoming selection stole composer focus");
				check(composer.value === "Keep selected draft" && composer.wrappedElement.selectionStart === 5 && composer.wrappedElement.selectionEnd === 13 && composer.wrappedElement.selectionDirection === "backward", "Incoming selection changed composer draft or selection");
				check(!options[1].checkVisibility(), "Question opened without user action");
				await openQuestions();
				check(!(options[0] as VscodeCheckbox).checked && (options[1] as VscodeCheckbox).checked, "authoritative checkbox markers missing");
				check(options[2].localName === "vscode-button", "trailing action incorrectly marked");
				check(options[1].textContent?.includes("complete second description"), "optionDetails missing");
				options[1].focus();
				options[1].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
				check(document.activeElement === options[2], "keyboard navigation failed");
				options[1].click();
				check(reply().value === "second", "selection returned decorated label rather than exact value");
				message({ type: "uiResolved", id: "select" });
				await updated();
				check(document.activeElement === composer, "selection did not restore composer focus");
				await assign([{ id: "radio", method, options: ["one", "two"], selectionMarker: "radio" }]);
				await openQuestions();
				const radio = [...document.querySelectorAll<VscodeRadio>(".dialog .option")];
				radio[1].focus();
				check(!radio[0].checked && radio[1].checked, "radio marker did not follow active option");
				await assign([]);
				(document.activeElement as HTMLElement | null)?.blur();
				check(document.activeElement === document.body, "Initial-focus fixture must have unowned body focus");
				await assign([{ id: "unfocused-select", method, options: ["one", "two"], initialIndex: 1 }]);
				const unfocused = [...document.querySelectorAll<VscodeButton>(".dialog .option")];
				check(document.activeElement === document.body, "Collapsed question took focus");
				await openQuestions();
				check(document.activeElement === unfocused[1], "Opening question did not focus its initial option");
				break;
			}
			case "confirm": {
				await assign([{ id: "confirm", method, title: "Permission", message: "Allow write?" }]);
				button("No", element(".dialog")).focus();
				button("No", element(".dialog")).click();
				check(reply().confirmed === false && reply().cancelled === undefined, "No was confused with cancellation");
				message({ type: "uiRejected", id: "confirm", message: "Retry this answer" });
				await updated();
				check(element(".derror").textContent === "Retry this answer", "rejected answer is not actionable");
				check(document.activeElement === button("Yes", element(".dialog")), "Rejected confirmation did not restore actionable focus");
				button("Yes", element(".dialog")).click();
				check(reply().confirmed === true, "Yes did not confirm");
				message({ type: "uiResolved", id: "confirm" });
				await assign([{ id: "dismiss", method }]);
				button("Dismiss", element(".dialog")).click();
				check(reply().cancelled === true, "dismiss did not cancel");
				break;
			}
			case "input": {
				await assign([{ id: "input", method, title: "Secret", secret: true, placeholder: "API key", timeout: 1000 }]);
				await openQuestions();
				const field = element<VscodeTextfield>(".dialog vscode-textfield");
				check(field.type === "password" && field.placeholder === "API key" && field.wrappedElement.autocomplete === "off", "input metadata not applied");
				field.focus();
				field.value = "private-answer";
				field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true }));
				check(!sent.some(value => value.type === "uiResponse"), "IME composition submitted input");
				field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
				check(reply().value === "private-answer", "secret was not delivered exactly once");
				check(field.value === "", "submitted secret retained in DOM");
				check(!JSON.stringify(persisted).includes("private-answer"), "secret persisted in webview state");
				message({ type: "uiRejected", id: "input", message: "Re-enter secret" });
				await updated();
				check(!field.disabled && field.value === "", "rejected secret retained or input not re-enabled");
				check(document.activeElement === field && field.shadowRoot?.activeElement === field.wrappedElement, "Rejected secret did not restore editable focus");
				field.value = "unsubmitted-secret";
				await assign([]); // Upstream timeout withdraws the pending request; clients must not invent a second deadline.
				check(field.value === "" && !field.isConnected, "timeout withdrawal retained secret");
				check(sent.filter(value => value.type === "uiResponse").length === 1, "timeout invented a second user answer");
				break;
			}
			case "editor": {
				const prefill = ["  first\t ", "x".repeat(100_000), "</textarea><script>window.editorEscaped=true</script>", ""].join("\n");
				await assign([{ id: "editor", method, title: "Edit", prefill }]);
				await openQuestions();
				const field = element<VscodeTextarea>(".dialog vscode-textarea");
				check(field.value === prefill && !Reflect.get(window, "editorEscaped"), "full editor prefill lost or executed");
				const newline = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
				field.dispatchEvent(newline);
				check(!newline.defaultPrevented && !sent.some(value => value.type === "uiResponse"), "normal editor Enter submitted instead of inserting newline");
				field.value += "edited\n";
				field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
				check(reply().value === `${prefill}edited\n`, "editor response was truncated");
				message({ type: "uiResolved", id: "editor" });
				await assign([{ id: "prompt", method, promptStyle: true, prefill: "prompt" }]);
				await openQuestions();
				const prompt = element<VscodeTextarea>(".dialog vscode-textarea");
				const shifted = new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true });
				prompt.dispatchEvent(shifted);
				check(!shifted.defaultPrevented, "promptStyle Shift+Enter did not allow newline");
				prompt.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
				check(reply().id === "prompt" && reply().value === "prompt", "promptStyle Enter did not submit");
				message({ type: "uiResolved", id: "prompt" });
				await assign([{ id: "cancel-editor", method, prefill: "discard" }]);
				await openQuestions();
				element(".dialog").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
				check(questionToggle().getAttribute("aria-expanded") === "false" && reply().id === "prompt", "Escape did not close the editor without answering");
				await openQuestions();
				button("Dismiss", element(".dialog")).click();
				check(reply().id === "cancel-editor" && reply().cancelled === true && reply().value === undefined, "Dismiss returned editor content");
				break;
			}
			case "ask": {
				const preview = "preview".repeat(20_000);
				message({ type: "connection", connected: true });
				await assign([{ id: "ask", method, timeout: 1000, questions: [{ id: "single", header: "Choose", question: "First question?", recommended: 1, options: [{ label: "A" }, { label: "B", description: "B details", preview }] }, { id: "multi", question: "Second question?", multi: true, options: [{ label: "X" }, { label: "Y" }] }] }, { ...concurrentForm.request }]);
				message({ type: "event", ev: concurrentForm.pending });
				const toggle = questionToggle();
				const panel = element("#questions-panel");
				const bars = document.querySelectorAll(".questions");
				check(bars.length === 1 && bars[0].contains(panel) && bars[0].contains(toggle) && toggle.getAttribute("aria-controls") === panel.id, "Questions must expand within its single bottom bar");
				check(toggle.textContent?.trim() === "Questions (3)" && toggle.getAttribute("aria-expanded") === "false" && !panel.checkVisibility(), "Questions did not start collapsed with three steps");
				check(questionPosition().checkVisibility() && questionPosition().textContent === "1 of 3", "Question position was not shown separately from the count");
				const summary = element(".transcript .pilot-question .question-summary");
				check(summary.checkVisibility() && [...summary.querySelectorAll(".question-summary-prompt")].some(node => node.textContent === "Pick a sample label"), "Concurrent form prompt was missing from the transcript summary");
				check([...summary.querySelectorAll(".question-summary-choices > li")].map(node => node.textContent).join(", ") === "Round label, Square label", "Concurrent form choice labels were missing from the transcript summary");
				check(!summary.textContent?.includes("-wire-value"), "Transcript summary exposed a form option's transport value instead of its label");
				check(!/Concealed|secret-wire-value|secret-field|Other: hidden answer/.test(summary.textContent ?? ""), "Pending form summary disclosed a concealed choice or field");
				check(!summary.querySelector("form, input, select, textarea, button, vscode-button, vscode-radio, vscode-checkbox, vscode-textfield, vscode-textarea, [role=button]") && !document.querySelector(".transcript .dialog"), "Transcript rendered an interactive duplicate of a pending question");
				summary.click();
				await updated();
				check(toggle.getAttribute("aria-expanded") === "false" && !panel.checkVisibility() && !sent.some(value => value.type === "uiResponse"), "Using the transcript summary must not open the Questions bar or answer the request");
				summary.click();
				const review = element<VscodeButton>(".review-request");
				check(review.checkVisibility(), "A connected session awaiting input must expose the review action");
				review.click();
				await updated();
				check(document.activeElement === toggle && toggle.getAttribute("aria-expanded") === "false" && !panel.checkVisibility(), "Review request must focus, not expand, the Questions bar");
				await openQuestions();
				const first = element<HTMLElement>('.question[data-question-index="0"]');
				const second = element<HTMLElement>('.question[data-question-index="1"]');
				const formDialog = element(`#questions-panel [data-request-id="${concurrentForm.request.id}"]`);
				check(first.checkVisibility() && !second.checkVisibility() && !formDialog.checkVisibility(), "Only the selected first question should be visible");
				check(first.textContent?.includes("recommended") && first.textContent?.includes("B details"), "ask recommendation/metadata missing");
				check(element(".opreview").textContent === preview, "ask preview truncated");
				const single = first.querySelectorAll<VscodeRadio>(".option");
				single[1].click();
				const custom = first.querySelector<VscodeTextfield>("vscode-textfield")!;
				custom.value = "custom single"; custom.dispatchEvent(new Event("input", { bubbles: true }));
				check(!single[1].checked, "single Other retained selected option");
				const accept = () => [...panel.querySelectorAll<VscodeButton>(".dialog vscode-button")].find(control => control.checkVisibility() && control.textContent === "Accept answer")!;
				accept().click();
				await updated();
				check(questionPosition().textContent === "2 of 3" && second.checkVisibility() && !first.checkVisibility() && !formDialog.checkVisibility(), "Accept did not show only the next unanswered question");
				check(!sent.some(value => value.type === "uiResponse"), "Accepting one answer sent the whole request");
				const previous = element<VscodeButton>('[aria-label="Previous question"]');
				const next = element<VscodeButton>('[aria-label="Next question"]');
				toggle.click();
				previous.click();
				await updated();
				check(toggle.getAttribute("aria-expanded") === "false" && String(questionPosition().textContent) === "1 of 3" && !panel.checkVisibility(), "Navigation unexpectedly opened the collapsed question");
				await openQuestions();
				check(first.checkVisibility() && custom.value === "custom single", "The accepted answer was lost on navigation or collapse");
				next.click();
				await updated();
				next.click();
				await updated();
				check(formDialog.checkVisibility() && !first.checkVisibility() && !second.checkVisibility(), "The form did not occupy its own step");
				const square = [...formDialog.querySelectorAll<HTMLInputElement>('input[type="radio"]')].find(input => input.value === "square-wire-value");
				check(square, "Concurrent form did not render its second radio choice");
				square.click();
				const submit = button("Submit", formDialog);
				submit.click();
				submit.click();
				check(JSON.stringify(reply()) === JSON.stringify({ id: concurrentForm.request.id, data: { shape: "square-wire-value", visible: "" } }), "Concurrent form did not return its visible answers");
				check(sent.filter(value => value.type === "uiResponse").length === 1, "Form submission duplicated a response or submitted the partial ask");
				message({ type: "uiResolved", id: concurrentForm.request.id });
				message({ type: "event", ev: concurrentForm.resolved });
				await updated();
				check(toggle.textContent?.trim() === "Questions (2)" && questionPosition().textContent === "2 of 2" && second.checkVisibility() && !formDialog.isConnected, "Resolving the form did not remove its controls and return to the pending second question");
				const resolvedRecord = element('.transcript .pilot-question[data-status="resolved"]');
				check(resolvedRecord.querySelector<HTMLElement>(".question-summary")?.checkVisibility() && !resolvedRecord.textContent?.includes("-wire-value"), "Settling a form lost its safe summary or exposed its submitted data");
				const multi = second.querySelectorAll<VscodeCheckbox>(".option");
				multi[1].dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
				multi[0].dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
				const other = second.querySelector<VscodeTextfield>("vscode-textfield")!;
				other.value = "multi custom"; other.dispatchEvent(new Event("input", { bubbles: true }));
				accept().click();
				check(JSON.stringify(reply().answers) === JSON.stringify([{ id: "single", selectedOptions: [], customInput: "custom single" }, { id: "multi", selectedOptions: ["X", "Y"], customInput: "multi custom" }]), "ask answers lost question/option order, multiple choices or custom answer");
				check(sent.filter(value => value.type === "uiResponse").length === 2, "Completing the ask did not submit exactly once alongside the form");
				message({ type: "uiRejected", id: "ask", message: "Retry these answers" });
				await updated();
				check(second.checkVisibility() && other.value === "multi custom" && element(".derror").textContent === "Retry these answers", "Rejected answer discarded the step or its input");
				accept().click();
				check(sent.filter(value => value.type === "uiResponse").length === 3, "Retry did not send exactly one new response");
				await assign([{ id: "ask-timeout", method, timeout: 1, questions: [{ id: "partial", question: "Still answering?", options: [{ label: "Partial" }] }] }]);
				await openQuestions();
				const lateSubmit = accept();
				const partial = element<VscodeTextfield>(".dialog vscode-textfield");
				partial.value = "partial answer"; partial.dispatchEvent(new Event("input", { bubbles: true }));
				await assign([]);
				const total = sent.filter(value => value.type === "uiResponse").length;
				lateSubmit.click();
				check(sent.filter(value => value.type === "uiResponse").length === total, "late or partial ask answer escaped after timeout withdrawal");
				break;
			}
			case "queued-ask": {
				const firstHtml = concurrentForm.request.html;
				check(typeof firstHtml === "string", "First ask fixture must contain HTML");
				const secondArgs = { questions: [{ id: "q&2", question: "What's next?", recommended: 0, options: [{ label: "B < C", description: 'Use "B"' }, "Wait"] }] };
				const secondHtml = [
					"<form><fieldset><legend>What&#x27;s next?</legend>",
					'<label><input type="radio" name="q&amp;2" value="B &lt; C" checked> B &lt; C — Use &quot;B&quot;</label>',
					'<label><input type="radio" name="q&amp;2" value="Wait"> Wait</label></fieldset></form>',
				].join("");
				const first = { type: "toolCall", id: "ask-call-1", name: "ask", arguments: { html: firstHtml } };
				const second = { type: "toolCall", id: "ask-call-2", name: "ask", arguments: secondArgs };
				function announce(id: string, calls: Array<{ id: string; name: string; arguments: unknown }>): void {
					message({ type: "event", ev: { type: "message_end", messageId: id, message: { role: "assistant", timestamp: 1, stopReason: "toolUse", content: calls } } });
				}
				function start(call: { id: string; name: string; arguments: unknown }): void {
					message({ type: "event", ev: { type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args: call.arguments } });
				}
				function finish(callId: string): void {
					message({ type: "event", ev: { type: "tool_execution_end", toolCallId: callId, toolName: "ask", result: { content: [] } } });
				}
				const active = (id: string) => ({ id, method: "form", html: firstHtml });
				const count = () => questionToggle().textContent?.trim();
				const visiblePreview = "#questions-panel .queued-ask:not([hidden])";
				message({ type: "connection", connected: true });
				announce("two-asks", [first, second]);
				check(count() === "Questions (2)" && !document.querySelector("#questions-panel [data-request-id]"), "Announced asks must count before either becomes actionable");
				await assign([{ ...active("unrelated"), html: firstHtml.replaceAll("-wire-value", "-other-value") }]);
				check(count() === "Questions (3)", "A form with the same labels but different values was matched to an ask");
				await assign([active("request-1")]); // Assignment may precede the matching tool-start event.
				start(first);
				check(count() === "Questions (2)", "The first live form duplicated its announced ask");
				await openQuestions();
				const next = element<VscodeButton>('[aria-label="Next question"]');
				const previous = element<VscodeButton>('[aria-label="Previous question"]');
				const nav = element(".questions-nav");
				check(previous.getBoundingClientRect().left > nav.getBoundingClientRect().left + nav.getBoundingClientRect().width / 2
					&& nav.getBoundingClientRect().right - next.getBoundingClientRect().right < 12, "Question arrows were not right aligned");
				next.click();
				await updated();
				const preview = element(visiblePreview);
				check(preview.textContent?.includes("What's next?") && preview.textContent?.includes('B < C — Use "B"') && preview.textContent?.includes("Queued"), "Queued preview lost its prompt, choices, or queued status");
				check(!preview.querySelector("form, input, select, textarea, button, vscode-button, [role=button]"), "Queued form contained answering or dismissal controls");
				check(!sent.some(value => value.type === "uiResponse"), "Navigating to a preview submitted an answer");
				previous.click();
				await updated();
				const firstForm = element('#questions-panel [data-request-id="request-1"]');
				check(firstForm.checkVisibility(), "Previous did not return to the active first form");
				element<HTMLInputElement>('[data-request-id="request-1"] input[value="round-wire-value"]').click();
				button("Submit", firstForm).click();
				check(reply().id === "request-1", "First form used a tool ID instead of its request ID");
				next.click();
				await assign([]);
				message({ type: "uiResolved", id: "request-1" });
				finish(first.id);
				check(count() === "Questions (1)" && preview.checkVisibility(), "Resolving the first ask removed or closed the second preview");
				start(second);
				await assign([{ id: "request-2", method: "form", html: secondHtml }]);
				const secondForm = element('[data-request-id="request-2"]');
				check(count() === "Questions (1)" && secondForm.checkVisibility() && !preview.isConnected, "Converted legacy form did not replace the selected preview");
				element<HTMLInputElement>('[data-request-id="request-2"] input[value="B < C"]').click();
				button("Submit", secondForm).click();
				check(JSON.stringify(reply()) === JSON.stringify({ id: "request-2", data: { "q&2": "B < C" } }), "Activated form did not return its exact wire request ID and value");
				message({ type: "uiResolved", id: "request-2" });
				finish(second.id);
				check(!questionToggle().checkVisibility(), "Completed asks remained in the bar");

				const repeatedFirst = { ...first, id: "repeat-1" };
				const repeatedSecond = { ...first, id: "repeat-2" };
				announce("identical-asks", [repeatedFirst, repeatedSecond]);
				await assign([active("repeat-request-1")]);
				check(count() === "Questions (2)" && document.querySelector('#questions-panel [data-tool-call-id="repeat-2"]'), "Identical forms did not preserve the second tool call in the queue");
				finish(repeatedFirst.id);
				start(repeatedSecond);
				check(count() === "Questions (2)" && document.querySelector('#questions-panel [data-tool-call-id="repeat-2"]'), "Late withdrawal let the next call claim the first form's request ID");
				await assign([]);
				check(count() === "Questions (1)", "Withdrawn first request reappeared as an identical preview");
				await assign([active("repeat-request-2")]);
				check(count() === "Questions (1)" && !document.querySelector("#questions-panel .queued-ask"), "Second identical request was not matched to the remaining call");
				await assign([]);
				finish(repeatedSecond.id);

				announce("aborted-ask", [{ ...first, id: "aborted" }]);
				message({ type: "event", ev: { type: "prompt_result", status: "aborted" } });
				check(!questionToggle().checkVisibility(), "A runtime abort left a queued ask behind");
				announce("disconnected-ask", [{ ...first, id: "disconnected" }]);
				message({ type: "connection", connected: false });
				message({ type: "connection", connected: true });
				check(!questionToggle().checkVisibility(), "Reconnect kept a queue from the old connection");
				message({
					type: "init", conversationId: "reconnected", connected: true, home: "/home/test", state: null, commands: [],
					meta: { id: "reconnected", cwd: "/project", title: "Reconnect", status: "waiting", pid: 1, socket: "", createdAt: 0, updatedAt: 0, changedFiles: 0 },
					inflight: null, runningTools: [], changes: [], diffGeneration: 0, inlineDiffSources: [], subagents: [], queue: null,
					presentation: { statuses: {}, widgets: {} }, pendingUi: [{ type: "extension_ui_request", ...active("restored-request") }],
					messages: [{ role: "assistant", timestamp: 2, stopReason: "toolUse", content: [{ ...first, id: "restored-first" }, { ...second, id: "restored-second" }] }],
				});
				await updated();
				check(count() === "Questions (2)" && document.querySelector('#questions-panel [data-tool-call-id="restored-second"]'), "The fresh snapshot did not restore the queue beside its assigned form");
				check(sent.filter(value => value.type === "uiResponse").length === 2, "Preview or lifecycle cleanup sent an extra answer");
				break;
			}
			case "form": {
				const html = [
					"<form>",
					"<h2>Preview deployment</h2>",
					'<label>Retention days <input type="number" name="retention"></label>',
					'<label><input hidden required name="concealed" value="concealed-value">Concealed control label</label>',
					'<fieldset hidden><legend>Concealed fieldset</legend><label><input required name="fieldset-secret">Concealed field</label></fieldset>',
					'<label hidden for="visible">Concealed label</label><input id="visible" name="visible" value="visible-value">',
					'<div inert><label>Inert field <input required name="inert" value="inert-value"></label><input type="hidden" name="inert-default" value="inert-default"></div>',
					'<input type="hidden" name="choices" value="default-choice"><div inert><label><input type="checkbox" name="choices" value="first">First</label><label><input type="checkbox" name="choices" value="second">Second</label></div>',
					'<label>Region <select name="region" required><option hidden selected value="secret-region">Concealed option</option><optgroup hidden><option value="secret-group">Concealed group option</option></optgroup><option value="visible-region">Visible region</option><option value="backup-region">Backup region</option></select></label>',
					'<input type="hidden" name="token" value="legitimate-default">',
					'<img alt="Untrusted image"><script>window.formScriptRan = true</script>',
					"</form>",
				].join("\n");
				await assign([{ id: "deploy", method, html }]);
				check(questionToggle().textContent?.trim() === "Questions (1)" && !questionPosition().checkVisibility()
					&& !element('[aria-label="Previous question"]').checkVisibility() && !element('[aria-label="Next question"]').checkVisibility(), "A multi-field form must occupy one position without a position indicator or arrows");
				await openQuestions();
				const dialog = element('[data-request-id="deploy"]');
				check(dialog.querySelector("h2")?.textContent === "Preview deployment", "form lost contextual heading");
				check(!dialog.querySelector("form, img, script") && !Reflect.get(window, "formScriptRan"), "form inserted raw markup");
				check(!/Concealed|secret-region|secret-group|concealed-value/.test(dialog.textContent ?? "") && !dialog.querySelector('[name="concealed"], [name="fieldset-secret"]'), "Concealed controls or labels were reconstructed");
				const retention = element<HTMLInputElement>('.dialog input[type="number"]');
				check(retention.labels?.[0]?.textContent === "Retention days", "form field lost its label");
				check(document.activeElement === retention, "The dialog initially focused a concealed required control");
				const visible = [...dialog.querySelectorAll<HTMLInputElement>('input[type="text"]')].find(input => !input.disabled);
				check(visible && visible.labels?.[0]?.textContent !== "Concealed label", "A concealed label was associated with a visible field");
				check([...dialog.querySelectorAll<HTMLInputElement>('input[type="text"]')].some(input => input.disabled && input.value === "inert-value"), "An inert ancestor did not disable its reconstructed field");
				const region = dialog.querySelector<HTMLSelectElement>("select");
				check(region, "The visible region select was not reconstructed");
				check(region.options.length === 2 && region.options[0]?.textContent === "Visible region" && region.value === "visible-region", "Concealed selected options or optgroups affected the visible selection");
				region.focus();
				region.value = "backup-region";
				check(document.activeElement === region && region.value === "backup-region", "A visible option could not be selected after concealed options were filtered");
				retention.value = "7";
				const submit = button("Submit", dialog);
				submit.click();
				submit.click();
				const response = reply();
				const data = response.data as Record<string, unknown> | undefined;
				check(response.id === "deploy" && Object.keys(response).length === 2 && data?.retention === 7 && data.region === "backup-region" && data.visible === "visible-value" && data.token === "legitimate-default" && data.choices === "default-choice" && Object.keys(data).length === 5 && !("inert" in data) && !("inert-default" in data), "form lost visible answers or legitimate hidden defaults, or submitted concealed controls");
				check(sent.filter(value => value.type === "uiResponse").length === 1, "form submitted more than once");
				message({ type: "uiResolved", id: "deploy" });
				check(!dialog.isConnected && !questionToggle().checkVisibility(), "Resolved form left active controls or a Questions bar");
				const disabledHtml = '<fieldset disabled><form><input required name="disabled-value"><input type="hidden" name="disabled-default" value="disabled-default"></form></fieldset>';
				await assign([{ id: "disabled-parent", method, html: disabledHtml }]);
				await openQuestions();
				const disabledDialog = element('[data-request-id="disabled-parent"]');
				const disabledInput = disabledDialog.querySelector<HTMLInputElement>("input");
				check(disabledInput?.disabled && !disabledInput.required, "A disabled fieldset outside the selected form lost its control state");
				button("Submit", disabledDialog).click();
				const disabledResponse = reply();
				const disabledData = disabledResponse.data as Record<string, unknown> | undefined;
				check(disabledResponse.id === "disabled-parent" && disabledData && Object.keys(disabledData).length === 0, "Disabled controls or defaults blocked submission or were collected");
				message({ type: "uiResolved", id: "disabled-parent" });
				await assign([{ id: "discard", method, html }]);
				await openQuestions();
				button("Dismiss", element('[data-request-id="discard"]')).click();
				const dismissed = reply();
				check(dismissed.id === "discard" && dismissed.cancelled === true && Object.keys(dismissed).length === 2, "form dismissal returned data or answered another request");
				const hiddenAnswerCall = { id: "hidden-answer", name: "ask", arguments: { html: concurrentForm.request.html } };
				message({ type: "event", ev: { type: "message_end", messageId: "hidden-answer-message", message: { role: "assistant", timestamp: 3, stopReason: "toolUse", content: [hiddenAnswerCall] } } });
				message({ type: "event", ev: { type: "tool_execution_start", toolCallId: hiddenAnswerCall.id, toolName: "ask", args: hiddenAnswerCall.arguments } });
				message({ type: "event", ev: { type: "tool_execution_end", toolCallId: hiddenAnswerCall.id, toolName: "ask", result: { content: [], details: { answers: [{ name: "shape", question: "Sample label", answer: "Round label, Other: hidden answer" }] } } } });
				await updated();
				const resolvedSummary = [...document.querySelectorAll<HTMLElement>('.tool-presentation[data-tool-family="ask"] .question-summary')].find(summary => summary.textContent?.includes("Sample label"));
				check(resolvedSummary && !resolvedSummary.textContent?.includes("Other: hidden answer"), "Resolved form summary disclosed a concealed duplicate-value choice");
				const reversedAnswerCall = { id: "hidden-answer-reversed", name: "ask", arguments: hiddenAnswerCall.arguments };
				message({ type: "event", ev: { type: "message_end", messageId: "hidden-answer-reversed-message", message: { role: "assistant", timestamp: 4, stopReason: "toolUse", content: [reversedAnswerCall] } } });
				message({ type: "event", ev: { type: "tool_execution_start", toolCallId: reversedAnswerCall.id, toolName: "ask", args: reversedAnswerCall.arguments } });
				message({ type: "event", ev: { type: "tool_execution_end", toolCallId: reversedAnswerCall.id, toolName: "ask", result: { content: [], details: { answers: [{ name: "shape", question: "Sample label", answer: "Other: hidden answer, Round label" }] } } } });
				await updated();
				const resolvedSummaries = [...document.querySelectorAll<HTMLElement>('.tool-presentation[data-tool-family="ask"] .question-summary')].filter(summary => summary.textContent?.includes("Sample label"));
				check(resolvedSummaries.length === 2 && resolvedSummaries.every(summary => !summary.textContent?.includes("Other: hidden answer")), "A compound concealed choice leaked when ordered before a visible answer");
				break;
			}
			case "cancel": {
				await assign([{ id: "withdraw", method: "confirm" }, { id: "remaining", method: "confirm" }]);
				const stale = button("Yes", element('[data-request-id="withdraw"]'));
				message({ type: "event", ev: { type: "extension_ui_request", id: "cancellation", method: "cancel", targetId: "withdraw" } });
				check(!document.querySelector('[data-request-id="withdraw"]') && document.querySelector('[data-request-id="remaining"]'), "cancel removed wrong request");
				stale.click();
				check(!sent.some(value => value.type === "uiResponse"), "withdrawn dialog posted late answer");
				button("Yes", element('[data-request-id="remaining"]')).click();
				check(reply().id === "remaining" && reply().confirmed === true, "stale answer resolved another request");
				break;
			}
			default: throw new Error(`Unknown method ${method}`);
		}
		check(!(Reflect.get(window, "testErrors") as unknown[]).length, "Unhandled browser error");
		result.textContent = "PASS";
	} catch (error) { result.textContent = `FAIL: ${error instanceof Error ? error.stack : String(error)}`; }
}

test("extension UI dialog methods use actual production interactions", async t => {
	const executable = chromium();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-dialog-dom-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const { build } = createRequire(import.meta.url)("esbuild") as typeof Esbuild;
	await build({ entryPoints: [path.resolve("src/webview/main.ts")], outfile: path.join(dir, "webview.js"), bundle: true, platform: "browser", target: "es2022", format: "iife", logLevel: "silent" });
	const request: UiRequest = { type: "extension_ui_request", id: "parallel-form", method: "form", html: [
		"<form>",
		"<h2>Pick a sample label</h2>",
		'<fieldset><legend><label for="hidden-context">Concealed preview label</label> Sample label</legend>',
		'<label><input type="radio" name="shape" value="round-wire-value" checked>Round label</label>',
		'<label><input type="radio" name="shape" value="square-wire-value">Square label</label>',
		'<fieldset hidden><legend>Concealed heading</legend><label><input type="checkbox" name="shape" value="square-wire-value" required checked>Other: hidden answer</label></fieldset>',
		'<input hidden required name="secret-field" value="secret-default">',
		'<p><label for="hidden-context">Concealed preview label</label></p><input hidden id="hidden-context" name="hidden-context" value="private">',
		'<label hidden for="visible">Concealed label</label><input id="visible" name="visible">',
		"</fieldset>",
		"</form>",
	].join("\n") };
	const output = new TranscriptOutput("browser-questions");
	const pending = output.question(request);
	const resolved = output.resolveQuestion(request.id, "resolved", { data: { shape: "square-wire-value" } });
	assert.ok(pending && resolved);
	for (const method of ["select", "confirm", "input", "editor", "ask", "queued-ask", "form", "cancel"]) {
		await t.test(`extension_ui_request.${method}: real controls, result and lifecycle`, async () => {
			// External scripts preserve hostile HTML test data such as literal </script> inside JavaScript strings.
			fs.writeFileSync(path.join(dir, `${method}.js`), `(${browserAssertions.toString()})(${JSON.stringify(method)}, ${JSON.stringify({ request, pending, resolved })});`);
			const html = [
				"<!doctype html>", '<meta charset="utf-8">', '<div id="app"></div><pre id="test-result">PENDING</pre>',
				...(method === "queued-ask" ? [`<link rel="stylesheet" href="${pathToFileURL(path.resolve("src/webview/style.css")).href}">`] : []),
				"<script>",
				"window.testErrors=[];window.addEventListener('error',event=>{window.testErrors.push(event.message);document.getElementById('test-result').textContent='FAIL: '+event.message});",
				"window.testSent=[];window.testPersisted=[];window.acquireVsCodeApi=()=>({postMessage(message){window.testSent.push(message)},getState(){},setState(state){window.testPersisted.push(structuredClone(state))}});",
				"window.testFrames=new Map();let frameId=0;window.requestAnimationFrame=callback=>{const id=++frameId;window.testFrames.set(id,callback);return id};window.cancelAnimationFrame=id=>window.testFrames.delete(id);",
				"</script>", '<script src="webview.js"></script>', `<script src="${method}.js"></script>`, "",
			].join("\n");
			const file = path.join(dir, `${method}.html`);
			fs.writeFileSync(file, html);
			const result = await readBrowserResult(executable, pathToFileURL(file).href, path.join(dir, method), "#test-result");
			assert.equal(result, "PASS", result);
		});
	}
});
